"""The detector's arithmetic: when a score becomes a detection, and which frames
it names. No model: the scorer returns what each test scripts."""

from __future__ import annotations

import pytest

from pi_client.wake.detector import (
    FRAME_BYTES,
    HELP_PREROLL_FRAMES,
    PEAK_FRAMES,
    PHRASE_END_LAG,
    REFRACTORY_FRAMES,
    WAKE_CLIP_FRAMES,
    WARMUP_FRAMES,
    Detector,
    PhraseSpec,
)
from pi_client.wake.ring import FrameRing

SILENT = bytes(FRAME_BYTES)


class Scripted:
    """Frame n scores `script[name].get(n, 0.0)`."""

    def __init__(self, script: dict[str, dict[int, float]]) -> None:
        self.script = script
        self.n = 0

    def __call__(self, frame: bytes) -> dict[str, float]:
        out = {name: s.get(self.n, 0.0) for name, s in self.script.items()}
        self.n += 1
        return out


def run(det: Detector, frames: int):
    found = []
    for i in range(frames):
        for d in det.push(i, SILENT):
            found.append((i, d))
    return found


def at(start: int, *scores: float) -> dict[int, float]:
    return {start + k: s for k, s in enumerate(scores)}


WAKE = PhraseSpec("hey-shravaan", "wake", 0.5)
OKAY = PhraseSpec("okay-shravaan", "wake", 0.5)
HELP = PhraseSpec("help", "help", 0.3)


def test_nothing_fires_while_the_features_are_still_their_startup_noise():
    det = Detector([WAKE], Scripted({"hey-shravaan": {i: 0.99 for i in range(WARMUP_FRAMES)}}))
    assert run(det, WARMUP_FRAMES + 5) == []


def test_a_crossing_is_followed_to_its_peak_and_reported_when_it_falls():
    t = 40
    det = Detector([WAKE], Scripted({"hey-shravaan": at(t, 0.3, 0.6, 0.9, 0.7, 0.2)}))
    [(reported_at, d)] = run(det, 60)
    assert d.peak == t + 2
    assert d.score == pytest.approx(0.9)
    assert reported_at == t + 3  # the first frame that fell
    assert d.phrase_end == d.peak - PHRASE_END_LAG + 1
    assert d.send_from == d.phrase_end  # a wake never sends its own phrase
    assert d.clip_start == d.phrase_end - WAKE_CLIP_FRAMES


def test_a_score_still_rising_is_reported_once_the_wait_runs_out():
    t = 40
    rising = [0.5 + 0.05 * k for k in range(PEAK_FRAMES + 3)]
    det = Detector([WAKE], Scripted({"hey-shravaan": at(t, *rising)}))
    [(reported_at, d)] = run(det, 60)
    assert reported_at == t + PEAK_FRAMES
    assert d.peak == t + PEAK_FRAMES


def test_below_the_threshold_nothing_fires():
    det = Detector([WAKE], Scripted({"hey-shravaan": at(40, 0.49, 0.49, 0.49)}))
    assert run(det, 60) == []


def test_one_phrase_is_one_wake_and_the_next_waits_out_the_refractory_time():
    t = 40
    script = {**at(t, 0.9, 0.2), **at(t + 5, 0.9, 0.2), **at(t + REFRACTORY_FRAMES + 2, 0.9, 0.2)}
    det = Detector([WAKE], Scripted({"hey-shravaan": script}))
    peaks = [d.peak for _, d in run(det, t + REFRACTORY_FRAMES + 10)]
    assert peaks == [t, t + REFRACTORY_FRAMES + 2]


def test_two_candidates_on_the_same_words_are_one_wake():
    t = 40
    det = Detector(
        [WAKE, OKAY],
        Scripted({"hey-shravaan": at(t, 0.7, 0.3), "okay-shravaan": at(t, 0.8, 0.95, 0.1)}),
    )
    found = run(det, 60)
    assert len(found) == 1
    assert found[0][1].phrase in ("hey-shravaan", "okay-shravaan")
    # The other one, halfway to its own peak, stood down with it.
    assert all(d.kind == "wake" for _, d in found)


def test_help_sends_about_two_seconds_that_include_the_phrase():
    t = 60
    det = Detector([WAKE, HELP], Scripted({"help": at(t, 0.4, 0.2), "hey-shravaan": {}}))
    [(_, d)] = run(det, 80)
    assert d.kind == "help"
    assert d.send_from == t - HELP_PREROLL_FRAMES + 1
    assert d.send_from < d.phrase_end  # the phrase goes along


def test_help_and_a_wake_are_independent():
    t = 60
    det = Detector([WAKE, HELP], Scripted({"help": at(t, 0.9, 0.1), "hey-shravaan": at(t + 2, 0.9, 0.1)}))
    kinds = sorted(d.kind for _, d in run(det, 80))
    assert kinds == ["help", "wake"]


def test_reset_warms_up_again():
    det = Detector([WAKE], Scripted({"hey-shravaan": {i: 0.9 if i % 2 else 0.1 for i in range(200)}}))
    assert run(det, 40)
    det.reset()
    # Frames 40.. are the first after the reset: the warm-up applies again.
    after = []
    for i in range(40, 40 + WARMUP_FRAMES):
        after += det.push(i, SILENT)
    assert after == []


def test_a_detector_with_no_phrases_is_refused():
    with pytest.raises(ValueError):
        Detector([], Scripted({}))


def test_the_ring_names_frames_by_number_and_forgets_the_oldest():
    ring = FrameRing(4)
    for i in range(6):
        assert ring.push(bytes([i])) == i
    assert ring.oldest_index == 2 and ring.next_index == 6
    assert ring.since(4) == [b"\x04", b"\x05"]
    assert ring.since(0) == [b"\x02", b"\x03", b"\x04", b"\x05"]  # clamped
    assert ring.between(3, 5) == b"\x03\x04"
    assert ring.between(0, 3) == b"\x02"
    assert ring.between(5, 5) == b""
