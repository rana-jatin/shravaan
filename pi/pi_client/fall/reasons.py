"""
Why the detector flagged a window, in words, with no probability in them.

─────────────────────────────────────────────────────────────────────────────
THE QUESTION ASKED OF THE MODEL IS A COUNTERFACTUAL: had this part of the
window looked like everyday movement, would it still have been flagged? The
41 features are grouped into six parts a person can picture (the impact, the
free fall, the order of the two, the rotation, the tilt, and the movement
overall), and for each part the window is scored again with that part's
features replaced by their median over SisFall's everyday activities
(SisFall_model/src/reference.py). Each answer is a decision the model made,
on the threshold it already fires on, so what leaves here is of the same kind
as "flagged": which parts the flag needed (with that part looking everyday,
the window would not have been flagged), which pushed toward a fall without
being needed, which barely counted, and which pushed against. A window that
only just crossed the threshold needs several parts; one far over it may need
none of them alone. The scores the answers came from do not leave, the same
rule as the probability's (docs/adr/0014); only their order does.

Measured on SisFall with the shipped model: SA06's forward slip (F01) needed
the tilt and the movement overall, and the impact, rotation and free fall
counted; SE06's (F01), which peaked at only 1.7 g, needed the tilt, the
movement, the rotation and the impact.

WHY NOT THE TREES' OWN ATTRIBUTION. Splitting the score along each tree's path
(Saabas) is exact, and was tried: on 60 SisFall falls it summed to the
model's log-odds to six decimals. It also credited the tilt with twice what
any other part got, because the tilt is the first split in 41 of the 200
trees, and a feature split early collects the credit for everything below it.
Swapping a part out instead put the tilt and the overall movement level
(about 26 log-odds each, on the same falls), the rotation and the impact
next (11 and 9), and the free fall and the order of free fall and impact
nearly at nothing (2 and 0). It also needs only `predict_proba`, where the
tree walk read scikit-learn's private node arrays.

WHAT A SWAP CANNOT SAY. The parts are not independent, and a window with a
fall's tilt and a stroll's movement is not one anybody recorded; the model is
being asked about a window it never saw. That is why only the order and a
coarse effect are reported, never a size, and why the phone calls this what
the detector leaned on rather than what caused anything.

THE FREE FALL BARELY COUNTS, AND THAT IS THE MODEL, NOT A BUG HERE. At 50 Hz
the dip under 0.6 g is short, and SisFall's jogging and jumping dip too: nine
in ten everyday windows have up to 25 samples under 0.6 g, against a median
of 8 in a fall's windows.
─────────────────────────────────────────────────────────────────────────────
"""

from __future__ import annotations

import copy
import json
import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

import numpy as np

#: Every one of the model's 41 features, in exactly one part (a test holds it
#: to preprocess.FEATURE_NAMES). The order here is only how they are listed.
PARTS: dict[str, tuple[str, ...]] = {
    "impact": (
        "smv_max",
        "smv_range",
        "n_above_impact",
        "vert_max",
        "horiz_max",
        "ax_absmax",
        "ay_absmax",
        "az_absmax",
        "jerk_max",
    ),
    "free_fall": ("smv_min", "n_below_freefall", "vert_min"),
    "sequence": ("min_before_max", "min_to_max_s"),
    "rotation": (
        "gyr_max",
        "gyr_mean",
        "gyr_std",
        "gyr_jerk_max",
        "gyr_sma",
        "gx_std",
        "gy_std",
        "gz_std",
        "gx_absmax",
        "gy_absmax",
        "gz_absmax",
    ),
    "orientation": ("orient_change_deg", "tilt_start_deg", "tilt_end_deg"),
    "movement": (
        "smv_mean",
        "smv_std",
        "smv_rms",
        "smv_skew",
        "smv_kurt",
        "vert_std",
        "horiz_mean",
        "horiz_std",
        "jerk_mean",
        "ax_std",
        "ay_std",
        "az_std",
        "acc_sma",
    ),
}

#: The measurements the phone prints, each one something a person can read
#: off a chart of the window. The rest of the 41 still count; they are in the
#: parts above.
SHOWN: tuple[str, ...] = (
    "smv_max",
    "n_above_impact",
    "jerk_max",
    "smv_min",
    "n_below_freefall",
    "min_before_max",
    "min_to_max_s",
    "gyr_max",
    "orient_change_deg",
    "tilt_end_deg",
)

#: A part "counted" when swapping it out moved the log-odds by at least this:
#: the odds of a fall multiplied or divided by e, about 2.7. Under it, the
#: model barely noticed the part either way.
COUNTS_LOGIT = 1.0

#: Log-odds from a probability, for a model with no `decision_function`, kept
#: finite: 1 - 1e-15 is about +34.5.
_CLIP = 1e-15

Effect = Literal["needed", "counted", "barely", "against"]


@dataclass(frozen=True)
class Reason:
    part: str
    #: needed:   flagged, and with this part looking everyday it would not have been.
    #: counted:  pushed toward a fall, but it would have been flagged without it.
    #: barely:   the model hardly noticed it, either way.
    #: against:  pushed away from a fall; flagged in spite of it.
    effect: Effect


