"""Pass 1: walk every file in SisFall, verify integrity, and extract a rich
per-file feature/QA row.  Writes analysis/out/per_file.parquet (+ csv)."""
import os
import sys
import time
import warnings
import numpy as np
import pandas as pd
from concurrent.futures import ProcessPoolExecutor, as_completed

import sisfall_io as S

warnings.filterwarnings("ignore")
FS = S.FS


def _roll_stats(x, w):
    """max rolling std and max rolling peak-to-peak of 1-D x, window w samples."""
    n = x.size
    if n <= w:
        return float(x.std()), float(x.max() - x.min())
    c1 = np.concatenate([[0.0], np.cumsum(x)])
    c2 = np.concatenate([[0.0], np.cumsum(x * x)])
    s = c1[w:] - c1[:-w]
    ss = c2[w:] - c2[:-w]
    var = np.maximum(ss / w - (s / w) ** 2, 0.0)
    return float(np.sqrt(var.max())), float(np.nan)


def _max_run(mask):
    """length of the longest run of True in a boolean array."""
    if not mask.any():
        return 0
    d = np.diff(np.concatenate([[0], mask.view(np.int8), [0]]))
    return int((np.flatnonzero(d == -1) - np.flatnonzero(d == 1)).max())


def _lowpass(x, fc=5.0, fs=FS):
    from scipy.signal import butter, filtfilt
    b, a = butter(2, fc / (fs / 2.0), btype="low")
    if x.shape[0] < 20:
        return x
    return filtfilt(b, a, x, axis=0)


def process(args):
    subdir, fname = args
    path = os.path.join(S.DATASET, subdir, fname)
    meta = S.parse_name(fname) or {"file": fname, "code": None, "subject": subdir,
                                   "trial": None, "group": subdir[:2],
                                   "is_fall": None, "activity": "?"}
    r = dict(meta)
    r["folder"] = subdir
    r["name_ok"] = S.parse_name(fname) is not None
    r["folder_matches_subject"] = (r.get("subject") == subdir)
    try:
        raw, diag = S.load_raw(path)
    except Exception as exc:
        r["load_error"] = repr(exc)
        return r
    r["n_bytes"] = diag["n_bytes"]
    r["bad_rows"] = diag["bad_rows"]
    r["has_crlf"] = diag["has_crlf"]
    r["n_rows_raw"] = diag.get("n_rows_raw", 0)
    if raw is None or raw.shape[0] < 50:
        r["load_error"] = diag.get("error", "too few rows")
        r["n"] = 0 if raw is None else int(raw.shape[0])
        return r

    n = raw.shape[0]
    r["n"] = n
    r["dur_s"] = n / FS
    r["n_cols"] = raw.shape[1]

    # ---------- integrity on raw counts ----------
    r["n_sat_hi"] = int((raw >= S.SAT).sum())
    r["n_sat_lo"] = int((raw <= S.SAT_LO).sum())
    for i, c in enumerate(S.COLS):
        r[f"sat_{c}"] = int((raw[:, i] >= S.SAT[i]).sum() + (raw[:, i] <= S.SAT_LO[i]).sum())
    r["n_dup_rows"] = int((np.diff(raw, axis=0) == 0).all(axis=1).sum())
    r["max_stuck_run"] = _max_run((np.diff(raw, axis=0) == 0).all(axis=1))
    r["n_const_ch"] = int((raw.std(axis=0) == 0).sum())
    r["raw_out_of_range"] = int(((raw > S.SAT).sum() + (raw < S.SAT_LO).sum()))

    # ---------- physical units ----------
    u = S.to_units(raw)
    ad, gy, mm = u[:, 0:3], u[:, 3:6], u[:, 6:9]

    for i, c in enumerate(S.COLS):
        col = u[:, i]
        r[f"{c}_min"] = float(col.min())
        r[f"{c}_max"] = float(col.max())
        r[f"{c}_mean"] = float(col.mean())
        r[f"{c}_std"] = float(col.std())

    a = S.smv(ad)          # g
    am = S.smv(mm)         # g
    w = S.smv(gy)          # deg/s

    r["smv_max"] = float(a.max()); r["smv_min"] = float(a.min())
    r["smv_mean"] = float(a.mean()); r["smv_std"] = float(a.std())
    r["smv_p99"] = float(np.percentile(a, 99)); r["smv_p01"] = float(np.percentile(a, 1))
    r["mma_smv_max"] = float(am.max()); r["mma_smv_min"] = float(am.min())
    r["mma_smv_mean"] = float(am.mean()); r["mma_smv_std"] = float(am.std())
    r["gyr_max"] = float(w.max()); r["gyr_mean"] = float(w.mean()); r["gyr_std"] = float(w.std())

    # per-axis extremes (g / dps)
    r["acc_absmax"] = float(np.abs(ad).max())
    r["gyr_absmax_axis"] = float(np.abs(gy).max())

    # ---------- classic fall-detection descriptors ----------
    r["sma"] = float(np.abs(ad).sum(axis=1).mean())                    # signal magnitude area
    jerk = np.abs(np.diff(a)) * FS
    r["jerk_max"] = float(jerk.max())
    r["jerk_mean"] = float(jerk.mean())
    r["gyr_jerk_max"] = float((np.abs(np.diff(w)) * FS).max())

    for wl, tag in ((int(0.5 * FS), "05s"), (int(1.0 * FS), "1s"), (int(2.0 * FS), "2s")):
        r[f"smv_rollstd_{tag}"] = _roll_stats(a, wl)[0]
        r[f"gyr_rollstd_{tag}"] = _roll_stats(w, wl)[0]

    # orientation: gravity reference from the first second, low-passed signal
    g0 = ad[:int(FS)].mean(axis=0)
    ng = np.linalg.norm(g0)
    lp = _lowpass(ad)
    nl = np.linalg.norm(lp, axis=1)
    if ng > 1e-6:
        cos = np.clip((lp @ (g0 / ng)) / np.maximum(nl, 1e-9), -1, 1)
        tilt = np.degrees(np.arccos(cos))
        r["tilt_max"] = float(tilt.max())
        r["tilt_end2s"] = float(tilt[-int(2 * FS):].mean())
        r["tilt_start2s"] = float(tilt[:int(2 * FS)].mean())
        r["tilt_delta"] = r["tilt_end2s"] - r["tilt_start2s"]
    r["g0_norm"] = float(ng)
    r["g0_x"], r["g0_y"], r["g0_z"] = [float(v) for v in g0]

    # horizontal / vertical split relative to that gravity vector
    if ng > 1e-6:
        e = g0 / ng
        av = ad @ e                       # component along gravity
        ah = np.linalg.norm(ad - np.outer(av, e), axis=1)
        r["vert_absmax"] = float(np.abs(av).max())
        r["hor_max"] = float(ah.max())
        r["hor_rollstd_05s"] = _roll_stats(ah, int(0.5 * FS))[0]
        r["vert_rollstd_05s"] = _roll_stats(av, int(0.5 * FS))[0]

    # free fall / impact structure
    r["ff_samples_lt06"] = int((a < 0.6).sum())
    r["ff_run_lt06"] = _max_run(a < 0.6)
    r["ff_run_lt08"] = _max_run(a < 0.8)
    r["n_gt2g"] = int((a > 2.0).sum())
    r["n_gt3g"] = int((a > 3.0).sum())
    k = int(np.argmax(a))
    r["peak_pos_frac"] = k / n
    r["peak_t_s"] = k / FS
    pre = a[max(0, k - int(FS)):k]
    r["pre_peak_min"] = float(pre.min()) if pre.size else np.nan
    post = a[k:k + int(2 * FS)]
    r["post_peak_std"] = float(post.std()) if post.size else np.nan
    r["last2s_smv_std"] = float(a[-int(2 * FS):].std())
    r["first2s_smv_std"] = float(a[:int(2 * FS)].std())

    # ---------- cross-sensor agreement (ADXL vs MMA) ----------
    if a.std() > 0 and am.std() > 0:
        r["corr_adxl_mma"] = float(np.corrcoef(a, am)[0, 1])
        r["gain_adxl_mma"] = float(np.polyfit(am, a, 1)[0])
    r["bias_adxl_mma"] = float(a.mean() - am.mean())
    r["mma_sat_frac"] = float((np.abs(mm) >= 7.99).any(axis=1).mean())

    # ---------- spectrum of the ADXL SMV ----------
    try:
        from scipy.signal import welch
        f, p = welch(a - a.mean(), fs=FS, nperseg=min(2048, n))
        tot = p.sum()
        if tot > 0:
            cum = np.cumsum(p) / tot
            r["f95"] = float(f[np.searchsorted(cum, 0.95)])
            r["f99"] = float(f[np.searchsorted(cum, 0.99)])
            for lo, hi in ((0, 5), (5, 10), (10, 20), (20, 50), (50, 100)):
                m = (f >= lo) & (f < hi)
                r[f"bandfrac_{lo}_{hi}"] = float(p[m].sum() / tot)
            r["f_peak"] = float(f[np.argmax(p)])
    except Exception:
        pass
    return r


