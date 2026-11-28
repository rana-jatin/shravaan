/**
 * A telemetry point: what a reading is allowed to be before anything judges it.
 *
 * Ported from `TelemetryPoint` in elderguard-backend/app/schemas/telemetry.py,
 * rules and limits unchanged. See docs/adr/0017.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * TWO SETS OF LIMITS, ANSWERING DIFFERENT QUESTIONS. The ones here reject what
 * no human body produces: sensor damage, a transposed digit, a field in the
 * wrong unit. They are wider than the anomaly bands on purpose, so that the
 * bands in ./bands.ts never see such a value. The bands then decide whether a
 * reading a person really could have is one somebody should hear about.
 * Confusing the two puts a judgement where only a sanity check belongs.
 *
 * THE KEYS ARE THE COLUMN NAMES, snake_case, because a point is a row of
 * `telemetry_records` and the wire shape devices already send. A camelCase
 * copy would be a mapping to keep right in three places for no gain.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { parseTimestamp } from "./time.ts";
import { parseUuid } from "./uuid.ts";
import {
  charLength,
  isFiniteNumber,
  isPlainObject,
  type Checked,
  type FieldError,
} from "./validation.ts";

/**
 * Which sensor metrics a point may carry. One list, so the "at least one
 * reading" rule, the anomaly bands, the CSV columns and the MQTT fields cannot
 * drift apart. In Python a metric missing from this list was accepted over
 * HTTP and silently dropped over MQTT.
 */
export const METRIC_FIELDS = [
  "heart_rate_bpm",
  "spo2_percent",
  "temperature_c",
  "systolic_mmhg",
  "diastolic_mmhg",
  "glucose_mgdl",
] as const;

export type Metric = (typeof METRIC_FIELDS)[number];

export const MOTION_STATES = ["still", "walking", "fall", "unknown"] as const;
export type MotionState = (typeof MOTION_STATES)[number];

/**
 * "No person has this" bounds, inclusive at both ends. NOT thresholds.
 *
 * `ai/src/domain/vitals.ts` mirrors these so the companion can refuse a value
 * out loud before a round trip. While the two packages may not import each
 * other, that mirror stays, and a change here is a change there too.
 */
export const INGEST_LIMITS: Readonly<Record<Metric, { min: number; max: number }>> = {
  heart_rate_bpm: { min: 20, max: 250 },
  spo2_percent: { min: 50, max: 100 },
  temperature_c: { min: 25, max: 45 },
  systolic_mmhg: { min: 50, max: 260 },
  diastolic_mmhg: { min: 30, max: 160 },
  glucose_mgdl: { min: 20, max: 700 },
};

/** `source` is a column of 32 characters. See the column comment there. */
export const MAX_SOURCE_LENGTH = 32;

export type Metrics = { [M in Metric]: number | null };

export type TelemetryPoint = Metrics & {
  event_id: string;
  recorded_at: Date;
  motion_state: MotionState;
  /**
   * WHERE THE NUMBER CAME FROM: "device" for a sensor, "self_reported" for a
   * number somebody said out loud, "csv_upload" for a file. A caregiver or a
   * doctor reading the record later has to be able to tell those apart without
   * guessing. A string, not a closed set, because every new way a reading can
   * arrive should not be a migration.
   */
  source: string;
  raw_payload: Record<string, unknown>;
};

/** What a pure function needs instead of reading a clock or a random source. */
export type PointDefaults = {
  now: Date;
  newId: () => string;
};

/**
 * A blood pressure is a pair or it is nothing. Returns why not, or null.
 *
 * A lone systolic is not half a reading, it is an unreadable one: nobody can
 * act on "140 over —", and the bands would score the missing half as fine.
 * ONE FUNCTION FOR EVERY BOUNDARY that accepts the two fields. In Python the
 * companion's schema was written without this rule, so a lone systolic passed
 * its door and failed while the row was being built, as a 500 instead of a 422.
 */
export function checkBloodPressure(
  systolic: number | null,
  diastolic: number | null,
): string | null {
  if ((systolic === null) !== (diastolic === null)) {
    return "blood pressure needs both systolic and diastolic";
  }
  if (systolic !== null && diastolic !== null && diastolic >= systolic) {
    return "systolic must be higher than diastolic";
  }
  return null;
}

