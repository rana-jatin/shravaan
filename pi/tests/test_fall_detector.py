"""
The fall detector on a stream, against the same model on a finished file.

─────────────────────────────────────────────────────────────────────────────
THE PARITY TESTS ARE THE POINT. The detector imports every piece of signal
processing from the model's own `preprocess.py`, so the only thing it adds is
streaming — and the way streaming goes wrong is a window computed from a
filter running off the end of its data, or a grid shifted by a sample, either
of which produces numbers the model never saw in training and still looks
like it works. So recorded SisFall trials are fed in the way the FIFO feeds
them (about 20 samples at a time) and every event is compared with what
`predict.analyse` finds in the whole file: same window, same probability.

They skip when the dataset or the artifact is absent (the dataset is 729 MB
and not in git). The pure tests below them do not.
─────────────────────────────────────────────────────────────────────────────
"""

from __future__ import annotations

import os
import sys

import pytest

from pi_client.sensors.imu import (
    apply_axis_map,
    decode_fifo,
    gravity_axis,
    parse_axis_map,
)

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PROJECT = os.path.join(REPO, "SisFall_model")
MODEL = os.path.join(PROJECT, "models", "fall_detector_v1.joblib")
DATASET = os.path.join(PROJECT, "SisFall_dataset")


# --------------------------------------------------------------------------
# The chip: pure functions, no hardware
# --------------------------------------------------------------------------


def _be16(value: int) -> list[int]:
    value &= 0xFFFF
    return [value >> 8, value & 0xFF]


def test_a_fifo_frame_decodes_in_sisfalls_units() -> None:
    # +-16 g is 2048 LSB/g; +-2000 deg/s is 16.4 LSB per deg/s.
    frame = [*_be16(2048), *_be16(-2048), *_be16(0), *_be16(164), *_be16(-164), *_be16(0)]
    [(ax, ay, az, gx, gy, gz)] = decode_fifo(bytes(frame))
    assert (ax, ay, az) == (1.0, -1.0, 0.0)
    assert (gx, gy, gz) == pytest.approx((10.0, -10.0, 0.0))


def test_a_partial_trailing_frame_is_not_guessed_at() -> None:
    frame = [0] * 12
    assert len(decode_fifo(bytes(frame + frame[:7]))) == 1


def test_the_identity_map_changes_nothing() -> None:
    # Unset and empty both mean identity, the same as an unset IMU_AXIS_MAP.
    sample = (0.1, -0.9, 0.2, 5.0, -6.0, 7.0)
    assert apply_axis_map(sample, parse_axis_map("x,y,z")) == sample
    assert apply_axis_map(sample, parse_axis_map(None)) == sample
    assert apply_axis_map(sample, parse_axis_map("")) == sample


def test_a_remap_turns_the_gyroscope_with_the_accelerometer() -> None:
    # One rotation of one chip: turning one sensor and not the other would
    # describe a body that rotates one way and accelerates another.
    sample = (1.0, 2.0, 3.0, 10.0, 20.0, 30.0)
    assert apply_axis_map(sample, parse_axis_map("-z, x, y")) == (-3.0, 1.0, 2.0, -30.0, 10.0, 20.0)


@pytest.mark.parametrize("spec", ["x,y", "x,x,z", "x,y,w", "x,y,z,x"])
def test_a_map_that_is_not_a_rotation_is_refused(spec: str) -> None:
    with pytest.raises(ValueError, match="IMU_AXIS_MAP"):
        parse_axis_map(spec)


def test_gravity_is_reported_on_the_axis_it_rests_on() -> None:
    assert gravity_axis((0.02, -0.98, 0.10)) == "-y"
    assert gravity_axis((0.0, 0.0, 1.0)) == "+z"


# --------------------------------------------------------------------------
# The detector with the real preprocessing and a stand-in model
# --------------------------------------------------------------------------

np = pytest.importorskip("numpy", reason="the `fall` extra is not installed")
pytest.importorskip("scipy", reason="the `fall` extra is not installed")
pytest.importorskip("pandas", reason="the `fall` extra is not installed")

# The synthetic signals below are exactly flat between jolts, which the model's
# skew and kurtosis features warn about. A real sensor always has noise.
pytestmark = pytest.mark.filterwarnings("ignore:Precision loss occurred:RuntimeWarning")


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
    """Fires on any window whose acceleration peaks above 2.5 g. Enough to test the plumbing."""

    def __init__(self, P) -> None:  # noqa: N803
        self._i = P.FEATURE_NAMES.index("smv_max")

    def predict_proba(self, feats):
        hit = (feats[:, self._i] > 2.5).astype(float)
        return np.column_stack([1 - hit, hit])


