"""
The fall model as a service, for the ESP32's `motion` stream.

The detector itself is tested in test_fall_detector.py, against the model's
own `predict.py`. What is new here is what sits around it: frames as bytes on
the wire, one detector per stream, starting again at a hole in `seq`, and the
refusals. So these run the real preprocessing with the stand-in model from
that file, and need neither the artifact nor the dataset.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import threading
import urllib.error
import urllib.request

import pytest

np = pytest.importorskip("numpy", reason="the `fall` extra is not installed")
pytest.importorskip("scipy", reason="the `fall` extra is not installed")
pytest.importorskip("pandas", reason="the `fall` extra is not installed")

from pi_client.fall.detector import FallDetector  # noqa: E402
from pi_client.fall.serve import Refused, Streams, make_handler, warm_up  # noqa: E402
from pi_client.sensors.imu import parse_axis_map  # noqa: E402

pytestmark = pytest.mark.filterwarnings("ignore:Precision loss occurred:RuntimeWarning")

PROJECT = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "SisFall_model"
)


@pytest.fixture(scope="module")
def P():  # noqa: N802 - the name the model's own code uses
    src = os.path.join(PROJECT, "src")
    if not os.path.isfile(os.path.join(src, "preprocess.py")):
        pytest.skip("SisFall_model/src is not here")
    if src not in sys.path:
        sys.path.insert(0, src)
    import preprocess

    return preprocess


class _ImpactModel:
    """Fires on any window whose acceleration peaks above 2.5 g, as in test_fall_detector.py."""

    def __init__(self, P) -> None:  # noqa: N803
        self._i = P.FEATURE_NAMES.index("smv_max")

    def predict_proba(self, feats):
        hit = (feats[:, self._i] > 2.5).astype(float)
        return np.column_stack([1 - hit, hit])


def _frames(x) -> str:
    """Samples in g and deg/s, as the MPU's FIFO would hold them, as base64."""
    counts = np.column_stack([np.round(x[:, :3] * 2048.0), np.round(x[:, 3:] * 16.4)])
    return base64.b64encode(counts.astype(">i2").tobytes()).decode()


def _resting(seconds: float, axis: int = 1, g: float = -1.0):
    x = np.zeros((int(seconds * 200), 6))
    x[:, axis] = g
    return x


class _Service:
    def __init__(self, P, axis_map: str = "x,y,z") -> None:  # noqa: N803
        self.logged: list[tuple[str, dict]] = []
        self.t = 0.0
        self.streams = Streams(
            lambda: FallDetector(P, _ImpactModel(P), threshold=0.5),
            axis_map=parse_axis_map(axis_map),
            axis_map_spec=axis_map,
            model_name="stand_in",
            threshold=0.5,
            log=lambda msg, **extra: self.logged.append((msg, extra)),
            clock=lambda: self.t,
        )

    def send(self, stream: str, x, *, seq: int = 0, batch: int = 50) -> list[dict]:
        """`x` in quarter-second batches, the way the ESP32 sends it. Every answer, in order."""
        answers = []
        for i in range(0, len(x), batch):
            answers.append(
                self.streams.score({"stream": stream, "seq": seq + i, "hz": 200, "frames": _frames(x[i : i + batch])})
            )
        return answers

    def said(self, msg: str) -> list[dict]:
        return [extra for m, extra in self.logged if m == msg]


def test_one_impact_on_the_wire_is_one_fall_at_the_time_it_happened(P) -> None:  # noqa: N803
    service = _Service(P)
    x = _resting(12)
    x[1200:1210, 1] = -4.0  # a 50 ms, 4 g jolt at t = 6 s
    answers = service.send("conn-a", x)

    falls = [(i, e) for i, a in enumerate(answers) for e in a["events"]]
    assert len(falls) == 1
    i, event = falls[0]
    # The answer came with batch i, whose newest frame is at (i + 1) / 4 s.
    # Counting back by ago_s lands on the window the impact was in.
    assert 5.0 <= (i + 1) * 0.25 - event["ago_s"] <= 7.0
    assert answers[0]["reset"] is True, "a stream it has not seen is a start"
    assert all(a["reset"] is False for a in answers[1:])
    assert set(answers[i]) == {
        "model",
        "threshold",
        "reset",
        "events",
        "windows",
        "trace",
        "trace_hz",
        "trace_end_ago_s",
    }
    assert set(event) == {"ago_s", "window", "why"}, "the probability stays in this process's log"
    # The window the fall was reported on, around the time it is reported at.
    span = event["window"]
    assert span["start_ago_s"] - span["end_ago_s"] == pytest.approx(2.0)
    assert span["start_ago_s"] > event["ago_s"] > span["end_ago_s"]
    assert event["why"] is None, "this stand-in detector was given no explainer"
    assert all(set(w) == {"start_ago_s", "end_ago_s", "fire"} for a in answers for w in a["windows"])
    assert service.said("FALL detected")[0]["first_proba"] == 1.0


