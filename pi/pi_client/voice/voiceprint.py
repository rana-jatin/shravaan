"""The voiceprint: one file on the device, and nowhere else.

ADR 0015 §8. Biometric data beside a health record is the consent problem ADR
0009 §6 describes, one step further, so the voiceprint never goes to the
server, never to elderguard-backend, and never over the socket. What leaves is
a verdict: `{ match, score, model }`. `forget_my_voice` deletes the file. A
device swap loses it, and that is accepted and stated.

THE VERDICT IS ATTRIBUTION, NOT AUTHENTICATION. A non-match withholds a write
on the server and nothing else. So the threshold is set for a very low
false-reject rate — an eighty-year-old with a cold must still be themselves —
and the false-accept rate that comes with it is reported, not chosen.
DEFAULT_THRESHOLD is PROVISIONAL: W-0 item 6 was to measure it on the
household, and was skipped. The number it rests on is in its comment.
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np

#: Cosine similarity at or above which the wake phrase is taken as the
#: enrolled person's. PROVISIONAL. Measured 2026-09-19 with pi/w0/voice_eval.py
#: on 22 synthetic Bulbul voices (450 genuine, 10,836 impostor trials; each
#: voice enrolled from 3 wake clips): about the highest threshold that rejects
#: at most 1% of a voice's own wakes. At 0.30 it rejects 0.2% of them and
#: accepts 30% of other voices; the equal error rate is 5.8%, at 0.415.
#: Low on purpose (ADR 0015 §8):
#: a false reject withholds the person's own confirmation. A real person with a
#: cold is harder than a synthesis engine at another pace, so the household
#: measurement (W-0 item 6) will move this, most likely down.
DEFAULT_THRESHOLD = 0.30

#: Where the voiceprint lives unless VOICEPRINT_PATH says otherwise. In the
#: device user's home, not in the repo: it must never be committed.
DEFAULT_PATH = Path.home() / ".shravaan" / "voiceprint.npz"


class Embeds(Protocol):
    name: str

    def embed(self, pcm: np.ndarray) -> np.ndarray: ...


@dataclass(frozen=True)
class Voiceprint:
    embedding: np.ndarray
    model: str
    takes: int
    enrolled_at: str


class VoiceprintFile:
    def __init__(self, path: Path) -> None:
        self.path = path

    def load(self) -> Voiceprint | None:
        if not self.path.exists():
            return None
        with np.load(self.path, allow_pickle=False) as z:
            meta = json.loads(str(z["meta"]))
            return Voiceprint(
                embedding=z["embedding"].astype(np.float32),
                model=str(meta["model"]),
                takes=int(meta["takes"]),
                enrolled_at=str(meta["enrolled_at"]),
            )

    def save(self, vp: Voiceprint) -> None:
        """Written beside the old one and renamed over it, so a power cut
        mid-save leaves the previous voiceprint rather than half of a new one."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(self.path.name + ".tmp")
        meta = {"model": vp.model, "takes": vp.takes, "enrolled_at": vp.enrolled_at}
        with open(tmp, "wb") as f:
            np.savez(f, embedding=vp.embedding.astype(np.float32), meta=np.array(json.dumps(meta)))
        if os.name == "posix":
            os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    def forget(self) -> bool:
        """True if there was one to delete."""
        existed = self.path.exists()
        for p in (self.path, self.path.with_name(self.path.name + ".tmp")):
            try:
                p.unlink()
            except FileNotFoundError:
                pass
        return existed


class VoiceCheck:
    """Enrols, verifies and forgets, against one model and one file."""

    def __init__(self, embedder: Embeds, store: VoiceprintFile, threshold: float = DEFAULT_THRESHOLD, log=None) -> None:
        self._embedder = embedder
        self._store = store
        self.threshold = threshold
        self._log = log or (lambda msg, **extra: None)
        self._print = self._loaded()

    @property
    def model(self) -> str:
        return self._embedder.name

    @property
    def enrolled(self) -> bool:
        return self._print is not None

    def _loaded(self) -> Voiceprint | None:
        try:
            vp = self._store.load()
        except Exception as err:  # noqa: BLE001 - a corrupt file is "not enrolled", said loudly
            self._log("voiceprint unreadable -- treated as not enrolled", err=f"{type(err).__name__}: {err}")
            return None
        if vp is not None and vp.model != self.model:
            # Two models' embeddings live in different spaces; comparing them
            # would produce a number that means nothing, confidently.
            self._log("voiceprint was made by another model -- treated as not enrolled", enrolled_with=vp.model, running=self.model)
            return None
        return vp

    def embed(self, clip: np.ndarray) -> np.ndarray:
        return self._embedder.embed(clip)

    def verdict(self, clip: np.ndarray) -> dict[str, object] | None:
        """`{ match, score, model }` for the wire, or None when nobody is
        enrolled — which the server reads as no verdict, and withholds nothing."""
        if self._print is None:
            return None
        score = float(np.dot(self.embed(clip), self._print.embedding))
        return {"match": score >= self.threshold, "score": round(score, 4), "model": self.model}

    def enrol(self, embeddings: list[np.ndarray]) -> Voiceprint:
        """The mean of the takes, at unit length. Replaces any voiceprint there
        was, and only now: a failed enrolment leaves the old one in place."""
        if not embeddings:
            raise ValueError("no takes to enrol")
        mean = np.mean(np.stack(embeddings), axis=0)
        mean = mean / (float(np.linalg.norm(mean)) or 1.0)
        vp = Voiceprint(
            embedding=mean.astype(np.float32),
            model=self.model,
            takes=len(embeddings),
            enrolled_at=time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        )
        self._store.save(vp)
        self._print = vp
        return vp

    def forget(self) -> bool:
        self._print = None
        return self._store.forget()
