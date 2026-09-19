"""Export a head train.py wrote, for the device: pickle in, .npz out.

    python pi/w0/export.py --data w0-data                    # every head in models/
    python pi/w0/export.py --data w0-data --threshold wake-hey-shravaan=0.6

The device runs a head with numpy alone (pi/pi_client/wake/heads.py), so it
does not need scikit-learn, and it never opens a pickle. This writes the
weights, checks the numpy forward pass against scikit-learn's own
predict_proba on real feature windows, and refuses to write a head that
disagrees.

THE THRESHOLD GOES IN THE FILE, and it is PROVISIONAL unless an evaluate.py
report chose it. With W-0 skipped (ADR 0015, W-2), the defaults below are
openWakeWord's customary 0.5 for a wake, and lower for help, which is tuned
to miss nothing because a false one costs only a short ASR window (§5). The
file says where its threshold came from, and the device logs it at boot.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from common import data_dir, utf8_output  # noqa: E402

FORMAT = "sp-i-wake-head/1"
DEFAULT_THRESHOLDS = {"wake": 0.5, "help": 0.3}
DEVICE_MODELS = Path(__file__).resolve().parents[1] / "models"


def export(src: Path, out: Path, threshold: float | None, check_windows: np.ndarray) -> dict:
    import joblib
    from sklearn.neural_network import MLPClassifier
    from sklearn.preprocessing import StandardScaler

    bundle = joblib.load(src)
    pipe = bundle["model"]
    scaler, mlp = pipe.steps[0][1], pipe.steps[-1][1]
    if not isinstance(scaler, StandardScaler) or not isinstance(mlp, MLPClassifier):
        raise SystemExit(f"{src}: not the StandardScaler + MLP train.py writes")
    meta_in = bundle.get("meta", {})
    kind = "help" if meta_in.get("set", "help") == "help" else "wake"
    name = "help" if kind == "help" else str(meta_in["phrase"])
    chosen = threshold if threshold is not None else DEFAULT_THRESHOLDS[kind]

    arrays = {
        "mean": scaler.mean_.astype(np.float32),
        "scale": scaler.scale_.astype(np.float32),
    }
    for i, (w, b) in enumerate(zip(mlp.coefs_, mlp.intercepts_)):
        arrays[f"W{i}"] = w.astype(np.float32)
        arrays[f"b{i}"] = b.astype(np.float32)
    meta = {
        "format": FORMAT,
        "name": name,
        "kind": kind,
        "say": name.replace("-", " ").title() if kind == "wake" else None,
        "languages": ["hi-IN", "en-IN"] if kind == "help" else None,
        "threshold": chosen,
        "threshold_source": "given on the command line" if threshold is not None else "provisional default, not measured",
        "window": int(bundle["window"]),
        "layers": len(mlp.coefs_),
        "activation": mlp.activation,
        "out_activation": mlp.out_activation_,
        # Every head exported before W-0 is measured says so, and the device
        # prints this at boot.
        "provenance": "synthetic Bulbul speech only; not measured on people (W-0 skipped)",
        "trained": meta_in,
        "exported_from": src.name,
    }

    # The check: numpy against scikit-learn, on windows the device would see.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from pi_client.wake.heads import Head

    head = Head(
        name=name,
        kind=kind,
        threshold=chosen,
        window=meta["window"],
        mean=arrays["mean"],
        scale=arrays["scale"],
        layers=tuple((arrays[f"W{i}"], arrays[f"b{i}"]) for i in range(meta["layers"])),
        meta=meta,
    )
    ours = np.array([head(x) for x in check_windows])
    theirs = pipe.predict_proba(check_windows)[:, 1]
    worst = float(np.max(np.abs(ours - theirs)))
    if worst > 1e-4:
        raise SystemExit(f"{src}: numpy and scikit-learn disagree by {worst:.2e} -- not exported")

    out.parent.mkdir(parents=True, exist_ok=True)
    np.savez(out, meta=np.array(json.dumps(meta)), **arrays)
    return {"head": name, "kind": kind, "threshold": chosen, "out": str(out), "max_disagreement": worst}


def main() -> int:
    utf8_output()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data")
    ap.add_argument("--out", default=str(DEVICE_MODELS))
    ap.add_argument("--threshold", action="append", default=[], help="NAME=VALUE, e.g. help=0.25")
    args = ap.parse_args()

    root = data_dir(args.data)
    given = {}
    for t in args.threshold:
        k, _, v = t.partition("=")
        given[k.strip()] = float(v)

    sources = sorted((root / "models").glob("*.joblib"))
    if not sources:
        print(f"no heads under {root / 'models'} -- run pi/w0/train.py first")
        return 1

    # Real feature windows to check against: a few seconds of synthetic speech.
    from common import feature_extractor, list_wavs, load_wav, windows

    feats = feature_extractor()
    clips = list_wavs(root / "synthetic")[:12]
    check = np.stack([w for p in clips for w in windows(feats, load_wav(p))][:400]) if clips else None
    if check is None:
        rng = np.random.default_rng(0)
        check = rng.normal(0, 1, (200, 16 * 96)).astype(np.float32)

    for src in sources:
        stem = src.stem  # help, wake-hey-shravaan
        print(json.dumps(export(src, Path(args.out) / f"{stem}.npz", given.get(stem), check)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