def test_the_server_gets_every_window_and_the_motion_at_the_time_it_happened(P) -> None:  # noqa: N803
    # Each answer carries the windows scored in its batch, as seconds before
    # its newest frame. Counted back from each batch, they land on the 0.48 s
    # grid, and the ones that fired straddle the jolt.
    service = _Service(P)
    x = _resting(12)
    x[1200:1210, 1] = -4.0  # t = 6 s
    answers = service.send("conn-a", x)

    windows = []
    for i, a in enumerate(answers):
        newest = (i + 1) * 0.25
        windows += [(newest - w["start_ago_s"], newest - w["end_ago_s"], w["fire"]) for w in a["windows"]]
    starts = [w[0] for w in windows]
    assert starts == pytest.approx([k * 0.48 for k in range(len(windows))], abs=1e-3)
    assert all(end - start == pytest.approx(2.0, abs=1e-3) for start, end, _ in windows)
    fired = [w for w in windows if w[2]]
    assert fired and all(start <= 6.05 and end >= 6.0 for start, end, _ in fired)

    # The trace: the model's own |a| at 50 Hz, carried by the windows, so it
    # ends where each batch's last window ends, and every value has a time.
    assert all(a["trace_hz"] == 50 for a in answers)
    points = []
    for i, a in enumerate(answers):
        if not a["windows"]:
            assert a["trace"] == []
            continue
        assert a["trace_end_ago_s"] == a["windows"][-1]["end_ago_s"]
        last = (i + 1) * 0.25 - a["trace_end_ago_s"]
        n = len(a["trace"])
        points += [(last - (n - 1 - k) / 50, v) for k, v in enumerate(a["trace"])]
    times = [t for t, _ in points]
    assert times == pytest.approx([(k + 1) / 50 for k in range(len(points))], abs=1e-3), "one line, no repeats"
    # The jolt is in it, at the time it happened, as the decimation drew it:
    # 4.37 g from a 4 g step, the filter ringing on its edges, which is the
    # signal the model read and so the one to draw.
    [(t_peak, peak)] = [max(points, key=lambda p: p[1])]
    assert peak > 2.5
    assert t_peak == pytest.approx(6.0, abs=0.1)


def test_a_hole_starts_the_trace_again_too(P) -> None:  # noqa: N803
    service = _Service(P)
    answers = service.send("conn-a", _resting(4))
    before = [w for a in answers for w in a["windows"]]
    assert sum(len(a["trace"]) for a in answers) == 100 + 24 * (len(before) - 1)
    after = service.send("conn-a", _resting(4), seq=10_000)
    assert after[0]["reset"] is True
    # The first window after a restart carries all of itself: nothing joins it to before the hole.
    windows = [w for a in after for w in a["windows"]]
    assert sum(len(a["trace"]) for a in after) == 100 + 24 * (len(windows) - 1)


def test_a_hole_in_seq_starts_the_detector_again(P) -> None:  # noqa: N803
    service = _Service(P)
    service.send("conn-a", _resting(2))  # seq 0..399
    [after_hole] = service.send("conn-a", _resting(0.25), seq=1000)
    assert after_hole["reset"] is True
    assert service.said("stream has a hole; the detector starts again") == [
        {"stream": "conn-a", "expected_seq": 400, "got_seq": 1000}
    ]
    # And the stream follows on from the hole, not from before it.
    [next_batch] = service.send("conn-a", _resting(0.25), seq=1050)
    assert next_batch["reset"] is False


def test_streams_are_kept_apart(P) -> None:  # noqa: N803
    service = _Service(P)
    service.send("conn-a", _resting(1))
    # Another connection at seq 0 is a new stream, not a hole in the first.
    [b] = service.send("conn-b", _resting(0.25))
    [a] = service.send("conn-a", _resting(0.25), seq=200)
    assert b["reset"] is True and a["reset"] is False
    assert service.streams.count() == 2


def test_a_quiet_stream_is_forgotten(P) -> None:  # noqa: N803
    service = _Service(P)
    service.send("conn-a", _resting(0.25))
    service.t += 61
    service.send("conn-b", _resting(0.25))
    assert service.streams.count() == 1
    assert service.said("stream ended (quiet)") == [{"stream": "conn-a"}]


