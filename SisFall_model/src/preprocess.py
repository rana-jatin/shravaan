"""SisFall preprocessing: load -> decimate -> window -> label -> features.

This module is the single source of truth for the feature definition.  Both
``train.py`` and ``predict.py`` import ``FEATURE_NAMES`` and ``extract_features``
from here so the two can never drift apart.

Design constraints baked in (from the dataset audit):

* subject is taken from the *containing folder*, never from the filename
  (``SA15/D17_SE15_R01.txt`` belongs to SA15);
* only ADXL345 (cols 1-3) + ITG3200 (cols 4-6) are used -- the MMA8451Q
  saturates in 23.3% of fall trials vs 0.5% of ADL trials and is dropped;
* 200 Hz -> 50 Hz zero-phase FIR decimation;
* labels are per *window*: only +-0.5 s around the impact is positive, a
  +-1.75 s guard band is dropped, and every window after the subject is on the
  floor is negative.  Nothing is ever computed over a whole trial.
"""
from __future__ import annotations

import os
import re
import sys
from collections import OrderedDict

import numpy as np
import pandas as pd
from scipy import signal
from scipy import stats

# ---------------------------------------------------------------- shared I/O
_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
if os.path.join(_ROOT, "analysis") not in sys.path:
    sys.path.insert(0, os.path.join(_ROOT, "analysis"))

import sisfall_io as sio  # noqa: E402  (tolerant loader, already in this repo)

DATASET_DIR = os.path.join(_ROOT, "SisFall_dataset")
PARQUET_PATH = os.path.join(_ROOT, "data", "windows.parquet")

# ------------------------------------------------------------------- config
FS_IN = 200.0            # Hz, as recorded
FS_OUT = 50.0            # Hz, after decimation (finding 4)
DECIM = int(round(FS_IN / FS_OUT))
CHANNEL_IDX = (0, 1, 2, 3, 4, 5)   # ADXL x/y/z + ITG x/y/z.  MMA (6,7,8) dropped.
CHANNEL_NAMES = ("ax", "ay", "az", "gx", "gy", "gz")

WINDOW_S = 2.0
STRIDE_TRAIN_S = 0.25
STRIDE_EVAL_S = 0.5
WIN = int(round(WINDOW_S * FS_OUT))            # 100 samples
# The spec pins the training stride at 12 samples for "0.25 s" (12/50 = 0.24 s).
# The evaluation grid is then exactly every second training window, so one pass
# over the corpus produces both grids and they stay perfectly nested.
STRIDE_TRAIN = 12
STRIDE_EVAL = 2 * STRIDE_TRAIN                 # 24 samples = 0.48 s

POS_HALFWIDTH_S = 0.5     # window centre this close to impact -> positive
GUARD_HALFWIDTH_S = 1.75  # ...this close but not positive -> dropped
LABEL_DROP = -1

ORIENT_SEG_S = 0.4        # head/tail segment used for the orientation-change feature
GRAV_REF = np.array([0.0, -1.0, 0.0])   # gravity rests on -y in 98.8% of files

FREEFALL_G = 0.6
IMPACT_G = 2.0

SUBJECT_RE = re.compile(r"^S[AE]\d{2}$")

PREPROCESS_CONFIG = OrderedDict(
    fs_in=FS_IN, fs_out=FS_OUT, decim=DECIM, decim_ftype="fir", decim_zero_phase=True,
    window_s=WINDOW_S, window_samples=WIN,
    stride_train_s=STRIDE_TRAIN / FS_OUT, stride_eval_s=STRIDE_EVAL / FS_OUT,
    stride_train_samples=STRIDE_TRAIN, stride_eval_samples=STRIDE_EVAL,
    channel_idx=list(CHANNEL_IDX), channel_names=list(CHANNEL_NAMES),
    pos_halfwidth_s=POS_HALFWIDTH_S, guard_halfwidth_s=GUARD_HALFWIDTH_S,
    orient_seg_s=ORIENT_SEG_S, freefall_g=FREEFALL_G, impact_g=IMPACT_G,
    accel_scale_g=sio.ADXL_G, gyro_scale_dps=sio.ITG_DPS,
)

# ----------------------------------------------------------------- features
FEATURE_NAMES = [
    # SMV = ||a||
    "smv_max", "smv_min", "smv_mean", "smv_std", "smv_range", "smv_rms",
    "smv_skew", "smv_kurt",
    # vertical / horizontal split about the window-mean gravity direction
    "vert_max", "vert_min", "vert_std", "horiz_max", "horiz_mean", "horiz_std",
    # orientation change *within* the window
    "orient_change_deg", "tilt_start_deg", "tilt_end_deg",
    # jerk
    "jerk_max", "jerk_mean",
    # gyroscope
    "gyr_max", "gyr_mean", "gyr_std", "gyr_jerk_max", "gyr_sma",
    # per-axis
    "ax_std", "ay_std", "az_std", "gx_std", "gy_std", "gz_std",
    "ax_absmax", "ay_absmax", "az_absmax", "gx_absmax", "gy_absmax", "gz_absmax",
    # free-fall / impact structure
    "acc_sma", "n_below_freefall", "n_above_impact", "min_before_max",
    "min_to_max_s",
]
N_FEATURES = len(FEATURE_NAMES)


