"""
The SisFall model as a service on this machine, for a device that cannot run it.

    cd pi && python -m pi_client.fall.serve [--model PATH] [--port 8790] [--axis-map x,y,z]

and on the server, FALL_DETECTOR_URL=http://127.0.0.1:8790.

─────────────────────────────────────────────────────────────────────────────
THE PI RUNS THE MODEL ON ITSELF (main.py `fall_loop`). The ESP32 cannot: the
model is a scikit-learn ensemble over scipy's filters, and a C++ port would be
a second copy of the preprocessing, which SisFall_model/src/preprocess.py
exists to be the only one of. So the ESP32 sends its raw 200 Hz FIFO frames to
the server as `motion` (protocol/src/device.ts), the server's `fall`
capability forwards them here (ai/src/capabilities/fall.ts), and this runs the
Pi's own streaming detector on them.

NOTHING HERE PROCESSES A SIGNAL EITHER. Frames are decoded by `decode_fifo`
and turned into SisFall's axes by `apply_axis_map`, the functions the Pi uses
on its own FIFO, and scored by `FallDetector`, which takes everything else from
the model's own project. What is new is bookkeeping: one detector per stream,
and starting it again whenever `seq` says the stream has a hole in it, exactly
as the Pi starts again after its FIFO overflows.

ON LOCALHOST BY DEFAULT, AND IT CHECKS NO CREDENTIAL, because its one caller is
the server on the same machine, which has already admitted the device. Bound
to anything wider, anybody who can reach the port can fill it with streams;
--host is there for a deployment that has thought about that.

ONLY DECISIONS GO BACK, AND THE MOTION THEY WERE MADE ON: when each fall was,
and, for the phone's live graph, every window scored in this batch (its span
and whether it fired) and the total acceleration those windows added, at
50 Hz. All times are seconds before the newest frame. The probability and the
gravity check are logged here, for whoever is setting the device up, and go no
further, the same rule that keeps the Pi's probability in `raw_payload`
(docs/adr/0014).

THE TRACE IS WHAT THE MODEL READ, so it ends where the scoring does, about
half a second behind the newest frame, and a batch that completed no window
sends none. Drawn from the raw frames instead it ran up to now, and drew an
impact three times taller than the model was given (detector.py says how
that was measured).
─────────────────────────────────────────────────────────────────────────────
"""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import os
import sys
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import TYPE_CHECKING, Any

from pi_client.sensors.imu import (
    FIFO_FRAME_BYTES,
    FIFO_RATE_HZ,
    apply_axis_map,
    decode_fifo,
    gravity_axis,
    parse_axis_map,
)

if TYPE_CHECKING:
    from pi_client.fall.detector import FallDetector

#: protocol/src/device.ts MAX_MOTION_FRAMES: two seconds at 200 Hz.
MAX_FRAMES = 400
#: A stream that has sent nothing this long is forgotten. The server gives a
#: reconnecting device a new stream id, so nothing comes back for an old one.
IDLE_S = 60.0
#: One stream per connected device. Generous for one household; the cap is for
#: a caller inventing ids, which would otherwise grow this without end.
MAX_STREAMS = 32
#: A full batch is 6400 characters of base64 and a few fields around it.
MAX_BODY_BYTES = 16 * 1024
#: The model's rate, which the trace is at (SisFall_model/src/preprocess.py FS_OUT).
TRACE_HZ = 50.0

_REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
DEFAULT_MODEL = os.path.join(_REPO, "SisFall_model", "models", "fall_detector_v1.joblib")

Log = Callable[..., None]


def log(msg: str, **extra: object) -> None:
    line = {"t": datetime.now(timezone.utc).isoformat(), "src": "fall-service", "msg": msg, **extra}
    print(json.dumps(line), flush=True)


class Refused(Exception):
    """A request that cannot be scored. `status` is the HTTP answer; `detail` says why."""

    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


