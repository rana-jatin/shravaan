"""W-0 item 6: how well the speaker model tells the enrolled person from
everybody else, on wake clips.

    python pi/w0/voice_eval.py --data w0-data                  # real wake recordings
    python pi/w0/voice_eval.py --data w0-data --synthetic      # Bulbul voices, a stand-in
    python pi/w0/voice_eval.py --data w0-data --fbank torchaudio

Each speaker is enrolled the way the device enrols (pi_client/wake/engine.py):
the mean of `--takes` wake clips. Every other clip of theirs is a genuine
trial; every clip of every other speaker is an impostor trial. The clip is
what the device verifies, too: the 1.5 s ending where the phrase ends.

It reports the equal error rate, and the operating point ADR 0015 §8 asks
for: the threshold at which at most `--max-frr` of the person's own wakes
are rejected, with the false-accept rate that comes with it. That is the
number for the owner, not a threshold to copy blindly.

BULBUL VOICES ARE NOT PEOPLE. Every take of one voice is the same synthesis
engine at a different pace, so genuine trials are easier than a real person
with a cold, and impostors are 37 studio voices, not the grandchildren. The
synthetic run says whether the plumbing and the feature choice are sane. The
real one, on docs/w0-wake-phrase.md's recordings, is the measurement.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections import defaultdict
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import RATE, data_dir, list_wavs, load_wav, utf8_output, wake_clips  # noqa: E402

FBANKS = {
    # sherpa-onnx's extractor defaults, which the export was published with.
    "sherpa": {"high_freq": -400.0, "snip_edges": False},
    # torchaudio.compliance.kaldi.fbank's defaults, which 3D-Speaker trained with.
    "torchaudio": {"high_freq": 0.0, "snip_edges": True},
}
CLIP_S = 1.5


def last_seconds(pcm: np.ndarray, seconds: float) -> np.ndarray:
    """The device's clip: the end of the phrase and what comes before it. A
    rendered clip ends where the phrase does, give or take Bulbul's tail."""
    nz = np.flatnonzero(np.abs(pcm) > 64)
    end = int(nz[-1]) + 1 if len(nz) else len(pcm)
    return pcm[max(0, end - int(seconds * RATE)) : end]


def speakers(root: Path, synthetic: bool) -> dict[str, list[Path]]:
    by: dict[str, list[Path]] = defaultdict(list)
    if synthetic:
        for p in list_wavs(root / "synthetic" / "wake" / "positive"):
            by[p.name.split("__")[1]].append(p)
    else:
        clips, _ = wake_clips(root / "wake")
        for c in clips:
            if not c.near_miss:
                by[c.speaker].append(c.path)
    return {k: sorted(v) for k, v in by.items() if len(v) >= 2}


def rates(genuine: np.ndarray, impostor: np.ndarray, t: float) -> tuple[float, float]:
    return float(np.mean(genuine < t)), float(np.mean(impostor >= t))


def main() -> int:
    utf8_output()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data")
    ap.add_argument("--synthetic", action="store_true")
    ap.add_argument("--model", default=str(Path(__file__).resolve().parents[1] / "models" / "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"))
    ap.add_argument("--fbank", choices=sorted(FBANKS), default="sherpa")
    ap.add_argument("--takes", type=int, default=3)
    ap.add_argument("--max-frr", type=float, default=0.01)
    ap.add_argument("--per-speaker", type=int, default=24, help="clips per speaker, at most")
    args = ap.parse_args()

    from pi_client.voice.embedder import Embedder

    root = data_dir(args.data)
    by = speakers(root, args.synthetic)
    by = {k: v for k, v in by.items() if len(v) > args.takes}
    if len(by) < 2:
        where = "synthetic/wake/positive" if args.synthetic else "wake/ (docs/w0-wake-phrase.md)"
        print(f"need at least two speakers with more than {args.takes} clips under {root / where}")
        return 1

    emb = Embedder(Path(args.model), fbank=FBANKS[args.fbank])
    rng = np.random.default_rng(0)
    vecs: dict[str, np.ndarray] = {}
    t0 = time.time()
    for spk, paths in by.items():
        pick = sorted(rng.choice(len(paths), min(len(paths), args.per_speaker), replace=False))
        vecs[spk] = np.stack([emb.embed(last_seconds(load_wav(paths[i]), CLIP_S)) for i in pick])
    per_clip_ms = 1000 * (time.time() - t0) / sum(len(v) for v in vecs.values())

    genuine, impostor = [], []
    for spk, v in vecs.items():
        order = rng.permutation(len(v))
        enrol, rest = v[order[: args.takes]], v[order[args.takes :]]
        vp = enrol.mean(axis=0)
        vp /= np.linalg.norm(vp)
        genuine.extend((rest @ vp).tolist())
        for other, w in vecs.items():
            if other != spk:
                impostor.extend((w @ vp).tolist())
    g, i = np.array(genuine), np.array(impostor)

    grid = np.linspace(-0.2, 1.0, 1201)
    frr_far = np.array([rates(g, i, t) for t in grid])
    k = int(np.argmin(np.abs(frr_far[:, 0] - frr_far[:, 1])))
    ok = np.flatnonzero(frr_far[:, 0] <= args.max_frr)
    op = int(ok[-1]) if len(ok) else 0
    report = {
        "data": "synthetic Bulbul voices (a stand-in)" if args.synthetic else "real recordings",
        "model": emb.name,
        "fbank": args.fbank,
        "speakers": len(vecs),
        "genuine_trials": len(g),
        "impostor_trials": len(i),
        "eer": round(float(frr_far[k].mean()), 4),
        "eer_threshold": round(float(grid[k]), 3),
        "operating_point": {
            "max_frr": args.max_frr,
            "threshold": round(float(grid[op]), 3),
            "frr": round(float(frr_far[op, 0]), 4),
            "far": round(float(frr_far[op, 1]), 4),
        },
        "genuine_p5_p50": [round(float(np.percentile(g, 5)), 3), round(float(np.median(g)), 3)],
        "impostor_p50_p95_max": [round(float(np.median(i)), 3), round(float(np.percentile(i, 95)), 3), round(float(i.max()), 3)],
        "embed_ms_per_clip_here": round(per_clip_ms, 1),
    }
    for t in (0.25, 0.3, 0.35, 0.4, 0.5):
        frr, far = rates(g, i, t)
        report.setdefault("at", {})[str(t)] = {"frr": round(frr, 4), "far": round(far, 4)}
    print(json.dumps(report, indent=2))
    out = root / "reports" / f"voice-{time.strftime('%Y-%m-%dT%H-%M-%S')}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2))
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
