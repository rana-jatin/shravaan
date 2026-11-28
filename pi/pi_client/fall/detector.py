"""
The SisFall model, run on a live 200 Hz stream instead of a finished file.

─────────────────────────────────────────────────────────────────────────────
NOTHING HERE PREPROCESSES A SIGNAL. Decimation, windowing, features and the
rule for merging firing windows into one event are imported from the model's
own `src/preprocess.py`, and the artifact is opened with its own
`predict.load_bundle`, which refuses a scikit-learn or feature-list mismatch.
`predict.py` explains why in its header: a second copy of a pipeline that
drifts from the training code is the usual way these quietly break, and on a
fall detector "quietly" means a fall nobody hears about.

THE ONLY NEW PROBLEM IS STREAMING, and it is an edge problem. `to_50hz` is a
zero-phase FIR (scipy's `decimate`), which reads samples on BOTH sides of the
one it produces. On a finished file that is free. On a stream, the newest
samples have no right-hand side yet, so a window ending at "now" would be
computed from a filter running off the end of its data — a signal the model
never saw in training. So each window is cut from a chunk that extends
`MARGIN` samples past it on both sides, and is scored only once the right-hand
margin has arrived. The price is `MARGIN_S` of latency; for a fall, half a
second is nothing.

WINDOWS ARE ON THE SAME GRID AS `predict.py`: starts at multiples of
`STRIDE_EVAL` in 50 Hz samples, from the first sample of the stream, and each
chunk begins on a multiple of the decimation factor, so the decimator keeps
the same phase it would have kept on the whole file. Away from the stream's
first half-second the windows are therefore the same numbers `predict.py`
would compute — which is what the parity test in pi/tests asserts.

AN EVENT IS REPORTED ON ITS FIRST FIRING WINDOW, and the rest of that run of
windows belongs to it — the same grouping `preprocess.merge_events` makes, so
the count of events here and in `predict.py` agree. Reporting on the first
window rather than the peak is the latency trade: the probability that goes
with it is the first window's, and it is marked as such.

EVERY SCORED WINDOW IS KEPT, BRIEFLY, AS A DECISION: where it was, whether it
fired, and the total acceleration it added to the stream, never its
probability (docs/adr/0014). `take_windows()` hands them over; the fall service
does, so the server can keep the seconds around a fall for the phone. The Pi's
own loop never asks, so the list is bounded rather than drained.

AN EVENT CARRIES WHY ITS WINDOW FIRED, when the detector was given an
`Explainer` (reasons.py): which parts of the window the model leaned on, as
decisions, and the measurements beside SisFall's usual values. It is asked
once per fall, on the window the fall is reported on, so it costs seven
predictions per fall and nothing otherwise.

THAT ACCELERATION IS THE MODEL'S OWN 50 Hz SIGNAL, cut from the window as it
was scored, not the raw frames. Measured on SisFall's SA06/F01: the raw 200 Hz
|a| peaks at 16.6 g at the impact, the decimated signal the model reads at
4.9 g. A graph of the raw frames, even thinned to 50 Hz by taking the largest
of each four, drew the impact three times taller than anything the detector
was given, and three times taller than the same fall on the phone's "How fall
detection works" screen.
─────────────────────────────────────────────────────────────────────────────
"""

from __future__ import annotations

import math
import os
import sys
from collections import deque
from dataclasses import dataclass
from types import ModuleType
from typing import TYPE_CHECKING, Any, Protocol

import numpy as np

if TYPE_CHECKING:
    from pi_client.fall.reasons import Explainer, Explanation

#: How far a scored window stays from either edge of the chunk it was cut from.
#: The decimator's FIR is 81 taps at 200 Hz, so its reach is 0.2 s either side;
#: half a second is that with room to spare.
MARGIN_S = 0.5

#: Scored windows held for `take_windows()`. A caller that never takes them
#: (the Pi's own loop) holds this many at most: about 30 s of windows.
KEEP_WINDOWS = 64


class _Model(Protocol):
    def predict_proba(self, x: Any) -> Any: ...


@dataclass(frozen=True)
class FallEvent:
    """A run of firing windows, reported when its first window fired."""

    #: Seconds since the stream started, at the centre of the first firing window.
    t_center_s: float
    #: That window's probability — not the run's peak, which is not known yet.
    first_proba: float
    threshold: float
    #: The first firing window's first and last sample, on the same clock.
    t_start_s: float = math.nan
    t_end_s: float = math.nan
    #: Why that window fired (reasons.py), or None: no explainer was given, or
    #: it failed, which never costs the fall itself.
    why: Explanation | None = None


@dataclass(frozen=True)
class ScoredWindow:
    """One window the detector scored, as a decision. Its probability is not here on purpose."""

    #: Seconds since the stream started, at the window's first and last sample.
    t_start_s: float
    t_end_s: float
    #: Probability at or over the threshold.
    fired: bool
    #: |a| in g at the model's rate, for the samples this window added to the
    #: stream: all of the first window after a (re)start, then the last stride
    #: of each. End to end, the windows' `magnitude` is the signal the model read.
    magnitude: tuple[float, ...] = ()


