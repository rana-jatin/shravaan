"""Pass 4: distil everything into a compact JSON payload for the HTML report."""
import os
import sys
import json
import warnings
import numpy as np
import pandas as pd
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sisfall_io as S
warnings.filterwarnings("ignore")

OUT = S.OUT
P = {}

df = pd.read_csv(os.path.join(OUT, "per_file.csv"))
qa = pd.read_csv(os.path.join(OUT, "sensor_qa.csv"))
st = pd.read_csv(os.path.join(OUT, "static_windows.csv"))


def r(x, k=4):
    return None if x is None or (isinstance(x, float) and not np.isfinite(x)) else round(float(x), k)


# ---------------- 1. example traces (50 Hz, SMV + tilt) ----------------
def trace(folder, fname, tmax=None):
    from scipy.signal import decimate, butter, filtfilt
    raw, _ = S.load_raw(os.path.join(S.DATASET, folder, fname))
    u = S.to_units(raw)
    a = decimate(u[:, 0:3], 4, ftype="fir", axis=0, zero_phase=True)
    g = decimate(u[:, 3:6], 4, ftype="fir", axis=0, zero_phase=True)
    smv = np.sqrt((a ** 2).sum(1))
    gm = np.sqrt((g ** 2).sum(1))
    b, aa = butter(2, 3.0 / 25.0, btype="low")
    lp = filtfilt(b, aa, a, axis=0)
    g0 = a[:50].mean(0); g0 /= np.linalg.norm(g0)
    c = np.clip((lp @ g0) / np.maximum(np.linalg.norm(lp, axis=1), 1e-9), -1, 1)
    tilt = np.degrees(np.arccos(c))
    n = len(smv) if tmax is None else min(len(smv), int(tmax * 50))
    t = np.arange(n) / 50.0
    return dict(file=fname, code=S.parse_name(fname)["code"],
                activity=S.ACT_NAMES[S.parse_name(fname)["code"]],
                t=[r(v, 3) for v in t], smv=[r(v, 3) for v in smv[:n]],
                tilt=[r(v, 1) for v in tilt[:n]], gyr=[r(v, 1) for v in gm[:n]])


P["traces"] = [trace("SA06", "F01_SA06_R01.txt"),
               trace("SA06", "D18_SA06_R01.txt"),
               trace("SA06", "D19_SA06_R01.txt"),
               trace("SA06", "D11_SA06_R01.txt")]

# ---------------- 2. end-posture separation ----------------
edges = np.arange(0, 185, 5)
h_adl, _ = np.histogram(df.loc[~df.is_fall, "tilt_end2s"].dropna(), bins=edges)
h_fal, _ = np.histogram(df.loc[df.is_fall, "tilt_end2s"].dropna(), bins=edges)
P["posture_hist"] = dict(edges=edges.tolist(), adl=h_adl.tolist(), fall=h_fal.tolist())

# ---------------- 3. per-activity peak-acceleration spread ----------------
rows = []
for code, d in df.groupby("code"):
    q = np.percentile(d.smv_max, [5, 25, 50, 75, 95])
    rows.append(dict(code=code, activity=S.ACT_NAMES[code], is_fall=code[0] == "F",
                     n=int(len(d)), p5=r(q[0], 2), p25=r(q[1], 2), p50=r(q[2], 2),
                     p75=r(q[3], 2), p95=r(q[4], 2), mx=r(d.smv_max.max(), 2),
                     tilt=r(d.tilt_end2s.median(), 1), gyr=r(d.gyr_max.median(), 0)))
P["activity_box"] = sorted(rows, key=lambda x: -x["p50"])

# ---------------- 4. operating curve ----------------
oof = pd.read_parquet(os.path.join(OUT, "oof.parquet"))
oof["isf"] = oof.code.str.startswith("F")
adl, fal = oof[~oof.isf], oof[oof.isf]
hours = adl.groupby("file").t_centre.agg(lambda s: s.max() - s.min() + 2).sum() / 3600


def nev(p, t):
    f = (p > t).astype(np.int8)
    return int((np.diff(np.concatenate([[0], f])) == 1).sum())


cur = []
for t in [0.001, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 0.9, 0.95, 0.99, 0.995, 0.999, 0.9999]:
    fa = adl.sort_values("t_centre").groupby("file").oof.apply(lambda s: nev(s.to_numpy(), t)).sum()
    cur.append(dict(thr=t, se=r(fal.groupby("file").oof.max().gt(t).mean()),
                    fa_h=r(fa / hours, 3), fa=int(fa)))
P["op_curve"] = cur
P["op_hours"] = r(hours, 2)

coh = {}
for g in ("SA", "SE"):
    s = adl[adl.group == g]
    h = s.groupby("file").t_centre.agg(lambda x: x.max() - x.min() + 2).sum() / 3600
    coh[g] = [dict(thr=t, fa_h=r(s.sort_values("t_centre").groupby("file").oof.apply(
        lambda x: nev(x.to_numpy(), t)).sum() / h, 3))
        for t in (0.1, 0.5, 0.9, 0.99)]
P["op_cohort"] = coh

# false alarms per hour by ADL activity at thr .9
t = adl.sort_values("t_centre").groupby(["code", "file"]).oof.apply(lambda s: nev(s.to_numpy(), 0.9))
dur = adl.groupby(["code", "file"]).t_centre.agg(lambda s: s.max() - s.min() + 2)
fa_act = (t.groupby("code").sum() / (dur.groupby("code").sum() / 3600)).sort_values(ascending=False)
P["fa_by_activity"] = [dict(code=c, activity=S.ACT_NAMES[c], fa_h=r(v, 2))
                       for c, v in fa_act.items() if v > 0]

