"""
Recalibrating the fall threshold from the seconds around each flagged moment.

The watcher, the clips, the check after `needed_s` of watching, and the
answer, with the model's own `merge_events` and a stand-in scorer whose
probability is a window's peak acceleration over 5 g, so a clip can be written
to score what a test needs. The rig flags a moment the way the live detector
would, half a second after its window ends; the last test runs the live
detector itself.
"""

from __future__ import annotations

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

from pi_client.fall.calibration import (  # noqa: E402
    COLUMNS,
    STATE_FILE,
    Calibration,
    CalibrationConflict,
    SweepRow,
    load_sweep,
)
from pi_client.fall.detector import FallDetector  # noqa: E402
from pi_client.fall.serve import Streams, make_handler  # noqa: E402
from pi_client.sensors.imu import parse_axis_map  # noqa: E402

pytestmark = pytest.mark.filterwarnings("ignore:Precision loss occurred:RuntimeWarning")

PROJECT = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "SisFall_model"
)

#: Rows of a sweep, as train.py writes them: thresholds and SisFall's sensitivity at each.
SWEEP = [
    SweepRow(0.96, 0.9889),
    SweepRow(0.97, 0.9883),
    SweepRow(0.98, 0.9878),
    SweepRow(0.985, 0.9867),
    SweepRow(0.99, 0.9855),
    SweepRow(0.999, 0.9755),
]
#: Scores 0.975 here: flagged at 0.96 and 0.97, not at 0.98. In the middle of a
#: gap on purpose, so the decimator's ripple cannot move it across a row.
JOLT_G = 4.875
#: Scores 1.0: flagged at every threshold the sweep holds.
SLAM_G = 6.0
T0 = 1_800_000_000.0


@pytest.fixture(scope="module")
def P():  # noqa: N802 - the name the model's own code uses
    src = os.path.join(PROJECT, "src")
    if not os.path.isfile(os.path.join(src, "preprocess.py")):
        pytest.skip("SisFall_model/src is not here")
    if src not in sys.path:
        sys.path.insert(0, src)
    import preprocess

    return preprocess


def _score_by_peak(path: str):
    """Stand-in for predict.py: every 0.48 s, a 2 s window scored as its peak |a| / 5 g."""
    x = np.loadtxt(path, delimiter=",", skiprows=1, ndmin=2)
    a = np.sqrt((x[:, :3] ** 2).sum(axis=1))[::4]
    starts = np.arange(0, max(0, len(a) - 100 + 1), 24)
    return (starts + 50) / 50.0, np.array([min(1.0, a[s : s + 100].max() / 5.0) for s in starts])


def _moving(seconds: float, *, jolt_at: float | None = None, g: float = JOLT_G):
    """Standing, with one 50 ms jolt of `g` at `jolt_at` seconds."""
    x = np.zeros((int(seconds * 200), 6))
    x[:, 1] = -1.0
    if jolt_at is not None:
        i = int(jolt_at * 200)
        x[i : i + 10, 1] = -g
    return x


class _Rig:
    def __init__(self, directory, P, *, needed_s: float = 20.0, target: float = 1.0, model: str = "stand_in"):  # noqa: N803
        self.t = T0
        self.logged: list[tuple[str, dict]] = []
        self.applied: list[float] = []
        self.cal = Calibration(
            str(directory),
            model_name=model,
            trained_threshold=0.96,
            target_fa_per_hour=target,
            sweep=SWEEP,
            score_file=_score_by_peak,
            merge_events=P.merge_events,
            needed_s=needed_s,
            log=lambda msg, **extra: self.logged.append((msg, extra)),
            wall=lambda: self.t,
            background=lambda job: job(),
        )
        self.cal.attach(self.applied.append)

    def feed(self, x, stream: str = "conn-a1b2c3d4", *, flag_at: float | None = None) -> None:
        """
        Quarter-second batches of a stream that starts with `x`, the clock
        moving with them. `flag_at`: a moment the live detector flags, reported
        on the window centred there, half a second after that window ends.
        """
        for i in range(0, len(x), 50):
            self.t += 0.25
            self.cal.record(stream, x[i : i + 50], restarted=i == 0)
            if flag_at is not None and (i + 50) / 200 >= flag_at + 1.5:
                self.cal.flagged(stream, flag_at - 1.0, flag_at + 1.0)
                flag_at = None

    def said(self, msg: str) -> list[dict]:
        return [extra for m, extra in self.logged if m == msg]


