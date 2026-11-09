"""The real device client — mic in, speaker out, over the protocol documented
at the top of ai/scripts/device-client.ts (the laptop stand-in for this):

  device -> server   binary  : linear16 PCM @ ASR_SAMPLE_RATE, mono
  device -> server   json    : { type: "hello", device_token, uid?, sid?, locale_hint?, listen?, voice_id? }
                               wake | voice_enrolment | voice_forgotten
  server -> device   binary  : linear16 PCM @ TTS_SAMPLE_RATE, mono
  server -> device   json    : ready | notice | clear_audio | session_closed
                               play_media | stop_media | set_media_volume
                               listen | sleep | enrol_voice | forget_voice

(backend/src/server.ts carries the full list, with each message's fields.)

`--device-token` (DEVICE_TOKEN) is the token the safety service returned when
this device was paired (`POST /devices/pair`). The server verifies it and opens
the session as whoever owns the device; without one it answers
`session_closed` with `reason: "unauthorized"` and this client exits. `--uid`
only matters to a server running with DEV_TRUSTED_UID, for local work.

`--wake` runs the wake word on this device (pi_client/wake/, ADR 0015): the
hello says `listen: "on_wake"`, and nothing leaves the house until somebody
says the phrase, or a help phrase, or the server opens the microphone for the
answer to a reminder. If the detector cannot load, the device says so and
streams all day, exactly as it does without the flag.

Audio is moved by ffmpeg (capture, ALSA) and ffplay (playback) rather than a
native binding — same reasoning as the TS device client: it runs on stock Pi
OS with no build step. Radio/YouTube media playback (play_media/stop_media)
is NOT implemented here yet — those messages are logged and ignored. See
ai/scripts/device-client.ts's MediaPlayer for what a real implementation
needs (ducking, a media resolver, gain ramping).

Sensor readings (pi_client/sensors/) go to the safety service over MQTT, not
over the device WebSocket: every few seconds from `sensor_loop`, and at once
from `fall_loop` when the SisFall model on the IMU's 200 Hz stream finds a
fall. Both loops run only while this client is connected.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import websockets
import paho.mqtt.client as mqtt
from websockets.asyncio.client import ClientConnection

from pi_client.sensors.climate import Climate
from pi_client.sensors.imu import FIFO_RATE_HZ, Imu, ImuReading
from pi_client.wake.gate import Gate


def log(msg: str, **extra: object) -> None:
    line = {
        "t": datetime.now(timezone.utc).isoformat(),
        "src": "pi-client",
        "msg": msg,
        **extra,
    }
    print(json.dumps(line), flush=True)


def parse_args(argv: list[str]) -> argparse.Namespace:
    port = os.environ.get("PORT", "8080").strip() or "8080"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=f"ws://127.0.0.1:{port}")
    parser.add_argument("--uid", default="pi-dev", help="believed only under DEV_TRUSTED_UID")
    parser.add_argument(
        "--device-token",
        default=os.environ.get("DEVICE_TOKEN") or None,
        help="the token /devices/pair returned for this device; DEVICE_TOKEN",
    )
    parser.add_argument("--sid", default=None)
    parser.add_argument("--locale", default=None)
    parser.add_argument("--mic", default="default", help="ALSA input device name")
    parser.add_argument(
        "--asr-rate", type=int, default=int(os.environ.get("ASR_SAMPLE_RATE", "16000"))
    )
    parser.add_argument(
        "--tts-rate", type=int, default=int(os.environ.get("TTS_SAMPLE_RATE", "24000"))
    )
    parser.add_argument(
        "--frame-ms", type=int, default=int(os.environ.get("DEVICE_FRAME_MS", "80"))
    )
    parser.add_argument(
        "--sensor-interval-s",
        type=float,
        default=5.0,
        help="how often to poll and log IMU/climate readings",
    )
    parser.add_argument("--no-sensors", action="store_true")
    parser.add_argument(
        "--wake",
        action="store_true",
        default=(os.environ.get("WAKE_WORD") or "").strip().lower() in ("1", "on", "true"),
        help="wait for the wake word (or a help phrase) before sending anything; WAKE_WORD=on",
    )
    parser.add_argument("--device-id", default=os.environ.get("DEVICE_ID"))
    parser.add_argument("--mqtt-host", default=os.environ.get("MQTT_BROKER_HOST", "127.0.0.1"))
    parser.add_argument("--mqtt-port", type=int, default=int(os.environ.get("MQTT_BROKER_PORT", "1883")))
    parser.add_argument("--mqtt-username", default=os.environ.get("MQTT_USERNAME"))
    parser.add_argument("--mqtt-password", default=os.environ.get("MQTT_PASSWORD"))
    parser.add_argument("--mqtt-topic-prefix", default=os.environ.get("MQTT_TOPIC_PREFIX", "shravaan/devices"))
    parser.add_argument("--sos-button", default=os.environ.get("SOS_BUTTON_GPIO"), type=int)
    parser.add_argument(
        "--fall-model",
        default=os.environ.get("FALL_MODEL_PATH") or None,
        help="the SisFall model artifact (.joblib); unset means no fall detection",
    )
    parser.add_argument(
        "--imu-axis-map",
        default=os.environ.get("IMU_AXIS_MAP") or "x,y,z",
        help="which chip axis feeds SisFall's x,y,z, e.g. '-z,x,y' (resting upright reads -y)",
    )
    return parser.parse_args(argv)


class Player:
    """Feeds PCM to ffplay. flush() kills it outright on barge-in — buffered
    audio lives in this process, so only this process can drop it. Mirrors
    ai/scripts/device-client.ts's Player class."""

    def __init__(self, rate: int) -> None:
        self._rate = rate
        self._proc: asyncio.subprocess.Process | None = None

    async def write(self, pcm: bytes) -> None:
        if self._proc is None:
            await self._spawn()
        assert self._proc is not None and self._proc.stdin is not None
        try:
            self._proc.stdin.write(pcm)
            await self._proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            # The pipe died under us (e.g. flush() raced a write) — not fatal.
            pass

    def flush(self) -> None:
        if self._proc is not None:
            self._proc.kill()
            self._proc = None

    async def _spawn(self) -> None:
        self._proc = await asyncio.create_subprocess_exec(
            "ffplay",
            "-hide_banner",
            "-loglevel",
            "error",
            "-nodisp",
            "-autoexit",
            "-probesize",
            "32",
            "-analyzeduration",
            "0",
            "-fflags",
            "nobuffer",
            "-flags",
            "low_delay",
            "-f",
            "s16le",
            "-ar",
            str(self._rate),
            "-ac",
            "1",
            "-i",
            "pipe:0",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.DEVNULL,
        )