@dataclass(frozen=True)
class Evidence:
    """One measurement of the window, beside what SisFall's recordings usually measure."""

    name: str
    value: float
    #: The middle half of SisFall's fall windows.
    falls: tuple[float, float]
    #: Nine in ten of SisFall's everyday windows measure at most this.
    everyday: float


@dataclass(frozen=True)
class Explanation:
    #: Every part, the one that mattered most first.
    reasons: tuple[Reason, ...]
    evidence: tuple[Evidence, ...]


def load_reference(path: str, feature_names: Sequence[str]) -> dict[str, Any]:
    """`models/everyday_reference.json`, refused unless it covers every feature the model reads."""
    with open(path, encoding="utf-8") as fh:
        ref = json.load(fh)
    if list(ref.get("feature_names", [])) != list(feature_names):
        raise ValueError(
            f"{path} was written for other features than this model reads; "
            "run `python src/reference.py` in SisFall_model again"
        )
    for table in (("everyday", "p50"), ("everyday", "p90"), ("falls", "p25"), ("falls", "p75")):
        column = ref.get(table[0], {}).get(table[1], {})
        missing = [f for f in feature_names if not isinstance(column.get(f), (int, float))]
        if missing:
            raise ValueError(f"{path} has no {'.'.join(table)} for {', '.join(missing[:5])}")
    return ref


class Explainer:
    """Asks the model about a firing window with each part of it swapped for everyday movement."""

    def __init__(
        self,
        model: Any,
        feature_names: Sequence[str],
        threshold: float,
        reference: dict[str, Any],
    ) -> None:
        names = list(feature_names)
        grouped = [f for part in PARTS.values() for f in part]
        if sorted(grouped) != sorted(names) or len(grouped) != len(set(grouped)):
            raise ValueError("reasons.PARTS must hold every feature the model reads, once each")
        self._model = model
        self._threshold = float(threshold)
        self._parts = [(part, [names.index(f) for f in feats]) for part, feats in PARTS.items()]
        self._everyday = np.array([reference["everyday"]["p50"][f] for f in names], dtype=np.float32)
        self._shown = [
            (
                f,
                names.index(f),
                (float(reference["falls"]["p25"][f]), float(reference["falls"]["p75"][f])),
                float(reference["everyday"]["p90"][f]),
            )
            for f in SHOWN
        ]

    def at_threshold(self, threshold: float) -> Explainer:
        """
        The same model and reference, deciding at another threshold: a
        recalibration (calibration.py). "Needed" means the window would not
        have fired, which is a question about the threshold it fires at.
        """
        other = copy.copy(self)
        other._threshold = float(threshold)
        return other

    def explain(self, feats: Any) -> Explanation:
        """`feats`: the firing window's features, shape (1, n_features), as the model scored them."""
        x = np.asarray(feats, dtype=np.float32).reshape(1, -1)
        rows = np.repeat(x, len(self._parts) + 1, axis=0)
        for k, (_, idx) in enumerate(self._parts, start=1):
            rows[k, idx] = self._everyday[idx]
        # Fired or not is decided the way the detector decides it, on the
        # probability; how far each swap moved the window, on the log-odds,
        # which do not saturate the way a probability of 1.0 does.
        fires = np.asarray(self._model.predict_proba(rows))[:, 1] >= self._threshold
        z = self._log_odds(rows)
        ranked = sorted(
            ((part, float(z[0] - z[k]), not bool(fires[k])) for k, (part, _) in enumerate(self._parts, 1)),
            key=lambda r: -r[1],
        )
        reasons = tuple(Reason(part=part, effect=_effect(drop, needed)) for part, drop, needed in ranked)
        evidence = tuple(
            Evidence(name=name, value=float(x[0, i]), falls=falls, everyday=everyday)
            for name, i, falls, everyday in self._shown
        )
        return Explanation(reasons=reasons, evidence=evidence)

    def _log_odds(self, rows: np.ndarray) -> np.ndarray:
        decision = getattr(self._model, "decision_function", None)
        if decision is not None:
            return np.asarray(decision(rows), dtype=np.float64).reshape(-1)
        p = np.clip(np.asarray(self._model.predict_proba(rows))[:, 1], _CLIP, 1 - _CLIP)
        return np.log(p) - np.log1p(-p)


def _effect(drop: float, needed: bool) -> Effect:
    if needed:
        return "needed"
    if drop >= COUNTS_LOGIT:
        return "counted"
    if drop <= -COUNTS_LOGIT:
        return "against"
    return "barely"


def as_json(why: Explanation) -> dict[str, Any]:
    """The explanation as the fall service sends it."""
    return {
        "reasons": [{"part": r.part, "effect": r.effect} for r in why.reasons],
        "evidence": [
            {
                "name": e.name,
                "value": _round(e.value),
                "falls": [_round(e.falls[0]), _round(e.falls[1])],
                "everyday": _round(e.everyday),
            }
            for e in why.evidence
        ],
    }


def _round(v: float) -> float:
    return 0.0 if not math.isfinite(v) else round(v, 3)
