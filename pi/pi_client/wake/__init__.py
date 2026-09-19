"""The wake word, the help phrases and the voice check, on the device (ADR 0015
W-2, W-3b). `build_engine` is the one way in, for both clients.

A DEVICE THAT CANNOT DETECT DOES NOT WAIT FOR A WAKE. If anything here fails to
load, `build_engine` raises WakeUnavailable, and the client streams all day as
it always has, and says so. That breaks "nothing leaves the house" rather than
breaking "help" (ADR 0015 §5, open question 5), and it is why the help model is
not optional: a device that waited for "Hey Shravaan" and could not hear
"bachao" would be deaf to the one thing that matters.

The voice check is optional. Without it a device still wakes on the phrase,
and its wakes carry no verdict, which the server reads as "unknown" and
withholds nothing.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

#: pi/models — the phrase heads `pi/w0/export.py` writes, and the speaker model
#: pi/README.md says how to fetch. Kept out of git.
DEFAULT_MODEL_DIR = Path(__file__).resolve().parents[2] / "models"
DEFAULT_PHRASES = ("hey-shravaan", "okay-shravaan")
DEFAULT_VOICE_MODEL = "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"


class WakeUnavailable(Exception):
    """Why this device cannot wait for a wake, in words for the boot log."""


@dataclass
class WakeOptions:
    model_dir: Path = DEFAULT_MODEL_DIR
    phrases: tuple[str, ...] = DEFAULT_PHRASES
    wake_threshold: float | None = None
    help_threshold: float | None = None
    #: None: look for DEFAULT_VOICE_MODEL in model_dir. "" or "off": no voice check.
    voice_model: str | None = None
    voiceprint: Path | None = None
    voice_threshold: float | None = None
    extra: dict[str, object] = field(default_factory=dict)

    @staticmethod
    def from_env(env: dict[str, str] | None = None) -> "WakeOptions":
        e = os.environ if env is None else env

        def num(name: str) -> float | None:
            raw = (e.get(name) or "").strip()
            return float(raw) if raw else None

        phrases = tuple(p.strip() for p in (e.get("WAKE_PHRASES") or ",".join(DEFAULT_PHRASES)).split(",") if p.strip())
        return WakeOptions(
            model_dir=Path(e.get("WAKE_MODEL_DIR") or DEFAULT_MODEL_DIR),
            phrases=phrases,
            wake_threshold=num("WAKE_THRESHOLD"),
            help_threshold=num("HELP_THRESHOLD"),
            voice_model=e.get("VOICE_MODEL_PATH"),
            voiceprint=Path(e["VOICEPRINT_PATH"]) if e.get("VOICEPRINT_PATH") else None,
            voice_threshold=num("VOICE_MATCH_THRESHOLD"),
        )


def build_engine(opts: WakeOptions, log: Callable[..., None]):
    """The engine, and what to say about it at boot. Raises WakeUnavailable."""
    from .detector import Detector, PhraseSpec

    try:
        from .heads import Scorer, load_head
    except ImportError as err:
        raise WakeUnavailable(f"the wake extra is not installed ({err.name}): pip install -e \"pi[wake]\"") from err

    if not opts.phrases:
        raise WakeUnavailable("no wake phrase configured (WAKE_PHRASES is empty)")
    paths = [opts.model_dir / f"wake-{p}.npz" for p in opts.phrases]
    help_path = opts.model_dir / "help.npz"
    missing = [str(p) for p in [*paths, help_path] if not p.exists()]
    if missing:
        raise WakeUnavailable(
            "missing " + ", ".join(missing)
            + (" -- and help without the wake phrase needs it" if str(help_path) in missing else "")
        )
    try:
        heads = [load_head(p) for p in [*paths, help_path]]
    except Exception as err:  # noqa: BLE001 - any unreadable head means no detector
        raise WakeUnavailable(f"{type(err).__name__}: {err}") from err
    wrong = [h.name for h in heads[:-1] if h.kind != "wake"] + ([heads[-1].name] if heads[-1].kind != "help" else [])
    if wrong:
        raise WakeUnavailable(f"heads of the wrong kind: {', '.join(wrong)}")

    def threshold(h) -> float:
        override = opts.wake_threshold if h.kind == "wake" else opts.help_threshold
        return h.threshold if override is None else override

    specs = [PhraseSpec(h.name, "wake" if h.kind == "wake" else "help", threshold(h)) for h in heads]
    try:
        scorer = Scorer(heads)
    except Exception as err:  # noqa: BLE001 - the feature models failing to load or download
        raise WakeUnavailable(f"openWakeWord features: {type(err).__name__}: {err}") from err

    voice, voice_report = _voice(opts, log)
    from .engine import WakeEngine

    engine = WakeEngine(Detector(specs, scorer), voice, log=log)
    report = {
        "phrases": [{"name": s.name, "say": _say(h), "threshold": s.threshold} for s, h in zip(specs, heads) if s.kind == "wake"],
        "help": {"threshold": specs[-1].threshold, "languages": heads[-1].meta.get("languages", [])},
        "provenance": sorted({str(h.meta.get("provenance", "unknown")) for h in heads}),
        "voice": voice_report,
    }
    return engine, report


def _say(head) -> str:
    return str(head.meta.get("say") or head.name.replace("-", " ").title())


def _voice(opts: WakeOptions, log):
    if opts.voice_model is not None and opts.voice_model.strip().lower() in ("", "off"):
        return None, {"on": False, "why": "VOICE_MODEL_PATH is off"}
    path = Path(opts.voice_model) if opts.voice_model else opts.model_dir / DEFAULT_VOICE_MODEL
    if not path.exists():
        return None, {"on": False, "why": f"no speaker model at {path}"}
    try:
        from pi_client.voice.embedder import Embedder
        from pi_client.voice.voiceprint import DEFAULT_PATH, DEFAULT_THRESHOLD, VoiceCheck, VoiceprintFile

        check = VoiceCheck(
            Embedder(path),
            VoiceprintFile(opts.voiceprint or DEFAULT_PATH),
            opts.voice_threshold if opts.voice_threshold is not None else DEFAULT_THRESHOLD,
            log=log,
        )
    except ImportError as err:
        return None, {"on": False, "why": f"the voice extra is not installed ({err.name}): pip install -e \"pi[voice]\""}
    except Exception as err:  # noqa: BLE001 - a broken speaker model means no verdicts, not no device
        return None, {"on": False, "why": f"{type(err).__name__}: {err}"}
    return check, {
        "on": True,
        "model": check.model,
        "threshold": check.threshold,
        "enrolled": check.enrolled,
        "voiceprint": str(opts.voiceprint or DEFAULT_PATH),
    }