def _unit(v, axis=-1, fallback=GRAV_REF):
    n = np.linalg.norm(v, axis=axis, keepdims=True)
    out = np.divide(v, n, out=np.zeros_like(v), where=n > 1e-12)
    flat = np.squeeze(n, axis=axis) <= 1e-12
    if np.any(flat):
        out[flat] = fallback
    return out


def _angle_deg(u, v):
    c = (_unit(u) * _unit(v)).sum(-1)
    return np.degrees(np.arccos(np.clip(c, -1.0, 1.0)))


def extract_features(windows, fs=FS_OUT):
    """(n_windows, WIN, 6) -> (n_windows, N_FEATURES) float32, columns in
    ``FEATURE_NAMES`` order.  A single (WIN, 6) window is accepted too."""
    W = np.asarray(windows, dtype=np.float64)
    if W.ndim == 2:
        W = W[None, ...]
    if W.ndim != 3 or W.shape[2] != len(CHANNEL_NAMES):
        raise ValueError(f"expected (n, samples, 6), got {W.shape}")
    n = W.shape[1]
    a, g = W[:, :, 0:3], W[:, :, 3:6]

    smv = np.sqrt((a ** 2).sum(-1))
    gmag = np.sqrt((g ** 2).sum(-1))

    ghat = _unit(a.mean(axis=1))                       # window-mean gravity direction
    vert = (a * ghat[:, None, :]).sum(-1)
    horiz = np.linalg.norm(a - vert[:, :, None] * ghat[:, None, :], axis=-1)

    k = max(1, min(n // 2, int(round(ORIENT_SEG_S * fs))))
    v_start, v_end = a[:, :k, :].mean(1), a[:, -k:, :].mean(1)
    grav_ref = np.broadcast_to(GRAV_REF, v_end.shape)

    djerk = np.abs(np.diff(smv, axis=1)) * fs
    dgyr = np.abs(np.diff(gmag, axis=1)) * fs

    axis_std = W.std(axis=1)
    axis_absmax = np.abs(W).max(axis=1)

    imin, imax = smv.argmin(axis=1), smv.argmax(axis=1)

    f = OrderedDict()
    f["smv_max"] = smv.max(1)
    f["smv_min"] = smv.min(1)
    f["smv_mean"] = smv.mean(1)
    f["smv_std"] = smv.std(1)
    f["smv_range"] = f["smv_max"] - f["smv_min"]
    f["smv_rms"] = np.sqrt((smv ** 2).mean(1))
    f["smv_skew"] = np.nan_to_num(stats.skew(smv, axis=1))
    f["smv_kurt"] = np.nan_to_num(stats.kurtosis(smv, axis=1))

    f["vert_max"] = vert.max(1)
    f["vert_min"] = vert.min(1)
    f["vert_std"] = vert.std(1)
    f["horiz_max"] = horiz.max(1)
    f["horiz_mean"] = horiz.mean(1)
    f["horiz_std"] = horiz.std(1)

    f["orient_change_deg"] = _angle_deg(v_start, v_end)
    f["tilt_start_deg"] = _angle_deg(v_start, grav_ref)
    f["tilt_end_deg"] = _angle_deg(v_end, grav_ref)

    f["jerk_max"] = djerk.max(1)
    f["jerk_mean"] = djerk.mean(1)

    f["gyr_max"] = gmag.max(1)
    f["gyr_mean"] = gmag.mean(1)
    f["gyr_std"] = gmag.std(1)
    f["gyr_jerk_max"] = dgyr.max(1)
    f["gyr_sma"] = np.abs(g).sum(-1).mean(1)

    for i, name in enumerate(CHANNEL_NAMES):
        f[f"{name}_std"] = axis_std[:, i]
    for i, name in enumerate(CHANNEL_NAMES):
        f[f"{name}_absmax"] = axis_absmax[:, i]

    f["acc_sma"] = np.abs(a).sum(-1).mean(1)
    f["n_below_freefall"] = (smv < FREEFALL_G).sum(1).astype(np.float64)
    f["n_above_impact"] = (smv > IMPACT_G).sum(1).astype(np.float64)
    f["min_before_max"] = (imin < imax).astype(np.float64)
    f["min_to_max_s"] = (imax - imin) / fs

    if list(f) != FEATURE_NAMES:
        raise AssertionError("feature assembly order drifted from FEATURE_NAMES")
    return np.column_stack([f[k] for k in FEATURE_NAMES]).astype(np.float32)



# --------------------------------------------------------------- event logic
# Two firing windows belong to the same event if their centres are no further
# apart than one evaluation step (plus slack for the 0.25 s grid).
EVENT_MAX_GAP_S = STRIDE_EVAL / FS_OUT + 1e-6


def merge_events(t_center, proba, threshold, max_gap_s=EVENT_MAX_GAP_S,
                 window_s=WINDOW_S):
    """Merge consecutive firing windows into events.

    Returns a list of dicts with ``start_s`` / ``end_s`` (the span of signal the
    firing windows cover), ``peak_prob``, ``peak_t_s`` and ``n_windows``.
    Shared by train.py and predict.py so the two count events identically."""
    t_center = np.asarray(t_center, dtype=float)
    proba = np.asarray(proba, dtype=float)
    order = np.argsort(t_center, kind="stable")
    t_center, proba = t_center[order], proba[order]
    fire = proba >= threshold

    events, cur = [], None
    for t, p, f in zip(t_center, proba, fire):
        if not f:
            cur = None
            continue
        if cur is not None and (t - cur["_last_t"]) <= max_gap_s:
            cur["_last_t"] = t
            cur["end_s"] = t + window_s / 2.0
            cur["n_windows"] += 1
            if p > cur["peak_prob"]:
                cur["peak_prob"], cur["peak_t_s"] = p, t
        else:
            cur = dict(start_s=t - window_s / 2.0, end_s=t + window_s / 2.0,
                       peak_prob=p, peak_t_s=t, n_windows=1, _last_t=t)
            events.append(cur)
    for e in events:
        e.pop("_last_t", None)
    return events


# -------------------------------------------------------------- enumeration
def iter_trials(dataset_dir=DATASET_DIR):
    """Yield one dict per trial file.  Subject comes from the containing folder
    (finding 1), so ``SA15/D17_SE15_R01.txt`` is attributed to SA15.  Only
    ``*.txt`` whose name matches the trial pattern are returned, which skips the
    39 ``desktop.ini`` strays, ``images.rar`` and the root ``Readme.txt``."""
    for folder in sorted(os.listdir(dataset_dir)):
        fdir = os.path.join(dataset_dir, folder)
        if not os.path.isdir(fdir) or not SUBJECT_RE.match(folder):
            continue
        for fname in sorted(os.listdir(fdir)):
            if not fname.lower().endswith(".txt"):
                continue
            meta = sio.parse_name(fname)
            if meta is None:
                continue
            yield dict(path=os.path.join(fdir, fname), file=fname,
                       subject=folder,                     # folder, not filename
                       name_subject=meta["subject"],       # kept for auditing
                       code=meta["code"], trial=meta["trial"],
                       cohort=folder[:2], is_fall=meta["is_fall"])


# ------------------------------------------------------- signal conditioning
def to_50hz(x, fs_in=FS_IN):
    """Anti-aliased resample of an (n, c) array to FS_OUT."""
    x = np.asarray(x, dtype=np.float64)
    if abs(fs_in - FS_OUT) < 1e-9:
        return x
    if fs_in < FS_OUT:
        raise ValueError(f"input rate {fs_in} Hz is below the {FS_OUT} Hz model rate")
    q = fs_in / FS_OUT
    if abs(q - round(q)) < 1e-9:
        return signal.decimate(x, int(round(q)), ftype="fir", zero_phase=True, axis=0)
    from fractions import Fraction
    fr = Fraction(FS_OUT / fs_in).limit_denominator(1000)
    return signal.resample_poly(x, fr.numerator, fr.denominator, axis=0)


def load_trial(path, fs_in=FS_IN):
    """Raw SisFall .txt -> (n, 6) float array at FS_OUT in [g, g, g, dps, dps, dps]."""
    raw, diag = sio.load_raw(path)
    if raw is None or raw.shape[0] == 0:
        return None, diag
    x = sio.to_units(raw)[:, list(CHANNEL_IDX)]     # MMA columns never leave the loader
    return to_50hz(x, fs_in), diag


# ------------------------------------------------------- windowing / labels
def window_starts(n_samples, stride=STRIDE_TRAIN, win=WIN):
    if n_samples < win:
        return np.empty(0, dtype=np.int64)
    return np.arange(0, n_samples - win + 1, stride, dtype=np.int64)


def make_windows(x, starts, win=WIN):
    """(n, c) + start indices -> (n_starts, win, c) view-backed array."""
    if len(starts) == 0:
        return np.empty((0, win, x.shape[1]), dtype=np.float64)
    sw = np.lib.stride_tricks.sliding_window_view(x, win, axis=0)   # (n-win+1, c, win)
    return np.ascontiguousarray(sw[starts].transpose(0, 2, 1))


def impact_index(x):
    """Impact = argmax of the acceleration magnitude over the decimated trial."""
    return int(np.argmax(np.sqrt((x[:, 0:3] ** 2).sum(axis=1))))


def label_windows(starts, is_fall, impact_idx, fs=FS_OUT, win=WIN):
    """Per-window label: 1 positive, 0 negative, LABEL_DROP guard band.

    Everything outside the +-1.75 s guard is negative -- *including* every window
    after the subject is lying on the mattress.  That is what stops the model
    from learning the post-impact posture artefact (finding 3)."""
    centres = starts + win // 2
    if not is_fall:
        return np.zeros(len(starts), dtype=np.int8), np.full(len(starts), np.nan)
    off = (centres - impact_idx) / fs
    lab = np.zeros(len(starts), dtype=np.int8)
    lab[np.abs(off) <= GUARD_HALFWIDTH_S] = LABEL_DROP
    lab[np.abs(off) <= POS_HALFWIDTH_S] = 1
    return lab, off


def process_trial(trial, fs_in=FS_IN, stride=STRIDE_TRAIN):
    """One trial file -> a DataFrame of labelled, featurised windows (guard dropped)."""
    x, diag = load_trial(trial["path"], fs_in)
    if x is None or x.shape[0] < WIN:
        return None
    starts = window_starts(x.shape[0], stride)
    if len(starts) == 0:
        return None
    imp = impact_index(x) if trial["is_fall"] else -1
    lab, off = label_windows(starts, trial["is_fall"], imp)
    keep = lab != LABEL_DROP

    feats = extract_features(make_windows(x[:, :], starts[keep]))
    df = pd.DataFrame(feats, columns=FEATURE_NAMES)
    df["label"] = lab[keep].astype(np.int8)
    df["subject"] = trial["subject"]
    df["cohort"] = trial["cohort"]
    df["code"] = trial["code"]
    df["trial"] = np.int16(trial["trial"])
    df["file"] = trial["file"]
    df["trial_id"] = f"{trial['subject']}/{trial['file']}"
    df["is_fall_trial"] = bool(trial["is_fall"])
    df["win_start"] = starts[keep].astype(np.int32)
    df["t_center_s"] = ((starts[keep] + WIN // 2) / FS_OUT).astype(np.float32)
    df["impact_offset_s"] = off[keep].astype(np.float32)
    # the 0.5 s evaluation grid is exactly every other 0.25 s training window
    df["eval_grid"] = (starts[keep] % STRIDE_EVAL == 0)
    df["trial_dur_s"] = np.float32(x.shape[0] / FS_OUT)
    df["n_dropped_guard"] = np.int16((~keep).sum())
    return df


def _worker(trial):
    try:
        return process_trial(trial)
    except Exception as exc:                       # pragma: no cover
        print(f"  !! {trial['path']}: {exc!r}", flush=True)
        return None


def build_dataset(dataset_dir=DATASET_DIR, out_path=PARQUET_PATH, n_jobs=-1,
                  rebuild=False, verbose=True):
    """Build (or load from cache) the windowed + featurised Parquet table."""
    if os.path.exists(out_path) and not rebuild:
        if verbose:
            print(f"[preprocess] reusing cached {out_path}")
        return pd.read_parquet(out_path)

    trials = list(iter_trials(dataset_dir))
    if verbose:
        print(f"[preprocess] {len(trials)} trial files under {dataset_dir}")
    from joblib import Parallel, delayed
    parts = Parallel(n_jobs=n_jobs, verbose=5 if verbose else 0, batch_size=8)(
        delayed(_worker)(t) for t in trials)
    parts = [p for p in parts if p is not None and len(p)]
    df = pd.concat(parts, ignore_index=True)
    for c in ("subject", "cohort", "code", "file", "trial_id"):
        df[c] = df[c].astype("category")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    df.to_parquet(out_path, index=False)
    if verbose:
        print(f"[preprocess] wrote {out_path}  ({len(df):,} windows, "
              f"{os.path.getsize(out_path)/1e6:.1f} MB)")
    return df


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(description="Build the windowed SisFall dataset.")
    ap.add_argument("--dataset", default=DATASET_DIR)
    ap.add_argument("--out", default=PARQUET_PATH)
    ap.add_argument("--rebuild", action="store_true")
    ap.add_argument("--n-jobs", type=int, default=-1)
    a = ap.parse_args()
    d = build_dataset(a.dataset, a.out, n_jobs=a.n_jobs, rebuild=a.rebuild)
    print(d.groupby("label", observed=True).size())
