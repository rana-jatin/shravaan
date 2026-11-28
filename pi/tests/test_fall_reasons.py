"""
Why a fall's window fired (pi_client/fall/reasons.py).

The stand-in models here are linear in a few features, so what swapping a part
out does to them can be worked out by hand: that is what the assertions are.
The last tests run the shipped model on a recorded SisFall fall, and skip when
the artifact, its reference or the dataset is absent.
"""

from __future__ import annotations

import json
import math
import os
import sys

import pytest

np = pytest.importorskip("numpy", reason="the `fall` extra is not installed")
pytest.importorskip("scipy", reason="the `fall` extra is not installed")

from pi_client.fall.reasons import PARTS, SHOWN, Explainer, as_json, load_reference  # noqa: E402

pytestmark = pytest.mark.filterwarnings("ignore:Precision loss occurred:RuntimeWarning")

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PROJECT = os.path.join(REPO, "SisFall_model")
MODEL = os.path.join(PROJECT, "models", "fall_detector_v1.joblib")
REFERENCE = os.path.join(PROJECT, "models", "everyday_reference.json")
DATASET = os.path.join(PROJECT, "SisFall_dataset")


@pytest.fixture(scope="module")
def P():  # noqa: N802 - the name the model's own code uses
    src = os.path.join(PROJECT, "src")
    if not os.path.isfile(os.path.join(src, "preprocess.py")):
        pytest.skip("SisFall_model/src is not here")
    if src not in sys.path:
        sys.path.insert(0, src)
    import preprocess

    return preprocess


def _reference(P, everyday: float = 0.0) -> dict:  # noqa: N803
    """Every feature's everyday median at `everyday`, and ranges nobody asserts on but the shape."""
    flat = {f: everyday for f in P.FEATURE_NAMES}
    return {
        "feature_names": list(P.FEATURE_NAMES),
        "everyday": {"p50": flat, "p90": {f: everyday + 1 for f in P.FEATURE_NAMES}},
        "falls": {"p25": {f: 2.0 for f in P.FEATURE_NAMES}, "p75": {f: 3.0 for f in P.FEATURE_NAMES}},
    }


class _Linear:
    """z = 2 smv_max + gyr_max - 2 orient_change_deg - 4, so the swaps can be worked by hand."""

    def __init__(self, P) -> None:  # noqa: N803
        n = P.FEATURE_NAMES.index
        self._w = np.zeros(len(P.FEATURE_NAMES))
        self._w[n("smv_max")] = 2.0
        self._w[n("gyr_max")] = 1.0
        self._w[n("orient_change_deg")] = -2.0

    def decision_function(self, x):
        return np.asarray(x, dtype=np.float64) @ self._w - 4.0

    def predict_proba(self, x):
        p = 1 / (1 + np.exp(-self.decision_function(x)))
        return np.column_stack([1 - p, p])


def _row(P, **values: float):  # noqa: N803
    x = np.zeros((1, len(P.FEATURE_NAMES)), dtype=np.float32)
    for name, v in values.items():
        x[0, P.FEATURE_NAMES.index(name)] = v
    return x


def test_every_feature_the_model_reads_is_in_exactly_one_part(P) -> None:  # noqa: N803
    grouped = [f for part in PARTS.values() for f in part]
    assert sorted(grouped) == sorted(P.FEATURE_NAMES)
    assert len(grouped) == len(set(grouped))
    assert set(SHOWN) <= set(P.FEATURE_NAMES)


def test_each_part_is_swapped_for_everyday_movement_and_the_model_asked_again(P) -> None:  # noqa: N803
    why = Explainer(_Linear(P), P.FEATURE_NAMES, 0.5, _reference(P)).explain(
        _row(P, smv_max=5.0, gyr_max=3.0, orient_change_deg=2.0)
    )
    # z = 10 + 3 - 4 - 4 = 5, flagged. Without the impact: -5, not flagged.
    # Without the rotation: 2, still flagged. Without the tilt: 9, so the tilt
    # was pushing the other way. The other three parts are all zeros already.
    assert [(r.part, r.effect) for r in why.reasons] == [
        ("impact", "needed"),
        ("rotation", "counted"),
        ("free_fall", "barely"),
        ("sequence", "barely"),
        ("movement", "barely"),
        ("orientation", "against"),
    ]


def test_a_part_that_moved_the_model_less_than_the_cut_barely_counted(P) -> None:  # noqa: N803
    why = Explainer(_Linear(P), P.FEATURE_NAMES, 0.5, _reference(P)).explain(
        _row(P, smv_max=5.0, gyr_max=0.9)
    )
    assert dict((r.part, r.effect) for r in why.reasons)["rotation"] == "barely"