def test_gravity_is_checked_after_the_axis_map(P) -> None:  # noqa: N803
    # A board mounted with its z axis pointing down the body: the chip reads
    # -1 g on z, and the map turns that into SisFall's -y.
    right = _Service(P, axis_map="x,z,y")
    right.send("c", _resting(1.25, axis=2))
    assert [(g["axis"], g["ok"]) for g in right.said("resting gravity")] == [("-y", True)]

    wrong = _Service(P)
    wrong.send("c", _resting(1.25, axis=2))
    [line] = wrong.said("resting gravity")
    assert line["axis"] == "-z" and line["ok"] is False and "--axis-map" in line["hint"]


def test_gravity_far_from_one_g_says_the_frames_are_wrong(P) -> None:  # noqa: N803
    # A stream one byte out of alignment: right axis by chance, twelve times
    # the size. No axis map fixes that, and the line must not suggest one.
    service = _Service(P)
    service.send("c", _resting(1.25, g=-12.0))
    [line] = service.said("resting gravity")
    assert line["ok"] is False and line["g"] == 12.0
    assert "misaligned" in line["hint"] and "--axis-map" not in line["hint"]


@pytest.mark.parametrize(
    ("body", "status"),
    [
        ([], 400),
        ({"seq": 0, "hz": 200, "frames": "AAAAAAAAAAAAAAAA"}, 400),
        ({"stream": "c", "seq": -1, "hz": 200, "frames": "AAAAAAAAAAAAAAAA"}, 400),
        ({"stream": "c", "seq": True, "hz": 200, "frames": "AAAAAAAAAAAAAAAA"}, 400),
        ({"stream": "c", "seq": 0, "hz": 100, "frames": "AAAAAAAAAAAAAAAA"}, 422),
        ({"stream": "c", "seq": 0, "hz": 200, "frames": "not base64!"}, 400),
        ({"stream": "c", "seq": 0, "hz": 200, "frames": "AAAAAAAA"}, 400),  # six bytes
        ({"stream": "c", "seq": 0, "hz": 200, "frames": ""}, 400),
    ],
)
def test_what_cannot_be_scored_is_refused_and_says_why(P, body, status: int) -> None:  # noqa: N803
    service = _Service(P)
    with pytest.raises(Refused) as refused:
        service.streams.score(body)
    assert refused.value.status == status
    assert refused.value.detail
    assert service.streams.count() == 0, "a refused batch opens no stream"


def test_warming_up_runs_the_model_on_a_detector_nobody_streams_to(P) -> None:  # noqa: N803
    # The model's first prediction once took longer than the server waits for
    # a batch. Warming up must reach the model, or it warms nothing.
    calls = []

    class Counting(_ImpactModel):
        def predict_proba(self, feats):
            calls.append(len(feats))
            return super().predict_proba(feats)

    made = []

    def new_detector():
        made.append(FallDetector(P, Counting(P), threshold=0.5))
        return made[-1]

    assert warm_up(new_detector) >= 0
    assert calls, "no window was scored"
    assert len(made) == 1, "a throwaway detector, not one a stream will use"


def test_over_http(P) -> None:  # noqa: N803
    from http.server import ThreadingHTTPServer

    service = _Service(P)
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(service.streams, {"model": "stand_in"}))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"

    def post(body: dict) -> tuple[int, dict]:
        req = urllib.request.Request(
            f"{base}/v1/motion", data=json.dumps(body).encode(), headers={"content-type": "application/json"}
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read())

    try:
        status, answer = post({"stream": "c", "seq": 0, "hz": 200, "frames": _frames(_resting(0.25))})
        assert status == 200
        assert answer == {
            "model": "stand_in",
            "threshold": 0.5,
            "reset": True,
            "events": [],
            "windows": [],  # a quarter second is not yet a window
            "trace": [],  # and the trace is the windows'
            "trace_hz": 50.0,
            "trace_end_ago_s": 0.0,
        }

        status, answer = post({"stream": "c", "seq": 50, "hz": 50, "frames": _frames(_resting(0.25))})
        assert status == 422 and "200" in answer["detail"]

        with urllib.request.urlopen(f"{base}/health", timeout=5) as res:
            # The threshold in force, which a recalibration can change.
            assert json.loads(res.read()) == {"ok": True, "model": "stand_in", "threshold": 0.5, "streams": 1}

        # `null` is JSON, and is answered, not left hanging.
        req = urllib.request.Request(f"{base}/v1/motion", data=b"null", headers={"content-type": "application/json"})
        with pytest.raises(urllib.error.HTTPError) as refused:
            urllib.request.urlopen(req, timeout=5)
        assert refused.value.code == 400

        with pytest.raises(urllib.error.HTTPError) as off:
            urllib.request.urlopen(f"{base}/v1/calibration", timeout=5)
        assert off.value.code == 404 and "--calibrate" in json.loads(off.value.read())["detail"]
    finally:
        server.shutdown()
        server.server_close()
