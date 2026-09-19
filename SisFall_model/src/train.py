"""Train, evaluate and save the SisFall fall detector.

Everything reported here is window- or event-level.  Whole-file classification is
never computed: every fall trial ends with the subject lying on the mattress and
every ADL trial ends upright, so file-level accuracy measures the recording
protocol, not falls.

    python src/train.py [--rebuild] [--quick]
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import sys
import time
from datetime import datetime, timezone

import joblib
import numpy as np
import pandas as pd
import sklearn
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score, roc_auc_score
from sklearn.model_selection import GroupKFold

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import preprocess as P  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_DIR = os.path.join(ROOT, "models")
MODEL_PATH = os.path.join(MODEL_DIR, "fall_detector_v1.joblib")
METRICS_PATH = os.path.join(MODEL_DIR, "metrics.json")
SWEEP_PATH = os.path.join(MODEL_DIR, "threshold_sweep.csv")

RANDOM_STATE = 0
N_SPLITS = 5
TARGET_FA_PER_HOUR = 1.0          # the operating point the threshold is chosen for
FIXED_THRESHOLD_FOR_RATIOS = 0.5  # used for the adults->elderly comparison

# device-block holdout (finding 5: resting gyro bias clusters follow subject blocks)
BLOCK_TRAIN = [f"SA{i:02d}" for i in range(1, 14)] + [f"SE{i:02d}" for i in range(1, 7)]
BLOCK_TEST = [f"SA{i:02d}" for i in range(14, 24)] + [f"SE{i:02d}" for i in range(7, 16)]

HARD_ADL = ["D04", "D06", "D19", "D18", "D03", "D11", "D14"]

PARAM_GRID = [
    dict(max_iter=200, learning_rate=0.10, max_leaf_nodes=31, l2_regularization=0.0),
    dict(max_iter=400, learning_rate=0.06, max_leaf_nodes=31, l2_regularization=1.0),
    dict(max_iter=400, learning_rate=0.06, max_leaf_nodes=63, l2_regularization=1.0),
    dict(max_iter=600, learning_rate=0.05, max_leaf_nodes=31, l2_regularization=10.0),
    dict(max_iter=400, learning_rate=0.10, max_leaf_nodes=15, l2_regularization=0.0),
    dict(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, l2_regularization=1.0,
         class_weight="balanced"),
]


def log(msg):
    print(msg, flush=True)


def make_model(params):
    return HistGradientBoostingClassifier(
        random_state=RANDOM_STATE, early_stopping=False, **params)


def assert_no_shared_subjects(train_subjects, test_subjects, split_name):
    """Fail loudly if any subject appears on both sides of a split."""
    tr = set(map(str, train_subjects))
    te = set(map(str, test_subjects))
    overlap = tr & te
    if overlap:
        raise AssertionError(
            "SUBJECT LEAKAGE in split " + repr(split_name) + ": " + str(sorted(overlap))
            + " appear on both the training and the test side. "
            "Refusing to report these numbers.")
    if not tr or not te:
        raise AssertionError("split " + repr(split_name) + " has an empty side ("
                             + str(len(tr)) + " train / " + str(len(te)) + " test)")
    log("  [split check] {}: {} train / {} test subjects, no overlap".format(
        split_name, len(tr), len(te)))
    return True


def fit_predict(df, train_mask, test_mask, params, split_name):
    """Fit on the training windows, score the test windows. Checks the split first."""
    assert_no_shared_subjects(df.loc[train_mask, "subject"].unique(),
                              df.loc[test_mask, "subject"].unique(), split_name)
    Xtr = df.loc[train_mask, P.FEATURE_NAMES].to_numpy(np.float32)
    ytr = df.loc[train_mask, "label"].to_numpy()
    model = make_model(params)
    model.fit(Xtr, ytr)
    Xte = df.loc[test_mask, P.FEATURE_NAMES].to_numpy(np.float32)
    return model, model.predict_proba(Xte)[:, 1]


# ------------------------------------------------------------- event metrics
def _event_starts(trial_codes, t_center, fire, max_gap_s=P.EVENT_MAX_GAP_S):
    """Vectorised twin of preprocess.merge_events: True where a new event begins.
    Rows must be sorted by (trial, t_center)."""
    prev_fire = np.r_[False, fire[:-1]]
    same_trial = np.r_[False, trial_codes[1:] == trial_codes[:-1]]
    near = np.r_[False, (t_center[1:] - t_center[:-1]) <= max_gap_s]
    return fire & ~(prev_fire & same_trial & near)


class SplitEval:
    """Eval-grid predictions for one split, and every metric derived from them."""

    def __init__(self, df, proba):
        d = df.copy()
        d["proba"] = np.asarray(proba, dtype=float)
        d["trial_id"] = d["trial_id"].astype(str)
        d = d.sort_values(["trial_id", "win_start"], kind="stable").reset_index(drop=True)
        self.d = d
        self.tid = d["trial_id"].to_numpy()
        self.tcode = pd.factorize(self.tid)[0]
        self.t = d["t_center_s"].to_numpy(float)
        self.p = d["proba"].to_numpy(float)
        trials = d.drop_duplicates("trial_id")
        self.fall_trials = trials[trials.is_fall_trial]
        self.adl_trials = trials[~trials.is_fall_trial]
        self.adl_hours = float(self.adl_trials.trial_dur_s.sum() / 3600.0)
        self.n_fall_trials = int(len(self.fall_trials))
        self.fall_ids = self.fall_trials.trial_id.to_numpy()
        self.adl_ids = self.adl_trials.trial_id.to_numpy()

    def window_scores(self):
        y = self.d.label.to_numpy()
        if len(np.unique(y)) < 2:
            return dict(roc_auc=None, pr_auc=None, n_windows=int(len(y)),
                        n_positive_windows=int(y.sum()))
        return dict(roc_auc=float(roc_auc_score(y, self.p)),
                    pr_auc=float(average_precision_score(y, self.p)),
                    n_windows=int(len(y)), n_positive_windows=int(y.sum()))

    def _events_and_hits(self, thr):
        fire = self.p >= thr
        starts = _event_starts(self.tcode, self.t, fire)
        events = pd.Series(starts).groupby(self.tid).sum()
        hits = pd.Series(fire).groupby(self.tid).max()
        return events, hits

    def at_threshold(self, thr):
        events, hits = self._events_and_hits(thr)
        detected = int(hits.reindex(self.fall_ids).fillna(False).sum())
        adl_ev = events.reindex(self.adl_ids).fillna(0)
        fa_events = int(adl_ev.sum())
        return dict(
            threshold=float(thr),
            n_fall_trials=self.n_fall_trials,
            n_fall_trials_detected=detected,
            trial_sensitivity=(float(detected / self.n_fall_trials)
                               if self.n_fall_trials else None),
            n_adl_trials=int(len(self.adl_ids)),
            adl_hours=self.adl_hours,
            fa_events=fa_events,
            fa_per_hour=float(fa_events / self.adl_hours) if self.adl_hours else None,
            adl_trials_with_fa=int((adl_ev > 0).sum()),
        )

    def sweep(self, thresholds):
        return pd.DataFrame([self.at_threshold(t) for t in thresholds])

    def per_fall_type(self, thr):
        _, hits = self._events_and_hits(thr)
        ft = self.fall_trials.copy()
        ft["detected"] = hits.reindex(ft.trial_id.to_numpy()).fillna(False).to_numpy()
        out = {}
        for code, grp in ft.groupby("code", observed=True):
            out[str(code)] = dict(activity=P.sio.ACT_NAMES.get(str(code), "?"),
                                  n_trials=int(len(grp)),
                                  n_detected=int(grp.detected.sum()),
                                  sensitivity=float(grp.detected.mean()))
        return dict(sorted(out.items()))

    def _adl_with_events(self, thr):
        events, _ = self._events_and_hits(thr)
        at = self.adl_trials.copy()
        at["events"] = events.reindex(at.trial_id.to_numpy()).fillna(0).to_numpy()
        return at

    def per_adl_type(self, thr):
        at = self._adl_with_events(thr)
        out = {}
        for code, grp in at.groupby("code", observed=True):
            hours = float(grp.trial_dur_s.sum() / 3600.0)
            out[str(code)] = dict(activity=P.sio.ACT_NAMES.get(str(code), "?"),
                                  n_trials=int(len(grp)), hours=hours,
                                  fa_events=int(grp.events.sum()),
                                  fa_per_hour=(float(grp.events.sum() / hours)
                                               if hours else None),
                                  trials_with_fa=int((grp.events > 0).sum()),
                                  trial_fa_rate=float((grp.events > 0).mean()),
                                  hard_negative=str(code) in HARD_ADL)
        return dict(sorted(out.items()))

    def cohort_false_alarms(self, thr):
        at = self._adl_with_events(thr)
        out = {}
        for coh, grp in at.groupby("cohort", observed=True):
            hours = float(grp.trial_dur_s.sum() / 3600.0)
            out[str(coh)] = dict(n_subjects=int(grp.subject.nunique()),
                                 n_adl_trials=int(len(grp)), hours=hours,
                                 fa_events=int(grp.events.sum()),
                                 fa_per_hour=(float(grp.events.sum() / hours)
                                              if hours else None))
        return out

    def adults_to_elderly_ratio(self, thr):
        coh = self.cohort_false_alarms(thr)
        if "SA" not in coh or "SE" not in coh:
            return None
        sa, se = coh["SA"]["fa_per_hour"], coh["SE"]["fa_per_hour"]
        return dict(threshold=float(thr), adults_fa_per_hour=sa, elderly_fa_per_hour=se,
                    ratio_adults_over_elderly=(float(sa / se) if se else None),
                    ratio_elderly_over_adults=(float(se / sa) if sa else None),
                    ratio_definition="adults_fa_per_hour / elderly_fa_per_hour",
                    note=("Elderly cohort supports false-alarm claims only: all 75 "
                          "elderly fall trials come from one subject (SE06)."))

    def post_impact_firing(self, thr):
        """Leakage probe for finding 3.

        Every fall trial ends with the subject lying on the mattress.  Those
        post-guard windows are labelled negative on purpose.  If the model were
        keying on end-of-file posture rather than on the fall itself, they would
        fire constantly.  Compare their firing rate with the pre-impact ones."""
        d = self.d
        fall = d[d.is_fall_trial & (d.label == 0)]
        if not len(fall):
            return None
        off = fall.impact_offset_s.to_numpy(float)
        fire = fall.proba.to_numpy(float) >= thr
        pre, post = off < 0, off > 0
        return dict(
            threshold=float(thr),
            pre_impact_windows=int(pre.sum()),
            pre_impact_firing_rate=float(fire[pre].mean()) if pre.any() else None,
            post_impact_windows=int(post.sum()),
            post_impact_firing_rate=float(fire[post].mean()) if post.any() else None,
            interpretation=("Both rates should be near zero. A high post-impact rate "
                            "would mean the model learned that the subject is lying "
                            "down instead of that a fall just happened."))

    def full_report(self, thr, label=""):
        rep = dict(name=label)
        rep.update(self.window_scores())
        rep["operating_point"] = self.at_threshold(thr)
        rep["per_fall_type"] = self.per_fall_type(thr)
        rep["per_adl_type"] = self.per_adl_type(thr)
        rep["hard_negative_adl"] = {k: v for k, v in rep["per_adl_type"].items()
                                    if k in HARD_ADL}
        rep["cohort_false_alarms"] = self.cohort_false_alarms(thr)
        rep["adults_to_elderly"] = self.adults_to_elderly_ratio(
            FIXED_THRESHOLD_FOR_RATIOS)
        rep["post_impact_leakage_probe"] = self.post_impact_firing(thr)
        return rep


def choose_threshold(sweep, target_fa=TARGET_FA_PER_HOUR):
    """Highest trial sensitivity subject to FA/h <= target; ties broken by fewer FAs."""
    ok = sweep[sweep.fa_per_hour <= target_fa]
    if len(ok) == 0:
        row = sweep.sort_values("fa_per_hour").iloc[0]
        return float(row.threshold), "minimum-FA point (target unreachable)"
    row = ok.sort_values(["trial_sensitivity", "fa_per_hour"],
                         ascending=[False, True]).iloc[0]
    return float(row.threshold), ("maximum trial sensitivity at <= {} false alarms "
                                  "per hour of ADL".format(target_fa))


THRESHOLDS = np.unique(np.concatenate([
    np.arange(0.02, 0.96, 0.02),
    np.array([0.96, 0.97, 0.98, 0.985, 0.99, 0.995, 0.998, 0.999]),
]))


# ------------------------------------------------------------------ pipeline
def oof_subject_cv(df, params, n_splits=N_SPLITS, tag=""):
    """GroupKFold by subject. Returns eval-grid rows with out-of-fold probabilities."""
    subjects = df["subject"].astype(str).to_numpy()
    gkf = GroupKFold(n_splits=n_splits)
    chunks = []
    for k, (itr, ite) in enumerate(gkf.split(df, df.label, groups=subjects)):
        tr_mask = np.zeros(len(df), bool); tr_mask[itr] = True
        te_mask = np.zeros(len(df), bool); te_mask[ite] = True
        te_mask &= df["eval_grid"].to_numpy()      # score on the 0.5 s grid
        t0 = time.time()
        _, proba = fit_predict(df, tr_mask, te_mask, params,
                               "{}subject-CV fold {}/{}".format(tag, k + 1, n_splits))
        out = df.loc[te_mask].copy()
        out["proba"] = proba
        out["fold"] = k
        chunks.append(out)
        log("    fold {} done in {:.0f}s ({} test windows)".format(
            k + 1, time.time() - t0, te_mask.sum()))
    return pd.concat(chunks, ignore_index=True)


def tune(df, grid, n_splits=N_SPLITS):
    """Light grid search under the grouped CV. Never a random split."""
    results = []
    best = None
    for i, params in enumerate(grid):
        log("\n[tune] config {}/{}: {}".format(i + 1, len(grid), params))
        oof = oof_subject_cv(df, params, n_splits, tag="tune cfg{} ".format(i + 1))
        ev = SplitEval(oof, oof.proba.to_numpy())
        sw = ev.sweep(THRESHOLDS)
        thr, _ = choose_threshold(sw)
        op = ev.at_threshold(thr)
        ws = ev.window_scores()
        rec = dict(params=params, threshold=thr,
                   trial_sensitivity=op["trial_sensitivity"],
                   fa_per_hour=op["fa_per_hour"], **{k: ws[k] for k in ("roc_auc", "pr_auc")})
        results.append(rec)
        log("  -> PR-AUC {:.5f}  sens {:.4f} @ {:.2f} FA/h (thr {:.3f})".format(
            rec["pr_auc"], rec["trial_sensitivity"], rec["fa_per_hour"], thr))
        key = (rec["trial_sensitivity"], rec["pr_auc"])
        if best is None or key > best[0]:
            best = (key, params, oof)
    return best[1], best[2], results


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset", default=P.DATASET_DIR)
    ap.add_argument("--parquet", default=P.PARQUET_PATH)
    ap.add_argument("--rebuild", action="store_true",
                    help="re-parse the raw corpus instead of using the Parquet cache")
    ap.add_argument("--quick", action="store_true",
                    help="two configs instead of six (smoke test)")
    ap.add_argument("--n-jobs", type=int, default=-1)
    args = ap.parse_args()

    t_start = time.time()
    os.makedirs(MODEL_DIR, exist_ok=True)

    log("=" * 78)
    log("1. DATASET")
    log("=" * 78)
    df = P.build_dataset(args.dataset, args.parquet, n_jobs=args.n_jobs,
                         rebuild=args.rebuild)
    df["subject"] = df["subject"].astype(str)
    n_all = len(df)
    n_eval = int(df.eval_grid.sum())
    log("  {:,} windows at {:.2f} s stride ({:.2f}% positive)".format(
        n_all, P.STRIDE_TRAIN / P.FS_OUT, 100 * df.label.mean()))
    log("  {:,} windows on the {:.2f} s evaluation grid ({:.2f}% positive)".format(
        n_eval, P.STRIDE_EVAL / P.FS_OUT, 100 * df.loc[df.eval_grid, "label"].mean()))
    log("  {} trials ({} fall / {} ADL), {} subjects, {:.2f} h of ADL recording".format(
        df.trial_id.nunique(), df[df.is_fall_trial].trial_id.nunique(),
        df[~df.is_fall_trial].trial_id.nunique(), df.subject.nunique(),
        df[~df.is_fall_trial].drop_duplicates("trial_id").trial_dur_s.sum() / 3600))
    guard = int(df.drop_duplicates("trial_id").n_dropped_guard.sum())
    log("  {:,} guard-band windows dropped entirely".format(guard))

    log("\n" + "=" * 78)
    log("2. TUNING (grouped by subject)")
    log("=" * 78)
    grid = PARAM_GRID[:2] if args.quick else PARAM_GRID
    best_params, oof, tune_results = tune(df, grid)
    log("\n[tune] winner: {}".format(best_params))

    log("\n" + "=" * 78)
    log("3. PRIMARY SPLIT - subject-wise GroupKFold(5)")
    log("=" * 78)
    ev_cv = SplitEval(oof, oof.proba.to_numpy())
    sweep = ev_cv.sweep(THRESHOLDS)
    threshold, thr_rationale = choose_threshold(sweep)
    log("  selected threshold {:.3f}  ({})".format(threshold, thr_rationale))
    rep_cv = ev_cv.full_report(threshold, "subject-wise GroupKFold(5)")
    op = rep_cv["operating_point"]
    log("  ROC-AUC {:.5f}   PR-AUC {:.5f}".format(rep_cv["roc_auc"], rep_cv["pr_auc"]))
    log("  trial sensitivity {:.4f} ({}/{})   {:.2f} FA/h  ({} events / {:.2f} h)".format(
        op["trial_sensitivity"], op["n_fall_trials_detected"], op["n_fall_trials"],
        op["fa_per_hour"], op["fa_events"], op["adl_hours"]))

    sweep.to_csv(SWEEP_PATH, index=False)
    log("  wrote {}".format(SWEEP_PATH))
    oof_cols = ["trial_id", "subject", "cohort", "code", "is_fall_trial", "label",
                "t_center_s", "impact_offset_s", "proba", "fold"]
    oof[oof_cols].to_parquet(os.path.join(MODEL_DIR, "oof_predictions.parquet"),
                             index=False)
    probe = rep_cv["post_impact_leakage_probe"]
    log("  post-impact leakage probe: pre-impact negatives fire {:.4%}, "
        "post-impact (lying on the floor) negatives fire {:.4%}".format(
            probe["pre_impact_firing_rate"], probe["post_impact_firing_rate"]))

    log("\n" + "=" * 78)
    log("4. SECONDARY SPLIT - device-block holdout")
    log("=" * 78)
    tr_mask = df.subject.isin(BLOCK_TRAIN).to_numpy()
    te_mask = df.subject.isin(BLOCK_TEST).to_numpy() & df.eval_grid.to_numpy()
    _, proba_blk = fit_predict(df, tr_mask, te_mask, best_params, "device-block holdout")
    ev_blk = SplitEval(df.loc[te_mask], proba_blk)
    sweep_blk = ev_blk.sweep(THRESHOLDS)
    thr_blk, _ = choose_threshold(sweep_blk)
    rep_blk = ev_blk.full_report(threshold, "device-block holdout (SA01-13+SE01-06 -> "
                                            "SA14-23+SE07-15)")
    rep_blk["threshold_rechosen_on_this_split"] = thr_blk
    rep_blk["operating_point_at_own_threshold"] = ev_blk.at_threshold(thr_blk)
    ob = rep_blk["operating_point"]
    log("  ROC-AUC {:.5f}   PR-AUC {:.5f}".format(rep_blk["roc_auc"], rep_blk["pr_auc"]))
    log("  at the CV threshold {:.3f}: sensitivity {:.4f}, {:.2f} FA/h".format(
        threshold, ob["trial_sensitivity"], ob["fa_per_hour"]))

    log("\n" + "=" * 78)
    log("5. TRANSFER - train on adults (SA), false alarms on elderly (SE)")
    log("=" * 78)
    tr_sa = (df.cohort == "SA").to_numpy()
    te_se = (df.cohort == "SE").to_numpy() & df.eval_grid.to_numpy()
    _, proba_se = fit_predict(df, tr_sa, te_se, best_params, "SA -> SE transfer")
    ev_se = SplitEval(df.loc[te_se], proba_se)
    op_se = ev_se.at_threshold(threshold)
    se_adl = ev_se._adl_with_events(threshold)
    rep_se = dict(
        name="train on all SA, evaluate false alarms on all SE",
        threshold=threshold,
        elderly_adl_trials=int(len(se_adl)),
        elderly_adl_hours=float(se_adl.trial_dur_s.sum() / 3600.0),
        elderly_fa_events=int(se_adl.events.sum()),
        elderly_fa_per_hour=float(se_adl.events.sum() / (se_adl.trial_dur_s.sum() / 3600.0)),
        elderly_adl_trials_with_fa=int((se_adl.events > 0).sum()),
        per_adl_type=ev_se.per_adl_type(threshold),
        note=("Elderly fall sensitivity is deliberately NOT reported: all 75 elderly "
              "fall trials come from a single subject (SE06, a judo instructor), so "
              "the number would describe one person, not a cohort."),
    )
    log("  elderly false alarms: {} events in {:.2f} h = {:.2f} FA/h".format(
        rep_se["elderly_fa_events"], rep_se["elderly_adl_hours"],
        rep_se["elderly_fa_per_hour"]))

    log("\n" + "=" * 78)
    log("6. FINAL MODEL on all 38 subjects")
    log("=" * 78)
    all_mask = np.ones(len(df), bool)
    Xall = df.loc[all_mask, P.FEATURE_NAMES].to_numpy(np.float32)
    yall = df.loc[all_mask, "label"].to_numpy()
    t0 = time.time()
    final = make_model(best_params).fit(Xall, yall)
    log("  fitted on {:,} windows in {:.0f}s".format(len(yall), time.time() - t0))

    folds = {}
    gkf = GroupKFold(n_splits=N_SPLITS)
    subs = df["subject"].to_numpy()
    for k, (itr, ite) in enumerate(gkf.split(df, df.label, groups=subs)):
        folds["fold_%d" % k] = dict(
            train=sorted(set(subs[itr].tolist())), test=sorted(set(subs[ite].tolist())))

    bundle = dict(
        model=final,
        feature_names=list(P.FEATURE_NAMES),
        preprocess_config=dict(P.PREPROCESS_CONFIG),
        threshold=float(threshold),
        threshold_operating_point=dict(
            rationale=thr_rationale,
            target_fa_per_hour=TARGET_FA_PER_HOUR,
            chosen_on="out-of-fold predictions, subject-wise GroupKFold(5)",
            **{k: op[k] for k in ("trial_sensitivity", "fa_per_hour", "fa_events",
                                  "adl_hours", "n_fall_trials",
                                  "n_fall_trials_detected")}),
        model_params=best_params,
        training_metadata=dict(
            trained_utc=datetime.now(timezone.utc).isoformat(timespec="seconds"),
            dataset_dir=os.path.abspath(args.dataset),
            n_windows_total=int(n_all),
            n_windows_eval_grid=int(n_eval),
            n_positive_windows=int(df.label.sum()),
            class_balance_positive_frac=float(df.label.mean()),
            n_guard_windows_dropped=guard,
            n_trials=int(df.trial_id.nunique()),
            n_subjects=int(df.subject.nunique()),
            subjects=sorted(df.subject.unique().tolist()),
            splits=dict(subject_group_kfold=folds,
                        device_block=dict(train=BLOCK_TRAIN, test=BLOCK_TEST),
                        transfer=dict(train="all SA", test="all SE")),
        ),
        versions=dict(sklearn=sklearn.__version__, numpy=np.__version__,
                      scipy=__import__("scipy").__version__,
                      pandas=pd.__version__, joblib=joblib.__version__,
                      python=platform.python_version()),
        schema_version=1,
    )
    joblib.dump(bundle, MODEL_PATH, compress=3)
    log("  wrote {} ({:.1f} MB)".format(MODEL_PATH, os.path.getsize(MODEL_PATH) / 1e6))

    metrics = dict(
        generated_utc=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        selected_threshold=float(threshold),
        threshold_rationale=thr_rationale,
        model_params=best_params,
        dataset=dict(
            n_trials=int(df.trial_id.nunique()),
            n_fall_trials=int(df[df.is_fall_trial].trial_id.nunique()),
            n_adl_trials=int(df[~df.is_fall_trial].trial_id.nunique()),
            n_subjects=int(df.subject.nunique()),
            n_windows_train_grid=int(n_all),
            n_windows_eval_grid=int(n_eval),
            positive_frac_train_grid=float(df.label.mean()),
            positive_frac_eval_grid=float(df.loc[df.eval_grid, "label"].mean()),
            n_guard_windows_dropped=guard,
            adl_hours=float(df[~df.is_fall_trial].drop_duplicates("trial_id")
                            .trial_dur_s.sum() / 3600.0),
            channels_used=list(P.CHANNEL_NAMES),
            channels_dropped="MMA8451Q x/y/z (raw columns 7-9)",
        ),
        tuning=[dict(params=r["params"], roc_auc=r["roc_auc"], pr_auc=r["pr_auc"],
                     trial_sensitivity=r["trial_sensitivity"],
                     fa_per_hour=r["fa_per_hour"], threshold=r["threshold"])
                for r in tune_results],
        subject_cv=rep_cv,
        device_block=rep_blk,
        transfer_sa_to_se=rep_se,
        adults_to_elderly=rep_cv["adults_to_elderly"],
        notes=[
            "No whole-file classification accuracy is reported anywhere: every fall "
            "trial ends lying down and every ADL trial ends upright, so that number "
            "measures the recording protocol (AUC 0.99989) rather than fall detection.",
            "Windows within +-1.75 s of impact but outside +-0.5 s are dropped as a "
            "guard band; every window after the subject is on the floor is negative.",
            "MMA8451Q (+-8 g) is excluded: it saturates in 23.3% of fall trials vs "
            "0.5% of ADL trials, which is class-correlated clipping.",
            "Elderly fall sensitivity is not reported (all 75 elderly fall trials are "
            "from subject SE06).",
        ],
    )
    with open(METRICS_PATH, "w", encoding="utf-8") as fh:
        json.dump(metrics, fh, indent=2)
    log("  wrote {}".format(METRICS_PATH))

    log("\n" + "=" * 78)
    log("7. BREAKDOWNS at threshold {:.3f} (subject-wise CV, out-of-fold)".format(
        threshold))
    log("=" * 78)
    log("\n  Per fall type:")
    for code, v in rep_cv["per_fall_type"].items():
        log("    {}  {:<34s} {:3d}/{:3d}  {:6.2f}%".format(
            code, v["activity"][:34], v["n_detected"], v["n_trials"],
            100 * v["sensitivity"]))
    log("\n  Per ADL type (* = designated hard negative):")
    for code, v in rep_cv["per_adl_type"].items():
        log("    {}{} {:<34s} {:4d} ev / {:5.2f} h = {:6.2f} FA/h   trials firing "
            "{:3d}/{:3d}".format(code, "*" if v["hard_negative"] else " ",
                                 v["activity"][:34], v["fa_events"], v["hours"],
                                 v["fa_per_hour"], v["trials_with_fa"], v["n_trials"]))
    a2e = rep_cv["adults_to_elderly"]
    log("\n  Adults -> elderly false alarms at threshold {:.2f}: adults {:.3f} FA/h, "
        "elderly {:.3f} FA/h".format(a2e["threshold"], a2e["adults_fa_per_hour"],
                                     a2e["elderly_fa_per_hour"]))
    log("    ratio adults/elderly = {:.3f}   (the elderly cohort false-alarms {:.2f}x "
        "more often)".format(a2e["ratio_adults_over_elderly"],
                             a2e["ratio_elderly_over_adults"]))
    log("\nTotal wall time {:.1f} min".format((time.time() - t_start) / 60))


if __name__ == "__main__":
    main()
