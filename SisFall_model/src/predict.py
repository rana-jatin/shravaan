"""Standalone fall-detection inference for SisFall recordings.

    python src/predict.py --input <file.txt | directory>
                          [--model models/fall_detector_v1.joblib]
                          [--threshold 0.9] [--fs 200] [--csv out.csv] [--json out.json]

Accepts a raw SisFall ``.txt``, a directory of them, or a generic CSV with columns
``ax,ay,az,gx,gy,gz`` (g and deg/s) together with ``--fs``.

All preprocessing -- decimation, windowing, features, event merging -- is imported
from ``preprocess.py``.  Nothing is reimplemented here, because a second copy that
drifts from the training code is the usual way these pipelines quietly break.

Exit status: 0 on success (whether or not any event was found), 1 if an input file
could not be read or parsed.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import preprocess as P  # noqa: E402  -- the one and only preprocessing implementation

DEFAULT_MODEL = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "models", "fall_detector_v1.joblib")

GENERIC_COLUMNS = ["ax", "ay", "az", "gx", "gy", "gz"]


class InputError(Exception):
    """Raised for an unreadable or unusable input file."""


# ------------------------------------------------------------------- artifact
def load_bundle(path=DEFAULT_MODEL):
    """Load the saved bundle, refusing to run under a different scikit-learn."""
    import joblib
    import sklearn

    if not os.path.exists(path):
        raise InputError("model artifact not found: {}\nRun `python src/train.py` "
                         "first.".format(path))
    bundle = joblib.load(path)
    trained = bundle.get("versions", {}).get("sklearn")
    current = sklearn.__version__
    if trained != current:
        raise RuntimeError(
            "scikit-learn version mismatch.\n"
            "  artifact was trained with scikit-learn {}\n"
            "  this environment has        scikit-learn {}\n"
            "Unpickled tree ensembles are not portable across versions; predictions "
            "would be silently wrong or the load would crash later.\n"
            "Either `pip install scikit-learn=={}` or retrain with "
            "`python src/train.py`.".format(trained, current, trained))
    if list(bundle.get("feature_names", [])) != list(P.FEATURE_NAMES):
        raise RuntimeError(
            "feature mismatch between the artifact and preprocess.FEATURE_NAMES.\n"
            "  artifact: {} features\n  preprocess.py: {} features\n"
            "Retrain so the two agree.".format(
                len(bundle.get("feature_names", [])), len(P.FEATURE_NAMES)))
    return bundle


# ---------------------------------------------------------------- input side
def _read_generic_csv(path):
    """Generic CSV with ax,ay,az,gx,gy,gz columns already in g and deg/s."""
    import pandas as pd
    df = pd.read_csv(path)
    df.columns = [str(c).strip().lower() for c in df.columns]
    missing = [c for c in GENERIC_COLUMNS if c not in df.columns]
    if missing:
        raise InputError("{}: not a SisFall file and missing generic columns {}"
                         .format(path, missing))
    x = df[GENERIC_COLUMNS].to_numpy(dtype=np.float64)
    if not np.isfinite(x).all():
        keep = np.isfinite(x).all(axis=1)
        x = x[keep]
    return x


def _looks_like_sisfall(path):
    try:
        with open(path, "rb") as fh:
            head = fh.read(400)
    except OSError as exc:
        raise InputError("{}: {}".format(path, exc))
    first = head.split(b"\n", 1)[0].strip()
    return first.endswith(b";") and first.count(b",") == 8


def read_signal(path, fs_in):
    """Any supported input -> (n, 6) array at FS_OUT in [g, g, g, dps, dps, dps]."""
    if not os.path.isfile(path):
        raise InputError("no such file: {}".format(path))
    if _looks_like_sisfall(path):
        x, diag = P.load_trial(path, fs_in)
        if x is None:
            raise InputError("{}: could not parse ({})".format(path, diag))
        return x, "sisfall-raw"
    raw = _read_generic_csv(path)
    if raw.shape[0] == 0:
        raise InputError("{}: no usable rows".format(path))
    return P.to_50hz(raw, fs_in), "generic-csv"


# ------------------------------------------------------------------ scoring
def score_signal(x, bundle, threshold):
    """(n, 6) at FS_OUT -> (window table, events)."""
    starts = P.window_starts(x.shape[0], P.STRIDE_EVAL)
    if len(starts) == 0:
        return [], []
    feats = P.extract_features(P.make_windows(x, starts))
    proba = bundle["model"].predict_proba(feats)[:, 1]
    t_center = (starts + P.WIN // 2) / P.FS_OUT
    windows = [dict(window=i, t_start_s=float(s / P.FS_OUT),
                    t_center_s=float(t), t_end_s=float(s / P.FS_OUT + P.WINDOW_S),
                    proba=float(p), fires=bool(p >= threshold))
               for i, (s, t, p) in enumerate(zip(starts, t_center, proba))]
    events = P.merge_events(t_center, proba, threshold)
    return windows, events


def analyse(path, bundle, threshold, fs_in):
    x, kind = read_signal(path, fs_in)
    duration = x.shape[0] / P.FS_OUT
    result = dict(file=os.path.abspath(path), input_kind=kind,
                  duration_s=round(duration, 3), fs_in=fs_in, fs_model=P.FS_OUT,
                  threshold=threshold, n_windows=0, events=[], windows=[],
                  too_short=False)
    if x.shape[0] < P.WIN:
        result["too_short"] = True
        result["message"] = ("recording is {:.2f} s, shorter than the {:.1f} s "
                             "window - no decision made".format(duration, P.WINDOW_S))
        return result
    windows, events = score_signal(x, bundle, threshold)
    result["n_windows"] = len(windows)
    result["windows"] = windows
    result["events"] = events
    result["max_proba"] = max((w["proba"] for w in windows), default=0.0)
    return result


# ------------------------------------------------------------------- output
def print_report(res):
    name = os.path.basename(res["file"])
    if res["too_short"]:
        print("{}: {}".format(name, res["message"]))
        return
    print("{}  ({:.2f} s, {} windows @ {:.2f} s stride, threshold {:.3f})".format(
        name, res["duration_s"], res["n_windows"], P.STRIDE_EVAL / P.FS_OUT,
        res["threshold"]))
    ev = res["events"]
    if not ev:
        print("  no fall events detected   (peak window probability {:.4f})".format(
            res["max_proba"]))
        return
    print("  {} fall event{} detected   (peak window probability {:.4f})".format(
        len(ev), "" if len(ev) == 1 else "s", res["max_proba"]))
    for i, e in enumerate(ev, 1):
        print("    event {}: {:7.2f} s -> {:7.2f} s   peak p={:.4f} at {:.2f} s   "
              "({} window{})".format(i, e["start_s"], e["end_s"], e["peak_prob"],
                                     e["peak_t_s"], e["n_windows"],
                                     "" if e["n_windows"] == 1 else "s"))


def collect_inputs(target):
    if os.path.isdir(target):
        files = sorted(os.path.join(target, f) for f in os.listdir(target)
                       if f.lower().endswith((".txt", ".csv")))
        if not files:
            raise InputError("no .txt or .csv files in directory: {}".format(target))
        return files
    return [target]


def main(argv=None):
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", required=True,
                    help="a SisFall .txt, a generic CSV, or a directory of them")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--threshold", type=float, default=None,
                    help="override the threshold stored in the artifact")
    ap.add_argument("--fs", type=float, default=P.FS_IN,
                    help="input sampling rate in Hz (default %(default)s)")
    ap.add_argument("--csv", default=None, help="write per-window results here")
    ap.add_argument("--json", default=None, help="write the full result here")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    try:
        bundle = load_bundle(args.model)
    except (InputError, RuntimeError) as exc:
        print("error: {}".format(exc), file=sys.stderr)
        return 1

    threshold = args.threshold if args.threshold is not None else bundle["threshold"]
    if not args.quiet and args.threshold is None:
        op = bundle.get("threshold_operating_point", {})
        print("model: {}\nthreshold {:.3f} from the artifact ({})\n".format(
            os.path.basename(args.model), threshold, op.get("rationale", "n/a")))

    try:
        targets = collect_inputs(args.input)
    except InputError as exc:
        print("error: {}".format(exc), file=sys.stderr)
        return 1

    results, failed = [], 0
    for path in targets:
        try:
            res = analyse(path, bundle, threshold, args.fs)
        except InputError as exc:
            print("error: {}".format(exc), file=sys.stderr)
            failed += 1
            continue
        results.append(res)
        if not args.quiet:
            print_report(res)

    if not args.quiet and len(results) > 1:
        n_ev = sum(len(r["events"]) for r in results)
        n_files = sum(1 for r in results if r["events"])
        print("\nsummary: {} file(s) scored, {} with events, {} events total".format(
            len(results), n_files, n_ev))

    if args.csv:
        with open(args.csv, "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(["file", "window", "t_start_s", "t_center_s", "t_end_s",
                        "proba", "fires"])
            for r in results:
                for win in r["windows"]:
                    w.writerow([os.path.basename(r["file"]), win["window"],
                                "%.3f" % win["t_start_s"], "%.3f" % win["t_center_s"],
                                "%.3f" % win["t_end_s"], "%.6f" % win["proba"],
                                int(win["fires"])])
        if not args.quiet:
            print("wrote {}".format(args.csv))

    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump(dict(model=os.path.abspath(args.model), threshold=threshold,
                           results=results), fh, indent=2)
        if not args.quiet:
            print("wrote {}".format(args.json))

    if failed:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
