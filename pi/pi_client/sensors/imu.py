"""MPU6050 accelerometer/gyroscope over I2C.

Real hardware needs /dev/i2c-1, which only exists on the Pi. Everywhere else
(a dev laptop, CI) this falls back to a fixed mock reading rather than
raising, so the rest of pi_client is runnable without hardware attached —
same reasoning as the injectable I/O boundaries on the Node side
(CLAUDE.md: "every I/O boundary is injectable").

TWO WAYS TO READ IT. `read()` is one sample, for the 5-second telemetry loop.
`start_fifo()` + `read_fifo()` is a hardware-timed 200 Hz stream for the fall
detector — Python's sleep cannot hold a 5 ms period, and a detector fed
samples at irregular intervals is being fed a different signal from the one it
was trained on. The chip's FIFO does the timing; this only drains it.

THE RANGES ARE SISFALL'S, NOT THE CHIP'S DEFAULTS. The fall model was trained
on an ADXL345 at +-16 g and an ITG3200 at +-2000 deg/s. The MPU6050 powers up
at +-2 g, which clips every impact a fall produces — and the dataset audit
behind that model found clipping is class-correlated (a saturating sensor
clipped 23.3% of fall trials and 0.5% of ADL trials), so a clipped signal is
not a slightly worse input, it is a different one. See
SisFall_model/TRAIN_PROMPT.md finding 2.
"""

from __future__ import annotations

import time
from dataclasses import dataclass

_ADDR = 0x68
_SMPLRT_DIV = 0x19
_CONFIG = 0x1A
_GYRO_CONFIG = 0x1B
_ACCEL_CONFIG = 0x1C
_FIFO_EN = 0x23
_INT_STATUS = 0x3A
_ACCEL_XOUT_H = 0x3B
_GYRO_XOUT_H = 0x43
_USER_CTRL = 0x6A
_PWR_MGMT_1 = 0x6B
_FIFO_COUNT_H = 0x72
_FIFO_R_W = 0x74

# +-16 g and +-2000 deg/s (AFS_SEL = FS_SEL = 3). LSB per unit at those ranges.
_ACCEL_SCALE = 2048.0
_GYRO_SCALE = 16.4
_RANGE_BITS = 0x18

#: With the DLPF on, the gyro output rate is 1 kHz; the sample rate is that
#: divided by (1 + SMPLRT_DIV). 4 gives SisFall's 200 Hz.
FIFO_RATE_HZ = 200.0
_SMPLRT_DIV_200HZ = 4
#: DLPF_CFG 2: accel 94 Hz / gyro 98 Hz bandwidth. The closest the chip offers
#: to an ADXL345 at 200 Hz (100 Hz), and comfortably above the 25 Hz the model's
#: own 50 Hz decimation keeps — so the chip's filter is not what shapes the
#: signal the model sees; the training code's FIR is.
_DLPF_CFG = 2

_FIFO_ACCEL_GYRO = 0x78  # XG, YG, ZG and ACCEL into the FIFO, temperature out
_FIFO_ENABLE = 0x40
_FIFO_RESET = 0x04
_FIFO_OFLOW = 0x10
#: accel x/y/z then gyro x/y/z, two bytes each — register order, temp excluded.
FIFO_FRAME_BYTES = 12
#: The FIFO holds 1024 bytes: 85 frames, 425 ms at 200 Hz. Drain well inside it.
_FIFO_CAPACITY = 1024
#: One SMBus block read is at most 32 bytes; two whole frames fit.
_BLOCK = 2 * FIFO_FRAME_BYTES

AXES = ("x", "y", "z")


@dataclass(frozen=True)
class ImuReading:
    accel_g: tuple[float, float, float]
    gyro_dps: tuple[float, float, float]
    mocked: bool


#: One sample off the FIFO: ax, ay, az (g), gx, gy, gz (deg/s), after the axis map.
Sample = tuple[float, float, float, float, float, float]


def _to_signed16(high: int, low: int) -> int:
    value = (high << 8) | low
    return value - 65536 if value & 0x8000 else value