/**
 * Validate one point as a device, a file or the companion sent it.
 *
 * ABSENT AND NULL DIFFER WHERE THEY DIFFERED IN PYTHON. A metric may be null,
 * because it is optional. `event_id`, `recorded_at`, `motion_state`, `source`
 * and `raw_payload` have defaults that apply when the key is ABSENT, and an
 * explicit null is refused, as pydantic refused it. The MQTT parser leaves
 * absent keys out for exactly this reason. See ./mqtt-message.ts.
 *
 * Keys this schema does not name are ignored, as pydantic's default did:
 * devices send fields of their own. The companion's self-reported reading is
 * the door that refuses an unnamed key (`SelfReportedVital` in Python, ported
 * in stage 3), because a `note` there would be words somebody said.
 */
export function parseTelemetryPoint(
  input: unknown,
  defaults: PointDefaults,
): Checked<TelemetryPoint> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ field: "", message: "a telemetry point is a JSON object" }] };
  }
  const errors: FieldError[] = [];

  let eventId = defaults.newId();
  if (input["event_id"] !== undefined) {
    const parsed = parseUuid(input["event_id"]);
    if (parsed === null) errors.push({ field: "event_id", message: "must be a UUID" });
    else eventId = parsed;
  }

  let recordedAt = new Date(defaults.now);
  if (input["recorded_at"] !== undefined) {
    const parsed = parseTimestamp(input["recorded_at"]);
    if (parsed === null) {
      errors.push({ field: "recorded_at", message: "must be an ISO 8601 date and time" });
    } else recordedAt = parsed;
  }

  const metrics = {} as Metrics;
  for (const metric of METRIC_FIELDS) {
    const value = input[metric];
    metrics[metric] = null;
    if (value === undefined || value === null) continue;
    const { min, max } = INGEST_LIMITS[metric];
    if (!isFiniteNumber(value)) {
      errors.push({ field: metric, message: "must be a number" });
    } else if (value < min || value > max) {
      errors.push({ field: metric, message: `must be between ${min} and ${max}` });
    } else {
      metrics[metric] = value;
    }
  }

  let motionState: MotionState = "unknown";
  if (input["motion_state"] !== undefined) {
    const value = input["motion_state"];
    if (typeof value === "string" && (MOTION_STATES as readonly string[]).includes(value)) {
      motionState = value as MotionState;
    } else {
      errors.push({ field: "motion_state", message: `must be one of ${MOTION_STATES.join(", ")}` });
    }
  }

  let source = "device";
  if (input["source"] !== undefined) {
    const value = input["source"];
    if (typeof value !== "string" || charLength(value) > MAX_SOURCE_LENGTH) {
      errors.push({
        field: "source",
        message: `must be text of at most ${MAX_SOURCE_LENGTH} characters`,
      });
    } else source = value;
  }

  let rawPayload: Record<string, unknown> = {};
  if (input["raw_payload"] !== undefined) {
    const value = input["raw_payload"];
    if (isPlainObject(value)) rawPayload = value;
    else errors.push({ field: "raw_payload", message: "must be a JSON object" });
  }

  // Field errors first, and the rules that span fields only once every field
  // is readable: the order pydantic's model validators ran in.
  if (errors.length > 0) return { ok: false, errors };

  if (METRIC_FIELDS.every((m) => metrics[m] === null) && motionState === "unknown") {
    return {
      ok: false,
      errors: [{ field: "", message: "at least one sensor metric is required" }],
    };
  }
  const pressure = checkBloodPressure(metrics.systolic_mmhg, metrics.diastolic_mmhg);
  if (pressure !== null) return { ok: false, errors: [{ field: "", message: pressure }] };

  return {
    ok: true,
    value: {
      event_id: eventId,
      recorded_at: recordedAt,
      ...metrics,
      motion_state: motionState,
      source,
      raw_payload: rawPayload,
    },
  };
}

/** One line for a log or a 400: every reason, in order. */
export function describeErrors(errors: readonly FieldError[]): string {
  return errors.map((e) => (e.field ? `${e.field} ${e.message}` : e.message)).join("; ");
}