def _csvs(directory, round_no: int = 1) -> list[str]:
    folder = os.path.join(str(directory), f"round-{round_no:04d}")
    return sorted(os.path.join(folder, f) for f in os.listdir(folder) if f.endswith(".csv"))


def test_keeps_nothing_but_the_seconds_around_a_flagged_moment(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P, needed_s=60.0)
    rig.feed(_moving(20))
    assert not (tmp_path / "round-0001").exists(), "twenty seconds watched, nothing flagged, nothing kept"
    assert rig.cal.report()["watched_s"] == 20.0

    rig.feed(_moving(20, jolt_at=10), flag_at=10)
    [clip] = _csvs(tmp_path)
    with open(clip, encoding="utf-8") as fh:
        assert fh.readline().strip() == ",".join(COLUMNS)
    rows = np.loadtxt(clip, delimiter=",", skiprows=1)
    # From BEFORE_S before the flagged window, moved back onto the live grid
    # (96 frames), to AFTER_S after it: frames 1152 to 3200.
    assert rows.shape == (3200 - 1152, 6)
    assert rows[0].tolist() == [0.0, -1.0, 0.0, 0.0, 0.0, 0.0], "in g and deg/s, SisFall's axes"
    assert np.abs(rows[:, 1]).max() == JOLT_G, "the moment itself is in it"
    # Named for the time of its first frame, and nothing about whose it was.
    started = T0 + 20 + 1152 / 200
    assert os.path.basename(clip) == f"{int(round(started * 1000))}-conna1b2.csv"
    assert rig.cal.report()["watched_s"] == 40.0

    import predict  # the model's own, beside preprocess

    x, kind = predict.read_signal(clip, 200.0)
    assert kind == "generic-csv" and x.shape == (512, 6), "predict.py --fs 200 reads it as it is"