def parse_axis_map(spec: str | None) -> tuple[tuple[int, int, int], tuple[int, int, int]]:
    """
    `"-z,x,y"` → which chip axis feeds each output axis, and with what sign.

    The output frame is SisFall's: at rest and upright, the accelerometer reads
    roughly (0, -1, 0) g — y vertical, as in 98.8% of that dataset's files. How
    the chip sits in its enclosure decides which of ITS axes that is, so this is
    configuration rather than code.

    The same map is applied to the gyroscope: it is one rotation of one chip,
    and rotating the accelerometer without the gyroscope would describe a body
    that turns one way and moves another.
    """
    parts = [p.strip().lower() for p in (spec or "x,y,z").split(",")]
    if len(parts) != 3:
        raise ValueError(f"IMU_AXIS_MAP needs three axes, got {spec!r}")
    order: list[int] = []
    signs: list[int] = []
    for part in parts:
        sign = -1 if part.startswith("-") else 1
        name = part.lstrip("+-")
        if name not in AXES:
            raise ValueError(f"IMU_AXIS_MAP axis must be x, y or z, got {part!r} in {spec!r}")
        order.append(AXES.index(name))
        signs.append(sign)
    if sorted(order) != [0, 1, 2]:
        raise ValueError(f"IMU_AXIS_MAP must use each of x, y and z once, got {spec!r}")
    return (order[0], order[1], order[2]), (signs[0], signs[1], signs[2])


def apply_axis_map(
    sample: Sample, axis_map: tuple[tuple[int, int, int], tuple[int, int, int]]
) -> Sample:
    (i, j, k), (si, sj, sk) = axis_map
    a, g = sample[0:3], sample[3:6]
    return (
        si * a[i], sj * a[j], sk * a[k],
        si * g[i], sj * g[j], sk * g[k],
    )


def gravity_axis(mean_accel: tuple[float, float, float]) -> str:
    """
    Which output axis the resting accelerometer points along: `"-y"` when the
    map is right and the wearer is upright.

    Logged once at boot rather than enforced. Somebody sitting or lying down
    when the device starts reads differently for a good reason, so a mismatch
    is a line for whoever is setting it up, not a refusal to run.
    """
    i = max(range(3), key=lambda n: abs(mean_accel[n]))
    return ("-" if mean_accel[i] < 0 else "+") + AXES[i]


def decode_fifo(data: bytes | list[int]) -> list[Sample]:
    """
    Whole 12-byte frames into samples in g and deg/s. A trailing partial frame
    is ignored — the caller only ever reads whole frames, and a partial one
    would mean the stream had lost its alignment, which `read_fifo` handles by
    resetting rather than by guessing where the next frame starts.
    """
    out: list[Sample] = []
    for base in range(0, len(data) - FIFO_FRAME_BYTES + 1, FIFO_FRAME_BYTES):
        v = [_to_signed16(data[base + 2 * n], data[base + 2 * n + 1]) for n in range(6)]
        out.append((
            v[0] / _ACCEL_SCALE, v[1] / _ACCEL_SCALE, v[2] / _ACCEL_SCALE,
            v[3] / _GYRO_SCALE, v[4] / _GYRO_SCALE, v[5] / _GYRO_SCALE,
        ))
    return out


class FifoOverflow(Exception):
    """The FIFO filled before it was drained. Samples were lost; the stream restarts."""


