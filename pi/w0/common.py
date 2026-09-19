"""Shared by train.py and evaluate.py: audio in, openWakeWord features out.

W-0 measurement tooling, not device code. See docs/w0-help-detection.md and
docs/w0-wake-phrase.md for the questions it answers and the layout of w0-data/
it reads.

ONE FEATURE PATH FOR TRAINING AND SCORING, AND IT IS THE STREAMING ONE. The
device will feed the detector 80 ms at a time (W-2), so everything here does
the same, through openWakeWord's streaming AudioFeatures. Training on batch
embeddings and scoring on streaming ones is the classic way a detector that
measured well goes deaf in use: the two paths differ at every window edge.

What the classifier sees is openWakeWord's standard input: the last 16 feature
frames (1.28 s) of Google's speech-embedding model, 96 numbers a frame. The
embedding model is frozen and shared; only the small head on top is ours.
"""

from __future__ import annotations

import os
import re
import sys
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

import numpy as np

RATE = 16000
#: 80 ms — the device frame, and the step openWakeWord's features advance by.
FRAME = 1280
#: Feature frames per decision: openWakeWord's standard 1.28 s window.
WINDOW = 16
#: Context streamed before anything scored, so the window holds real audio
#: rather than AudioFeatures' initial fill of random-noise embeddings.
WARMUP_S = 1.5


def utf8_output() -> None:
    """Reports use "·" and "—", and the group keys must match w0-baseline.ts's.
    A Windows console writing through a pipe defaults to cp1252 and prints them
    as "?" — so both scripts say UTF-8 before printing anything."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")


def feature_extractor():
    """openWakeWord's streaming features, with its two frozen models fetched on
    first use (from openWakeWord's GitHub releases — the one network call W-0's
    Python side makes)."""
    import openwakeword
    from openwakeword.utils import AudioFeatures, download_models

    models = Path(openwakeword.__file__).parent / "resources" / "models"
    if not (models / "melspectrogram.onnx").exists() or not (models / "embedding_model.onnx").exists():
        download_models(model_names=[])
    return AudioFeatures(inference_framework="onnx")


def load_wav(path: Path) -> np.ndarray:
    """A W-0 file: 16 kHz, 16-bit, mono. Anything else is refused rather than
    resampled here — every W-0 script writes this format, so a file that is not
    in it came from somewhere nothing else has measured."""
    with wave.open(str(path), "rb") as w:
        if (w.getframerate(), w.getsampwidth(), w.getnchannels()) != (RATE, 2, 1):
            raise ValueError(
                f"{path}: {w.getframerate()} Hz, {8 * w.getsampwidth()}-bit, "
                f"{w.getnchannels()} ch — W-0 files are 16 kHz 16-bit mono"
            )
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).copy()


def list_wavs(root: Path) -> list[Path]:
    return sorted(p for p in root.rglob("*.wav")) if root.exists() else []


def windows(features, audio: np.ndarray, warmup: np.ndarray | None = None) -> Iterator[np.ndarray]:
    """Stream `audio` through the features 80 ms at a time and yield the
    classifier's input after every frame — (WINDOW * 96,) float32.

    `warmup` is streamed first and yields nothing: the room before the sound.
    """
    features.reset()
    pre = warmup if warmup is not None else quiet(WARMUP_S)
    for start in range(0, len(pre) - FRAME + 1, FRAME):
        features(pre[start : start + FRAME])
    for start in range(0, len(audio) - FRAME + 1, FRAME):
        features(audio[start : start + FRAME])
        yield features.get_features(WINDOW).reshape(-1)


def quiet(seconds: float, rng: np.random.Generator | None = None) -> np.ndarray:
    """Near-silence with a little dither. Digital zeros are a sound no
    microphone makes, and the embedding model has never heard one."""
    rng = rng or np.random.default_rng(0)
    return rng.normal(0, 8, int(seconds * RATE)).astype(np.int16)


@dataclass(frozen=True)
class HelpClip:
    path: Path
    language: str
    speaker: str
    phrase: str
    position: str
    take: str

    @property
    def group(self) -> str:
        """The key w0-baseline.ts reports under, so the two line up."""
        return f"{self.language} · {self.position}"


_HELP = re.compile(r"^([^_]+)__([^_]+)__([^_]+)__([^_]+)\.wav$", re.IGNORECASE)


def help_clips(root: Path) -> tuple[list[HelpClip], list[Path]]:
    """`help/<language>/<speaker>__<phrase>__<position>__<take>.wav`, and the
    files that do not follow it — reported, never guessed at."""
    clips: list[HelpClip] = []
    odd: list[Path] = []
    for path in list_wavs(root):
        rel = path.relative_to(root).parts
        m = _HELP.match(rel[-1]) if len(rel) == 2 else None
        if not m:
            odd.append(path)
            continue
        clips.append(HelpClip(path, rel[0], *m.groups()))
    return clips, odd


@dataclass(frozen=True)
class WakeClip:
    path: Path
    speaker: str
    phrase: str
    position: str
    take: str

    @property
    def near_miss(self) -> bool:
        """A `not-…` id: a sentence read aloud that must NOT wake it — see
        W0_WAKE_CONFUSABLES in ai/scripts/w0-phrases.ts."""
        return self.phrase.startswith("not-")

    @property
    def group(self) -> str:
        return self.position


def wake_clips(root: Path) -> tuple[list[WakeClip], list[Path]]:
    """`wake/<speaker>__<phrase>__<position>__<take>.wav` — no language folder,
    because the phrase is the same in every language. Odd files are reported."""
    clips: list[WakeClip] = []
    odd: list[Path] = []
    for path in list_wavs(root):
        rel = path.relative_to(root).parts
        m = _HELP.match(rel[-1]) if len(rel) == 1 else None
        if not m:
            odd.append(path)
            continue
        clips.append(WakeClip(path, *m.groups()))
    return clips, odd


def rendered_wake_phrases(root: Path) -> list[str]:
    """The candidates `npm run w0:render -w ai -- --set=wake` has rendered, from
    `synthetic/wake/positive/<lang>/<phrase>__<voice>__<pace>__<n>.wav`."""
    return sorted({p.name.split("__")[0] for p in list_wavs(root / "synthetic" / "wake" / "positive")})


def data_dir(arg: str | None) -> Path:
    return Path(arg or os.environ.get("W0_DATA", "w0-data"))
