"""The voiceprint file and the verdict, with a fake embedder; then the real
CAM++ model, when it is on disk."""

from __future__ import annotations

import os
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np
import pytest

from pi_client.voice.voiceprint import DEFAULT_THRESHOLD, Voiceprint, VoiceCheck, VoiceprintFile

MODELS = Path(__file__).resolve().parents[1] / "models"
CAMPP = MODELS / "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
W0 = Path(__file__).resolve().parents[2] / "w0-data"


class Unit:
    name = "unit"

    def __init__(self, vec) -> None:
        self.vec = np.asarray(vec, dtype=np.float32)

    def embed(self, pcm):
        return self.vec / np.linalg.norm(self.vec)


def test_the_file_round_trips_and_forgetting_deletes_it(tmp_path):
    f = VoiceprintFile(tmp_path / "sub" / "vp.npz")
    assert f.load() is None
    f.save(Voiceprint(np.array([0.6, 0.8], dtype=np.float32), "m", 3, "2026-09-19T00:00:00"))
    vp = f.load()
    assert vp is not None and vp.model == "m" and vp.takes == 3
    assert np.allclose(vp.embedding, [0.6, 0.8])
    assert not (tmp_path / "sub" / "vp.npz.tmp").exists()
    assert f.forget() is True
    assert f.forget() is False
    assert f.load() is None


@pytest.mark.skipif(os.name != "posix", reason="file modes are POSIX")
def test_only_the_device_user_can_read_it(tmp_path):
    f = VoiceprintFile(tmp_path / "vp.npz")
    f.save(Voiceprint(np.array([1.0], dtype=np.float32), "m", 1, "t"))
    assert (os.stat(tmp_path / "vp.npz").st_mode & 0o777) == 0o600


def test_nobody_enrolled_is_no_verdict(tmp_path):
    check = VoiceCheck(Unit([1, 0]), VoiceprintFile(tmp_path / "vp.npz"))
    assert not check.enrolled
    assert check.verdict(np.zeros(100, dtype=np.int16)) is None


def test_the_verdict_is_the_cosine_against_the_threshold(tmp_path):
    emb = Unit([1, 0])
    check = VoiceCheck(emb, VoiceprintFile(tmp_path / "vp.npz"), threshold=0.5)
    check.enrol([np.array([1, 0], dtype=np.float32)])
    assert check.verdict(np.zeros(1)) == {"match": True, "score": 1.0, "model": "unit"}
    emb.vec = np.array([0.4, 0.9165], dtype=np.float32)  # cosine 0.4
    v = check.verdict(np.zeros(1))
    assert v["match"] is False and v["score"] == pytest.approx(0.4, abs=1e-3)


def test_a_voiceprint_from_another_model_is_not_compared(tmp_path):
    f = VoiceprintFile(tmp_path / "vp.npz")
    f.save(Voiceprint(np.array([1, 0], dtype=np.float32), "some-other-model", 3, "t"))
    logged = []
    check = VoiceCheck(Unit([1, 0]), f, log=lambda msg, **kw: logged.append(msg))
    assert not check.enrolled and check.verdict(np.zeros(1)) is None
    assert any("another model" in m for m in logged)


def test_a_corrupt_voiceprint_is_not_enrolled_and_says_so(tmp_path):
    (tmp_path / "vp.npz").write_bytes(b"not a zip")
    logged = []
    check = VoiceCheck(Unit([1, 0]), VoiceprintFile(tmp_path / "vp.npz"), log=lambda msg, **kw: logged.append(msg))
    assert not check.enrolled
    assert any("unreadable" in m for m in logged)


def test_enrolment_is_the_mean_of_the_takes_at_unit_length(tmp_path):
    check = VoiceCheck(Unit([1, 0]), VoiceprintFile(tmp_path / "vp.npz"))
    vp = check.enrol([np.array([1, 0], dtype=np.float32), np.array([0, 1], dtype=np.float32)])
    assert np.allclose(vp.embedding, [np.sqrt(0.5), np.sqrt(0.5)], atol=1e-6)
    assert VoiceprintFile(tmp_path / "vp.npz").load().takes == 2