async def send_out(ws: ClientConnection, out: list) -> None:
    """What the gate said to send, in the order it said it."""
    for kind, payload in out:
        await ws.send(json.dumps(payload) if kind == "json" else payload)


async def capture_mic(
    ws: ClientConnection, args: argparse.Namespace, gate: Gate, pool: ThreadPoolExecutor
) -> None:
    bytes_per_frame = int(args.asr_rate * 2 * args.frame_ms / 1000)  # s16 mono
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "alsa",
        "-i",
        args.mic,
        "-ac",
        "1",
        "-ar",
        str(args.asr_rate),
        "-acodec",
        "pcm_s16le",
        "-f",
        "s16le",
        "pipe:1",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    log("listening", mic=args.mic, asr_rate=args.asr_rate, frame_bytes=bytes_per_frame)

    assert proc.stdout is not None
    loop = asyncio.get_running_loop()
    pending = b""
    try:
        while True:
            chunk = await proc.stdout.read(bytes_per_frame)
            if not chunk:
                break
            pending += chunk
            while len(pending) >= bytes_per_frame:
                frame, pending = pending[:bytes_per_frame], pending[bytes_per_frame:]
                # Every frame goes through the gate, sent or not: the detector
                # has to hear the room to hear the phrase. On the gate's one
                # thread, so a wake and a `sleep` can never interleave.
                await send_out(ws, await loop.run_in_executor(pool, gate.on_frame, frame))
    finally:
        if proc.returncode is None:
            proc.kill()


async def handle_messages(
    ws: ClientConnection, player: Player, gate: Gate, pool: ThreadPoolExecutor
) -> None:
    loop = asyncio.get_running_loop()
    async for data in ws:
        if isinstance(data, (bytes, bytearray)):
            # So the device's own voice saying "Shravan" is not a wake.
            await loop.run_in_executor(pool, gate.on_playback, len(data))
            await player.write(data)
            continue
        try:
            msg = json.loads(data)
        except json.JSONDecodeError:
            log("server sent a non-JSON control frame")
            continue

        msg_type = msg.get("type")
        if msg_type in ("listen", "sleep", "enrol_voice", "forget_voice", "clear_audio"):
            await send_out(ws, await loop.run_in_executor(pool, gate.on_server, msg))
            if msg_type != "clear_audio":
                log("server", type=msg_type, microphone="open" if gate.open else "held")
                continue
        if msg_type == "clear_audio":
            player.flush()
            log("barge-in — playback dropped")
        elif msg_type == "ready":
            log("session ready", sid=msg.get("sid"))
        elif msg_type == "notice":
            log("notice", key=msg.get("key"), language=msg.get("language"))
        elif msg_type in ("play_media", "stop_media", "set_media_volume"):
            log("media control received but not implemented on this device", type=msg_type)
        elif msg_type == "session_closed":
            log("session closed by server", reason=msg.get("reason"))
            return
        else:
            log("unhandled control message", type=msg_type)


