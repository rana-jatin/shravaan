"""Pass 3: build a WINDOW-level detection dataset.

The file-level task is degenerate (see 04_report): falls are the only trials that
END lying down, so one posture scalar separates the classes.  The honest task is
"does this 2 s window contain a fall impact?", where the post-fall lying period
is a NEGATIVE.  That is what a wearable actually has to decide online.

  - 200 Hz -> 50 Hz (anti-aliased decimation; justified by the noise-floor
    analysis: >99.9% of signal energy is below 20 Hz)
  - 2.0 s windows, 0.5 s stride
  - positive  : window centre within +-0.5 s of the impact (argmax SMV) of a
                fall trial
  - guard     : centre within +-1.75 s of the impact but not positive -> dropped
  - negative  : everything else, INCLUDING the post-impact lying period
"""
import os
import sys
import numpy as np
import pandas as pd
from concurrent.futures import ProcessPoolExecutor
from numpy.lib.stride_tricks import sliding_window_view
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sisfall_io as S

FS_IN, FS = 200.0, 50.0
WIN = int(2.0 * FS)        # 100 samples
STRIDE = int(0.5 * FS)     # 25 samples
POS_S, GUARD_S = 0.5, 1.75


def feats(aw, gw):
    """aw: (nw,WIN,3) accel g ; gw: (nw,WIN,3) gyro dps -> dict of (nw,) arrays."""
    smv = np.sqrt((aw ** 2).sum(-1))
    gmag = np.sqrt((gw ** 2).sum(-1))
    f = {}
    f["smv_max"] = smv.max(1); f["smv_min"] = smv.min(1)
    f["smv_mean"] = smv.mean(1); f["smv_std"] = smv.std(1)
    f["smv_rng"] = f["smv_max"] - f["smv_min"]
    f["smv_rms"] = np.sqrt((smv ** 2).mean(1))
    f["smv_skew"] = ((smv - smv.mean(1, keepdims=True)) ** 3).mean(1) / (smv.std(1) ** 3 + 1e-9)
    f["smv_kurt"] = ((smv - smv.mean(1, keepdims=True)) ** 4).mean(1) / (smv.std(1) ** 4 + 1e-9)

    # gravity direction from the window mean -> vertical / horizontal split
    gv = aw.mean(1)
    nv = np.linalg.norm(gv, axis=1, keepdims=True) + 1e-9
    e = gv / nv
    av = np.einsum("nwc,nc->nw", aw, e)
    ah = np.sqrt(np.maximum((aw ** 2).sum(-1) - av ** 2, 0))
    f["vert_max"] = av.max(1); f["vert_min"] = av.min(1); f["vert_std"] = av.std(1)
    f["hor_max"] = ah.max(1); f["hor_std"] = ah.std(1); f["hor_mean"] = ah.mean(1)

    # orientation change WITHIN the window (first 0.4 s vs last 0.4 s)
    k = int(0.4 * FS)
    a1 = aw[:, :k].mean(1); a2 = aw[:, -k:].mean(1)
    c = (a1 * a2).sum(1) / (np.linalg.norm(a1, axis=1) * np.linalg.norm(a2, axis=1) + 1e-9)
    f["dtheta_win"] = np.degrees(np.arccos(np.clip(c, -1, 1)))
    f["tilt_end_win"] = np.degrees(np.arccos(np.clip(-a2[:, 1] / (np.linalg.norm(a2, axis=1) + 1e-9), -1, 1)))

    d = np.diff(smv, axis=1) * FS
    f["jerk_max"] = np.abs(d).max(1); f["jerk_mean"] = np.abs(d).mean(1)
    f["gyr_max"] = gmag.max(1); f["gyr_mean"] = gmag.mean(1); f["gyr_std"] = gmag.std(1)
    f["gyr_jerk_max"] = (np.abs(np.diff(gmag, axis=1)) * FS).max(1)
    f["sma"] = np.abs(aw).sum(-1).mean(1)
    f["sma_gyr"] = np.abs(gw).sum(-1).mean(1)
    for i, ax in enumerate("xyz"):
        f[f"a{ax}_std"] = aw[:, :, i].std(1)
        f[f"a{ax}_absmax"] = np.abs(aw[:, :, i]).max(1)
        f[f"g{ax}_absmax"] = np.abs(gw[:, :, i]).max(1)
    # free-fall evidence
    f["n_lt06"] = (smv < 0.6).sum(1).astype(float)
    f["n_gt2"] = (smv > 2.0).sum(1).astype(float)
    f["min_before_max"] = np.array([s[:max(1, int(np.argmax(s)))].min() for s in smv])
    return f


def job(args):
    folder, fname = args
    meta = S.parse_name(fname)
    if meta is None:
        return None
    try:
        raw, _ = S.load_raw(os.path.join(S.DATASET, folder, fname))
    except Exception:
        return None
    if raw is None or raw.shape[0] < 4 * WIN * 4:
        return None
    u = S.to_units(raw)
    from scipy.signal import decimate
    x = decimate(u[:, [0, 1, 2, 3, 4, 5]], 4, ftype="fir", axis=0, zero_phase=True)
    a, g = x[:, 0:3], x[:, 3:6]
    n = a.shape[0]
    if n < WIN + STRIDE:
        return None

    aw = sliding_window_view(a, WIN, axis=0)[::STRIDE].transpose(0, 2, 1)
    gw = sliding_window_view(g, WIN, axis=0)[::STRIDE].transpose(0, 2, 1)
    starts = np.arange(aw.shape[0]) * STRIDE
    centres = (starts + WIN / 2) / FS

    F = feats(aw, gw)
    df = pd.DataFrame(F)
    df["t_centre"] = centres
    df["folder"] = folder
    df["file"] = fname
    df["code"] = meta["code"]
    df["subject_named"] = meta["subject"]
    df["group"] = folder[:2]
    df["is_fall_file"] = meta["is_fall"]

    if meta["is_fall"]:
        smv_full = np.sqrt((a ** 2).sum(1))
        t_imp = float(np.argmax(smv_full)) / FS
        d = np.abs(centres - t_imp)
        y = np.where(d <= POS_S, 1, np.where(d <= GUARD_S, -1, 0))
        df["t_impact"] = t_imp
    else:
        y = np.zeros(len(df), dtype=int)
        df["t_impact"] = np.nan
    df["y"] = y
    return df


def main():
    jobs = []
    for d in sorted(os.listdir(S.DATASET)):
        p = os.path.join(S.DATASET, d)
        if os.path.isdir(p):
            jobs += [(d, f) for f in sorted(os.listdir(p)) if f.lower().endswith(".txt")]
    print(len(jobs), "files -> windows", flush=True)
    out = []
    with ProcessPoolExecutor(max_workers=min(10, os.cpu_count() or 4)) as ex:
        for i, r in enumerate(ex.map(job, jobs, chunksize=16), 1):
            if r is not None:
                out.append(r)
            if i % 500 == 0:
                print("  ", i, flush=True)
    W = pd.concat(out, ignore_index=True)
    W.to_parquet(os.path.join(S.OUT, "windows.parquet"))
    print("windows:", len(W))
    print(W.y.value_counts().to_string())
    print("positives per fall file:",
          round(W[W.y == 1].groupby('file').size().mean(), 2))


if __name__ == "__main__":
    main()
