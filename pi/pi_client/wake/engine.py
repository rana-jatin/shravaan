"""Everything the device does with the microphone before anything leaves it.

One engine, used two ways: the Pi client runs it in-process, and the laptop
client runs it as a child process (`python -m pi_client.wake`), the way it
already runs ffmpeg and ffplay (ADR 0015 §6). Both feed it every 80 ms frame
the microphone hears, whether or not that frame is being sent, and act on what
comes back:

  Wake       somebody said the wake phrase. Send `wake`, then the audio from
             `send_from` on. `voice` is the verdict, or None.
  Help       somebody said a help phrase. Send `wake`, then the audio from
             `send_from` on, which includes the phrase, for the table to read.
  EnrolTake  one take of the wake phrase kept for enrolment.
  Enrolled   the voiceprint is written.
  EnrolFailed  it is not, and the old one (if any) stands.

THE DEVICE'S OWN VOICE DOES NOT WAKE IT. With the microphone open, a wake is
not needed to be heard, but it still carries a verdict, and the server
re-attributes the conversation on every wake (W-3a). The companion saying
"Shravan" through its own loudspeaker would be a wake with a non-matching
voice, and the person's next confirmation would be withheld. So a wake, or an
enrolment take, is dropped while the device is playing speech and for
ECHO_TAIL_S after. A help phrase never is: the table decides about help, and
it has always heard the television.

A WAKE AND A HELP ON THE SAME WORDS ARE ONE WAKE THAT SENDS THE PHRASE. Found
end to end on 2026-09-19, with a voice the heads never trained on: the help
head (131 synthetic clips) scored 0.84 to 0.93 on "Hey Shravaan", two frames
after the wake head crossed, and the stream opened as help, with the wake
phrase in it and no verdict. On "Hey, Shravaan", with a pause, it fired on
"Hey," alone, 1.5 s before the wake head, and ended an enrolment. So:

  - a wake waits WAKE_WAITS_FRAMES for a help on the same words;
  - a help waits HELP_WAITS_FRAMES for a wake that follows it.

Both, and it is one Wake, carrying the verdict, sent from the HELP pre-roll.
The wake head is the specific one, so the pair is almost always the wake
phrase, and sending the phrase is what that costs; if it was a call for help
after all, the table still reads it, so help wins the conflict the way ADR
0015 §5 says it must. Help alone is reported 1.6 s later than it could be,
and loses nothing: the audio is in the ring.

WHILE ENROLLING, THE PAIR IS A TAKE, because the person was just asked to say
the phrase. That has one cost, stated: a real call for help followed within
1.6 s by the wake phrase, during an enrolment the person started, counts as
a take, and the microphone stays shut. Help on its own is reported as help,
and the gate ends the enrolment when it opens the stream for it.

ENROLMENT TAKES ARE WAKE DETECTIONS. The voiceprint is compared against wake
clips, so it is made of wake clips, cut the same way (ADR 0015 §8,
text-dependent). While enrolling, a detection of the wake phrase is a take and
not a wake.

A HELP NEVER ENDS AN ENROLMENT HERE. Whether it should depends on whether the
server already heard the words, and only the gate knows what was sent. Found
live on 2026-09-19: a help this engine ended enrolments for had been heard in
the stream before the enrolment began. See gate.py.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable

import numpy as np

from .detector import FRAME_BYTES, FRAME_S, Detection, Detector
from .events import EnrolFailed, EnrolTake, Enrolled, Event, Help, Wake
from .ring import FrameRing

#: Room echo and the player's own buffer, after the last sample we know of.
ECHO_TAIL_S = 0.5
#: Enough for the longest thing anything asks for: a help pre-roll, a wake
#: clip, and the frames that arrive while a detection waits for its peak.
RING_S = 6.0

DEFAULT_TAKES = 3
#: How long a wake waits for a help on the same words. The help head crossed
#: two frames after the wake head (see above); four is that with room.
WAKE_WAITS_FRAMES = 4
#: How long a help waits for a wake that follows it: "Hey," fired the help head
#: 1.5 s before "Hey, Shravaan" finished. 1.6 s, measured on one voice.
HELP_WAITS_FRAMES = 20
DEFAULT_ENROL_TIMEOUT_S = 60.0


@dataclass
class _Enrolment:
    takes: int
    deadline: int
    got: list[np.ndarray]


class WakeEngine:
    def __init__(
        self,
        detector: Detector,
        voice=None,
        *,
        clock: Callable[[], float] = time.monotonic,
        log: Callable[..., None] | None = None,
    ) -> None:
        self.detector = detector
        #: A VoiceCheck, or None when this device does not verify.
        self.voice = voice
        self._ring = FrameRing(round(RING_S / FRAME_S))
        self._clock = clock
        self._log = log or (lambda msg, **extra: None)
        self._enrol: _Enrolment | None = None
        self._playout_end = 0.0
        #: Detections waiting for one of the other kind, and when each kind came.
        self._pending: list[Detection] = []
        self._first_help: int | None = None
        self._first_wake: int | None = None

    # ── the microphone ────────────────────────────────────────────────────

    def feed(self, frame: bytes) -> list[Event]:
        if len(frame) != FRAME_BYTES:
            raise ValueError(f"a frame is {FRAME_BYTES} bytes (80 ms at 16 kHz), got {len(frame)}")
        index = self._ring.push(frame)
        events: list[Event] = []
        for d in self.detector.push(index, frame):
            self._pending.append(d)
            if d.kind == "help" and self._first_help is None:
                self._first_help = index
            if d.kind == "wake" and self._first_wake is None:
                self._first_wake = index
        wake_done = self._first_wake is not None and index - self._first_wake >= WAKE_WAITS_FRAMES
        help_done = (
            self._first_wake is None
            and self._first_help is not None
            and index - self._first_help >= HELP_WAITS_FRAMES
        )
        if wake_done or help_done:
            events.extend(self._resolve(self._pending))
            self._pending, self._first_help, self._first_wake = [], None, None
        if self._enrol is not None and index >= self._enrol.deadline:
            events.append(self._end_enrolment("timeout"))
        return events

    def _resolve(self, found: list[Detection]) -> list[Event]:
        helps = [d for d in found if d.kind == "help"]
        wakes = [d for d in found if d.kind == "wake"]
        wake = max(wakes, key=lambda d: d.score) if wakes else None
        if wake is not None and self.speaking:
            self._log("wake phrase heard while the device was speaking -- ignored", phrase=wake.phrase, score=round(wake.score, 3))
            wake = None
        if wake is not None and self._enrol is not None:
            return self._take(wake)
        if wake is not None:
            if helps:
                help_ = max(helps, key=lambda d: d.score)
                self._log("a help phrase on the same words as the wake phrase -- sending the phrase too",
                          wake=round(wake.score, 3), help=round(help_.score, 3))
                return [Wake(wake.phrase, round(wake.score, 4), min(help_.send_from, wake.send_from),
                             self._verdict(wake), with_help=True)]
            return [Wake(wake.phrase, round(wake.score, 4), wake.send_from, self._verdict(wake))]
        if helps:
            d = max(helps, key=lambda d: d.score)
            return [Help(d.phrase, round(d.score, 4), d.send_from, d.peak)]
        return []

    def frames_since(self, index: int) -> list[bytes]:
        return self._ring.since(index)

    @property
    def next_index(self) -> int:
        return self._ring.next_index

    def _clip(self, d: Detection) -> np.ndarray:
        return np.frombuffer(self._ring.between(d.clip_start, d.phrase_end), dtype=np.int16)

    def _verdict(self, d: Detection) -> dict[str, object] | None:
        if self.voice is None:
            return None
        try:
            return self.voice.verdict(self._clip(d))
        except Exception as err:  # noqa: BLE001 - a failed check is no verdict, never a non-match
            self._log("voice check failed -- the wake goes without a verdict", err=f"{type(err).__name__}: {err}")
            return None

    # ── what the device is playing ────────────────────────────────────────

    def note_playback(self, n_bytes: int, rate: int) -> None:
        """Speech arrived for the player. Laid end to end from now, like the
        server's own estimate of when a reply has finished playing."""
        now = self._clock()
        self._playout_end = max(self._playout_end, now) + n_bytes / 2 / rate

    def playback_cleared(self) -> None:
        self._playout_end = self._clock()

    @property
    def speaking(self) -> bool:
        return self._clock() < self._playout_end + ECHO_TAIL_S

    # ── enrolment ─────────────────────────────────────────────────────────

    @property
    def enrolling(self) -> bool:
        return self._enrol is not None

    def start_enrolment(self, takes: int = DEFAULT_TAKES, timeout_s: float = DEFAULT_ENROL_TIMEOUT_S) -> str | None:
        """None if started; otherwise why not."""
        if self.voice is None:
            return "no_voice_model"
        if self._enrol is not None:
            return "already_enrolling"
        takes = max(1, min(int(takes), 10))
        self._enrol = _Enrolment(takes, self._ring.next_index + round(timeout_s / FRAME_S), [])
        self._log("enrolment started", takes=takes, timeout_s=timeout_s)
        return None

    def cancel_enrolment(self, reason: str) -> EnrolFailed | None:
        return self._end_enrolment(reason) if self._enrol is not None else None

    def _end_enrolment(self, reason: str) -> EnrolFailed:
        assert self._enrol is not None
        got = len(self._enrol.got)
        self._enrol = None
        self._log("enrolment ended without a voiceprint", reason=reason, takes=got)
        return EnrolFailed(reason, got)

    def _take(self, d: Detection) -> list[Event]:
        assert self._enrol is not None and self.voice is not None
        try:
            emb = self.voice.embed(self._clip(d))
        except Exception as err:  # noqa: BLE001 - one bad take is not the end of enrolment
            self._log("enrolment take could not be embedded -- say it again", err=f"{type(err).__name__}: {err}")
            return []
        self._enrol.got.append(emb)
        n, of = len(self._enrol.got), self._enrol.takes
        if n < of:
            return [EnrolTake(n, of)]
        takes = self._enrol.got
        self._enrol = None
        vp = self.voice.enrol(takes)
        weakest = min(float(np.dot(t, vp.embedding)) for t in takes)
        self._log("voice enrolled", takes=n, weakest_take=round(weakest, 3), model=vp.model)
        return [EnrolTake(n, of), Enrolled(n, round(weakest, 4))]

    def forget_voice(self) -> bool | None:
        """None when this device does not verify; otherwise whether there was a
        voiceprint to delete."""
        if self.voice is None:
            return None
        if self._enrol is not None:
            self._end_enrolment("forgotten")
        return self.voice.forget()
