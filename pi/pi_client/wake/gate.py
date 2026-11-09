"""The microphone gate: what leaves the device, and when (ADR 0015 §2, §3, §5).

Pure: every call returns what to send, in order, and sends nothing itself.
So the Pi client can put it on the socket and a test can read it.
`ai/scripts/device-client.ts` is the same gate in TypeScript, driving the
engine as a child process, and follows this file.

  shut      every frame is fed to the engine, and none is sent
  woken     `wake` goes out, then the ring from `send_from`, then every frame
  asleep    the server said `sleep`, and the gate shuts again

WHATEVER THE SERVER SAID LAST IS WHAT THE GATE DOES. `listen` opens it, after
a reminder, when nobody said the phrase; `sleep` shuts it.

IT FAILS OPEN. An engine that throws is a detector that can no longer hear
"help", so the gate opens for good, says so, and answers every later `sleep`
with a fresh `wake`: the device streams all day, as it did before any of this
(§5, open question 5). Each `sleep` then costs one ASR reconnect, which is
the price of keeping help working, and it is logged every time.

A HELP THE SERVER ALREADY HEARD IS NOT SENT AGAIN. Found live on 2026-09-19,
on a laptop with its speakers on: the help head fired on the companion's own
voice reading out the enrolment instructions ("say Hey Shravaan three
times"). A help is reported 1.6 s after its peak, because it waits for a wake
(engine.py), so it arrived after the server had put the microphone to sleep
and asked for the takes. It ended enrolments 0.7 and 1.4 s after they began,
with no takes, and opened the stream; the model heard the person saying the
phrase, and asked for it again, round and round. Between enrolments, the same
late helps reopened the stream within a second of three sleeps out of five.

Those words were in the stream, so the server had them, and judged them the
way it judged everything before the wake word existed. So a help whose peak
frame was sent is logged and dropped: it opens nothing, and ends no
enrolment. What that costs, stated: a call for help in the last moment before
a sleep, whose words the server's ASR had not finished with when it closed,
is no longer sent a second time. A help whose words were NOT sent opens the
stream exactly as before, and ends an enrolment, because the takes must not
be streamed.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Callable, Union

from .events import EnrolFailed, EnrolTake, Enrolled, Help, Wake

if TYPE_CHECKING:
    from .engine import WakeEngine

Out = Union[tuple[str, dict[str, object]], tuple[str, bytes]]


class SentFrames:
    """Which frames went to the server: stretches [start, end), newest last,
    with no end while the stream is open. A help is reported at most ~2 s
    after its peak, so the last few stretches are all it can be in."""

    KEEP = 8

    def __init__(self) -> None:
        self._spans: list[tuple[int, int | None]] = []

    def opened(self, start: int) -> None:
        self._spans.append((start, None))
        del self._spans[: -self.KEEP]

    def closed(self, end: int) -> None:
        if self._spans and self._spans[-1][1] is None:
            self._spans[-1] = (self._spans[-1][0], end)

    def __contains__(self, index: int) -> bool:
        return any(s <= index and (e is None or index < e) for s, e in self._spans)


class Gate:
    def __init__(self, engine: "WakeEngine | None", log: Callable[..., None], tts_rate: int = 24000) -> None:
        self.engine = engine
        self._log = log
        self._tts_rate = tts_rate
        #: A device without an engine streams all day, as every device did.
        self.open = engine is None
        self.failed = False
        self.sent = SentFrames()

    def hello_fields(self, say: str | None) -> dict[str, object]:
        """What `hello` adds. Nothing at all without an engine."""
        if self.engine is None:
            return {}
        fields: dict[str, object] = {"listen": "on_wake"}
        if self.engine.voice is not None:
            fields["voice_id"] = {"enrolled": self.engine.voice.enrolled, "phrase": say}
        return fields

    # ── the microphone ────────────────────────────────────────────────────

    def on_frame(self, frame: bytes) -> list[Out]:
        out: list[Out] = []
        if self.engine is not None and not self.failed:
            before = self.engine.next_index
            try:
                events = self.engine.feed(frame)
            except Exception as err:  # noqa: BLE001 - see "IT FAILS OPEN"
                return self._fail_open(f"{type(err).__name__}: {err}", frame)
            for ev in events:
                out += self._event(ev, before)
        if self.open:
            out.append(("audio", frame))
        return out

    def _event(self, ev, current: int) -> list[Out]:
        if isinstance(ev, (Wake, Help)):
            trigger = "wake_word" if isinstance(ev, Wake) else "help_phrase"
            wake: dict[str, object] = {"type": "wake", "trigger": trigger, "phrase": ev.phrase}
            if isinstance(ev, Wake) and ev.voice is not None:
                wake["voice"] = ev.voice
            if self.open:
                # Already streaming: help is already heard. A wake still says
                # whose voice it was, which is how a conversation changes hands.
                if isinstance(ev, Wake) and ev.voice is not None:
                    return [("json", wake)]
                return []
            if isinstance(ev, Help) and ev.peak in self.sent:
                self._log("help phrase already sent -- the server heard it", score=ev.score)
                return []
            assert self.engine is not None
            out: list[Out] = []
            if self.engine.enrolling:
                # The stream is opening, so the takes would be streamed.
                ended = self.engine.cancel_enrolment("help")
                if ended is not None:
                    out += self._event(ended, current)
            self.open = True
            self._log(
                "woken" if trigger == "wake_word" else "help phrase heard -- opening the stream",
                phrase=ev.phrase,
                score=ev.score,
                voice=wake.get("voice"),
                # The phrase is in what is sent: a help phrase on the same words.
                with_help=isinstance(ev, Wake) and ev.with_help,
            )
            backlog = self.engine.frames_since(ev.send_from)[: max(0, current - ev.send_from)]
            self.sent.opened(current - len(backlog))
            return [*out, ("json", wake), *(("audio", f) for f in backlog)]
        if isinstance(ev, EnrolTake):
            return [("json", {"type": "voice_enrolment", "status": "take", "n": ev.n, "of": ev.of})]
        if isinstance(ev, Enrolled):
            return [("json", {"type": "voice_enrolment", "status": "done", "takes": ev.takes, "weakest_take": ev.weakest_take})]
        if isinstance(ev, EnrolFailed):
            return [("json", {"type": "voice_enrolment", "status": "failed", "reason": ev.reason, "takes": ev.takes})]
        return []

    def _fail_open(self, why: str, frame: bytes) -> list[Out]:
        self.failed = True
        self._log("WAKE DETECTOR FAILED -- streaming everything so help is still heard", err=why)
        out: list[Out] = []
        if not self.open:
            out.append(("json", {"type": "wake", "trigger": "detector_down"}))
        self.open = True
        out.append(("audio", frame))
        return out

    # ── the server ────────────────────────────────────────────────────────

    def on_server(self, msg: dict[str, object]) -> list[Out]:
        kind = msg.get("type")
        if kind == "listen":
            if not self.open and self.engine is not None:
                self.sent.opened(self.engine.next_index)
            self.open = True
            if self.engine is not None and self.engine.enrolling:
                # The conversation took the microphone back (a reminder, most
                # likely). The takes would now be streamed, so stop taking them.
                ended = self.engine.cancel_enrolment("interrupted")
                return self._event(ended, 0) if ended else []
            return []
        if kind == "sleep":
            if self.engine is None:
                return []
            if self.failed:
                self._log("asked to sleep with the detector down -- waking straight back up")
                return [("json", {"type": "wake", "trigger": "detector_down"})]
            if self.open:
                self.sent.closed(self.engine.next_index)
            self.open = False
            return []
        if kind == "enrol_voice":
            if self.engine is None:
                return [("json", {"type": "voice_enrolment", "status": "failed", "reason": "no_detector", "takes": 0})]
            refused = self.engine.start_enrolment(takes=int(msg.get("takes") or 3))  # type: ignore[arg-type]
            if refused is not None:
                return [("json", {"type": "voice_enrolment", "status": "failed", "reason": refused, "takes": 0})]
            return []
        if kind == "forget_voice":
            existed = self.engine.forget_voice() if self.engine is not None else None
            return [("json", {"type": "voice_forgotten", "existed": bool(existed), "verifies": existed is not None})]
        if kind == "clear_audio" and self.engine is not None:
            self.engine.playback_cleared()
        return []

    def on_playback(self, n_bytes: int) -> None:
        if self.engine is not None:
            self.engine.note_playback(n_bytes, self._tts_rate)