class FallDetector:
    """
    Feed it 200 Hz samples; it returns the falls it found in them.

    `preprocess` is the model's own module, passed in rather than imported, so
    a test can run this against the real one without a model file and the
    device can run it against whichever project the artifact came from.
    """

    def __init__(
        self,
        preprocess: ModuleType,
        model: _Model,
        threshold: float,
        explainer: Explainer | None = None,
    ) -> None:
        P = preprocess
        self._explainer = explainer
        self._P = P
        self._model = model
        self._threshold = float(threshold)
        self._decim = int(P.DECIM)
        self._fs_in = float(P.FS_IN)
        self._fs = float(P.FS_OUT)
        self._win = int(P.WIN)
        self._stride = int(P.STRIDE_EVAL)
        self._margin = int(round(MARGIN_S * self._fs))
        self._max_gap_s = float(P.EVENT_MAX_GAP_S)
        self.reset()

    def reset(self) -> None:
        """A new stream: after a FIFO overflow the old one has a hole in it."""
        self._buf = np.empty((0, 6), dtype=np.float64)
        #: Absolute 200 Hz index of `_buf[0]`.
        self._buf_start = 0
        #: Samples seen since the stream started.
        self._seen = 0
        #: Index (in windows) of the next window to score.
        self._next = 0
        #: Centre time of the last firing window in the current run, if any.
        self._run_last_t: float | None = None
        self.latest: tuple[float, ...] | None = None
        #: Scored since the last `take_windows()`, oldest first.
        self._windows: deque[ScoredWindow] = deque(maxlen=KEEP_WINDOWS)
        #: End (50 Hz index) of the last window scored, for `ScoredWindow.magnitude`.
        self._scored_to: int | None = None

    @property
    def threshold(self) -> float:
        return self._threshold

    def set_threshold(self, threshold: float) -> None:
        """
        A recalibration (calibration.py): windows from here on are decided at
        this. The stream, its buffer and a run already firing go on, so
        accepting one is not a moment the detector is blind.
        """
        self._threshold = float(threshold)
        if self._explainer is not None:
            self._explainer = self._explainer.at_threshold(threshold)

    def take_windows(self) -> list[ScoredWindow]:
        """Every window scored since the last call, oldest first, and forget them."""
        taken = list(self._windows)
        self._windows.clear()
        return taken

    @property
    def seen_s(self) -> float:
        """How much signal has been fed in, in seconds — the stream's own clock."""
        return self._seen / self._fs_in

    def push(self, samples: Any) -> list[FallEvent]:
        """
        Append samples, shape (n, 6) in g and deg/s, already in SisFall's axis
        frame. Returns every event whose first window became scorable.
        """
        x = np.asarray(samples, dtype=np.float64).reshape(-1, 6)
        if len(x) == 0:
            return []
        self._buf = np.concatenate([self._buf, x])
        self._seen += len(x)
        self.latest = tuple(float(v) for v in x[-1])

        events: list[FallEvent] = []
        while True:
            s50 = self._next * self._stride
            e50 = s50 + self._win
            # The right-hand margin has to have ARRIVED before this window is
            # scored; see the header.
            if (e50 + self._margin) * self._decim > self._seen:
                break
            event = self._score(s50, e50)
            if event is not None:
                events.append(event)
            self._next += 1

        # Keep only what the next window's chunk will need.
        keep_from = max(0, (self._next * self._stride - self._margin) * self._decim)
        if keep_from > self._buf_start:
            self._buf = self._buf[keep_from - self._buf_start :]
            self._buf_start = keep_from
        return events

    def _score(self, s50: int, e50: int) -> FallEvent | None:
        # The chunk starts on a multiple of the decimation factor — the same
        # phase `to_50hz` has on the whole file — and at 0 for the stream's
        # first windows, which have the same left edge the file would.
        c50 = max(0, s50 - self._margin)
        lo = c50 * self._decim - self._buf_start
        hi = (e50 + self._margin) * self._decim - self._buf_start
        chunk = self._P.to_50hz(self._buf[lo:hi], self._fs_in)
        window = chunk[s50 - c50 : s50 - c50 + self._win]

        feats = self._P.extract_features(window[None, ...])
        proba = float(self._model.predict_proba(feats)[0, 1])
        t_center = (s50 + self._win // 2) / self._fs
        fresh = e50 - (s50 if self._scored_to is None else max(s50, self._scored_to))
        magnitude = np.sqrt((window[-fresh:, :3] ** 2).sum(axis=1)) if fresh > 0 else np.empty(0)
        self._scored_to = e50
        self._windows.append(
            ScoredWindow(
                t_start_s=s50 / self._fs,
                t_end_s=e50 / self._fs,
                fired=proba >= self._threshold,
                magnitude=tuple(float(v) for v in magnitude),
            )
        )

        if proba < self._threshold:
            # `merge_events` ends a run at the first window that does not fire.
            self._run_last_t = None
            return None
        continuing = (
            self._run_last_t is not None and (t_center - self._run_last_t) <= self._max_gap_s
        )
        self._run_last_t = t_center
        if continuing:
            return None
        return FallEvent(
            t_center_s=t_center,
            first_proba=proba,
            threshold=self._threshold,
            t_start_s=s50 / self._fs,
            t_end_s=e50 / self._fs,
            why=self._why(feats),
        )

    def _why(self, feats: Any) -> Explanation | None:
        if self._explainer is None:
            return None
        try:
            return self._explainer.explain(feats)
        except Exception:  # noqa: BLE001 - a fall without its reasons, never no fall
            # Raised from here, the batch would fail and its window be scored
            # again on the next one: a fall reported twice, or lost with the
            # stream restarted. The explanation is the part that can go.
            return None


@dataclass(frozen=True)
class LoadedModel:
    detector: FallDetector
    #: `models/fall_detector_v1.joblib` → `fall_detector_v1`. Recorded with every
    #: event so a detection can be traced to the artifact that made it.
    name: str
    threshold: float
    rationale: str
    #: What `detector` was built from, for a caller that scores several streams
    #: at once and needs a detector for each (serve.py, for the ESP32s).
    preprocess: ModuleType
    model: _Model
    #: Says why a fall's window fired, or None when the reference beside the
    #: model is missing (`reference_problem` says what is wrong with it).
    explainer: Explainer | None = None
    reference_problem: str | None = None
    #: What the threshold was chosen for, from the artifact (train.py
    #: TARGET_FA_PER_HOUR): false alarms an hour of everyday movement. None from
    #: an artifact that does not say, which calibration.py will not guess at.
    target_fa_per_hour: float | None = None

    def new_detector(self) -> FallDetector:
        """Another detector on the same model and threshold, with a stream of its own."""
        return FallDetector(self.preprocess, self.model, self.threshold, self.explainer)


def load(model_path: str) -> LoadedModel:
    """
    Open an artifact and the preprocessing it was trained with.

    The code comes from the artifact's own project — `<project>/models/x.joblib`
    beside `<project>/src/preprocess.py`, the layout `predict.py` already
    assumes — rather than from an installed package. That keeps the model file
    and the code that defines its features from arriving from two different
    places, and `load_bundle` still checks the feature list against the code.

    Raises with a sentence an operator can act on; the caller logs it and runs
    without fall detection rather than without a device.
    """
    model_path = os.path.abspath(model_path)
    if not os.path.isfile(model_path):
        raise FileNotFoundError(f"FALL_MODEL_PATH does not exist: {model_path}")
    src = os.path.join(os.path.dirname(os.path.dirname(model_path)), "src")
    if not os.path.isfile(os.path.join(src, "preprocess.py")):
        raise FileNotFoundError(
            f"no src/preprocess.py beside the model's project ({src}); the detector will "
            "not run with preprocessing from anywhere else"
        )
    if src not in sys.path:
        sys.path.insert(0, src)
    import predict  # type: ignore[import-not-found]  # noqa: E402 - the model's own
    import preprocess  # type: ignore[import-not-found]  # noqa: E402 - the model's own

    bundle = predict.load_bundle(model_path)
    threshold = float(bundle["threshold"])
    operating_point = bundle.get("threshold_operating_point", {})
    rationale = str(operating_point.get("rationale", "n/a"))
    target = operating_point.get("target_fa_per_hour")
    explainer, problem = _explainer(model_path, preprocess, bundle["model"], threshold)
    return LoadedModel(
        detector=FallDetector(preprocess, bundle["model"], threshold, explainer),
        name=os.path.splitext(os.path.basename(model_path))[0],
        threshold=threshold,
        rationale=rationale,
        preprocess=preprocess,
        model=bundle["model"],
        explainer=explainer,
        reference_problem=problem,
        target_fa_per_hour=float(target) if isinstance(target, (int, float)) and target > 0 else None,
    )


#: Beside the artifact, written by SisFall_model/src/reference.py.
REFERENCE_FILE = "everyday_reference.json"


def _explainer(
    model_path: str, preprocess: ModuleType, model: _Model, threshold: float
) -> tuple[Explainer | None, str | None]:
    """
    The reasons are worth having and not worth a detector: a missing or stale
    reference file runs the detector without them, and the caller says so.
    """
    from pi_client.fall.reasons import Explainer, load_reference

    path = os.path.join(os.path.dirname(model_path), REFERENCE_FILE)
    if not os.path.isfile(path):
        return None, f"no {REFERENCE_FILE} beside the model; run `python src/reference.py` in SisFall_model"
    try:
        reference = load_reference(path, preprocess.FEATURE_NAMES)
        return Explainer(model, preprocess.FEATURE_NAMES, threshold, reference), None
    except (ValueError, KeyError, OSError) as err:
        return None, str(err)
