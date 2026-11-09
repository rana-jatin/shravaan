"""The gate: what leaves the device, in what order, and what failing open does."""

from __future__ import annotations

import numpy as np

from pi_client.wake.detector import FRAME_BYTES, Detector, PhraseSpec
from pi_client.wake.engine import WakeEngine
from pi_client.wake.gate import Gate
from pi_client.voice.voiceprint import VoiceCheck, VoiceprintFile


class Scripted:
    def __init__(self) -> None:
        self.script: dict[str, dict[int, float]] = {"hey-shravaan": {}, "help": {}}
        self.n = 0
        self.crash_at: int | None = None

    def say(self, name: str, at: int, *scores: float) -> None:
        for k, s in enumerate(scores):
            self.script[name][at + k] = s

    def __call__(self, frame: bytes) -> dict[str, float]:
        if self.crash_at is not None and self.n >= self.crash_at:
            raise RuntimeError("onnxruntime fell over")
        out = {k: v.get(self.n, 0.0) for k, v in self.script.items()}
        self.n += 1
        return out


class Unit:
    name = "unit"

    def embed(self, pcm):
        return np.array([1.0, 0.0], dtype=np.float32)


def frame(i: int) -> bytes:
    return np.full(FRAME_BYTES // 2, i, dtype=np.int16).tobytes()


def make(tmp_path, voice: bool = False):
    scorer = Scripted()
    check = VoiceCheck(Unit(), VoiceprintFile(tmp_path / "vp.npz")) if voice else None
    engine = WakeEngine(
        Detector([PhraseSpec("hey-shravaan", "wake", 0.5), PhraseSpec("help", "help", 0.3)], scorer), check
    )
    return Gate(engine, log=lambda *a, **k: None), scorer


def run(gate: Gate, frames: range):
    out = []
    for i in frames:
        out += gate.on_frame(frame(i))
    return out


def audio_indices(out) -> list[int]:
    return [int(np.frombuffer(p, dtype=np.int16)[0]) for kind, p in out if kind == "audio"]


def jsons(out) -> list[dict]:
    return [p for kind, p in out if kind == "json"]


def test_nothing_leaves_before_the_wake(tmp_path):
    gate, _ = make(tmp_path)
    assert run(gate, range(60)) == []


def test_a_wake_sends_the_message_then_the_audio_after_the_phrase_in_order(tmp_path):
    gate, scorer = make(tmp_path)
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    out = run(gate, range(50))
    assert out[0] == ("json", {"type": "wake", "trigger": "wake_word", "phrase": "hey-shravaan"})
    # The peak was frame 40; the phrase ended at 39; frame 41 is when it was
    # reported. 39 onward leaves, nothing before it, nothing twice.
    assert audio_indices(out) == list(range(39, 50))


def test_help_opens_the_stream_with_the_phrase_in_it(tmp_path):
    gate, scorer = make(tmp_path)
    scorer.say("help", 40, 0.9, 0.2)
    out = run(gate, range(70))
    assert jsons(out) == [{"type": "wake", "trigger": "help_phrase", "phrase": "help"}]
    sent = audio_indices(out)
    assert sent[0] < 40 - 20 and sent == list(range(sent[0], 70))


def test_sleep_shuts_it_and_listen_opens_it(tmp_path):
    gate, scorer = make(tmp_path)
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    run(gate, range(50))
    assert gate.on_server({"type": "sleep"}) == []
    assert run(gate, range(50, 60)) == []
    assert gate.on_server({"type": "listen"}) == []
    assert audio_indices(run(gate, range(60, 62))) == [60, 61]


def test_a_wake_while_streaming_says_whose_voice_and_nothing_else(tmp_path):
    gate, scorer = make(tmp_path, voice=True)
    gate.engine.voice.enrol([np.array([1.0, 0.0], dtype=np.float32)])
    gate.on_server({"type": "listen"})
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    out = run(gate, range(50))
    [wake] = jsons(out)
    assert wake["voice"] == {"match": True, "score": 1.0, "model": "unit"}
    assert audio_indices(out) == list(range(50))  # no backlog re-sent


def test_help_while_streaming_sends_nothing_extra(tmp_path):
    gate, scorer = make(tmp_path)
    gate.on_server({"type": "listen"})
    scorer.say("help", 40, 0.9, 0.2)
    out = run(gate, range(50))
    assert jsons(out) == [] and audio_indices(out) == list(range(50))


def test_a_detector_that_crashes_fails_open_and_stays_open(tmp_path):
    gate, scorer = make(tmp_path)
    scorer.crash_at = 30
    out = run(gate, range(40))
    assert jsons(out) == [{"type": "wake", "trigger": "detector_down"}]
    assert audio_indices(out) == list(range(30, 40))
    # Every sleep is answered with a wake: help must still be heard.
    assert gate.on_server({"type": "sleep"}) == [("json", {"type": "wake", "trigger": "detector_down"})]
    assert audio_indices(run(gate, range(40, 42))) == [40, 41]


def test_without_an_engine_it_streams_all_day_and_says_nothing_new(tmp_path):
    gate = Gate(None, log=lambda *a, **k: None)
    assert gate.hello_fields("Hey Shravaan") == {}
    assert audio_indices(gate.on_frame(frame(0))) == [0]
    assert gate.on_server({"type": "sleep"}) == []
    assert gate.on_server({"type": "enrol_voice", "takes": 3}) == [
        ("json", {"type": "voice_enrolment", "status": "failed", "reason": "no_detector", "takes": 0})
    ]


def test_hello_says_on_wake_and_whether_a_voice_is_enrolled(tmp_path):
    gate, _ = make(tmp_path)
    assert gate.hello_fields("Hey Shravaan") == {"listen": "on_wake"}
    gate, _ = make(tmp_path, voice=True)
    assert gate.hello_fields("Hey Shravaan") == {
        "listen": "on_wake",
        "voice_id": {"enrolled": False, "phrase": "Hey Shravaan"},
    }


def test_enrolment_over_the_protocol(tmp_path):
    gate, scorer = make(tmp_path, voice=True)
    assert gate.on_server({"type": "enrol_voice", "takes": 2}) == []
    scorer.say("hey-shravaan", 30, 0.9, 0.1)
    scorer.say("hey-shravaan", 55, 0.9, 0.1)
    out = run(gate, range(70))
    assert jsons(out) == [
        {"type": "voice_enrolment", "status": "take", "n": 1, "of": 2},
        {"type": "voice_enrolment", "status": "take", "n": 2, "of": 2},
        {"type": "voice_enrolment", "status": "done", "takes": 2, "weakest_take": 1.0},
    ]
    assert audio_indices(out) == []  # the takes never leave the device


def test_help_during_an_enrolment_ends_it_and_opens_the_stream(tmp_path):
    gate, scorer = make(tmp_path, voice=True)
    gate.on_server({"type": "enrol_voice", "takes": 3})
    scorer.say("help", 40, 0.9, 0.2)
    out = run(gate, range(70))
    assert jsons(out) == [
        {"type": "voice_enrolment", "status": "failed", "reason": "help", "takes": 0},
        {"type": "wake", "trigger": "help_phrase", "phrase": "help"},
    ]
    assert audio_indices(out)[0] < 40 and not gate.engine.enrolling


def test_a_help_the_server_already_heard_is_not_sent_again(tmp_path):
    # Live, 2026-09-19: a help is reported 1.6 s after its peak, and these
    # peaked while the stream was open, then reopened it just after a sleep.
    gate, scorer = make(tmp_path)
    gate.on_server({"type": "listen"})
    scorer.say("help", 40, 0.9, 0.2)
    run(gate, range(45))
    gate.on_server({"type": "sleep"})
    assert run(gate, range(45, 80)) == []


def test_a_help_in_a_stream_the_wake_phrase_opened_was_heard(tmp_path):
    gate, scorer = make(tmp_path)
    scorer.say("hey-shravaan", 30, 0.9, 0.2)
    scorer.say("help", 45, 0.9, 0.2)
    run(gate, range(50))
    gate.on_server({"type": "sleep"})
    assert run(gate, range(50, 80)) == []


def test_a_help_whose_words_were_not_sent_still_opens_the_stream(tmp_path):
    gate, scorer = make(tmp_path)
    gate.on_server({"type": "listen"})
    run(gate, range(38))
    gate.on_server({"type": "sleep"})
    scorer.say("help", 40, 0.9, 0.2)
    out = run(gate, range(38, 80))
    assert jsons(out) == [{"type": "wake", "trigger": "help_phrase", "phrase": "help"}]


def test_the_companion_reading_the_instructions_does_not_end_the_enrolment(tmp_path):
    # Live, 2026-09-19: the help head fired on "say Hey Shravaan three times",
    # coming out of the laptop's speakers while the conversation was streaming,
    # and ended three enrolments with no takes.
    gate, scorer = make(tmp_path, voice=True)
    gate.on_server({"type": "listen"})
    scorer.say("help", 30, 0.9, 0.2)
    run(gate, range(40))
    gate.on_server({"type": "sleep"})
    gate.on_server({"type": "enrol_voice", "takes": 2})
    scorer.say("hey-shravaan", 60, 0.9, 0.1)
    scorer.say("hey-shravaan", 85, 0.9, 0.1)
    out = run(gate, range(40, 100))
    assert jsons(out) == [
        {"type": "voice_enrolment", "status": "take", "n": 1, "of": 2},
        {"type": "voice_enrolment", "status": "take", "n": 2, "of": 2},
        {"type": "voice_enrolment", "status": "done", "takes": 2, "weakest_take": 1.0},
    ]
    assert audio_indices(out) == []


def test_the_server_opening_the_microphone_ends_an_enrolment(tmp_path):
    gate, _ = make(tmp_path, voice=True)
    gate.on_server({"type": "enrol_voice", "takes": 3})
    assert gate.on_server({"type": "listen"}) == [
        ("json", {"type": "voice_enrolment", "status": "failed", "reason": "interrupted", "takes": 0})
    ]


def test_enrolment_on_a_device_with_no_speaker_model_is_refused(tmp_path):
    gate, _ = make(tmp_path)
    assert gate.on_server({"type": "enrol_voice"}) == [
        ("json", {"type": "voice_enrolment", "status": "failed", "reason": "no_voice_model", "takes": 0})
    ]


def test_forget_answers_whether_there_was_anything(tmp_path):
    gate, _ = make(tmp_path, voice=True)
    gate.engine.voice.enrol([np.array([1.0, 0.0], dtype=np.float32)])
    assert gate.on_server({"type": "forget_voice"}) == [("json", {"type": "voice_forgotten", "existed": True, "verifies": True})]
    assert gate.on_server({"type": "forget_voice"}) == [("json", {"type": "voice_forgotten", "existed": False, "verifies": True})]
    no_voice, _ = make(tmp_path)
    assert no_voice.on_server({"type": "forget_voice"}) == [("json", {"type": "voice_forgotten", "existed": False, "verifies": False})]


def test_the_device_s_own_reply_cannot_wake_it(tmp_path):
    gate, scorer = make(tmp_path)
    gate.on_playback(24000 * 2 * 5)
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    assert run(gate, range(50)) == []