class Imu:
    """Call open() once, then read() as often as you like — or start_fifo() and read_fifo()."""

    def __init__(self, bus_number: int = 1, address: int = _ADDR) -> None:
        self._bus_number = bus_number
        self._address = address
        self._bus = None  # type: ignore[var-annotated]
        self._mocked = False

    @property
    def mocked(self) -> bool:
        return self._mocked or self._bus is None

    def open(self) -> None:
        try:
            from smbus2 import SMBus

            self._bus = SMBus(self._bus_number)
            # Wake the chip — it boots in sleep mode — clocked from the X gyro's
            # PLL rather than the internal oscillator, which the datasheet
            # recommends for stability and which sets the FIFO's timing.
            self._bus.write_byte_data(self._address, _PWR_MGMT_1, 0x01)
            self._bus.write_byte_data(self._address, _ACCEL_CONFIG, _RANGE_BITS)
            self._bus.write_byte_data(self._address, _GYRO_CONFIG, _RANGE_BITS)
            self._mocked = False
        except Exception as err:  # noqa: BLE001 - any hardware/driver failure means "no IMU here"
            self._bus = None
            self._mocked = True
            print(f"[imu] no MPU6050 on i2c bus {self._bus_number} ({err}) -- using mock readings")

    def read(self) -> ImuReading:
        if self._mocked or self._bus is None:
            # Resting flat on a table: ~1g on Z, everything else ~0.
            return ImuReading(accel_g=(0.0, 0.0, 1.0), gyro_dps=(0.0, 0.0, 0.0), mocked=True)

        regs = self._bus.read_i2c_block_data(self._address, _ACCEL_XOUT_H, 6)
        ax, ay, az = (
            _to_signed16(regs[0], regs[1]) / _ACCEL_SCALE,
            _to_signed16(regs[2], regs[3]) / _ACCEL_SCALE,
            _to_signed16(regs[4], regs[5]) / _ACCEL_SCALE,
        )
        regs = self._bus.read_i2c_block_data(self._address, _GYRO_XOUT_H, 6)
        gx, gy, gz = (
            _to_signed16(regs[0], regs[1]) / _GYRO_SCALE,
            _to_signed16(regs[2], regs[3]) / _GYRO_SCALE,
            _to_signed16(regs[4], regs[5]) / _GYRO_SCALE,
        )
        return ImuReading(accel_g=(ax, ay, az), gyro_dps=(gx, gy, gz), mocked=False)

    def start_fifo(self) -> None:
        """
        200 Hz accel + gyro into the FIFO, from empty.

        Called again after an overflow: the frames in a FIFO that overflowed
        are not known to start on a frame boundary, and resetting is the only
        way back to one.
        """
        if self.mocked:
            raise RuntimeError("no MPU6050 -- a mocked IMU has no FIFO to stream")
        bus, addr = self._bus, self._address
        assert bus is not None
        bus.write_byte_data(addr, _FIFO_EN, 0)
        bus.write_byte_data(addr, _CONFIG, _DLPF_CFG)
        bus.write_byte_data(addr, _SMPLRT_DIV, _SMPLRT_DIV_200HZ)
        bus.write_byte_data(addr, _USER_CTRL, _FIFO_RESET)
        time.sleep(0.01)
        bus.write_byte_data(addr, _USER_CTRL, _FIFO_ENABLE)
        bus.write_byte_data(addr, _FIFO_EN, _FIFO_ACCEL_GYRO)
        # Reading INT_STATUS clears it, so a stale overflow flag from before
        # the reset is not reported against the new stream.
        bus.read_byte_data(addr, _INT_STATUS)

    def read_fifo(self) -> bytes:
        """
        Every whole frame waiting in the FIFO, as raw bytes. Raises FifoOverflow
        if it filled — which means samples were lost and the caller's picture of
        the last two seconds has a hole in it.
        """
        bus, addr = self._bus, self._address
        assert bus is not None, "start_fifo() first"
        if bus.read_byte_data(addr, _INT_STATUS) & _FIFO_OFLOW:
            raise FifoOverflow("MPU6050 FIFO overflowed")
        hi, lo = bus.read_i2c_block_data(addr, _FIFO_COUNT_H, 2)
        count = (hi << 8) | lo
        if count >= _FIFO_CAPACITY:
            raise FifoOverflow("MPU6050 FIFO full")
        whole = count - count % FIFO_FRAME_BYTES
        out = bytearray()
        while len(out) < whole:
            n = min(_BLOCK, whole - len(out))
            out.extend(bus.read_i2c_block_data(addr, _FIFO_R_W, n))
        return bytes(out)

    def close(self) -> None:
        if self._bus is not None:
            try:
                self._bus.write_byte_data(self._address, _FIFO_EN, 0)
            except Exception:  # noqa: BLE001 - closing a bus that already failed
                pass
            self._bus.close()
            self._bus = None


if __name__ == "__main__":
    imu = Imu()
    imu.open()
    try:
        while True:
            print(imu.read())
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        imu.close()
