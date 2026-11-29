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
the window it was reported on and why that window fired (reasons.py: which
parts of it the model leaned on, as decisions, and its measurements beside
SisFall's usual ones), and every window scored in this batch (its span and
whether it fired) with the total acceleration those windows added, at 50 Hz,
from which the server keeps the seconds around a fall for the phone. All
times are seconds before the newest frame. The probability and the gravity
check are logged here, for whoever is setting the device up, and go no
further, the same rule that keeps the Pi's probability in `raw_payload`
(docs/adr/0014).

THE TRACE IS WHAT THE MODEL READ, so it ends where the scoring does, about
half a second behind the newest frame, and a batch that completed no window
sends none. Drawn from the raw frames instead it ran up to now, and drew an
impact three times taller than the model was given (detector.py says how
that was measured).

WITH --calibrate DIR IT ALSO KEEPS the seconds around each moment it flags,
and nothing else, and after fifteen minutes of watching may offer to raise the
threshold, which changes only when somebody accepts it on
the phone (calibration.py says when, by how much, and why only up).
`GET /v1/calibration` is where things stand; `POST /v1/calibration` is the
answer. The threshold every answer carries is the one in force.

ON A PUBLIC ADDRESS IT NEEDS A SECRET. This service has no login of its own, and
beside the scoring it exposes `POST /v1/calibration`, which accepts a higher
threshold: reachable by strangers, that is a way to make the detector quietly
less sensitive, and `/v1/motion` is a way to make it raise falls nobody had.
So with FALL_DETECTOR_TOKEN set, every request but a bare `/health` must carry
`Authorization: Bearer <token>` (the server sends it, from the same variable),
and a service told to listen on anything but loopback REFUSES TO START without
one. Localhost with no token is how it has always run, and is unchanged.
─────────────────────────────────────────────────────────────────────────────
"""

from __future__ import annotations

import argparse
import base64
import binascii
import hmac
import ipaddress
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
    from pi_client.fall.calibration import Calibration
    from pi_client.fall.detector import FallDetector, LoadedModel
    from pi_client.fall.reasons import Explanation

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
#: What a stream's first second averages to, in g, if its frames decode. Wide:
#: SisFall's own resting |a| spans 0.91 to 1.09, and a second of walking or
#: sitting down averages close to 1. A misaligned stream sat near 12.
RESTING_G = (0.7, 1.4)

_REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
DEFAULT_MODEL = os.path.join(_REPO, "SisFall_model", "models", "fall_detector_v1.joblib")

Log = Callable[..., None]


def _as_json(why: Explanation) -> dict[str, Any]:
    # Here rather than at the top: reasons.py imports numpy, which is the
    # `fall` extra, and main() reads its arguments before importing that.
    from pi_client.fall.reasons import as_json

    return as_json(why)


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
        calibration: Calibration | None = None,
    ) -> None:
        self._new = new_detector
        self._axis_map = axis_map
        self._axis_map_spec = axis_map_spec
        self._model_name = model_name
        self._threshold = threshold
        self._log = log
        self._clock = clock
        self._fs_in = fs_in
        self._calibration = calibration
        self._recording_failed = False
        self._streams: dict[str, _Stream] = {}
        self._lock = threading.Lock()

    def count(self) -> int:
        with self._lock:
            return len(self._streams)

    @property
    def threshold(self) -> float:
        with self._lock:
            return self._threshold

    def set_threshold(self, threshold: float) -> None:
        """An accepted recalibration, for every stream now and every one after."""
        with self._lock:
            was = self._threshold
            self._threshold = float(threshold)
            for st in self._streams.values():
                st.detector.set_threshold(self._threshold)
        self._log("threshold recalibrated", was=was, now=self._threshold, model=self._model_name)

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
            self._record(batch.stream, samples, restarted)

            events = []
            found = st.detector.push(samples)
            seen = st.detector.seen_s
            for event in found:
                self._flag(batch.stream, event.t_start_s, event.t_end_s)
                ago_s = seen - event.t_center_s
                why = None if event.why is None else _as_json(event.why)
                self._log(
                    "FALL detected",
                    stream=batch.stream[:8],
                    first_proba=round(event.first_proba, 4),
                    threshold=event.threshold,
                    seconds_ago=round(ago_s, 2),
                    model=self._model_name,
                    leaned_on=None
                    if why is None
                    else {r["part"]: r["effect"] for r in why["reasons"] if r["effect"] != "barely"},
                )
                events.append(
                    {
                        "ago_s": round(ago_s, 3),
                        "window": {
                            "start_ago_s": round(seen - event.t_start_s, 3),
                            "end_ago_s": round(seen - event.t_end_s, 3),
                        },
                        "why": why,
                    }
                )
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

    def _record(self, stream: str, samples: list[tuple[float, ...]], restarted: bool) -> None:
        if self._calibration is None:
            return
        try:
            self._calibration.record(stream, samples, restarted)
        except Exception as err:  # noqa: BLE001 - a recording is never worth a fall
            if not self._recording_failed:
                self._log("calibration recording failed; scoring goes on", err=f"{type(err).__name__}: {err}")
            self._recording_failed = True

    def _flag(self, stream: str, t_start_s: float, t_end_s: float) -> None:
        if self._calibration is None:
            return
        try:
            self._calibration.flagged(stream, t_start_s, t_end_s)
        except Exception as err:  # noqa: BLE001 - as above
            if not self._recording_failed:
                self._log("calibration recording failed; scoring goes on", err=f"{type(err).__name__}: {err}")
            self._recording_failed = True

    def _end(self, stream: str) -> None:
        if self._calibration is None:
            return
        try:
            self._calibration.end(stream)
        except Exception:  # noqa: BLE001 - as above
            pass

    def _open(self, batch: _Batch, now: float) -> _Stream:
        if len(self._streams) >= MAX_STREAMS:
            oldest = min(self._streams, key=lambda k: self._streams[k].last_at)
            del self._streams[oldest]
            self._end(oldest)
            self._log("too many streams; forgot the quietest", stream=oldest[:8])
        detector = self._new()
        if abs(detector.threshold - self._threshold) > 1e-9:
            detector.set_threshold(self._threshold)
        st = _Stream(detector=detector, expected=batch.seq, last_at=now)
        self._streams[batch.stream] = st
        self._log("stream started", stream=batch.stream[:8], seq=batch.seq)
        return st

    def _forget(self, now: float) -> None:
        for key in [k for k, s in self._streams.items() if now - s.last_at > IDLE_S]:
            del self._streams[key]
            self._end(key)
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
        # The mean magnitude says whether the frames are frames at all. A
        # stream one byte out of alignment decodes every word from a low byte
        # and the next high byte: on 2026-11-28 a still ESP32 board read
        # |a| 11.9 g median that way, and this line said only "-z", which
        # read as a wrong axis map. Moving at the start cannot explain a mean
        # that far off: a second of anything a person does averages near 1 g.
        magnitude = sum((s[0] ** 2 + s[1] ** 2 + s[2] ** 2) ** 0.5 for s in st.resting) / len(st.resting)
        plausible = RESTING_G[0] <= magnitude <= RESTING_G[1]
        if not plausible:
            hint: str | None = (
                "not about 1 g: the frames are misaligned or the scale is wrong, "
                "so no axis map will fix it; restart the board"
            )
        elif axis != "-y":
            hint = "set --axis-map, or ignore if not standing at the start"
        else:
            hint = None
        self._log(
            "resting gravity",
            stream=stream[:8],
            axis=axis,
            expected="-y",
            ok=plausible and axis == "-y",
            g=round(magnitude, 2),
            axis_map=self._axis_map_spec,
            hint=hint,
        )
        st.resting.clear()
        st.gravity_logged = True


#: What `_body` returns once it has answered the request itself.
_REFUSED = object()

#: Said for `/v1/calibration` on a service started without it.
CALIBRATION_OFF = "calibration is off: start the service with --calibrate DIR (FALL_CALIBRATION_DIR)"


#: The shared secret, in the environment and never on the command line, where
#: any process on the machine could read it. The server reads the same name.
TOKEN_ENV = "FALL_DETECTOR_TOKEN"
#: 24 characters: `openssl rand -hex 24` is 48. Shorter is a password somebody chose.
MIN_TOKEN_CHARS = 24
#: A refused request is logged at most this often, with how many there were.
DENIED_LOG_EVERY_S = 60.0


def token_from_env() -> str | None:
    return os.environ.get(TOKEN_ENV, "").strip() or None


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False  # a name other than localhost, or "": somebody else can reach it


def exposure_problem(host: str, token: str | None) -> str | None:
    """Why this service must not start as configured, or None. Said at boot, not on the first stranger."""
    if token is not None and len(token) < MIN_TOKEN_CHARS:
        return f"{TOKEN_ENV} must be at least {MIN_TOKEN_CHARS} characters (openssl rand -hex 24)"
    if token is None and not _is_loopback(host):
        return (
            f"listening on {host!r} without {TOKEN_ENV}: anybody who can reach it could feed it "
            "motion and raise its threshold. Set the same secret here and on the server"
        )
    return None


def make_handler(
    streams: Streams,
    info: dict[str, Any],
    calibration: Calibration | None = None,
    token: str | None = None,
) -> type[BaseHTTPRequestHandler]:
    wanted = None if token is None else token.encode()
    denied = {"since": 0.0, "count": 0}

    class Handler(BaseHTTPRequestHandler):
        server_version = "shravaan-fall/1"

        def _authorized(self) -> bool:
            if wanted is None:
                return True
            scheme, _, given = (self.headers.get("authorization") or "").partition(" ")
            # compare_digest: the time taken must not say how much of a guess was right.
            return scheme.lower() == "bearer" and hmac.compare_digest(given.strip().encode(), wanted)

        def _deny(self) -> None:
            now = time.monotonic()
            denied["count"] += 1
            if now - denied["since"] >= DENIED_LOG_EVERY_S:
                # What was asked for, never what was sent as the token.
                log("request refused: no valid token", path=self.path, refused_since_last_line=denied["count"])
                denied["since"], denied["count"] = now, 0
            # Read, never parsed: a reply sent over a body still on its way
            # resets the connection, and a wrong secret on the server would
            # then show up there as a network error and not as a 401.
            try:
                length = int(self.headers.get("content-length") or "0")
            except ValueError:
                length = 0
            if 0 < length <= MAX_BODY_BYTES:
                self.rfile.read(length)
            self._reply(401, {"detail": "unauthorized"})

        def do_GET(self) -> None:  # noqa: N802 - the name http.server calls
            if self.path == "/health":
                # Render's health check cannot send a token, so it gets "up" and
                # nothing else: not the model, the threshold or how many streams.
                if not self._authorized():
                    self._reply(200, {"ok": True})
                    return
                self._reply(
                    200, {"ok": True, **info, "threshold": streams.threshold, "streams": streams.count()}
                )
            elif not self._authorized():
                self._deny()
            elif self.path == "/v1/calibration":
                if calibration is None:
                    self._reply(404, {"detail": CALIBRATION_OFF})
                else:
                    self._reply(200, calibration.report())
            else:
                self._reply(404, {"detail": "not found"})

        def do_POST(self) -> None:  # noqa: N802 - the name http.server calls
            # Before the body is parsed: a stranger does not get to make this
            # process decode and score sixteen kilobytes of JSON.
            if not self._authorized():
                self._deny()
                return
            if self.path == "/v1/calibration":
                self._decide()
                return
            if self.path != "/v1/motion":
                self._reply(404, {"detail": "not found"})
                return
            body = self._body()
            if body is _REFUSED:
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

        def _decide(self) -> None:
            """`{"decision": "accept" | "decline", "threshold": <the one shown>}`."""
            if calibration is None:
                self._reply(404, {"detail": CALIBRATION_OFF})
                return
            body = self._body()
            if body is _REFUSED:
                return
            from pi_client.fall.calibration import CalibrationConflict

            decision = body.get("decision") if isinstance(body, dict) else None
            threshold = body.get("threshold") if isinstance(body, dict) else None
            if decision not in ("accept", "decline") or not isinstance(threshold, (int, float)) or isinstance(threshold, bool):
                self._reply(400, {"detail": 'the body must be {"decision": "accept" | "decline", "threshold": number}'})
                return
            try:
                self._reply(200, calibration.decide(decision, float(threshold)))
            except CalibrationConflict as c:
                self._reply(409, {"detail": str(c)})

        def _body(self) -> Any:
            """The request's JSON, or `_REFUSED` once a refusal has been sent. `null` is JSON."""
            try:
                length = int(self.headers.get("content-length") or "0")
            except ValueError:
                length = -1
            if not 0 < length <= MAX_BODY_BYTES:
                self._reply(413 if length > MAX_BODY_BYTES else 400, {"detail": "bad content-length"})
                return _REFUSED
            try:
                return json.loads(self.rfile.read(length))
            except (ValueError, UnicodeDecodeError):
                self._reply(400, {"detail": "the body is not JSON"})
                return _REFUSED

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
    parser.add_argument(
        "--calibrate",
        metavar="DIR",
        default=os.environ.get("FALL_CALIBRATION_DIR") or None,
        help="keep the seconds around each flagged moment here, and offer to raise the threshold "
        "from them (calibration.py); FALL_CALIBRATION_DIR. Only with the wearer's agreement",
    )
    parser.add_argument(
        "--calibrate-after",
        metavar="MINUTES",
        type=float,
        default=15.0,
        help="minutes of watching before each check (default 15)",
    )
    args = parser.parse_args(argv)
    if not args.calibrate_after > 0:
        parser.error("--calibrate-after must be more than 0 minutes")
    return args


