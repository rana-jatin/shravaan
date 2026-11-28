/**
 * The anomaly bands, applied to what a device on the voice socket measured.
 *
 * The ESP32 (esp32/) sends heart rate, SpO₂, a second pulse and skin
 * temperature as `telemetry`. Under DEVICE_ALERTS_ENABLED those are judged
 * here, by the SAME bands as every other reading (./bands.ts), for two uses
 * (docs/adr/0018):
 *
 *   a status per metric, which the phone's Health tab shows, and
 *   the findings that open an alert ladder once a reading stays out.
 *
 * `in_range` IS NOT A CLINICAL VERDICT, and the name is chosen to say so. It
 * means only that the reading is inside a band, and the bands are
 * deliberately wide ("staying quiet would be wrong" bounds, see ./bands.ts).
 * A resting pulse of 175 is in range. How a status is worded to a person is
 * the phone's decision. The wire carries what was checked.
 */

import { BANDS, evaluateAnomaly, type Finding } from "./bands.ts";
import type { Metric } from "./telemetry.ts";

export const DEVICE_METRICS = [
  "heart_rate_bpm",
  "spo2_percent",
  "pulse_rate_bpm",
  "temperature_c",
] as const;

export type DeviceMetric = (typeof DEVICE_METRICS)[number];

/**
 * Which band judges each device metric. A second pulse sensor measures a heart
 * rate, so it is judged as one: a separate band for it would be a second
 * opinion about the same quantity.
 */
const BAND_OF: Readonly<Record<DeviceMetric, Metric>> = {
  heart_rate_bpm: "heart_rate_bpm",
  spo2_percent: "spo2_percent",
  pulse_rate_bpm: "heart_rate_bpm",
  temperature_c: "temperature_c",
};

export type VitalStatus = "in_range" | "out_of_range";

export type DeviceFinding = Omit<Finding, "metric"> & { metric: DeviceMetric };

export type DeviceJudgement = {
  /** One entry per metric that was measured. Absent is "not measured", never "in range". */
  statuses: Partial<Record<DeviceMetric, VitalStatus>>;
  /** Every band the readings fell outside, named by the device's own metric. */
  findings: DeviceFinding[];
};

export function judgeDeviceReadings(
  values: Readonly<Partial<Record<string, number | null>>>,
): DeviceJudgement {
  const statuses: Partial<Record<DeviceMetric, VitalStatus>> = {};
  const findings: DeviceFinding[] = [];
  for (const metric of DEVICE_METRICS) {
    const value = values[metric];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const band = BAND_OF[metric];
    const [finding] = evaluateAnomaly({ [band]: value });
    statuses[metric] = finding ? "out_of_range" : "in_range";
    if (finding) findings.push({ ...finding, metric });
  }
  return { statuses, findings };
}

/** For the boot log and the ADR: the bands as a device reading meets them. */
export function deviceBands(): Record<DeviceMetric, readonly [number | null, number | null]> {
  const out = {} as Record<DeviceMetric, readonly [number | null, number | null]>;
  for (const metric of DEVICE_METRICS) out[metric] = BANDS[BAND_OF[metric]];
  return out;
}
