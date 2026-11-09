"""The engine: what a detection turns into, what the device's own voice may not
do, and enrolment. The scorer and the voice model are fakes."""

from __future__ import annotations

import numpy as np
import pytest

from pi_client.wake.detector import FRAME_BYTES, FRAME_S, WAKE_CLIP_FRAMES, WARMUP_FRAMES, Detector, PhraseSpec
from pi_client.wake.engine import ECHO_TAIL_S, WakeEngine
from pi_client.wake.events import EnrolFailed, EnrolTake, Enrolled, Help, Wake
from pi_client.voice.voiceprint import VoiceCheck, VoiceprintFile


class Scripted:
    def __init__(self) -> None:
        self.script: dict[str, dict[int, float]] = {"hey-shravaan": {}, "help": {}}
        self.n = 0

    def say(self, name: str, at: int, *scores: float) -> None:
        for k, s in enumerate(scores):
            self.script[name][at + k] = s

    def __call__(self, frame: bytes) -> dict[str, float]:
        out = {k: v.get(self.n, 0.0) for k, v in self.script.items()}
        self.n += 1
        return out


def frame(i: int) -> bytes:
    """A frame that says which one it is: every sample is its number."""
    return np.full(FRAME_BYTES // 2, i, dtype=np.int16).tobytes()


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


class FakeEmbedder:
    """The embedding is the clip's mean sample value, on a unit circle, so a
    test can tell which frames it was handed and steer the score."""

    name = "fake-embedder"

    def __init__(self) -> None:
        self.clips: list[np.ndarray] = []
        self.fail = False
        self.angle_of = lambda clip: 0.0

    def embed(self, pcm: np.ndarray) -> np.ndarray:
        if self.fail:
            raise RuntimeError("model crashed")
        self.clips.append(pcm)
        a = self.angle_of(pcm)
        return np.array([np.cos(a), np.sin(a)], dtype=np.float32)


def make(tmp_path, *, voice: bool = True):
    scorer = Scripted()
    clock = Clock()
    emb = FakeEmbedder()
    check = VoiceCheck(emb, VoiceprintFile(tmp_path / "vp.npz"), threshold=0.5) if voice else None
    engine = WakeEngine(
        Detector([PhraseSpec("hey-shravaan", "wake", 0.5), PhraseSpec("help", "help", 0.3)], scorer),
        check,
        clock=clock,
    )
    return engine, scorer, clock, emb


def feed(engine: WakeEngine, frames: range):
    out = []
    for i in frames:
        out += engine.feed(frame(i))
    return out


def enrol_person(engine, scorer, start: int, takes: int = 3):
    """Say the phrase `takes` times, 2 s apart, from frame `start`."""
    assert engine.start_enrolment(takes=takes) is None
    for k in range(takes):
        scorer.say("hey-shravaan", start + 25 * k, 0.9, 0.1)
    return feed(engine, range(engine.next_index, start + 25 * takes + 5))


# ── wakes ──────────────────────────────────────────────────────────────────


def test_a_wake_with_nobody_enrolled_carries_no_verdict(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    [ev] = feed(engine, range(50))
    assert isinstance(ev, Wake) and ev.voice is None
    assert ev.send_from == 39  # the peak's frame (40), less the lag (2), plus one


def test_the_verdict_is_on_the_wake_clip_and_says_which_model(tmp_path):
    engine, scorer, _, emb = make(tmp_path)
    enrol_person(engine, scorer, 30)
    emb.clips.clear()
    t = engine.next_index + 30
    scorer.say("hey-shravaan", t, 0.9, 0.2)
    [ev] = feed(engine, range(engine.next_index, t + 10))
    assert isinstance(ev, Wake)
    assert ev.voice == {"match": True, "score": 1.0, "model": "fake-embedder"}
    # 1.5 s ending where the phrase ended: frames clip_start .. phrase_end-1.
    [clip] = emb.clips
    frames_seen = sorted(set(clip.tolist()))
    assert frames_seen == list(range(ev.send_from - WAKE_CLIP_FRAMES, ev.send_from))


def test_somebody_else_is_a_non_match_with_its_score(tmp_path):
    engine, scorer, _, emb = make(tmp_path)
    enrol_person(engine, scorer, 30)
    emb.angle_of = lambda clip: np.pi / 2  # orthogonal: cosine 0
    t = engine.next_index + 30
    scorer.say("hey-shravaan", t, 0.9, 0.2)
    [ev] = feed(engine, range(engine.next_index, t + 10))
    assert ev.voice["match"] is False and ev.voice["score"] == pytest.approx(0.0, abs=1e-6)


def test_a_check_that_crashes_is_no_verdict_never_a_non_match(tmp_path):
    engine, scorer, _, emb = make(tmp_path)
    enrol_person(engine, scorer, 30)
    emb.fail = True
    t = engine.next_index + 30
    scorer.say("hey-shravaan", t, 0.9, 0.2)
    [ev] = feed(engine, range(engine.next_index, t + 10))
    assert isinstance(ev, Wake) and ev.voice is None


def test_the_ring_hands_back_everything_from_send_from(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    [ev] = feed(engine, range(50))
    sent = engine.frames_since(ev.send_from)
    assert sent[0] == frame(ev.send_from) and sent[-1] == frame(49)


# ── a wake and a help on the same words ────────────────────────────────────


def test_a_help_on_the_wake_phrase_is_one_wake_that_sends_the_phrase(tmp_path):
    # Measured end to end: the help head fired two frames after the wake head
    # on one voice's "Hey Shravaan".
    engine, scorer, _, _ = make(tmp_path)
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    scorer.say("help", 42, 0.8, 0.2)
    [ev] = feed(engine, range(55))
    assert isinstance(ev, Wake) and ev.with_help
    # From the help pre-roll, which includes the phrase, so the table reads it.
    assert ev.send_from == 42 - 25 + 1


def test_the_merged_wake_still_says_whose_voice(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    enrol_person(engine, scorer, 30)
    t = engine.next_index + 30
    scorer.say("hey-shravaan", t, 0.9, 0.2)
    scorer.say("help", t + 1, 0.8, 0.2)
    [ev] = feed(engine, range(engine.next_index, t + 12))
    assert ev.with_help and ev.voice is not None and ev.voice["match"] is True


def test_help_alone_is_help(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    scorer.say("help", 40, 0.9, 0.2)
    [ev] = feed(engine, range(70))
    assert isinstance(ev, Help)


def test_help_then_the_wake_phrase_soon_after_is_one_wake(tmp_path):
    # "Hey, Shravaan", with a pause: the help head fired on "Hey," 1.5 s early.
    engine, scorer, _, _ = make(tmp_path)
    scorer.say("help", 40, 0.5, 0.1)
    scorer.say("hey-shravaan", 58, 0.7, 0.2)
    [ev] = feed(engine, range(75))
    assert isinstance(ev, Wake) and ev.with_help
    assert ev.send_from == 40 - 25 + 1  # the help's pre-roll: everything goes


def test_detections_further_apart_are_two_events(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    scorer.say("help", 40, 0.9, 0.2)
    scorer.say("hey-shravaan", 70, 0.9, 0.2)
    assert [type(e) for e in feed(engine, range(90))] == [Help, Wake]


def test_while_enrolling_help_then_the_phrase_is_a_take(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    assert engine.start_enrolment(takes=2) is None
    scorer.say("help", 40, 0.5, 0.1)
    scorer.say("hey-shravaan", 58, 0.7, 0.2)
    assert feed(engine, range(75)) == [EnrolTake(1, 2)]
    assert engine.enrolling


def test_while_enrolling_the_pair_is_a_take(tmp_path):
    # The person was asked to say the phrase. The wake head is the specific one.
    engine, scorer, _, _ = make(tmp_path)
    assert engine.start_enrolment(takes=2) is None
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    scorer.say("help", 41, 0.9, 0.2)
    assert feed(engine, range(55)) == [EnrolTake(1, 2)]
    assert engine.enrolling


# ── the device's own voice ─────────────────────────────────────────────────


def test_the_device_saying_the_phrase_does_not_wake_it(tmp_path):
    engine, scorer, clock, _ = make(tmp_path)
    engine.note_playback(24000 * 2 * 3, 24000)  # three seconds of reply
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    assert feed(engine, range(50)) == []


def test_it_wakes_again_once_the_reply_and_its_echo_have_played(tmp_path):
    engine, scorer, clock, _ = make(tmp_path)
    engine.note_playback(24000 * 2 * 3, 24000)
    clock.t += 3 + ECHO_TAIL_S + 0.01
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    [ev] = feed(engine, range(50))
    assert isinstance(ev, Wake)


def test_playout_is_laid_end_to_end(tmp_path):
    engine, _, clock, _ = make(tmp_path)
    engine.note_playback(24000 * 2, 24000)
    engine.note_playback(24000 * 2, 24000)
    clock.t += 1.9
    assert engine.speaking
    clock.t += 0.2 + ECHO_TAIL_S
    assert not engine.speaking


def test_a_barge_in_ends_the_guard(tmp_path):
    engine, scorer, clock, _ = make(tmp_path)
    engine.note_playback(24000 * 2 * 10, 24000)
    engine.playback_cleared()
    clock.t += ECHO_TAIL_S + 0.01
    scorer.say("hey-shravaan", 40, 0.9, 0.2)
    assert [type(e) for e in feed(engine, range(50))] == [Wake]


def test_help_is_heard_even_over_the_device_s_own_voice(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    engine.note_playback(24000 * 2 * 10, 24000)
    scorer.say("help", 40, 0.9, 0.2)
    [ev] = feed(engine, range(70))
    assert isinstance(ev, Help) and ev.send_from < 40


# ── enrolment ──────────────────────────────────────────────────────────────


def test_enrolment_is_made_of_wake_clips_and_they_are_not_wakes(tmp_path):
    engine, scorer, _, emb = make(tmp_path)
    events = enrol_person(engine, scorer, 30, takes=3)
    assert events == [EnrolTake(1, 3), EnrolTake(2, 3), EnrolTake(3, 3), Enrolled(3, 1.0)]
    assert len(emb.clips) == 3
    assert engine.voice.enrolled and not engine.enrolling
    assert (tmp_path / "vp.npz").exists()


def test_enrolment_times_out_and_keeps_the_old_voiceprint(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    enrol_person(engine, scorer, 30)
    before = (tmp_path / "vp.npz").read_bytes()
    assert engine.start_enrolment(takes=3, timeout_s=2.0) is None
    start = engine.next_index
    scorer.say("hey-shravaan", start + 3, 0.9, 0.1)
    events = feed(engine, range(start, start + round(2.0 / FRAME_S) + 2))
    assert events[-1] == EnrolFailed("timeout", 1)
    assert (tmp_path / "vp.npz").read_bytes() == before
    assert engine.voice.enrolled


def test_help_while_enrolling_is_help_and_the_gate_decides(tmp_path):
    # Whether it ends the enrolment depends on what was sent (gate.py).
    engine, scorer, _, _ = make(tmp_path)
    assert engine.start_enrolment() is None
    scorer.say("help", 40, 0.9, 0.1)
    [ev] = feed(engine, range(70))
    assert ev == Help("help", 0.9, ev.send_from, peak=40)
    assert engine.enrolling


def test_the_device_s_own_voice_is_not_enrolled(tmp_path):
    engine, scorer, _, emb = make(tmp_path)
    assert engine.start_enrolment() is None
    engine.note_playback(24000 * 2 * 10, 24000)  # the companion reading the instructions
    scorer.say("hey-shravaan", 40, 0.9, 0.1)
    assert feed(engine, range(50)) == []
    assert emb.clips == []


def test_enrolment_needs_a_voice_model_and_only_runs_once_at_a_time(tmp_path):
    engine, _, _, _ = make(tmp_path, voice=False)
    assert engine.start_enrolment() == "no_voice_model"
    engine, _, _, _ = make(tmp_path)
    assert engine.start_enrolment() is None
    assert engine.start_enrolment() == "already_enrolling"


def test_forgetting_deletes_the_file_and_ends_an_enrolment(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    enrol_person(engine, scorer, 30)
    engine.start_enrolment()
    assert engine.forget_voice() is True
    assert not (tmp_path / "vp.npz").exists()
    assert not engine.enrolling and not engine.voice.enrolled
    assert engine.forget_voice() is False
    no_voice, _, _, _ = make(tmp_path, voice=False)
    assert no_voice.forget_voice() is None


def test_a_frame_of_the_wrong_size_is_refused(tmp_path):
    engine, _, _, _ = make(tmp_path)
    with pytest.raises(ValueError):
        engine.feed(bytes(100))


def test_warmup_frames_are_real_frames(tmp_path):
    engine, scorer, _, _ = make(tmp_path)
    scorer.say("hey-shravaan", WARMUP_FRAMES - 1, 0.9, 0.2)
    assert feed(engine, range(WARMUP_FRAMES + 3)) == []