@dataclass
class _Stream:
    detector: FallDetector
    #: The `seq` the next batch must carry to follow on from this one.
    expected: int
    last_at: float
    #: The first second after a (re)start, for the gravity line; emptied once logged.
    resting: list[tuple[float, ...]] = field(default_factory=list)
    gravity_logged: bool = False


@dataclass(frozen=True)
class _Batch:
    stream: str
    seq: int
    raw: bytes


class Streams:
    """
    Every device's detector, keyed by the server's id for its connection.

    No sockets: a test hands `score` a request body and reads the answer. One
    lock around everything, because the model is the slow part and scoring two
    streams at once on a laptop buys nothing.
    """

    def __init__(
        self,
        new_detector: Callable[[], FallDetector],
        *,
        axis_map: tuple[tuple[int, int, int], tuple[int, int, int]],
        axis_map_spec: str,
        model_name: str,
        threshold: float,
        log: Log = log,
        clock: Callable[[], float] = time.monotonic,
        fs_in: float = FIFO_RATE_HZ,
    ) -> None:
        self._new = new_detector
        self._axis_map = axis_map
        self._axis_map_spec = axis_map_spec
        self._model_name = model_name
        self._threshold = threshold
        self._log = log
        self._clock = clock
        self._fs_in = fs_in
        self._streams: dict[str, _Stream] = {}
        self._lock = threading.Lock()

    def count(self) -> int:
        with self._lock:
            return len(self._streams)

    def score(self, body: Any) -> dict[str, Any]:
        """One `motion` batch. Raises `Refused` for one that cannot be scored."""
        batch = self._parse(body)
        with self._lock:
            now = self._clock()
            self._forget(now)
            st = self._streams.get(batch.stream)
            restarted = False
            if st is None:
                st = self._open(batch, now)
                restarted = True
            elif batch.seq != st.expected:
                # A hole: the device lost samples, or the server dropped a batch
                # it could not get here in time. Scoring a window across it
                # would score a signal nobody recorded (detector.py's reset).
                self._log(
                    "stream has a hole; the detector starts again",
                    stream=batch.stream[:8],
                    expected_seq=st.expected,
                    got_seq=batch.seq,
                )
                st.detector.reset()
                st.resting.clear()
                st.gravity_logged = False
                restarted = True
            samples = [apply_axis_map(s, self._axis_map) for s in decode_fifo(batch.raw)]
            st.expected = batch.seq + len(samples)
            st.last_at = now
            self._check_gravity(st, batch.stream, samples)

            events = []
            for event in st.detector.push(samples):
                ago_s = st.detector.seen_s - event.t_center_s
                self._log(
                    "FALL detected",
                    stream=batch.stream[:8],
                    first_proba=round(event.first_proba, 4),
                    threshold=event.threshold,
                    seconds_ago=round(ago_s, 2),
                    model=self._model_name,
                )
                events.append({"ago_s": round(ago_s, 3)})
            seen = st.detector.seen_s
            scored = st.detector.take_windows()
            return {
                "model": self._model_name,
                "threshold": self._threshold,
                "reset": restarted,
                "events": events,
                "windows": [
                    {
                        "start_ago_s": round(seen - w.t_start_s, 3),
                        "end_ago_s": round(seen - w.t_end_s, 3),
                        "fire": w.fired,
                    }
                    for w in scored
                ],
                # The model's own signal, end to end across the windows: each
                # carries the samples it added (detector.py ScoredWindow).
                "trace": [round(v, 3) for w in scored for v in w.magnitude],
                "trace_hz": TRACE_HZ,
                "trace_end_ago_s": round(seen - scored[-1].t_end_s, 3) if scored else 0.0,
            }

    def _parse(self, body: Any) -> _Batch:
        if not isinstance(body, dict):
            raise Refused(400, "the body must be a JSON object")
        stream, seq, hz, frames = (body.get(k) for k in ("stream", "seq", "hz", "frames"))
        if not isinstance(stream, str) or not 1 <= len(stream) <= 64:
            raise Refused(400, "stream must be a string of 1 to 64 characters")
        # bool is an int in Python, and `true` is not a sequence number.
        if not isinstance(seq, int) or isinstance(seq, bool) or seq < 0:
            raise Refused(400, "seq must be a whole number, 0 or more")
        if not isinstance(hz, (int, float)) or isinstance(hz, bool):
            raise Refused(400, "hz must be a number")
        if hz != self._fs_in:
            # Not resampled here: the model was trained at 200 Hz, and a device
            # at any other rate is a device configured wrongly, which is worth
            # an error rather than an approximation.
            raise Refused(422, f"the fall model takes {self._fs_in:g} Hz; this device sends {hz:g}")
        if not isinstance(frames, str):
            raise Refused(400, "frames must be base64")
        try:
            raw = base64.b64decode(frames, validate=True)
        except (binascii.Error, ValueError):
            raise Refused(400, "frames must be base64") from None
        n, partial = divmod(len(raw), FIFO_FRAME_BYTES)
        if partial or not 1 <= n <= MAX_FRAMES:
            raise Refused(400, f"frames must be 1 to {MAX_FRAMES} whole {FIFO_FRAME_BYTES}-byte frames")
        return _Batch(stream=stream, seq=seq, raw=raw)

    def _open(self, batch: _Batch, now: float) -> _Stream:
        if len(self._streams) >= MAX_STREAMS:
            oldest = min(self._streams, key=lambda k: self._streams[k].last_at)
            del self._streams[oldest]
            self._log("too many streams; forgot the quietest", stream=oldest[:8])
        st = _Stream(detector=self._new(), expected=batch.seq, last_at=now)
        self._streams[batch.stream] = st
        self._log("stream started", stream=batch.stream[:8], seq=batch.seq)
        return st

    def _forget(self, now: float) -> None:
        for key in [k for k, s in self._streams.items() if now - s.last_at > IDLE_S]:
            del self._streams[key]
            self._log("stream ended (quiet)", stream=key[:8])

    def _check_gravity(self, st: _Stream, stream: str, samples: list[tuple[float, ...]]) -> None:
        # The Pi's boot line, per stream. "-y" is SisFall's frame for somebody
        # upright; anything else means the axis map is wrong, or the wearer was
        # not standing when the stream started.
        if st.gravity_logged:
            return
        want = int(self._fs_in)
        st.resting.extend(samples[: want - len(st.resting)])
        if len(st.resting) < want:
            return
        mean = tuple(sum(s[i] for s in st.resting) / len(st.resting) for i in range(3))
        axis = gravity_axis(mean)  # type: ignore[arg-type]
        self._log(
            "resting gravity",
            stream=stream[:8],
            axis=axis,
            expected="-y",
            ok=axis == "-y",
            axis_map=self._axis_map_spec,
            hint=None if axis == "-y" else "set --axis-map, or ignore if not standing at the start",
        )
        st.resting.clear()
        st.gravity_logged = True


