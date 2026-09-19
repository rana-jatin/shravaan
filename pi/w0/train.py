"""Train a candidate detector for W-0: the help phrases, or a wake phrase.

    python pi/w0/train.py --data w0-data                  # help -> models/help.joblib
    python pi/w0/train.py --data w0-data --set wake       # one model per candidate
    python pi/w0/train.py --data w0-data --set wake --phrase hey-shravaan

Reads w0-data/synthetic/ (from `npm run w0:render -w ai`, with `--set=wake`
for the wake set) and, if present, w0-data/background/train/ (from `npm run
w0:record -w ai -- --background=… --split=train`). Writes w0-data/models/.

TRAINED ON SYNTHETIC SPEECH ONLY, AND THAT IS THE POINT. The recordings of
real people under w0-data/help/ and w0-data/wake/ are the test set and nothing
else: a detector that has heard the voices it is scored on has learned those
voices, and its score says nothing about the next household. evaluate.py
measures on them.

WHAT THE AUGMENTATION IS FOR. Bulbul speaks into a studio microphone; the
device hears somebody across a room, or from the floor, over a television.
Each positive is replayed several times with the gain dropped, a synthetic
room echo, and household noise mixed in at a random loudness. The noise is
your own background/train audio when there is any — a detector that has never
heard this house's television will wake on it.

ONE MODEL PER WAKE CANDIDATE, so the two can be compared on the same
recordings. Neither is trained against the other: the product will not need
to tell "hey Shravaan" from "okay Shravaan", and teaching it to would cost
recall on the one that is kept. They share every negative — the household
hours, the help set's everyday sentences and the wake set's near misses — and
those are computed once, because on hours of audio they are the slow part.

This is a candidate for measurement, not the W-2 model. Its only job is to
answer W-0's question honestly.
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from common import (  # noqa: E402
    RATE,
    WINDOW,
    data_dir,
    feature_extractor,
    list_wavs,
    load_wav,
    rendered_wake_phrases,
    utf8_output,
    windows,
)


def reverb(x: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """A synthetic room: a direct path, then exponentially decaying noise.

    Crude beside a measured impulse response, and deliberately so — W-0 asks
    whether a small model copes with far-field speech at all. RT60 up to 0.8 s
    covers a furnished living room to a tiled bathroom.
    """
    from scipy.signal import fftconvolve

    rt60 = rng.uniform(0.15, 0.8)
    n = int(rt60 * RATE)
    t = np.arange(n) / RATE
    h = rng.normal(0, 1, n) * np.exp(-6.9 * t / rt60)
    # Direct-to-reverberant ratio: lower is further away.
    h *= rng.uniform(0.05, 0.4) / (np.sqrt(np.sum(h**2)) + 1e-9)
    h[0] = 1.0
    y = fftconvolve(x, h)[: len(x) + int(0.25 * RATE)]
    return y * (np.max(np.abs(x)) / (np.max(np.abs(y)) + 1e-9))


def noise_at(pool: np.ndarray, n: int, rng: np.random.Generator) -> np.ndarray:
    start = rng.integers(0, max(1, len(pool) - n))
    seg = pool[start : start + n].astype(np.float32)
    return np.pad(seg, (0, n - len(seg)))


def mix(speech: np.ndarray, noise: np.ndarray, snr_db: float) -> np.ndarray:
    ps = np.mean(speech**2) + 1e-9
    pn = np.mean(noise**2) + 1e-9
    return speech + noise * np.sqrt(ps / (pn * 10 ** (snr_db / 10)))


def to_int16(x: np.ndarray) -> np.ndarray:
    return np.clip(x, -32768, 32767).astype(np.int16)


def positive_windows(paths, pool, feats, rng, augment: int) -> list[np.ndarray]:
    """The last two windows after each phrase ends, from `augment` noisy, far
    copies of every clip."""
    pos: list[np.ndarray] = []
    for i, path in enumerate(paths):
        clip = load_wav(path).astype(np.float32)
        for _ in range(augment):
            x = clip * 10 ** (rng.uniform(-18, 0) / 20)
            if rng.random() < 0.8:
                x = reverb(x, rng)
            tail = np.zeros(int(0.24 * RATE), dtype=np.float32)
            x = np.concatenate([x, tail])
            snr = rng.uniform(0, 25)
            noisy = mix(x, noise_at(pool, len(x), rng), snr)
            warm = to_int16(noise_at(pool, int(1.5 * RATE), rng) * (np.std(noisy - x) / (np.std(pool) + 1e-9)))
            w = list(windows(feats, to_int16(noisy), warmup=warm))
            pos.extend(w[-2:])
        if (i + 1) % 50 == 0:
            print(f"   positives {i + 1}/{len(paths)}")
    return pos


def negative_windows(neg_clips, background, pool, feats, rng, max_negatives: int) -> list[np.ndarray]:
    """Every window of speech that is not the phrase."""
    neg: list[np.ndarray] = []
    for path in neg_clips:
        clip = load_wav(path).astype(np.float32)
        for _ in range(2):
            x = reverb(clip, rng) if rng.random() < 0.5 else clip
            noisy = mix(x, noise_at(pool, len(x), rng), rng.uniform(5, 30))
            neg.extend(windows(feats, to_int16(noisy)))
    step = 4  # neighbouring windows overlap by 15/16; every fourth is plenty
    for path in background:
        audio = load_wav(path)
        for k, w in enumerate(windows(feats, audio, warmup=audio[: int(1.5 * RATE)])):
            if k % step == 0:
                neg.append(w)
    neg.extend(windows(feats, rng.normal(0, 300, RATE * 30).astype(np.int16)))
    if len(neg) > max_negatives:
        keep = rng.choice(len(neg), max_negatives, replace=False)
        neg = [neg[k] for k in keep]
    return neg


def fit_and_save(pos, neg, out: Path, meta: dict, seed: int) -> None:
    from sklearn.neural_network import MLPClassifier
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler

    X_pos = np.stack(pos)
    X_neg = np.stack(neg)
    # Oversampled to a fifth of the data, so the head cannot score well by
    # answering "no" to everything.
    reps = max(1, int(np.ceil(0.25 * len(X_neg) / len(X_pos))))
    X = np.concatenate([np.repeat(X_pos, reps, axis=0), X_neg])
    y = np.concatenate([np.ones(len(X_pos) * reps), np.zeros(len(X_neg))])
    print(f"features: {len(X_pos)} positive windows (×{reps}), {len(X_neg)} negative")

    model = make_pipeline(
        StandardScaler(),
        MLPClassifier(
            hidden_layer_sizes=(128, 32),
            alpha=1e-3,
            early_stopping=True,
            max_iter=300,
            random_state=seed,
        ),
    )
    model.fit(X, y)

    # Scores on the training data — a check that it learned SOMETHING, not a
    # result. The result is evaluate.py, on people it has never heard.
    p_pos = model.predict_proba(X_pos)[:, 1]
    p_neg = model.predict_proba(X_neg)[:, 1]
    print(
        f"training fit (not a result): positives median {np.median(p_pos):.2f}, "
        f"negatives 99th pct {np.percentile(p_neg, 99):.2f}"
    )

    import joblib
    import openwakeword

    out.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(
        {
            "model": model,
            "window": WINDOW,
            "meta": {
                "trained_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "openwakeword": openwakeword.__version__ if hasattr(openwakeword, "__version__") else "0.6.x",
                **meta,
            },
        },
        out,
    )
    print(f"saved {out}")


def main() -> int:
    utf8_output()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data")
    ap.add_argument("--set", choices=["help", "wake"], default="help")
    ap.add_argument("--phrase", help="wake only: one candidate id (default: every one rendered)")
    ap.add_argument("--out", help="help only: where to write the model")
    ap.add_argument("--augment", type=int, default=8, help="noisy/far copies of each positive")
    ap.add_argument("--max-negatives", type=int, default=80_000)
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args()

    root = data_dir(args.data)
    rng = np.random.default_rng(args.seed)
    synthetic = root / "synthetic"

    if args.set == "help":
        out = Path(args.out) if args.out else root / "models" / "help.joblib"
        jobs = [(list_wavs(synthetic / "positive"), out, {})]
        # Everyday sentences, and the whole wake set. The device runs both
        # detectors on the same audio (W-2), and help sends its phrase to the
        # server: a help detector that fired on "Hey Shravaan" would send the
        # wake phrase, which is the one thing a wake never sends (ADR 0015 §3).
        neg_clips = (
            list_wavs(synthetic / "negative")
            + list_wavs(synthetic / "wake" / "negative")
            + list_wavs(synthetic / "wake" / "positive")
        )
        render_hint = "npm run w0:render -w ai"
    else:
        phrases = [args.phrase] if args.phrase else rendered_wake_phrases(root)
        wake_pos = list_wavs(synthetic / "wake" / "positive")
        jobs = [
            ([p for p in wake_pos if p.name.startswith(f"{ph}__")], root / "models" / f"wake-{ph}.joblib", {"phrase": ph})
            for ph in phrases
        ]
        # The wake set's near misses, the help set's everyday sentences, and
        # the help phrases themselves: "bachao" taken for a wake would open the
        # stream from AFTER the phrase, and the table would never read it.
        neg_clips = (
            list_wavs(synthetic / "wake" / "negative")
            + list_wavs(synthetic / "negative")
            + list_wavs(synthetic / "positive")
        )
        render_hint = "npm run w0:render -w ai -- --set=wake"

    if not jobs or any(not positives for positives, _, _ in jobs):
        missing = [str(out.name) for positives, out, _ in jobs if not positives] or ["any"]
        print(f"no synthetic positives for {', '.join(missing)} under {synthetic} — {render_hint}")
        return 1

    background = list_wavs(root / "background" / "train")
    if not background:
        print(
            "WARNING: no background/train recordings. The detector will be trained against\n"
            "         generated noise only, and will not have heard this household's TV or\n"
            "         radio — its false-wake number will be worse than it needs to be."
        )
    pool = (
        np.concatenate([load_wav(p) for p in background])
        if background
        else rng.normal(0, 300, RATE * 60).astype(np.int16)
    )
    feats = feature_extractor()

    t0 = time.time()
    neg = negative_windows(neg_clips, background, pool, feats, rng, args.max_negatives)
    print(f"negatives: {len(neg)} windows, {time.time() - t0:.0f} s")

    for positives, out, meta in jobs:
        print(f"\n── {meta.get('phrase', 'help')}: {len(positives)} synthetic clips")
        pos = positive_windows(positives, pool, feats, rng, args.augment)
        fit_and_save(
            pos,
            neg,
            out,
            {
                "set": args.set,
                **meta,
                "positive_files": len(positives),
                "negative_files": len(neg_clips),
                "background_files": [p.name for p in background],
                "augment": args.augment,
                "seed": args.seed,
            },
            args.seed,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