def open_calibration(args: argparse.Namespace, loaded: LoadedModel) -> Calibration | None:
    """
    The recorder and its checks, or None, said, when it cannot run. Never a
    reason not to detect falls: the detector starts either way.
    """
    if not args.calibrate:
        return None
    from pi_client.fall.calibration import SWEEP_FILE, Calibration, load_sweep, scorer_for

    if loaded.target_fa_per_hour is None:
        log("calibration OFF", why="the artifact does not say what false-alarm rate its threshold was chosen for")
        return None
    sweep_path = os.path.join(os.path.dirname(os.path.abspath(args.model)), SWEEP_FILE)
    try:
        calibration = Calibration(
            args.calibrate,
            model_name=loaded.name,
            trained_threshold=loaded.threshold,
            target_fa_per_hour=loaded.target_fa_per_hour,
            sweep=load_sweep(sweep_path),
            score_file=scorer_for(loaded),
            merge_events=loaded.preprocess.merge_events,
            needed_s=args.calibrate_after * 60.0,
            # The live detector's window grid, so a clip scored again offline
            # is scored on the windows it was scored on live.
            grid_frames=int(loaded.preprocess.STRIDE_EVAL) * int(loaded.preprocess.DECIM),
            log=log,
        )
    except (OSError, ValueError, KeyError) as err:
        log("calibration OFF", why=f"{type(err).__name__}: {err}", sweep=sweep_path)
        return None
    log(
        "calibration recording ON",
        dir=calibration.directory,
        checks_every_min=args.calibrate_after,
        threshold=calibration.threshold,
        trained_threshold=loaded.threshold,
        keeps="only the seconds around each moment the model flags, as CSV on this disk; between them, how long it watched",
        changes="only up, only to a threshold the model was measured at, only when accepted on the phone",
    )
    return calibration