def make_handler(streams: Streams, info: dict[str, Any]) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "shravaan-fall/1"

        def do_GET(self) -> None:  # noqa: N802 - the name http.server calls
            if self.path == "/health":
                self._reply(200, {"ok": True, **info, "streams": streams.count()})
            else:
                self._reply(404, {"detail": "not found"})

        def do_POST(self) -> None:  # noqa: N802 - the name http.server calls
            if self.path != "/v1/motion":
                self._reply(404, {"detail": "not found"})
                return
            try:
                length = int(self.headers.get("content-length") or "0")
            except ValueError:
                length = -1
            if not 0 < length <= MAX_BODY_BYTES:
                self._reply(413 if length > MAX_BODY_BYTES else 400, {"detail": "bad content-length"})
                return
            try:
                body = json.loads(self.rfile.read(length))
            except (ValueError, UnicodeDecodeError):
                self._reply(400, {"detail": "the body is not JSON"})
                return
            try:
                answer = streams.score(body)
            except Refused as r:
                self._reply(r.status, {"detail": r.detail})
                return
            except Exception as err:  # noqa: BLE001 - a 500 the server logs, not a dead thread
                log("scoring failed", err=f"{type(err).__name__}: {err}")
                self._reply(500, {"detail": "scoring failed"})
                return
            self._reply(200, answer)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - http.server's name
            # A line per request at four a second per device buries the lines
            # that matter. The stream logs what happened to it.
            pass

        def _reply(self, status: int, body: dict[str, Any]) -> None:
            data = json.dumps(body).encode()
            try:
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except ConnectionError:
                # The server stopped waiting (its timeout is 2 s) and hung up.
                # The batch was still scored, so the stream is intact here; the
                # server sees a hole only if it dropped batches meanwhile. One
                # line, not the traceback http.server prints by default.
                log("the server stopped waiting for an answer; scoring is too slow", status=status)

    return Handler


