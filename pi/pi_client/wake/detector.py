"""From a score per frame to "somebody said it, and here is where".

No audio and no model in here: a scorer hands over one number per phrase per
80 ms frame, and this decides when that is a detection and which frames it
names. So it is tested with a scorer that returns what the test says.

A SCORE IS CROSSED, THEN FOLLOWED TO ITS PEAK. openWakeWord's score rises over
a few frames as more of the phrase enters the window. The first frame over the
threshold is not the phrase's end; the peak is closer. So a crossing waits up
to PEAK_FRAMES for the score to stop rising, and the detection is placed at
the peak. It is reported when the score falls or the wait runs out, whichever
comes first. That costs up to 240 ms, and nothing is lost: the frames are in
the ring.

WHERE THE PHRASE ENDED is inferred, not measured. train.py labels as positive
the windows ending 160 and 240 ms after a phrase, so a peak sits two to three
frames past the end. PHRASE_END_LAG is the smaller, so a wake keeps the first
word after the phrase at the cost of perhaps 80 ms of its tail. W-0 item 1
would have measured this, and was skipped (ADR 0015, W-2).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Literal, Mapping

FRAME_SAMPLES = 1280
FRAME_BYTES = FRAME_SAMPLES * 2
FRAME_S = 0.08

#: The first 1.28 s of scores are over openWakeWord's own start-up fill of
#: random noise, not over audio. Nothing fires on them.
WARMUP_FRAMES = 16
#: How long a crossing waits for its score to peak.
PEAK_FRAMES = 3
#: Frames between the phrase's end and the window that scores it highest.
PHRASE_END_LAG = 2
#: After a detection, the same kind of phrase is ignored for this long, so one
#: "Hey Shravaan" is one wake, and two candidates on one utterance are one.
REFRACTORY_FRAMES = round(1.0 / FRAME_S)
#: The wake clip speaker verification reads: the phrase, and a little either side.
WAKE_CLIP_FRAMES = round(1.5 / FRAME_S)
#: What a help detection sends: about 2 s ending at the peak, which INCLUDES the
#: phrase, because that phrase is what the reviewed table has to read.
HELP_PREROLL_FRAMES = round(2.0 / FRAME_S)

Kind = Literal["wake", "help"]


@dataclass(frozen=True)
class PhraseSpec:
    name: str
    kind: Kind
    threshold: float


@dataclass(frozen=True)
class Detection:
    kind: Kind
    phrase: str
    score: float
    #: The frame whose window scored highest.
    peak: int
    #: The first frame after the phrase, as far as PHRASE_END_LAG can tell.
    phrase_end: int

    @property
    def clip_start(self) -> int:
        """Where the wake clip starts. See WAKE_CLIP_FRAMES."""
        return self.phrase_end - WAKE_CLIP_FRAMES

    @property
    def send_from(self) -> int:
        """The first frame that leaves the device. A wake sends from the end of
        the phrase, so the phrase itself never leaves; help sends it along."""
        if self.kind == "wake":
            return self.phrase_end
        return self.peak - HELP_PREROLL_FRAMES + 1


@dataclass
class _State:
    armed_at: int = 0
    peak_score: float = 0.0
    peak_frame: int | None = None
    waited: int = 0


@dataclass
class Detector:
    specs: list[PhraseSpec]
    scorer: Callable[[bytes], Mapping[str, float]]
    _states: dict[str, _State] = field(default_factory=dict)
    _started_at: int | None = None

    def __post_init__(self) -> None:
        if not self.specs:
            raise ValueError("a detector with no phrases would never fire")
        self._states = {s.name: _State() for s in self.specs}

    def reset(self) -> None:
        """Forget every half-seen phrase, and warm up again from the next frame."""
        self._states = {s.name: _State() for s in self.specs}
        self._started_at = None

    def push(self, index: int, frame: bytes) -> list[Detection]:
        """Score frame number `index`, and return what it completes."""
        scores = self.scorer(frame)
        if self._started_at is None:
            self._started_at = index
        if index - self._started_at < WARMUP_FRAMES:
            return []

        found: list[Detection] = []
        for spec in self.specs:
            st = self._states[spec.name]
            score = float(scores[spec.name])
            if st.peak_frame is not None:
                rising = score > st.peak_score
                if rising:
                    st.peak_score, st.peak_frame = score, index
                st.waited += 1
                if not rising or st.waited >= PEAK_FRAMES:
                    found.append(
                        Detection(
                            kind=spec.kind,
                            phrase=spec.name,
                            score=st.peak_score,
                            peak=st.peak_frame,
                            phrase_end=st.peak_frame - PHRASE_END_LAG + 1,
                        )
                    )
                    st.peak_frame = None
                continue
            if index >= st.armed_at and score >= spec.threshold:
                st.peak_score, st.peak_frame, st.waited = score, index, 0

        for d in _one_per_kind(found):
            # Every phrase of the same kind stands down, including one that was
            # halfway to its own peak on the same words.
            for spec in self.specs:
                if spec.kind == d.kind:
                    st = self._states[spec.name]
                    st.armed_at = d.peak + REFRACTORY_FRAMES
                    st.peak_frame = None
        return _one_per_kind(found)


def _one_per_kind(found: list[Detection]) -> list[Detection]:
    best: dict[str, Detection] = {}
    for d in found:
        if d.kind not in best or d.score > best[d.kind].score:
            best[d.kind] = d
    return sorted(best.values(), key=lambda d: d.kind)