def _mqtt_client(args: argparse.Namespace, client_id: str) -> mqtt.Client:
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id)
    if args.mqtt_username and args.mqtt_password:
        client.username_pw_set(args.mqtt_username, args.mqtt_password)
    client.connect(args.mqtt_host, args.mqtt_port, 60)
    return client


def _topic(args: argparse.Namespace, suffix: str) -> str:
    return f"{args.mqtt_topic_prefix.rstrip('/')}/{args.device_id}/{suffix}"


@dataclass
class _ImuShare:
    """
    Who may touch the I2C bus. Once the fall detector is streaming, it alone
    reads the chip — an SMBus handle is not safe to use from two threads, and
    the detector drains the FIFO from a worker thread — and the 5-second loop
    takes the detector's newest sample instead of reading the chip itself.
    """

    streaming: bool = False
    latest: tuple[float, ...] | None = None


#: SisFall's placement, and the only one this model has been measured at.
#: Recorded with every event rather than configured: it is an assumption the
#: model makes, not a setting the device can change.
_ASSUMED_PLACEMENT = "waist"


async def fall_loop(
    args: argparse.Namespace, imu: Imu, client: mqtt.Client, topic: str, share: _ImuShare
) -> None:
    """
    The SisFall model on the chip's own 200 Hz stream. A fall goes out as a
    telemetry point with `motion_state: "fall"`, and from there nothing is new:
    the safety service files a FALL alert and the companion's ladder asks the
    person, in reviewed copy, whether they are all right.

    OFF, AND SAYS WHY, unless a model is configured, the extra is installed and
    a real chip answered — a detector running on mock samples would be a
    detector that has never once been able to fire.
    """
    if not args.fall_model:
        log("fall detection off", why="FALL_MODEL_PATH is not set")
        return
    if imu.mocked:
        log("fall detection off", why="no MPU6050 on the bus -- nothing to detect a fall with")
        return
    try:
        # numpy, scipy, pandas and scikit-learn: the `fall` extra. Imported here
        # so a device without it still talks and still reports its sensors.
        from pi_client.fall.detector import load
        from pi_client.sensors.imu import (
            FifoOverflow,
            apply_axis_map,
            decode_fifo,
            gravity_axis,
            parse_axis_map,
        )

        axis_map = parse_axis_map(args.imu_axis_map)
        loaded = await asyncio.to_thread(load, args.fall_model)
    except Exception as err:  # noqa: BLE001 - any failure here means "no detector", not "no device"
        log("fall detection off", why=f"{type(err).__name__}: {err}")
        return

    detector = loaded.detector
    share.streaming = True
    await asyncio.to_thread(imu.start_fifo)
    log(
        "fall detection ON",
        model=loaded.name,
        threshold=loaded.threshold,
        chosen_for=loaded.rationale,
        assumed_placement=_ASSUMED_PLACEMENT,
        axis_map=args.imu_axis_map,
        # Said at boot because it is the number that decides whether a family
        # trusts the email: this is SisFall's, measured on SisFall's sensor.
        caveat="validated on SisFall recordings, not on this device",
    )

    def drain() -> tuple[list[tuple[float, ...]], list]:
        samples = [apply_axis_map(s, axis_map) for s in decode_fifo(imu.read_fifo())]
        return samples, detector.push(samples)

    resting: list[tuple[float, ...]] = []
    while True:
        await asyncio.sleep(0.1)
        try:
            samples, events = await asyncio.to_thread(drain)
        except FifoOverflow:
            # The last two seconds now have a hole in them, and a window
            # spanning it would be a signal nobody recorded. Start again.
            log("fall detection: FIFO overflowed, restarting the stream")
            await asyncio.to_thread(imu.start_fifo)
            detector.reset()
            continue
        except Exception as err:  # noqa: BLE001 - a loose wire must not end detection silently
            # A task that dies here takes fall detection with it and says
            # nothing; the device would go on looking fine. Loud, then retry.
            log("fall detection: IMU read failed, retrying", err=f"{type(err).__name__}: {err}")
            await asyncio.sleep(1.0)
            try:
                await asyncio.to_thread(imu.start_fifo)
            except Exception:  # noqa: BLE001 - the next pass logs again
                pass
            detector.reset()
            continue
        drained_at = datetime.now(timezone.utc)
        if samples:
            share.latest = samples[-1]

        # One line at boot: which way gravity points after the axis map. "-y"
        # is SisFall's frame for somebody upright; anything else means the map
        # is wrong, or the wearer was not standing when the device started.
        if len(resting) < int(FIFO_RATE_HZ) and samples:
            resting.extend(samples[: int(FIFO_RATE_HZ) - len(resting)])
            if len(resting) >= int(FIFO_RATE_HZ):
                mean = tuple(sum(s[i] for s in resting) / len(resting) for i in range(3))
                axis = gravity_axis(mean)  # type: ignore[arg-type]
                log(
                    "fall detection: resting gravity",
                    axis=axis,
                    expected="-y",
                    ok=axis == "-y",
                    hint=None if axis == "-y" else "set IMU_AXIS_MAP, or ignore if not standing at boot",
                )

        for event in events:
            # Timed against the newest sample drained, not a start time plus a
            # count, so the chip's oscillator drifting does not move the event.
            at = drained_at - timedelta(seconds=detector.seen_s - event.t_center_s)
            fall_point = {
                "event_id": str(uuid.uuid4()),
                "device_id": args.device_id,
                "recorded_at": at.isoformat(),
                "motion_state": "fall",
                # Kept with the row for whoever evaluates the detector. The
                # safety service returns none of it to the companion, so none of
                # it can reach a prompt (docs/adr/0014).
                "raw_payload": {
                    "detector": loaded.name,
                    "first_proba": round(event.first_proba, 4),
                    "threshold": event.threshold,
                    "assumed_placement": _ASSUMED_PLACEMENT,
                    "axis_map": args.imu_axis_map,
                },
            }
            result = client.publish(topic, json.dumps(fall_point), qos=1)
            log(
                "FALL detected",
                event_id=fall_point["event_id"],
                at=fall_point["recorded_at"],
                published=result.rc == mqtt.MQTT_ERR_SUCCESS,
            )