def _resting(seconds: float):
    """Upright and still, in SisFall's frame: -1 g on y."""
    n = int(seconds * 200)
    x = np.zeros((n, 6))
    x[:, 1] = -1.0
    return x


def _stream(detector, x, chunk: int = 20) -> list:
    events = []
    for i in range(0, len(x), chunk):
        events.extend(detector.push(x[i : i + chunk]))
    return events


def test_standing_still_is_not_a_fall(P) -> None:  # noqa: N803
    from pi_client.fall.detector import FallDetector

    detector = FallDetector(P, _ImpactModel(P), threshold=0.5)
    assert _stream(detector, _resting(20)) == []


def test_one_impact_is_one_event_however_many_windows_see_it(P) -> None:  # noqa: N803
    # A 2-second window on a 0.48-second grid sees one spike four times.
    # `merge_events` counts that as one fall, and so must the stream.
    from pi_client.fall.detector import FallDetector

    x = _resting(12)
    x[1200:1210, 1] = -4.0  # a 50 ms, 4 g jolt at t = 6 s
    detector = FallDetector(P, _ImpactModel(P), threshold=0.5)
    events = _stream(detector, x)

    assert len(events) == 1
    assert 5.0 <= events[0].t_center_s <= 7.0
    assert events[0].first_proba == 1.0


def test_an_impact_is_not_reported_before_the_filter_has_both_sides_of_it(P) -> None:  # noqa: N803
    # The right-hand margin has to arrive first. Stop the stream just after
    # the jolt and there must be nothing yet; feed the rest and it appears.
    from pi_client.fall.detector import FallDetector

    x = _resting(12)
    x[1200:1210, 1] = -4.0
    detector = FallDetector(P, _ImpactModel(P), threshold=0.5)
    assert _stream(detector, x[:1215]) == []
    assert len(_stream(detector, x[1215:])) == 1


def test_a_reset_starts_a_new_stream(P) -> None:  # noqa: N803
    from pi_client.fall.detector import FallDetector

    x = _resting(12)
    x[1200:1210, 1] = -4.0
    detector = FallDetector(P, _ImpactModel(P), threshold=0.5)
    first = _stream(detector, x)
    detector.reset()
    again = _stream(detector, x)

    assert detector.seen_s == pytest.approx(12.0)
    assert [e.t_center_s for e in again] == [e.t_center_s for e in first]


def test_memory_stays_bounded_on_a_long_stream(P) -> None:  # noqa: N803
    from pi_client.fall.detector import KEEP_WINDOWS, FallDetector

    detector = FallDetector(P, _ImpactModel(P), threshold=0.5)
    _stream(detector, _resting(120), chunk=200)
    # A window, its two margins, and at most one drain of slack.
    assert len(detector._buf) <= (2.0 + 2 * 0.5 + 1.0) * 200
    # And the scored windows nobody took (the Pi never takes them).
    assert len(detector.take_windows()) == KEEP_WINDOWS


def test_every_scored_window_is_handed_over_as_a_decision(P) -> None:  # noqa: N803
    # What the phone draws around a fall: each window on the 0.48 s grid, two
    # seconds long, and whether it fired, and the ones that fired are the ones
    # the event came from.
    from dataclasses import fields

    from pi_client.fall.detector import FallDetector

    x = _resting(12)
    x[1200:1210, 1] = -4.0  # t = 6 s
    detector = FallDetector(P, _ImpactModel(P), threshold=0.5)
    events = _stream(detector, x)
    windows = detector.take_windows()

    names = [f.name for f in fields(windows[0])]
    assert names == ["t_start_s", "t_end_s", "fired", "magnitude"], "no probability"
    assert [w.t_start_s for w in windows] == pytest.approx([i * 0.48 for i in range(len(windows))])
    assert all(w.t_end_s - w.t_start_s == pytest.approx(2.0) for w in windows)
    fired = [w for w in windows if w.fired]
    assert fired and all(w.t_start_s <= 6.05 and w.t_end_s >= 6.0 for w in fired)
    assert (fired[0].t_start_s + fired[0].t_end_s) / 2 == pytest.approx(events[0].t_center_s)
    assert detector.take_windows() == [], "taking them forgets them"