def test_what_leaves_is_decisions_and_measurements_never_a_score(P) -> None:  # noqa: N803
    why = Explainer(_Linear(P), P.FEATURE_NAMES, 0.5, _reference(P)).explain(
        _row(P, smv_max=5.0, gyr_max=3.0, orient_change_deg=2.0)
    )
    wire = as_json(why)
    assert set(wire) == {"reasons", "evidence"}
    assert all(set(r) == {"part", "effect"} for r in wire["reasons"])
    assert [e["name"] for e in wire["evidence"]] == list(SHOWN)
    impact = next(e for e in wire["evidence"] if e["name"] == "smv_max")
    assert impact == {"name": "smv_max", "value": 5.0, "falls": [2.0, 3.0], "everyday": 1.0}
    json.dumps(wire)  # and it is JSON as it stands


def test_a_model_with_only_probabilities_is_explained_too(P) -> None:  # noqa: N803
    class Impact:
        """Fires above 2.5 g, as the stand-in in test_fall_detector.py does."""

        def predict_proba(self, x):
            hit = (np.asarray(x)[:, P.FEATURE_NAMES.index("smv_max")] > 2.5).astype(float)
            return np.column_stack([1 - hit, hit])

    why = Explainer(Impact(), P.FEATURE_NAMES, 0.5, _reference(P)).explain(_row(P, smv_max=4.0))
    assert why.reasons[0].part == "impact" and why.reasons[0].effect == "needed"
    assert all(r.effect == "barely" for r in why.reasons[1:])


def test_a_reference_written_for_other_features_is_refused(P, tmp_path) -> None:  # noqa: N803
    ref = _reference(P)
    path = tmp_path / "everyday_reference.json"
    path.write_text(json.dumps({**ref, "feature_names": P.FEATURE_NAMES[:-1]}))
    with pytest.raises(ValueError, match="other features"):
        load_reference(str(path), P.FEATURE_NAMES)
    del ref["everyday"]["p50"]["smv_max"]
    path.write_text(json.dumps(ref))
    with pytest.raises(ValueError, match="everyday.p50 for smv_max"):
        load_reference(str(path), P.FEATURE_NAMES)


def test_a_failing_explanation_costs_the_reasons_and_never_the_fall(P) -> None:  # noqa: N803
    from pi_client.fall.detector import FallDetector

    class Impact:
        def predict_proba(self, x):
            hit = (np.asarray(x)[:, P.FEATURE_NAMES.index("smv_max")] > 2.5).astype(float)
            return np.column_stack([1 - hit, hit])

    class Broken:
        def explain(self, feats):
            raise RuntimeError("no")

    x = np.zeros((200 * 8, 6))
    x[:, 1] = -1.0
    x[800:810, 1] = -4.0
    detector = FallDetector(P, Impact(), 0.5, explainer=Broken())  # type: ignore[arg-type]
    events = [e for i in range(0, len(x), 20) for e in detector.push(x[i : i + 20])]
    assert len(events) == 1
    assert events[0].why is None
    assert events[0].t_end_s - events[0].t_start_s == pytest.approx(2.0)
    assert events[0].t_start_s < events[0].t_center_s < events[0].t_end_s


# --------------------------------------------------------------------------
# The shipped model, on a recorded fall
# --------------------------------------------------------------------------


@pytest.fixture(scope="module")
def loaded():
    pytest.importorskip("sklearn", reason="the `fall` extra is not installed")
    pytest.importorskip("joblib", reason="the `fall` extra is not installed")
    if not all(os.path.exists(p) for p in (MODEL, REFERENCE, DATASET)):
        pytest.skip("the SisFall artifact, its reference or the dataset is not here")
    from pi_client.fall.detector import load

    return load(MODEL)


def test_the_reference_beside_the_model_is_loaded_with_it(loaded) -> None:
    assert loaded.explainer is not None, loaded.reference_problem
    assert loaded.reference_problem is None


def test_a_recorded_fall_says_what_the_model_leaned_on(loaded) -> None:
    import sisfall_io as sio

    P = sys.modules["preprocess"]  # noqa: N806
    raw, _ = sio.load_raw(os.path.join(DATASET, "SA06", "F01_SA06_R01.txt"))
    x = sio.to_units(raw)[:, list(P.CHANNEL_IDX)]
    detector = loaded.new_detector()
    events = [e for i in range(0, len(x), 20) for e in detector.push(x[i : i + 20])]

    assert len(events) >= 1
    why = events[0].why
    assert why is not None
    assert {r.part for r in why.reasons} == set(PARTS)
    assert why.reasons[0].effect == "needed", why.reasons
    # The measurements are the window's own: its peak is the model's smv_max.
    evidence = {e.name: e.value for e in why.evidence}
    assert evidence["smv_max"] > P.IMPACT_G
    assert all(math.isfinite(v) for v in evidence.values())