async def sensor_loop(interval_s: float, args: argparse.Namespace) -> None:
    if not args.device_id:
        raise ValueError("--device-id or DEVICE_ID is required when sensors are enabled")
    imu = Imu()
    climate = Climate()
    client = _mqtt_client(args, f"pi-{args.device_id}")
    client.loop_start()
    topic = _topic(args, "telemetry")
    imu.open()
    climate.open()
    share = _ImuShare()
    fall = asyncio.create_task(fall_loop(args, imu, client, topic, share))
    try:
        while True:
            if share.streaming:
                latest = share.latest or (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
                reading = ImuReading(
                    accel_g=(latest[0], latest[1], latest[2]),
                    gyro_dps=(latest[3], latest[4], latest[5]),
                    mocked=False,
                )
            else:
                reading = imu.read()
            climate_reading = climate.read()
            event_id = str(uuid.uuid4())
            telemetry = {
                "event_id": event_id,
                "device_id": args.device_id,
                "recorded_at": datetime.now(timezone.utc).isoformat(),
                # "still" is what this loop has always sent and nothing here
                # measures it; it stays because a point needs a metric or a
                # known motion state to pass ingest, and this one has no metric.
                "motion_state": "still",
                "raw_payload": {
                    "accel_g": reading.accel_g,
                    "gyro_dps": reading.gyro_dps,
                    # NOT THE PERSON'S TEMPERATURE, AND NOT THE ROOM'S. The BME280
                    # measures the air at the chip, which on a Pi worn at the
                    # waist is warmed by the Pi itself and by the body. It used to
                    # go out as top-level `temperature_c`, the body-temperature
                    # column: below 35 °C it raised hypothermia alerts, above 39 °C
                    # fever alerts, and in between it passed for a real body
                    # temperature. See docs/07-defect-register.md D13.
                    "ambient_temperature_c": round(climate_reading.temperature_c, 2),
                    "humidity_pct": round(climate_reading.humidity_pct, 2),
                    "pressure_hpa": round(climate_reading.pressure_hpa, 2),
                    "mocked": reading.mocked or climate_reading.mocked,
                },
            }
            result = client.publish(topic, json.dumps(telemetry), qos=1)
            if result.rc != mqtt.MQTT_ERR_SUCCESS:
                raise RuntimeError(f"MQTT publish failed with code {result.rc}")
            log(
                "sensors",
                event_id=event_id,
                published_topic=topic,
                accel_g=reading.accel_g,
                gyro_dps=reading.gyro_dps,
                ambient_temperature_c=round(climate_reading.temperature_c, 2),
                humidity_pct=round(climate_reading.humidity_pct, 2),
                mocked=reading.mocked or climate_reading.mocked,
            )
            await asyncio.sleep(interval_s)
    finally:
        fall.cancel()
        imu.close()
        climate.close()
        client.loop_stop()
        client.disconnect()


def publish_sos(args: argparse.Namespace) -> None:
    if not args.device_id:
        raise ValueError("--device-id or DEVICE_ID is required for SOS")
    client = _mqtt_client(args, f"pi-sos-{args.device_id}")
    topic = _topic(args, "sos")
    result = client.publish(topic, json.dumps({"source": "physical_sos_button", "recorded_at": datetime.now(timezone.utc).isoformat()}), qos=1)
    result.wait_for_publish()
    client.disconnect()


async def sos_button_loop(args: argparse.Namespace) -> None:
    if args.sos_button is None:
        return
    try:
        from gpiozero import Button
    except ImportError as exc:
        raise RuntimeError("gpiozero is required when --sos-button is configured") from exc

    button = Button(args.sos_button, pull_up=True, bounce_time=0.2)
    loop = asyncio.get_running_loop()
    last_press = 0.0
    try:
        while True:
            await loop.run_in_executor(None, button.wait_for_press)
            now = loop.time()
            if now - last_press >= 2.0:
                publish_sos(args)
                last_press = now
            await loop.run_in_executor(None, button.wait_for_release)
    finally:
        button.close()


def load_gate(args: argparse.Namespace) -> tuple[Gate, str | None]:
    """The gate, and the phrase to tell the server. Without --wake, or with a
    detector that will not load, a gate with no engine: open all day."""
    if not args.wake:
        return Gate(None, log), None
    if args.asr_rate != 16000 or args.frame_ms != 80:
        log(
            "WAKE WORD OFF -- streaming everything",
            why=f"the detector needs 16000 Hz in 80 ms frames, not {args.asr_rate} Hz in {args.frame_ms} ms",
        )
        return Gate(None, log), None
    from pi_client.wake import WakeOptions, WakeUnavailable, build_engine

    try:
        engine, report = build_engine(WakeOptions.from_env(), log)
    except WakeUnavailable as err:
        # Loud, because the family was told nothing leaves the house before
        # the phrase, and right now everything does.
        log("WAKE WORD OFF -- streaming everything, as before", why=str(err))
        return Gate(None, log), None
    log("wake word ON -- nothing is sent until the phrase", **report)
    phrases = report["phrases"]
    return Gate(engine, log, tts_rate=args.tts_rate), (phrases[0]["say"] if phrases else None)


async def run(args: argparse.Namespace) -> None:
    tasks: list[asyncio.Task[None]] = []
    # Before connecting: loading the models takes seconds, and a session that
    # opened first would sit there with nothing listening.
    gate, say = await asyncio.to_thread(load_gate, args)
    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="gate")
    async with websockets.connect(args.url) as ws:
        log("connected", url=args.url)
        hello: dict[str, object] = {"type": "hello", "uid": args.uid}
        if args.device_token:
            hello["device_token"] = args.device_token
        else:
            # Not fatal here: a server under DEV_TRUSTED_UID takes the uid as
            # sent. Anywhere else the answer is session_closed, and this line
            # is the one that says why.
            log("no device token -- the server will refuse this device unless it trusts uids")
        if args.sid:
            hello["sid"] = args.sid
        if args.locale:
            hello["locale_hint"] = args.locale
        hello.update(gate.hello_fields(say))
        await ws.send(json.dumps(hello))

        player = Player(args.tts_rate)
        if not args.no_sensors:
            tasks.append(asyncio.create_task(sensor_loop(args.sensor_interval_s, args)))
        if args.sos_button is not None:
            tasks.append(asyncio.create_task(sos_button_loop(args)))
        tasks.append(asyncio.create_task(capture_mic(ws, args, gate, pool)))

        try:
            await handle_messages(ws, player, gate, pool)
        finally:
            player.flush()
            for t in tasks:
                t.cancel()
            pool.shutdown(wait=False, cancel_futures=True)


def main() -> None:
    args = parse_args(sys.argv[1:])
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