def test_the_default_threshold_is_below_half():
    # Attribution, not authentication: a false reject withholds the person's own
    # confirmation, so the operating point leans toward accepting (ADR 0015 §8).
    assert 0.0 < DEFAULT_THRESHOLD < 0.5


# ── the real model ─────────────────────────────────────────────────────────


def _wav(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)


def _clips(n: int) -> list[Path]:
    return sorted((W0 / "synthetic" / "wake" / "positive").rglob("*.wav"))[:n] or sorted(
        (W0 / "synthetic" / "positive").rglob("*.wav")
    )[:n]


needs_campp = pytest.mark.skipif(not CAMPP.exists(), reason=f"no speaker model at {CAMPP}")


@needs_campp
def test_campp_gives_one_clip_the_same_embedding_twice():
    pytest.importorskip("kaldi_native_fbank")
    from pi_client.voice.embedder import Embedder

    clips = _clips(1)
    if not clips:
        pytest.skip("no clip to embed")
    e = Embedder(CAMPP)
    a, b = e.embed(_wav(clips[0])), e.embed(_wav(clips[0]))
    assert a.shape == (192,)
    assert float(np.dot(a, b)) == pytest.approx(1.0, abs=1e-5)


@needs_campp
@pytest.mark.xfail(
    reason="measured 2026-09-19: cosine 0.87-0.97 against sherpa-onnx 1.13.8 on three clips, not "
    "~1.0. Every documented fbank option, dither, scale and kaldi-native-fbank 1.18-1.22 was "
    "tried; the cause is not found. See pi_client/voice/embedder.py.",
    strict=True,
)
def test_campp_matches_sherpa_onnx_on_the_same_clip(tmp_path):
    """Our fbank and normalisation against the extractor the export was made
    for. Run in a separate process with its own interpreter, because
    sherpa-onnx bundles an onnxruntime of its own (see embedder.py).

    STRICT xfail: the day it passes, pytest says so, and the mismatch note in
    embedder.py can go."""
    sherpa_python = os.environ.get("SHERPA_PYTHON")
    if not sherpa_python:
        pytest.skip("set SHERPA_PYTHON to an interpreter with sherpa-onnx installed")
    pytest.importorskip("kaldi_native_fbank")
    from pi_client.voice.embedder import Embedder

    clips = _clips(3)
    if not clips:
        pytest.skip("no clips to embed")
    script = (
        "import sys, wave, numpy as np, sherpa_onnx\n"
        "cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=sys.argv[1], num_threads=1)\n"
        "ex = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)\n"
        "out = []\n"
        "for p in sys.argv[3:]:\n"
        "    w = wave.open(p, 'rb'); x = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768\n"
        "    s = ex.create_stream(); s.accept_waveform(16000, x); s.input_finished()\n"
        "    e = np.array(ex.compute(s), np.float32); out.append(e / np.linalg.norm(e))\n"
        "np.save(sys.argv[2], np.stack(out))\n"
    )
    out = tmp_path / "sherpa.npy"
    subprocess.run([sherpa_python, "-c", script, str(CAMPP), str(out), *map(str, clips)], check=True)
    theirs = np.load(out)
    e = Embedder(CAMPP)
    for clip, t in zip(clips, theirs):
        assert float(np.dot(e.embed(_wav(clip)), t)) > 0.999, clip.name


def test_the_child_process_reports_what_loaded(tmp_path):
    """`python -m pi_client.wake status` against an empty model dir: no
    detector, said in words."""
    env = {**os.environ, "WAKE_MODEL_DIR": str(tmp_path)}
    r = subprocess.run(
        [sys.executable, "-m", "pi_client.wake", "status"],
        cwd=Path(__file__).resolve().parents[1],
        env=env,
        capture_output=True,
        text=True,
    )
    assert r.returncode == 3
    assert "missing" in r.stdout and "help without the wake phrase needs it" in r.stdout
