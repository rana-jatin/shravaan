"""Pass 2: sensor-level QA.
  (a) collect static (near-motionless) 1 s windows -> accelerometer calibration
      (per-axis offset/gain via ellipsoid fit) and gyroscope zero-rate offset
  (b) measure the noise floor / effective bandwidth to test whether the
      high-frequency content is signal or quantisation noise
  (c) look for signs of resampling / repeated samples (effective rate check)
"""
import os
import sys
import numpy as np
import pandas as pd
from concurrent.futures import ProcessPoolExecutor
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sisfall_io as S

FS = S.FS
W = int(1.0 * FS)


def _win_stats(x, w):
    n = x.shape[0] // w
    if n == 0:
        return None
    return x[:n * w].reshape(n, w, x.shape[1])


def job(args):
    folder, fname = args
    try:
        raw, _ = S.load_raw(os.path.join(S.DATASET, folder, fname))
        if raw is None or raw.shape[0] < 4 * W:
            return None
    except Exception:
        return None
    u = S.to_units(raw)
    ad, gy, mm = u[:, 0:3], u[:, 3:6], u[:, 6:9]

    blocks = _win_stats(u, W)
    if blocks is None:
        return None
    a_b, g_b, m_b = blocks[:, :, 0:3], blocks[:, :, 3:6], blocks[:, :, 6:9]
    a_std = a_b.std(axis=1).max(axis=1)
    g_absmean = np.abs(g_b).mean(axis=(1, 2))
    static = (a_std < 0.02) & (g_absmean < 3.0)

    out = {"folder": folder, "file": fname, "n_win": len(static),
           "n_static": int(static.sum())}
    recs = []
    if static.any():
        recs = np.column_stack([a_b[static].mean(axis=1),
                                m_b[static].mean(axis=1),
                                g_b[static].mean(axis=1),
                                a_b[static].std(axis=1),
                                m_b[static].std(axis=1),
                                g_b[static].std(axis=1)])

    # ---- noise floor: PSD of the quietest static window, per accelerometer ----
    nf = {}
    if static.any():
        k = int(np.flatnonzero(static)[np.argmin(a_std[static])])
        seg_a = a_b[k] - a_b[k].mean(axis=0)
        seg_m = m_b[k] - m_b[k].mean(axis=0)
        from scipy.signal import welch
        for tag, seg in (("adxl", seg_a), ("mma", seg_m)):
            f, p = welch(seg, fs=FS, nperseg=128, axis=0)
            p = p.mean(axis=1)
            nf[f"{tag}_psd_1_20"] = float(p[(f >= 1) & (f < 20)].mean())
            nf[f"{tag}_psd_60_100"] = float(p[(f >= 60) & (f <= 100)].mean())
            nf[f"{tag}_rms_static"] = float(seg.std(axis=0).mean())
    out.update(nf)

    # ---- broadband PSD of an ACTIVE window (highest variance) for bandwidth ----
    ka = int(np.argmax(a_std))
    from scipy.signal import welch
    f, p = welch(a_b[ka] - a_b[ka].mean(axis=0), fs=FS, nperseg=128, axis=0)
    p = p.mean(axis=1)
    out["act_psd_1_20"] = float(p[(f >= 1) & (f < 20)].mean())
    out["act_psd_60_100"] = float(p[(f >= 60) & (f <= 100)].mean())

    # ---- resampling / hold detection: fraction of consecutive identical
    #      samples per channel (a resampled or zero-order-held signal shows a
    #      large excess) ----
    d = np.diff(raw, axis=0)
    out["frac_same_adxl"] = float((d[:, 0:3] == 0).all(axis=1).mean())
    out["frac_same_itg"] = float((d[:, 3:6] == 0).all(axis=1).mean())
    out["frac_same_mma"] = float((d[:, 6:9] == 0).all(axis=1).mean())
    # lag-1 autocorrelation of the first difference: ~-0.5 for oversampled/
    # interpolated data, ~0 for genuinely sampled white-ish noise
    for tag, i in (("adxl", 0), ("itg", 3), ("mma", 6)):
        dd = np.diff(u[:, i])
        if dd.std() > 0:
            out[f"acf1_diff_{tag}"] = float(np.corrcoef(dd[:-1], dd[1:])[0, 1])
    return out, recs


def main():
    jobs = []
    for d in sorted(os.listdir(S.DATASET)):
        p = os.path.join(S.DATASET, d)
        if not os.path.isdir(p):
            continue
        fns = sorted(f for f in os.listdir(p) if f.lower().endswith(".txt"))
        jobs += [(d, f) for f in fns]
    print(len(jobs), "files", flush=True)

    rows, allrec = [], []
    with ProcessPoolExecutor(max_workers=min(10, os.cpu_count() or 4)) as ex:
        for i, res in enumerate(ex.map(job, jobs, chunksize=16), 1):
            if res is None:
                continue
            r, recs = res
            rows.append(r)
            if len(recs):
                idx = np.linspace(0, len(recs) - 1, min(len(recs), 6)).astype(int)
                for v in np.atleast_2d(recs)[idx]:
                    allrec.append([r["folder"], r["file"]] + list(v))
            if i % 500 == 0:
                print("  ", i, flush=True)

    df = pd.DataFrame(rows)
    df.to_csv(os.path.join(S.OUT, "sensor_qa.csv"), index=False)
    cols = ["folder", "file",
            "ax", "ay", "az", "mx", "my", "mz", "gx", "gy", "gz",
            "ax_sd", "ay_sd", "az_sd", "mx_sd", "my_sd", "mz_sd",
            "gx_sd", "gy_sd", "gz_sd"]
    st = pd.DataFrame(allrec, columns=cols)
    st.to_csv(os.path.join(S.OUT, "static_windows.csv"), index=False)
    print("files summarised:", len(df), " static windows kept:", len(st))


if __name__ == "__main__":
    main()