def warm_up(new_detector: Callable[[], FallDetector]) -> float:
    """
    Score a few seconds of somebody standing still, on a detector nobody uses,
    and return how long it took.

    The model's first prediction is slow (1.7 s measured, against 5 to 10 ms
    after it), and the server gives a batch 2 s. The first real stream after a
    start, which was the server booting at the same moment, went over: that
    batch timed out, the ones queued behind it were dropped, and the detector
    started again. Paying it here, before listening, means no device pays it.
    """
    import numpy as np

    started = time.perf_counter()
    x = np.zeros((int(FIFO_RATE_HZ * 3), 6))
    x[:, 1] = -1.0
    # A little noise: an exactly flat signal makes the model's skew and
    # kurtosis features warn, and no real sensor is that quiet.
    x += np.random.default_rng(0).normal(0.0, 0.01, x.shape)
    new_detector().push(x)
    return time.perf_counter() - started


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="The SisFall model over HTTP, for the ESP32's motion stream.")
    parser.add_argument(
        "--model",
        default=os.environ.get("FALL_MODEL_PATH") or DEFAULT_MODEL,
        help="the artifact (.joblib); FALL_MODEL_PATH, else the one in SisFall_model/models",
    )
    parser.add_argument("--host", default="127.0.0.1", help="where to listen; localhost unless you mean otherwise")
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument(
        "--axis-map",
        default=os.environ.get("IMU_AXIS_MAP") or "x,y,z",
        help="which chip axis feeds SisFall's x,y,z, e.g. '-z,x,y' (upright reads -y); IMU_AXIS_MAP",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    axis_map = parse_axis_map(args.axis_map)
    # Imported here: numpy, scipy and scikit-learn are the `fall` extra, and an
    # error about a missing one should come after the arguments were read.
    from pi_client.fall.detector import load

    loaded = load(args.model)
    warmed_s = warm_up(loaded.new_detector)
    streams = Streams(
        loaded.new_detector,
        axis_map=axis_map,
        axis_map_spec=args.axis_map,
        model_name=loaded.name,
        threshold=loaded.threshold,
    )
    info = {"model": loaded.name, "threshold": loaded.threshold, "hz": FIFO_RATE_HZ}
    try:
        server = ThreadingHTTPServer((args.host, args.port), make_handler(streams, info))
    except OSError as err:
        # Windows says "access permissions" (WinError 10013), not "in use",
        # when another program holds the port, which reads like the wrong
        # problem. 8765, this service's first default, was taken that way on
        # the machine it was written on.
        log(
            "fall detector OFF: cannot listen",
            address=f"{args.host}:{args.port}",
            err=str(err),
            fix="another program probably has this port: pass --port, and set "
            "FALL_DETECTOR_URL on the server to match",
        )
        sys.exit(1)
    log(
        "fall detector ON",
        listening=f"http://{args.host}:{args.port}",
        model=loaded.name,
        threshold=loaded.threshold,
        chosen_for=loaded.rationale,
        axis_map=args.axis_map,
        warmed_up_s=round(warmed_s, 2),
        assumed_placement="waist",
        caveat="validated on SisFall recordings, not on this device",
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
