"""Writes mobile/src/data/fall-windows.json: SisFall recordings, cut into the fall
model's windows and scored, for the Health tab's "How the fall detector reads
motion" screen.

    python mobile/scripts/make-fall-windows.py     (from the repo root)

Needs what SisFall_model/src/train.py needs: the dataset under
SisFall_model/SisFall_dataset/ (not in git, 729 MB), the windowed table at
SisFall_model/data/windows.parquet (`python SisFall_model/src/preprocess.py`
builds it), and the scikit-learn the artifact was trained with.

NOTHING HERE PREPROCESSES A SIGNAL. Decimation, windowing, labels and features
are imported from SisFall_model/src/preprocess.py, the one implementation the
Pi and the laptop's fall service also import. The phone only draws what this
writes, so a chart cannot disagree with the model about where a window starts.

THE SCORES COME FROM MODELS THAT NEVER SAW THE PERSON. Scoring these trials with
the shipped artifact would show a model grading its own homework: it was fitted
on every subject, these included. So each trial is scored by the subject-CV fold
model train.py held that subject out of (its splits are recorded in the
artifact), refit here with the shipped hyperparameters. On the evaluation grid
those predictions equal models/oof_predictions.parquet exactly, which was
checked when this was written; that file is what the 0.96 threshold was chosen
on. Unlike that file, every window is scored, the guard band included, because
the live detector (pi/pi_client/fall/detector.py) scores those too.

Why not one model trained without both showcase subjects: tried, and with the
shipped `l2_regularization=0.0` that fit came out numerically unstable, with
log-odds near +-100,000 instead of the fold models' +-20. Its decisions on these
trials were the same, but its scores were not ones the threshold was ever chosen
on. The fold models are.

The scores are written as log-odds (`z`) as well as probabilities (`p`): the
model is confident enough that nearly every window's probability rounds to 0 or
1, and a chart of those is a row of spikes. The log-odds show how close a window
came. The threshold 0.96 is +3.18.
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier

REPO = Path(__file__).resolve().parents[2]
MODEL_ROOT = REPO / "SisFall_model"
sys.path.insert(0, str(MODEL_ROOT / "src"))
import preprocess as P  # noqa: E402 - the model's own, never a copy
import sisfall_io as sio  # noqa: E402

OUT = REPO / "mobile" / "src" / "data" / "fall-windows.json"

# SA06 is a young adult who performed every activity; SE06 is the only older
# subject who performed falls (60, a judo instructor, per train.py). Four falls
# and three activities that train.py lists among its hard negatives.
TRIALS = [
    ("SA06", "F01_SA06_R01.txt"),
    ("SA06", "F06_SA06_R01.txt"),
    ("SA06", "F09_SA06_R01.txt"),
    ("SE06", "F01_SE06_R01.txt"),
    ("SA06", "D18_SA06_R01.txt"),
    ("SA06", "D10_SA06_R01.txt"),
    ("SA06", "D19_SA06_R01.txt"),
]

# pi/pi_client/fall/detector.py: how far past a window's end the stream must
# have reached before that window is scored, so the zero-phase filter never
# runs off the edge of the data.
MARGIN_S = 0.5

# Shown on the phone beside each window. Eight of the 41, chosen because each
# can be read off the window's own chart.
KEY_FEATURES = [
    "smv_max",
    "smv_min",
    "n_below_freefall",
    "n_above_impact",
    "orient_change_deg",
    "tilt_end_deg",
    "gyr_max",
    "jerk_max",
]


def fold_models(bundle, table, subjects):
    """The CV fold model that held out each subject, refit as train.py fit it."""
    splits = bundle["training_metadata"]["splits"]["subject_group_kfold"]
    fold_of = {s: fold for fold, sp in splits.items() for s in sp["test"]}
    models = {}
    for subject in subjects:
        fold = fold_of[subject]
        if fold in models:
            continue
        train = table["subject"].astype(str).isin(splits[fold]["train"])
        if subject in set(table.loc[train, "subject"].astype(str)):
            raise AssertionError(f"{subject} is on the training side of {fold}")
        started = time.time()
        model = HistGradientBoostingClassifier(
            random_state=0, early_stopping=False, **bundle["model_params"]
        )
        model.fit(
            table.loc[train, P.FEATURE_NAMES].to_numpy(np.float32),
            table.loc[train, "label"].to_numpy(),
        )
        models[fold] = model
        print(
            f"{fold}: {table.loc[train, 'subject'].nunique()} subjects, "
            f"{int(train.sum()):,} windows, {time.time() - started:.0f}s"
        )
    return models, fold_of, splits


def main() -> None:
    bundle = joblib.load(MODEL_ROOT / "models" / "fall_detector_v1.joblib")
    threshold = float(bundle["threshold"])
    table = pd.read_parquet(P.PARQUET_PATH)
    models, fold_of, splits = fold_models(bundle, table, sorted({s for s, _ in TRIALS}))
    columns = [P.FEATURE_NAMES.index(k) for k in KEY_FEATURES]

    trials = []
    for subject, fname in TRIALS:
        x, _ = P.load_trial(os.path.join(P.DATASET_DIR, subject, fname))
        meta = sio.parse_name(fname)
        starts = P.window_starts(x.shape[0], P.STRIDE_EVAL)
        feats = P.extract_features(P.make_windows(x, starts))
        model = models[fold_of[subject]]
        proba = model.predict_proba(feats)[:, 1]
        logit = model.decision_function(feats)
        impact = P.impact_index(x) if meta["is_fall"] else -1
        labels, _ = P.label_windows(starts, meta["is_fall"], impact)

        # `fire` is decided here, on the unrounded probability, as the detector
        # decides it: `p` and `z` are rounded for the file, and a window at
        # 0.9596 would round across the threshold.
        windows = [
            dict(
                s=int(s),
                p=float(f"{proba[i]:.3g}"),
                z=round(float(logit[i]), 2),
                fire=bool(proba[i] >= threshold),
                l=int(labels[i]),
                f=[round(float(feats[i, j]), 3) for j in columns],
            )
            for i, s in enumerate(starts)
        ]
        firing = [w for w in windows if w["fire"]]
        report = None
        if firing:
            first = firing[0]
            report = dict(s=first["s"], t_report_s=round((first["s"] + P.WIN) / P.FS_OUT + MARGIN_S, 3))
        events = P.merge_events((starts + P.WIN // 2) / P.FS_OUT, proba, threshold)

        trials.append(
            dict(
                id=f"{subject}/{fname}",
                subject=subject,
                fold=fold_of[subject],
                n_train_subjects=len(splits[fold_of[subject]]["train"]),
                code=meta["code"],
                is_fall=bool(meta["is_fall"]),
                name=sio.ACT_NAMES[meta["code"]],
                n=int(x.shape[0]),
                impact=int(impact) if impact >= 0 else None,
                ax=[round(float(v), 3) for v in x[:, 0]],
                ay=[round(float(v), 3) for v in x[:, 1]],
                az=[round(float(v), 3) for v in x[:, 2]],
                gx=[round(float(v), 1) for v in x[:, 3]],
                gy=[round(float(v), 1) for v in x[:, 4]],
                gz=[round(float(v), 1) for v in x[:, 5]],
                windows=windows,
                report=report,
                n_events=len(events),
            )
        )
        found = (
            f"reported {report['t_report_s'] - impact / P.FS_OUT:+.2f}s after impact"
            if report and impact >= 0
            else ("FIRED ON AN ACTIVITY" if report else "no window fires")
        )
        print(f"{subject}/{fname}  {len(windows)} windows  {found}")

    out = dict(
        threshold=threshold,
        threshold_logit=float(np.log(threshold / (1 - threshold))),
        fs=P.FS_OUT,
        fs_in=P.FS_IN,
        win=P.WIN,
        stride_eval=P.STRIDE_EVAL,
        stride_train=P.STRIDE_TRAIN,
        margin_s=MARGIN_S,
        pos_s=P.POS_HALFWIDTH_S,
        guard_s=P.GUARD_HALFWIDTH_S,
        n_features=P.N_FEATURES,
        key_features=KEY_FEATURES,
        trials=trials,
    )
    OUT.parent.mkdir(parents=True, exist_ok=True)
    # Compact on purpose: the phone fetches this, and .prettierignore keeps the
    # formatter from spreading it one number to a line.
    OUT.write_text(json.dumps(out, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(REPO)} ({OUT.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
