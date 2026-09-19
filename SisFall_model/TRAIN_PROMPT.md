# Prompt — build, train, save and serve a SisFall fall detector

> Copy everything below the line into a fresh Claude Code session opened at
> `c:\Users\Lenovo\Desktop\Semester_Project\SisFall_model`.
> It is self-contained: it carries the dataset audit findings it depends on, so the
> session does not need any prior context.

---

Build a complete, reproducible fall-detection pipeline on the SisFall dataset:
preprocessing → windowing → features → training → saved model artifact → a standalone
prediction script.

## 0. Ground truth about this dataset — do not re-derive, do not contradict

These come from a full audit of all 4,505 files (15,858,929 samples). They are constraints,
not suggestions. Each one changes what the code must do.

| # | Finding | What the code must do |
|---|---------|----------------------|
| 1 | 5 files named `D17_SE15_R01…R05.txt` are stored in the `SA15/` folder and differ byte-for-byte from SE15's real files. They are SA15's trials with a typo'd subject ID. | **Take the subject from the containing folder, never from the filename.** |
| 2 | The MMA8451Q (±8 g, columns 7–9) saturates in **23.3% of fall trials vs 0.5% of ADL trials**. Class-correlated clipping is a shortcut and destroys peak amplitude. | **Use only ADXL345 (cols 1–3) + ITG3200 (cols 4–6). Drop columns 7–9 entirely.** |
| 3 | Every fall trial ends with the subject lying on the mattress; every ADL trial ends upright. Body tilt over the final 2 s separates the classes at **AUC 0.99989 (99.5% sensitivity, 100.0% specificity, 0 false positives in 2,707 ADL trials)**. | **Never train or evaluate on whole files.** Never compute a feature over a whole trial. The post-impact lying period must be labelled **negative**. |
| 4 | Active windows carry 2,218× more spectral density at 1–20 Hz than at 60–100 Hz; the quietest activities have the *highest* f95, so the high band is sensor noise (ADXL static RMS 7.98 mg vs 1.13 mg quantisation floor). | **Decimate 200 Hz → 50 Hz** with a zero-phase FIR anti-alias filter. |
| 5 | Resting gyro bias splits the 38 subjects into 3 tight hardware clusters that follow contiguous subject blocks. 6 static-bias numbers identify the subject at 69.6% accuracy (chance 2.6%). | **Never use a random train/test split.** Group by subject; also report a device-block holdout. |
| 6 | All 75 elderly fall trials come from one subject (SE06, a judo instructor). | **Never report "elderly fall performance".** The elderly cohort supports false-alarm claims only. |
| 7 | 39 stray `desktop.ini` files and one `images.rar` sit inside subject folders. | Enumerate `*.txt` only. |
| 8 | Durations vary from nominal in 47 files (SE01's D01–D04 run 180 s not 100 s; D17 ranges 16–27 s). | Never assume a fixed sample count per activity code. |
| 9 | Neither accelerometer is factory-calibrated (ADXL z-axis carries a −58 mg offset; resting \|a\| spans 0.91–1.09 g across the corpus). | Prefer orientation- and magnitude-robust features; optionally calibrate per file from its own static windows. |

## 1. Dataset format

- Root: `SisFall_dataset/` — 38 subject folders `SA01`–`SA23`, `SE01`–`SE15`.
- Filename: `<CODE>_<SUBJECT>_R<TRIAL>.txt`. `D01`–`D19` = ADL, `F01`–`F15` = fall.
- Each row: 9 comma-separated integers, trailing `;`, CRLF line endings. Strip the `;`
  and parse as int. Sampling rate 200 Hz. No header.
- Columns: 1–3 ADXL345 x/y/z, 4–6 ITG3200 x/y/z, 7–9 MMA8451Q x/y/z.
- Bits → units: ADXL345 `× 0.00390625` g, ITG3200 `× 0.06103515625` °/s
  (MMA8451Q would be `× 0.0009765625` g — unused).
- Gravity rests on the **−y** axis in 98.8% of files (y is vertical).

`analysis/sisfall_io.py` already exists in this repo with a tolerant loader
(`load_raw`, `to_units`, `parse_name`, the constants, and the subject demographics
table). **Reuse it — do not rewrite the parser.**

## 2. Preprocessing spec

1. Enumerate every `*.txt` under each subject folder. Subject = folder name (finding 1).
2. Load → keep columns 1–6 → convert to g and °/s.
3. Decimate 200 → 50 Hz, `scipy.signal.decimate(..., 4, ftype="fir", zero_phase=True)`.
4. Window: **2.0 s = 100 samples**, stride **0.25 s = 12 samples** for training,
   0.5 s for evaluation and inference.
5. Labels — this is the part that matters most:
   - For a fall trial, define the impact as `argmax` of the acceleration magnitude
     over the decimated file.
   - Window centre within **±0.5 s** of impact → **positive (1)**.
   - Window centre within **±1.75 s** but not positive → **guard band, drop entirely**.
   - Everything else, *including every window after the subject is on the floor* →
     **negative (0)**.
   - Every window of an ADL trial → negative.
   - Expect roughly 136k usable windows at 0.5 s stride with ~2.7% positives; more at
     0.25 s stride. Report the actual counts.
6. Persist the windowed dataset to Parquet so training does not re-parse 716 MB.

## 3. Features

Compute per window from the 3 accelerometer + 3 gyroscope channels. Include at least:

- **Magnitude (SMV = ‖a‖)**: max, min, mean, std, range, RMS, skew, kurtosis.
- **Vertical / horizontal split** relative to the window-mean gravity direction:
  vertical max/min/std, horizontal max/mean/std.
- **Orientation change *within* the window**: angle between the mean acceleration
  vector of the first 0.4 s and the last 0.4 s; tilt at window end.
  These are legitimate (a fall *is* a rapid reorientation) — the illegitimate version is
  posture measured at end of *file*, which finding 3 forbids.
- **Jerk**: max and mean of `|d(SMV)/dt|`.
- **Gyroscope**: magnitude max/mean/std, max angular jerk, signal magnitude area.
- **Per-axis**: std and absolute max for each of ax, ay, az, gx, gy, gz.
- **Free-fall / impact structure**: sample count below 0.6 g, count above 2 g, minimum
  SMV occurring before the window's maximum.

Keep the feature list in **one named module-level constant** shared by training and
inference, so the two can never drift apart.

## 4. Splits

- **Primary**: `GroupKFold(n_splits=5)` grouped by subject. This is what you report.
- **Secondary**: device-block holdout — train on `SA01`–`SA13` + `SE01`–`SE06`, test on
  `SA14`–`SA23` + `SE07`–`SE15`. This is the conservative estimate (finding 5).
- **Transfer**: train on all SA subjects, evaluate false alarms on all SE subjects.
- Assert programmatically that no subject appears in both sides of any split. Fail loudly.

## 5. Model

Baseline: `sklearn.ensemble.HistGradientBoostingClassifier`. Tune lightly
(`max_iter`, `learning_rate`, `max_leaf_nodes`, `l2_regularization`) with the grouped CV —
never with a random split.

Optionally add a second model for comparison — a small 1-D CNN over the raw 100×6 window —
but only if the gradient-boosted baseline is complete, saved and evaluated first. Report
both honestly; do not drop the baseline if the CNN loses.

## 6. Metrics — report these, and only these

Window-level ROC-AUC and PR-AUC under subject-wise CV, then the numbers that actually
describe a wearable:

1. **Trial-level sensitivity vs event-level false alarms per hour.** Merge consecutive
   firing windows into single events; count events per hour of ADL recording; a fall trial
   counts as detected if any window in it fires. Produce this as a threshold sweep table.
2. **Per-fall-type sensitivity** (F01–F15) at the chosen threshold.
3. **Per-ADL-type false-alarm rate**, with these seven broken out separately — they are the
   only hard negatives, and aggregate specificity hides them behind twelve trivial classes:
   `D04` jogging quickly · `D06` stairs quickly · `D19` gentle jump · `D18` stumble ·
   `D03` jogging slowly · `D11` collapsing into a chair · `D14` rolling over in bed.
4. **Adults → elderly false-alarm ratio** at a fixed threshold.

**Do not report whole-file classification accuracy.** It is degenerate (finding 3).
For calibration, a competent pipeline lands near ~98–99% trial sensitivity at ~1–2 false
alarms per hour of this (activity-enriched) ADL corpus. If you get materially better,
suspect leakage and go looking for it before believing it.

## 7. Files to produce

```
src/
  preprocess.py    # load → decimate → window → label; FEATURE_NAMES; extract_features()
  train.py         # builds dataset, runs both splits, tunes, evaluates, saves artifact
  predict.py       # standalone inference CLI (see below)
models/
  fall_detector_v1.joblib
  metrics.json
  threshold_sweep.csv
```

### The saved artifact

One `joblib` bundle containing: the fitted model, `FEATURE_NAMES` in order, the
preprocessing config (`fs_in`, `fs_out`, `window_s`, `stride_s`, channel indices), the
selected decision threshold with the operating point it was chosen for, training metadata
(date, subject lists per split, n windows, class balance) and the `scikit-learn` /
`numpy` versions. Loading must fail with a clear message if the sklearn version differs.

### `predict.py`

```
python src/predict.py --input <file.txt | directory> [--model models/fall_detector_v1.joblib]
                      [--threshold 0.9] [--fs 200] [--csv out.csv] [--json out.json]
```

- Accepts a raw SisFall `.txt`, a directory of them, or a generic CSV with columns
  `ax,ay,az,gx,gy,gz` in g and °/s plus `--fs`.
- **Imports its preprocessing from `src/preprocess.py`.** Do not reimplement windowing or
  features in this file — a copy that drifts is the most common way these pipelines break.
- Emits per-window timestamps and probabilities, merges consecutive firing windows into
  events, and prints a readable summary: number of events, start/end time and peak
  probability of each.
- Exits 0 with no events found, 1 on a bad input file. Handles a file shorter than one
  window gracefully.

## 8. Acceptance criteria

- [ ] `python src/train.py` runs end-to-end and writes all three files in `models/`.
- [ ] The no-shared-subject assertion is present and actually executes.
- [ ] Subject is taken from the folder; `D17_SE15_*.txt` under `SA15/` is attributed to SA15.
- [ ] MMA8451Q columns appear nowhere in the feature path.
- [ ] `python src/predict.py --input SisFall_dataset/SA06/F01_SA06_R01.txt` reports an
      event, and the same command on `D07_SA06_R01.txt` (slow sit) reports none.
- [ ] `metrics.json` contains the subject-wise CV scores, the device-block scores, the
      per-fall-type and per-ADL-type breakdowns, and the adults→elderly ratio.
- [ ] No whole-file accuracy number appears anywhere in the output.

Work through it in order, run the code as you go rather than writing it all
speculatively, and tell me the real numbers you get — including where they are worse
than expected.
```

---

## Notes for you (not part of the prompt)

- The prompt deliberately front-loads the nine findings, because a fresh session
  will otherwise re-derive the wrong pipeline — most likely whole-file classification,
  which scores 99%+ and means nothing.
- Item 5 in §2 (the guard band and the post-impact negatives) is the single most
  important instruction in the document. If an agent gets that wrong, everything
  downstream is measuring the protocol artifact again.
- The calibration hint in §6 ("~98–99% at 1–2 FA/h") is there so an inflated result
  gets questioned rather than celebrated.