def test_a_quiet_quarter_hour_changes_nothing_and_asks_nobody(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    rig.feed(_moving(21))

    report = rig.cal.report()
    assert report["state"] == "watching", "nothing to ask"
    assert report["proposal"] is None
    assert report["last"]["outcome"] == "kept"
    assert report["last"]["flagged_count"] == 0
    assert report["last"]["watched_s"] == 20.0
    assert report["threshold"] == 0.96
    assert rig.applied == []
    assert report["watched_s"] < 2, "what came after the check is the next round's"


def test_a_flagged_moment_is_asked_about_before_anything_changes(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    rig.feed(_moving(20, jolt_at=10), flag_at=10)

    report = rig.cal.report()
    assert report["state"] == "ready"
    assert rig.applied == [] and report["threshold"] == 0.96, "asked, not done"
    proposal = report["proposal"]
    # The lowest measured threshold above the jolt, and what SisFall says it costs.
    assert proposal["from"] == 0.96
    assert proposal["threshold"] == 0.98
    assert proposal["sensitivity"] == {"from": 0.9889, "to": 0.9878}
    # Twenty seconds at a false alarm an hour allows none.
    assert proposal["allowed"] == 0
    assert proposal["watched_s"] == 20.0
    assert proposal["flagged_count"] == 1
    # When the jolt was, on this machine's clock, give or take its window.
    assert abs(proposal["flagged"][0] - (T0 + 10) * 1000) <= 1500
    assert "proba" not in json.dumps(report), "how sure the model was stays in its log"

    rig.feed(_moving(30))
    assert rig.cal.report()["state"] == "ready", "one question at a time; watching goes on"


def test_a_round_waits_for_a_clip_still_collecting_its_after(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    # Flagged at 18.5 s; its clip runs to 23 s, past the 20 s the round needs.
    rig.feed(_moving(22, jolt_at=17), flag_at=17)
    assert rig.cal.report()["state"] == "watching", "not closed without its clip"
    rig.feed(_moving(2))  # a new stream: the clip ends with the old one
    report = rig.cal.report()
    assert report["state"] == "ready"
    assert report["proposal"]["flagged_count"] == 1


def test_accepting_applies_it_and_it_survives_a_restart_for_that_model_only(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    rig.feed(_moving(20, jolt_at=10), flag_at=10)

    report = rig.cal.decide("accept", 0.98)
    assert rig.applied == [0.98]
    assert report["threshold"] == 0.98
    assert report["state"] == "watching"
    assert report["last"]["outcome"] == "accepted"
    assert report["last"]["from"] == 0.96

    rig.cal.close()
    assert _Rig(tmp_path, P).cal.threshold == 0.98, "an accepted threshold comes back"
    other = _Rig(tmp_path, P, model="fall_detector_v2")
    assert other.cal.threshold == 0.96, "a threshold measured for one model means nothing to another"
    assert other.said("calibration: thresholds were recalibrated for another model; this one starts at its own")


def test_watching_survives_a_restart(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    rig.feed(_moving(12))
    rig.cal.close()
    again = _Rig(tmp_path, P)
    assert again.cal.report()["watched_s"] == 12.0
    again.feed(_moving(8))
    assert again.cal.report()["last"]["outcome"] == "kept", "12 s and 8 s are one round"


def test_declining_keeps_the_threshold_and_never_counts_that_round_again(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    rig.feed(_moving(20, jolt_at=10), flag_at=10)
    rig.cal.decide("decline", 0.98)
    assert rig.applied == []
    assert rig.cal.report()["last"]["outcome"] == "declined"

    # "Keep it" may have meant the jolt was a fall. A quiet round after it
    # must not quietly raise the threshold past it.
    rig.feed(_moving(21))
    report = rig.cal.report()
    assert report["last"]["outcome"] == "kept"
    assert report["threshold"] == 0.96
    assert _csvs(tmp_path, 1), "a declined round's clip stays on disk"


def test_an_answer_to_another_question_is_refused(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    with pytest.raises(CalibrationConflict):
        rig.cal.decide("accept", 0.98)
    rig.feed(_moving(20, jolt_at=10), flag_at=10)
    with pytest.raises(CalibrationConflict, match="0.98"):
        rig.cal.decide("accept", 0.999)
    with pytest.raises(ValueError):
        rig.cal.decide("maybe", 0.98)
    assert rig.applied == []


def test_movement_the_model_takes_for_a_fall_is_set_aside_not_silenced(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    rig.feed(_moving(20, jolt_at=10, g=SLAM_G), flag_at=10)

    report = rig.cal.report()
    assert report["state"] == "watching", "there is nothing to ask"
    assert report["last"]["outcome"] == "set_aside"
    assert report["last"]["highest"] == 0.999
    assert report["threshold"] == 0.96

    rig.feed(_moving(21))
    assert rig.cal.report()["last"]["outcome"] == "kept", "and it is not counted again"


def test_more_watching_allows_more(tmp_path, P) -> None:  # noqa: N803
    # 20 s at 180 false alarms an hour allows one: floor(180 * 20 / 3600).
    rig = _Rig(tmp_path, P, target=180.0)
    rig.feed(_moving(20, jolt_at=10), flag_at=10)
    assert rig.cal.report()["last"]["outcome"] == "kept"


def test_a_clip_that_cannot_be_written_stops_calibration_and_says_so(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P, needed_s=60.0)
    # A file where the round's folder would go.
    (tmp_path / "round-0001").write_text("")
    rig.feed(_moving(20, jolt_at=10), flag_at=10)
    report = rig.cal.report()
    assert report["state"] == "stopped"
    assert report["problem"]
    assert len(rig.said("calibration STOPPED; fall detection goes on")) == 1


def test_an_unreadable_state_is_set_aside_not_trusted(tmp_path, P) -> None:  # noqa: N803
    (tmp_path / STATE_FILE).write_text('{"version": 2, "thresholds": {"stand_in": "high"}}')
    rig = _Rig(tmp_path, P)
    assert rig.cal.threshold == 0.96
    assert rig.said("calibration state unreadable; set aside, starting again")
    assert any(name.startswith(f"{STATE_FILE}.unreadable-") for name in os.listdir(tmp_path))


def test_a_check_cut_short_by_a_restart_is_made_again(tmp_path, P) -> None:  # noqa: N803
    rig = _Rig(tmp_path, P)
    rig.cal._background = lambda job: None  # the process stops before the check runs  # noqa: SLF001
    rig.feed(_moving(20, jolt_at=10), flag_at=10)
    rig.cal.close()

    again = _Rig(tmp_path, P)
    again.cal.resume()
    assert again.cal.report()["proposal"]["threshold"] == 0.98


class _PeakModel:
    """The stand-in scorer's rule, as a model the live detector can run."""

    def __init__(self, P) -> None:  # noqa: N803
        self._i = P.FEATURE_NAMES.index("smv_max")

    def predict_proba(self, feats):
        p = np.minimum(1.0, feats[:, self._i] / 5.0)
        return np.column_stack([1 - p, p])


def test_accepted_on_the_wire_the_live_detector_stops_flagging_it(tmp_path, P) -> None:  # noqa: N803
    import base64
    from http.server import ThreadingHTTPServer

    def _frames(x) -> str:
        """As test_fall_service.py: samples as the MPU's FIFO holds them, in base64."""
        counts = np.column_stack([np.round(x[:, :3] * 2048.0), np.round(x[:, 3:] * 16.4)])
        return base64.b64encode(counts.astype(">i2").tobytes()).decode()

    rig = _Rig(tmp_path, P)
    streams = Streams(
        lambda: FallDetector(P, _PeakModel(P), threshold=0.96),
        axis_map=parse_axis_map("x,y,z"),
        axis_map_spec="x,y,z",
        model_name="stand_in",
        threshold=rig.cal.threshold,
        log=lambda *a, **k: None,
        clock=lambda: rig.t,
        calibration=rig.cal,
    )
    rig.cal.attach(streams.set_threshold)

    def send(x, seq: int = 0) -> list[dict]:
        answers = []
        for i in range(0, len(x), 50):
            rig.t += 0.25
            answers.append(streams.score({"stream": "conn-a", "seq": seq + i, "hz": 200, "frames": _frames(x[i : i + 50])}))
        return answers

    # A smooth half-second bump to about 4.86 g. Not a square jolt: the
    # decimator rings on a step, and read a 4.875 g one as 5.2 g (measured),
    # which no threshold in the sweep would stop flagging.
    x = _moving(20)
    x[2000:2101, 1] = -(1 + (JOLT_G - 1) * np.hanning(101))
    assert sum(len(a["events"]) for a in send(x)) == 1, "flagged at 0.96"

    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(streams, {"model": "stand_in"}, rig.cal))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"

    def call(method: str, body: dict | None = None) -> tuple[int, dict]:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"{base}/v1/calibration", data=data, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read())

    try:
        status, report = call("GET")
        assert status == 200 and report["state"] == "ready"
        offered = report["proposal"]["threshold"]
        assert offered == 0.98

        assert call("POST", {"decision": "accept"})[0] == 400
        assert call("POST", {"decision": "accept", "threshold": 0.999})[0] == 409
        status, report = call("POST", {"decision": "accept", "threshold": offered})
        assert status == 200 and report["threshold"] == 0.98
    finally:
        server.shutdown()
        server.server_close()

    # The same stream, the same jolt, without a restart: not flagged now.
    assert streams.threshold == 0.98
    answers = send(x, seq=len(x))
    assert sum(len(a["events"]) for a in answers) == 0
    assert answers[-1]["threshold"] == 0.98


def test_the_real_sweep_holds_the_trained_threshold() -> None:
    path = os.path.join(PROJECT, "models", "threshold_sweep.csv")
    if not os.path.isfile(path):
        pytest.skip("no sweep beside the model")
    rows = load_sweep(path)
    assert any(abs(r.threshold - 0.96) < 1e-6 for r in rows), "metrics.json's selected_threshold"
    assert rows == sorted(rows, key=lambda r: r.threshold)
    assert rows[-1].threshold < 1.0