def main(argv: list[str] | None = None) -> None:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    axis_map = parse_axis_map(args.axis_map)
    token = token_from_env()
    problem = exposure_problem(args.host, token)
    if problem is not None:
        # Before the model loads: a refusal that takes ten seconds to arrive
        # gets read as the model being slow.
        log("fall detector OFF: not safe to start", why=problem)
        sys.exit(1)
    # Imported here: numpy, scipy and scikit-learn are the `fall` extra, and an
    # error about a missing one should come after the arguments were read.
    from pi_client.fall.detector import load

    loaded = load(args.model)
    warmed_s = warm_up(loaded.new_detector)
    calibration = open_calibration(args, loaded)
    streams = Streams(
        loaded.new_detector,
        axis_map=axis_map,
        axis_map_spec=args.axis_map,
        model_name=loaded.name,
        # A threshold accepted before a restart comes back with it.
        threshold=calibration.threshold if calibration is not None else loaded.threshold,
        calibration=calibration,
    )
    if calibration is not None:
        calibration.attach(streams.set_threshold)
        calibration.resume()
    info = {"model": loaded.name, "trained_threshold": loaded.threshold, "hz": FIFO_RATE_HZ}
    try:
        server = ThreadingHTTPServer(
            (args.host, args.port), make_handler(streams, info, calibration, token)
        )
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
        threshold=streams.threshold,
        trained_threshold=loaded.threshold,
        chosen_for=loaded.rationale,
        axis_map=args.axis_map,
        warmed_up_s=round(warmed_s, 2),
        reasons="on" if loaded.explainer is not None else f"off: {loaded.reference_problem}",
        assumed_placement="waist",
        requires_token=token is not None,
        caveat="validated on SisFall recordings, not on this device",
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        if calibration is not None:
            calibration.close()


if __name__ == "__main__":
    main()
