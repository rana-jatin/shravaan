"""The phrase models: openWakeWord's frozen features, and a small head of ours on
top, run with numpy alone.

THE FEATURES ARE openWakeWord's OWN STREAMING PATH, the one W-0 trains and
scores through (pi/w0/common.py). Training on one feature path and running on
another is the classic way a detector that measured well goes deaf in use:
the two differ at every window edge. So the device does not reimplement it. It
imports it.

THE HEAD IS THREE MATRIX MULTIPLIES, so it runs from an .npz of its weights
rather than the pickle train.py writes. A pickle ties the device to the exact
scikit-learn that trained it (the fall model's pin shows what that costs) and
executes code when it is opened. `pi/w0/export.py` writes the .npz and checks
it against the pickle before it does.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

import numpy as np

#: What an exported head says it is. Anything else is refused at load.
FORMAT = "sp-i-wake-head/1"


@dataclass(frozen=True)
class Head:
    """One phrase set's classifier over the last `window` feature frames."""

    name: str
    #: "wake" opens the stream from the end of the phrase; "help" opens it
    #: with the phrase, for the reviewed table to read (ADR 0015 §3, §5).
    kind: str
    #: Chosen when the head was exported, and provisional until W-0 item 1
    #: or 2 measures it on real people. The device may override it.
    threshold: float
    window: int
    mean: np.ndarray
    scale: np.ndarray
    layers: tuple[tuple[np.ndarray, np.ndarray], ...]
    meta: Mapping[str, object]

    def __call__(self, x: np.ndarray) -> float:
        h = (x.astype(np.float32) - self.mean) / self.scale
        for i, (w, b) in enumerate(self.layers):
            h = h @ w + b
            if i < len(self.layers) - 1:
                h = np.maximum(h, 0.0)
        z = float(np.clip(h[0], -50.0, 50.0))
        return 1.0 / (1.0 + np.exp(-z))


def load_head(path: Path) -> Head:
    with np.load(path, allow_pickle=False) as z:
        meta = json.loads(str(z["meta"]))
        if meta.get("format") != FORMAT:
            raise ValueError(f"{path}: not a wake head ({meta.get('format')!r}, expected {FORMAT!r})")
        if meta.get("activation") != "relu" or meta.get("out_activation") != "logistic":
            raise ValueError(f"{path}: a head this device cannot run ({meta.get('activation')}, {meta.get('out_activation')})")
        n = int(meta["layers"])
        layers = tuple((z[f"W{i}"].astype(np.float32), z[f"b{i}"].astype(np.float32)) for i in range(n))
        return Head(
            name=str(meta["name"]),
            kind=str(meta["kind"]),
            threshold=float(meta["threshold"]),
            window=int(meta["window"]),
            mean=z["mean"].astype(np.float32),
            scale=z["scale"].astype(np.float32),
            layers=layers,
            meta=meta,
        )


def ensure_feature_models() -> None:
    """openWakeWord's two frozen models (a melspectrogram and Google's speech
    embedding) ship as a download, not in its wheel. Fetched on first use from
    openWakeWord's GitHub releases, which makes a device's FIRST boot the one
    that needs the network. Said at boot if it fails."""
    import openwakeword
    from openwakeword.utils import download_models

    models = Path(openwakeword.__file__).parent / "resources" / "models"
    if not (models / "melspectrogram.onnx").exists() or not (models / "embedding_model.onnx").exists():
        download_models(model_names=[])


class Scorer:
    """Every head, on the same features, one 80 ms frame at a time."""

    def __init__(self, heads: list[Head]) -> None:
        from openwakeword.utils import AudioFeatures

        if len({h.window for h in heads}) != 1:
            raise ValueError("every head must read the same number of feature frames")
        ensure_feature_models()
        self._features = AudioFeatures(inference_framework="onnx")
        self._heads = heads
        self._window = heads[0].window

    def __call__(self, frame: bytes) -> dict[str, float]:
        self._features(np.frombuffer(frame, dtype=np.int16))
        x = self._features.get_features(self._window).reshape(-1)
        return {h.name: h(x) for h in self._heads}

    def reset(self) -> None:
        self._features.reset()
