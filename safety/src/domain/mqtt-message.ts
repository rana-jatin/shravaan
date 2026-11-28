/**
 * A broker message, turned into something the store can act on.
 *
 * Ported from `parse_message` in elderguard-backend/app/mqtt/consumer.py
 * (docs/adr/0017). Pure: no I/O, no clock of its own, no session. The consumer
 * that subscribes and writes is stage 6.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS ITS OWN FUNCTION. In Python the SOS branch was dead and failed
 * in a way nothing reported: it raised inside paho's callback thread, which
 * swallows exceptions, so pressing the hardware SOS button produced no alert
 * and no log line. That survived because the parsing could not be called from
 * a test. Here it is a function over (topic, bytes), and a refusal is a value
 * the consumer logs, never an exception into a callback.
 *
 * THE TWO TOPICS DEGRADE DIFFERENTLY, ON PURPOSE. Unreadable telemetry is
 * dropped: there is no reading to store, so there is nothing to do. An
 * unreadable SOS is STILL RAISED, carrying whatever arrived. The alarm is the
 * message; the JSON is commentary. A device with a flat battery sending a
 * truncated frame is exactly when somebody needs the alert to get through.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  METRIC_FIELDS,
  describeErrors,
  parseTelemetryPoint,
  type PointDefaults,
  type TelemetryPoint,
} from "./telemetry.ts";
import { parseUuid } from "./uuid.ts";
import { isPlainObject, pyTruthy } from "./validation.ts";

export const TELEMETRY_TOPIC = "shravaan/devices/+/telemetry";
export const SOS_TOPIC = "shravaan/devices/+/sos";

export type MqttCommand =
  /** Somebody pressed the button. `details` is context, not the point. */
  | { kind: "sos"; deviceId: string; details: Record<string, unknown> }
  | { kind: "telemetry"; deviceId: string; point: TelemetryPoint };

export type MqttParse =
  | { ok: true; command: MqttCommand }
  | {
      ok: false;
      /** The consumer's log line names this, as the Python one did (`mqtt_invalid_topic`...). */
      reason:
        | "invalid_topic"
        | "invalid_device_id"
        | "invalid_payload"
        | "device_id_mismatch"
        | "invalid_point";
      detail?: string;
    };

/** Room for an alert email to quote what a broken SOS carried, and no more. */
const DESCRIBE_LIMIT = 200;

export function parseMqttMessage(
  topic: string,
  raw: Uint8Array,
  defaults: PointDefaults,
): MqttParse {
  const parts = topic.split("/");
  const kind = parts[3];
  if (
    parts.length !== 4 ||
    parts[0] !== "shravaan" ||
    parts[1] !== "devices" ||
    (kind !== "telemetry" && kind !== "sos")
  ) {
    return { ok: false, reason: "invalid_topic", detail: topic };
  }

  const deviceId = parseUuid(parts[2]);
  if (deviceId === null) return { ok: false, reason: "invalid_device_id", detail: parts[2] ?? "" };

  const payload = decode(raw);

  if (kind === "sos") {
    let details: Record<string, unknown>;
    if (isPlainObject(payload)) details = payload;
    // Unreadable, but the button was still pressed. Keep what the device
    // actually sent, as text a responder can read. JSON `null` lands here
    // too, as it did in Python, where it decoded to None.
    else if (payload === undefined || payload === null) details = { raw: describe(raw) };
    else details = { payload };
    return { ok: true, command: { kind: "sos", deviceId, details } };
  }

  if (!isPlainObject(payload)) return { ok: false, reason: "invalid_payload" };

  // An advisory field. The topic is what identifies the device; a payload that
  // disagrees with it is a misconfigured publisher or a spoof, and either way
  // the reading is not trustworthy enough to store.
  const stated = payload["device_id"];
  if (stated !== undefined && stated !== null && String(stated) !== deviceId) {
    return { ok: false, reason: "device_id_mismatch" };
  }

  // ONLY THE KEYS THAT ARE ACTUALLY PRESENT. Passing an explicit null for an
  // omitted field defeats the schema's default instead of falling back to it.
  // In Python that made every message without `recorded_at` invalid, so a
  // device with no clock of its own stored nothing at all. Leaving the key out
  // lets the point be stamped with its time of arrival, as over HTTP.
  const fields: Record<string, unknown> = {
    motion_state: pyTruthy(payload["motion_state"]) ? payload["motion_state"] : "unknown",
    raw_payload: pyTruthy(payload["raw_payload"]) ? payload["raw_payload"] : { source: "mqtt" },
  };
  for (const key of ["recorded_at", "event_id", ...METRIC_FIELDS]) {
    const value = payload[key];
    if (value !== undefined && value !== null) fields[key] = value;
  }

  const point = parseTelemetryPoint(fields, defaults);
  if (!point.ok)
    return { ok: false, reason: "invalid_point", detail: describeErrors(point.errors) };
  return { ok: true, command: { kind: "telemetry", deviceId, point: point.value } };
}

/** Parsed JSON, or undefined when the bytes are not UTF-8 JSON at all. */
function decode(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown;
  } catch {
    return undefined;
  }
}

/** Something a human can read in an alert email, never raw bytes. */
function describe(raw: Uint8Array): string {
  const text = new TextDecoder("utf-8").decode(raw).trim();
  return text === "" ? "(empty)" : Array.from(text).slice(0, DESCRIBE_LIMIT).join("");
}