def main():
    subdirs = sorted([d for d in os.listdir(S.DATASET)
                      if os.path.isdir(os.path.join(S.DATASET, d))])
    jobs = []
    for d in subdirs:
        for fn in sorted(os.listdir(os.path.join(S.DATASET, d))):
            if fn.lower().endswith(".txt"):
                jobs.append((d, fn))
    print(f"{len(jobs)} files in {len(subdirs)} subject folders", flush=True)

    os.makedirs(S.OUT, exist_ok=True)
    rows, t0 = [], time.time()
    with ProcessPoolExecutor(max_workers=min(10, os.cpu_count() or 4)) as ex:
        futs = {ex.submit(process, j): j for j in jobs}
        for i, fut in enumerate(as_completed(futs), 1):
            try:
                rows.append(fut.result())
            except Exception as exc:
                j = futs[fut]
                rows.append({"folder": j[0], "file": j[1], "load_error": repr(exc)})
            if i % 250 == 0:
                el = time.time() - t0
                print(f"  {i}/{len(jobs)}  {el:6.1f}s  eta {el/i*(len(jobs)-i):6.1f}s",
                      flush=True)

    df = pd.DataFrame(rows).sort_values(["folder", "file"]).reset_index(drop=True)
    df.to_csv(os.path.join(S.OUT, "per_file.csv"), index=False)
    try:
        df.to_parquet(os.path.join(S.OUT, "per_file.parquet"))
    except Exception as e:
        print("parquet skipped:", e)
    print(f"done {len(df)} rows in {time.time()-t0:.1f}s -> {S.OUT}", flush=True)
    print(df[["n", "dur_s", "smv_max"]].describe())


if __name__ == "__main__":
    main()
