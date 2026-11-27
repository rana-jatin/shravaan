/**
 * The fall model's windows over a few SisFall recordings, and the arithmetic the
 * charts need to read them.
 *
 * SAMPLE RECORDINGS, NOT THIS PERSON'S. Everything here comes from
 * `src/data/fall-windows.json`, which `scripts/make-fall-windows.py` cuts from
 * the SisFall dataset with the model's own preprocessing. Nothing here reads the
 * device, and nothing on the screen that draws it may suggest otherwise: this is
 * how the detector works, shown on people who were recorded falling on purpose.
 *
 * THE WINDOW IS THE MODEL'S, NOT THIS FILE'S. Length, step, labels and scores
 * all arrive in the data, set by SisFall_model/src/preprocess.py. This file
 * only turns sample indices into seconds and finds the window under a finger,
 * so a change to the model's window changes the charts by regenerating one file.
 *
 * Pure, so `test/fall-windows.test.ts` can hold the data to the model's rules.
 */

/** One window: where it starts, what the model said, how it was labelled. */
export type FallWindow = {
  /** First sample, at `fs`. */
  s: number;
  /** Probability, to three significant figures: nearly always 0 or 1. */
  p: number;
  /** The same score as log-odds, which is what shows how close a window came. */
  z: number;
  /** p ≥ threshold, decided on the unrounded probability by the generator. */
  fire: boolean;
  /** Training label: 1 positive, 0 negative, -1 guard band (left out of training). */
  l: number;
  /** `key_features`, in that order. */
  f: number[];
};

export type FallTrial = {
  id: string;
  subject: string;
  fold: string;
  n_train_subjects: number;
  code: string;
  is_fall: boolean;
  name: string;
  /** Samples, at `fs`. */
  n: number;
  /** Sample of the impact (the peak of |a|), null for an activity that is not a fall. */
  impact: number | null;
  ax: number[];
  ay: number[];
  az: number[];
  gx: number[];
  gy: number[];
  gz: number[];
  windows: FallWindow[];
  /** When the live detector would have said so: first firing window, plus its margin. */
  report: { s: number; t_report_s: number } | null;
  n_events: number;
};

export type FallWindowData = {
  threshold: number;
  threshold_logit: number;
  /** The model's rate, after decimation. */
  fs: number;
  /** The sensor's rate. */
  fs_in: number;
  /** Window length in samples at `fs`. */
  win: number;
  stride_eval: number;
  stride_train: number;
  margin_s: number;
  pos_s: number;
  guard_s: number;
  n_features: number;
  key_features: string[];
  trials: FallTrial[];
};

/** What each recording is called on the phone. */
export const TRIAL_NAMES: Record<string, string> = {
  F01: "Forward fall, slipping",
  F06: "Fainting while walking",
  F09: "Sideways fall getting up",
  D18: "Stumble while walking",
  D10: "Quick sit, low chair",
  D19: "Gentle jump",
};

export function trialName(trial: FallTrial): string {
  return TRIAL_NAMES[trial.code] ?? trial.name;
}

/** Training labels, in words. The guard band is the one that needs saying. */
export const LABEL_TEXT: Record<string, string> = {
  "1": "Contains the impact",
  "0": "No impact",
  "-1": "Near the impact, left out of training",
};

/** The eight features shown beside a window, with units and decimals. */
export const FEATURE_TEXT: Record<string, { label: string; unit: string; decimals: number }> = {
  smv_max: { label: "Peak total acceleration", unit: "g", decimals: 2 },
  smv_min: { label: "Lowest total acceleration", unit: "g", decimals: 2 },
  n_below_freefall: { label: "Samples under 0.6 g", unit: "of 100", decimals: 0 },
  n_above_impact: { label: "Samples over 2 g", unit: "of 100", decimals: 0 },
  orient_change_deg: { label: "Tilt change, start to end", unit: "°", decimals: 0 },
  tilt_end_deg: { label: "Tilt from upright at the end", unit: "°", decimals: 0 },
  gyr_max: { label: "Peak rotation", unit: "°/s", decimals: 0 },
  jerk_max: { label: "Peak jerk", unit: "g/s", decimals: 0 },
};

/** Total acceleration, |a|, per sample. Includes gravity: still is about 1 g. */
export function magnitude(trial: FallTrial): number[] {
  return trial.ax.map((x, k) => Math.hypot(x, trial.ay[k] ?? 0, trial.az[k] ?? 0));
}

export function durationS(data: FallWindowData, trial: FallTrial): number {
  return trial.n / data.fs;
}

export function windowStartS(data: FallWindowData, w: FallWindow): number {
  return w.s / data.fs;
}

export function windowEndS(data: FallWindowData, w: FallWindow): number {
  return (w.s + data.win) / data.fs;
}

export function windowCentreS(data: FallWindowData, w: FallWindow): number {
  return (w.s + data.win / 2) / data.fs;
}

export function fires(w: FallWindow): boolean {
  return w.fire;
}

/**
 * The window whose centre is nearest to `t` seconds, which is the window a
 * finger at `t` means. Windows sit on one grid (every `stride_eval` samples from
 * the first), so this is arithmetic rather than a search.
 */
export function nearestWindow(data: FallWindowData, trial: FallTrial, t: number): number {
  const i = Math.round((t * data.fs - data.win / 2) / data.stride_eval);
  return Math.max(0, Math.min(trial.windows.length - 1, i));
}

/** Seconds from impact to the live detector's report; null if it never fired. */
export function reportDelayS(data: FallWindowData, trial: FallTrial): number | null {
  if (trial.report === null || trial.impact === null) return null;
  return trial.report.t_report_s - trial.impact / data.fs;
}

/**
 * The window a recording opens on: the one the detector reported, for a fall,
 * because that is the window the story is about; otherwise the one that came
 * closest to firing.
 */
export function defaultWindow(trial: FallTrial): number {
  if (trial.report !== null) {
    const reported = trial.report.s;
    const i = trial.windows.findIndex((w) => w.s === reported);
    if (i >= 0) return i;
  }
  let best = 0;
  trial.windows.forEach((w, i) => {
    if (w.z > (trial.windows[best]?.z ?? -Infinity)) best = i;
  });
  return best;
}

/** The highest score any window of the recording reached. */
export function peakScore(trial: FallTrial): number {
  return Math.max(...trial.windows.map((w) => w.z));
}

/** A log-odds score with its sign, and a real minus. */
export function formatScore(z: number): string {
  return `${z >= 0 ? "+" : "−"}${Math.abs(z).toFixed(1)}`;
}

/** A tick label with a real minus sign. */
export function formatSigned(value: number, decimals = 0): string {
  const text = Math.abs(value).toFixed(decimals);
  return value < 0 && Number(text) !== 0 ? `−${text}` : text;
}

/** Rounded ticks that contain [low, high], about `count` of them. */
export function niceTicks(low: number, high: number, count: number): number[] {
  const span = high - low || 1;
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => span / s <= count) ?? 10 * mag;
  const ticks: number[] = [];
  for (
    let v = Math.floor(low / step) * step;
    v <= Math.ceil(high / step) * step + step / 1e6;
    v += step
  ) {
    ticks.push(Number(v.toFixed(6)));
  }
  return ticks;
}