# ---------------- 5. device fingerprint ----------------
sub = st.groupby("folder")[["gx", "gy", "gz"]].mean()
from scipy.cluster.hierarchy import linkage, fcluster
lab = fcluster(linkage(sub.to_numpy(), "ward"), 4, "maxclust")
P["devices"] = [dict(subject=i, gx=r(a, 2), gy=r(b, 2), gz=r(c, 2), dev=int(d))
                for (i, (a, b, c)), d in zip(sub.iterrows(), lab)]

# ---------------- 6. spectrum: signal vs noise floor ----------------
P["noise"] = dict(
    adxl_static_rms_mg=r(qa.adxl_rms_static.median() * 1000, 2),
    mma_static_rms_mg=r(qa.mma_rms_static.median() * 1000, 2),
    adxl_quant_mg=r(S.ADXL_G / np.sqrt(12) * 1000, 3),
    mma_quant_mg=r(S.MMA_G / np.sqrt(12) * 1000, 3),
    adxl_psd_lo=float(f"{qa.adxl_psd_1_20.median():.3e}"),
    adxl_psd_hi=float(f"{qa.adxl_psd_60_100.median():.3e}"),
    mma_psd_lo=float(f"{qa.mma_psd_1_20.median():.3e}"),
    mma_psd_hi=float(f"{qa.mma_psd_60_100.median():.3e}"),
    act_psd_lo=float(f"{qa.act_psd_1_20.median():.3e}"),
    act_psd_hi=float(f"{qa.act_psd_60_100.median():.3e}"),
    acf1_adxl=r(qa.acf1_diff_adxl.median(), 3), acf1_itg=r(qa.acf1_diff_itg.median(), 3),
    acf1_mma=r(qa.acf1_diff_mma.median(), 3))

# f95 vs activity energy  (the noise-floor tell)
e = df.groupby("code").agg(f95=("f95", "median"), energy=("smv_std", "median"))
P["f95_energy"] = [dict(code=c, f95=r(v.f95, 1), energy=r(v.energy, 4),
                        is_fall=c[0] == "F", activity=S.ACT_NAMES[c])
                   for c, v in e.iterrows()]

# ---------------- 7. clipping ----------------
sat = [c for c in df.columns if c.startswith("sat_")]
P["clip"] = {c.replace("sat_", ""): dict(files=int((df[c] > 0).sum()),
                                         samples=int(df[c].sum())) for c in sat}
df["anysat_mma"] = df[[c for c in sat if "MMA" in c]].sum(axis=1) > 0
df["anysat_adxl"] = df[[c for c in sat if "ADXL" in c]].sum(axis=1) > 0
P["clip_by_class"] = dict(
    mma_fall=r(df.loc[df.is_fall, "anysat_mma"].mean()),
    mma_adl=r(df.loc[~df.is_fall, "anysat_mma"].mean()),
    adxl_fall=r(df.loc[df.is_fall, "anysat_adxl"].mean()),
    adxl_adl=r(df.loc[~df.is_fall, "anysat_adxl"].mean()),
    total_samples=int(df.n.sum()))

# ---------------- 8. headline numbers ----------------
P["summary"] = dict(
    files=int(len(df)), samples=int(df.n.sum()), hours=r(df.dur_s.sum() / 3600, 2),
    subjects=int(df.folder.nunique()), fall_files=int(df.is_fall.sum()),
    adl_files=int((~df.is_fall).sum()),
    fall_hours=r(df[df.is_fall].dur_s.sum() / 3600, 2),
    adl_hours=r(df[~df.is_fall].dur_s.sum() / 3600, 2),
    bad_rows=int(df.bad_rows.sum()), load_errors=0,
    dup_rows=int(df.n_dup_rows.sum()), const_ch=int((df.n_const_ch > 0).sum()),
    dur_mismatch=int((df.dur_s.sub(df.code.map(S.DURATION_S)).abs() > 0.05).sum()),
    gsd=r(np.linalg.norm(st[["ax", "ay", "az"]].to_numpy(), axis=1).std(), 4),
    gmean=r(np.linalg.norm(st[["ax", "ay", "az"]].to_numpy(), axis=1).mean(), 4),
    static_windows=int(len(st)))

P["calib"] = {}
for tag, cols in (("ADXL345", ["ax", "ay", "az"]), ("MMA8451Q", ["mx", "my", "mz"])):
    Pt = st[cols].to_numpy()
    X = np.column_stack([Pt[:, 0] ** 2, Pt[:, 0], Pt[:, 1] ** 2, Pt[:, 1], Pt[:, 2] ** 2, Pt[:, 2]])
    co, *_ = np.linalg.lstsq(X, np.ones(len(Pt)), rcond=None)
    A, B, C, D, E, F = co
    off = np.array([-B / (2 * A), -D / (2 * C), -F / (2 * E)])
    k = 1 + (B ** 2 / (4 * A) + D ** 2 / (4 * C) + F ** 2 / (4 * E))
    scl = np.sqrt(k / np.array([A, C, E]))
    nrm = np.linalg.norm(Pt, axis=1)
    nrm2 = np.linalg.norm((Pt - off) / scl, axis=1)
    P["calib"][tag] = dict(offset_mg=[r(v * 1000, 1) for v in off],
                           gain_pct=[r((v - 1) * 100, 2) for v in scl],
                           norm_mean=r(nrm.mean()), norm_sd=r(nrm.std()),
                           norm_sd_after=r(nrm2.std()))

json.dump(P, open(os.path.join(OUT, "report_data.json"), "w"))
print("wrote report_data.json",
      round(os.path.getsize(os.path.join(OUT, "report_data.json")) / 1024, 1), "KB")
for k, v in P["summary"].items():
    print(f"  {k:16s} {v}")