def test_the_windows_magnitude_is_the_signal_the_model_read(P) -> None:  # noqa: N803
    # End to end, the windows' `magnitude` is |a| of the model's own 50 Hz
    # signal: the whole-file decimation, away from the stream's first edge,
    # with no sample twice and none missing. And every window the stand-in
    # fired on (smv_max > 2.5) has that peak in its stretch of the trace.
    from pi_client.fall.detector import FallDetector

    x = _resting(12)
    x[1200:1210, 1] = -4.0
    detector = FallDetector(P, _ImpactModel(P), threshold=0.5)
    _stream(detector, x)
    windows = detector.take_windows()
    trace = np.array([v for w in windows for v in w.magnitude])

    assert len(windows[0].magnitude) == 100 and all(len(w.magnitude) == 24 for w in windows[1:])
    assert len(trace) == round(windows[-1].t_end_s * 50)
    whole = P.to_50hz(x, 200.0)
    expected = np.sqrt((whole[:, :3] ** 2).sum(axis=1))[: len(trace)]
    assert trace[50:] == pytest.approx(expected[50:], abs=1e-6)
    for w in windows:
        span = trace[round(w.t_start_s * 50) : round(w.t_end_s * 50)]
        assert (span.max() > 2.5) == w.fired

    detector.reset()
    _stream(detector, x[:600])
    assert len(detector.take_windows()[0].magnitude) == 100, "a restart begins the trace again"


# --------------------------------------------------------------------------
# Parity with predict.py, on recorded falls and recorded days
# --------------------------------------------------------------------------


@pytest.fixture(scope="module")
def real():
    pytest.importorskip("sklearn", reason="the `fall` extra is not installed")
    pytest.importorskip("joblib", reason="the `fall` extra is not installed")
    if not os.path.isfile(MODEL) or not os.path.isdir(DATASET):
        pytest.skip("the SisFall artifact or dataset is not here")
    from pi_client.fall.detector import load

    loaded = load(MODEL)
    import predict
    import sisfall_io

    bundle = predict.load_bundle(MODEL)
    return loaded, bundle, predict, sisfall_io


#: The acceptance pair from SisFall_model/TRAIN_PROMPT.md (a slip forward
#: reports an event; a slow sit does not), plus the hard cases: an elderly
#: fall, a stumble, and fast jogging.
TRIALS = [
    "SA06/F01_SA06_R01.txt",
    "SA06/D07_SA06_R01.txt",
    "SE06/F05_SE06_R01.txt",
    "SA10/D18_SA10_R01.txt",
    "SA01/D04_SA01_R01.txt",
]


@pytest.mark.parametrize("trial", TRIALS)
def test_the_stream_finds_what_the_whole_file_finds(real, trial: str) -> None:
    loaded, bundle, predict, sio = real
    P = sys.modules["preprocess"]  # noqa: N806
    path = os.path.join(DATASET, trial)

    batch = predict.analyse(path, bundle, loaded.threshold, 200.0)

    raw, _ = sio.load_raw(path)
    x200 = sio.to_units(raw)[:, list(P.CHANNEL_IDX)]
    detector = loaded.detector
    detector.reset()
    streamed = _stream(detector, x200)

    # The stream cannot score the last half-second's windows — their filter's
    # right-hand side never arrives — so batch events that start there are
    # the one legitimate difference.
    last_scorable = detector.seen_s - 0.5 - P.WINDOW_S / 2
    expected = [e for e in batch["events"] if e["start_s"] + P.WINDOW_S / 2 <= last_scorable]

    assert len(streamed) == len(expected), (streamed, expected)
    probs = {round(w["t_center_s"], 6): w["proba"] for w in batch["windows"]}
    for got, want in zip(streamed, expected):
        # Same first window, and the same number from it: the stream computes
        # what the file computes, not something close.
        assert got.t_center_s == pytest.approx(want["start_s"] + P.WINDOW_S / 2, abs=1e-6)
        assert got.first_proba == pytest.approx(probs[round(got.t_center_s, 6)], abs=1e-6)


def test_the_acceptance_pair_still_holds_on_the_stream(real) -> None:
    loaded, _, _, sio = real
    P = sys.modules["preprocess"]  # noqa: N806

    def events(trial: str) -> list:
        raw, _ = sio.load_raw(os.path.join(DATASET, trial))
        loaded.detector.reset()
        return _stream(loaded.detector, sio.to_units(raw)[:, list(P.CHANNEL_IDX)])

    assert len(events("SA06/F01_SA06_R01.txt")) >= 1, "a forward slip must be reported"
    assert events("SA06/D07_SA06_R01.txt") == [], "a slow sit must not be"
