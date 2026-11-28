/**
 * Deciding that a reading is worth someone looking at.
 *
 * Ported from elderguard-backend/app/services/ml_eval_service.py, bands and
 * reasoning unchanged (docs/adr/0017). THIS IS THE ONE PLACE A VITAL SIGN IS
 * JUDGED, and it lives in a package `ai/` may not import (eslint.config.js), so
 * the language model's side of the product cannot hold a second opinion.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT IT IS NOT. It is not a diagnosis, a triage, or a clinical threshold.
 * There is no model here and there should not be one: it is a range check,
 * written as a range check so that nobody downstream mistakes it for a
 * judgement about a person. (The Python file was named `ml_eval_service`,
 * which flattered it.)
 *
 * THE BANDS ARE DELIBERATELY WIDE, and that is the whole design. Firing means
 * an elderly person is spoken to about their health by a device, and then
 * their family is telephoned in the middle of whatever they were doing. A band
 * tight enough to catch every real event would fire on ordinary variation, on
 * a loose strap, on a cold finger, and the cost of that is not a wasted email.
 * It is a person learning that the thing on their wrist cries wolf, and taking
 * it off. So these are "staying quiet would be wrong" bounds, not "worth
 * mentioning" ones.
 *
 * WHAT A FINDING CARRIES, AND WHAT IT MUST NEVER CARRY. A finding names the
 * metric, the value, and which side of which bound it fell. It does not name a
 * condition, a cause, or a severity, because this file knows none of those,
 * and a string like "possible hypoxia" would be read by somebody as if it did.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Metric } from "./telemetry.ts";

/** One reading, outside one bound. Data, not a conclusion. */
export type Finding = {
  metric: Metric;
  value: number;
  direction: "low" | "high";
  threshold: number;
};

/**
 * metric -> [low bound, high bound]. `null` means unbounded on that side.
 *
 * Every number here is a round one, and none of them is ours: they are the
 * outer edges that consumer pulse oximeters and blood pressure monitors already
 * use for their own warnings, so a family seeing one of these is seeing what
 * their own equipment would have told them. The bounds themselves are inside:
 * a person sitting exactly on one is not an event.
 */
export const BANDS: Readonly<Record<Metric, readonly [low: number | null, high: number | null]>> = {
  // Below 40 and above 180 are both far outside what a resting adult
  // sustains, and the gap between them covers a brisk walk up a staircase.
  heart_rate_bpm: [40, 180],
  spo2_percent: [90, null],
  // 35 is the hypothermia line; 39 is a fever nobody argues about. A sensor
  // that has fallen off the skin reads far below 35, and the ingest floor of
  // 25 °C catches that first.
  temperature_c: [35.0, 39.0],
  // The two a person recites out loud rather than a wristband measuring.
  systolic_mmhg: [90, 180],
  diastolic_mmhg: [50, 120],
  glucose_mgdl: [60, 300],
};

/**
 * Every band this reading falls outside, in the order of `BANDS`.
 *
 * Missing metrics are not findings. A wristband that reports only a pulse is
 * not silently failing its SpO2 check; it is a wristband without that sensor.
 * A value that is not a number is skipped rather than thrown on: that is
 * sensor damage, not a health event, and the ingest schema refuses it before
 * here anyway. This is the guard for anything that arrives another way.
 */
export function evaluateAnomaly(metrics: Readonly<Record<string, unknown>>): readonly Finding[] {
  const findings: Finding[] = [];
  for (const [metric, [low, high]] of Object.entries(BANDS) as [
    Metric,
    readonly [number | null, number | null],
  ][]) {
    const reading = asNumber(metrics[metric]);
    if (reading === null) continue;
    if (low !== null && reading < low) {
      findings.push({ metric, value: reading, direction: "low", threshold: low });
    } else if (high !== null && reading > high) {
      findings.push({ metric, value: reading, direction: "high", threshold: high });
    }
  }
  return findings;
}

/**
 * Which kind of alert this reading deserves, if any.
 *
 * A FALL IS ITS OWN TYPE AND OUTRANKS EVERYTHING ELSE. A device that reports a
 * fall and is answered with silence is the single worst outcome available
 * here. It is checked first so that a fall that also spiked a pulse is filed
 * as a fall.
 *
 * ⚠ IT IS STILL ASKED ABOUT BEFORE ANYONE IS TOLD. Consumer fall detection is
 * wrong often enough that treating this as a confirmed emergency would have
 * the family called every time somebody set the band down heavily. The
 * escalation ladder on the companion side asks first, faster than it asks
 * about anything else, and calls only if nobody answers.
 */
export function alertTypeFor(
  metrics: Readonly<Record<string, unknown>>,
): "fall" | "anomaly" | null {
  if (metrics["motion_state"] === "fall") return "fall";
  return evaluateAnomaly(metrics).length > 0 ? "anomaly" : null;
}

/**
 * A number, or null. Numeric strings count, as Python's `float()` let them;
 * booleans do not, though `float(True)` is 1.0, because a pulse of `true` is
 * a malformed field rather than a heart rate of one.
 */
function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isNaN(value) ? null : value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    return Number.isNaN(n) ? null : n;
  }
  return null;
}
