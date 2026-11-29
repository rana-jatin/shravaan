/**
 * What the companion device's own sensors are measuring now, when asked.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A TOOL, NOT A PROMPT BLOCK, and it was a prompt block first (ADR 0016). Every
 * voice turn carried the newest telemetry frame at the end of the system
 * message, with a paragraph asking the model not to bring it up. That cost
 * three things:
 *
 *   - The model saw a heart rate on every turn and was ASKED to stay quiet
 *     about it. As a tool, the silence is structural: the model cannot volunteer
 *     a number it was never handed, and it is handed one only on a turn where it
 *     chose to ask.
 *   - The block changed every turn (a new frame every two seconds, its age every
 *     second) and sat in the SYSTEM message, ahead of the whole history. So the
 *     byte-identical prefix Sarvam prices at about a third ended before the
 *     history on every turn, however long the conversation had run.
 *   - Every turn paid its tokens, including the great majority that had nothing
 *     to do with a reading.
 *
 * WHAT IT COSTS INSTEAD: a turn that asks takes one more model round, and the
 * model has to choose this over `recent_vitals` for "what is my pulse right
 * now". That choice has NOT been measured, least of all on code-mixed speech.
 * The description is written to separate the two; a live probe should check it
 * before anybody relies on it.
 *
 * THE RESULT IS A NUMBER, A UNIT AND A TIME, as `recent_vitals`' is, for the
 * reason in the header of tools/vitals.ts: it is spoken aloud within the turn,
 * so a field like `severity` would be medical advice with extra steps. Every
 * result says `source: "device_estimate"`, because nobody has validated these
 * sensors against a clinical instrument (esp32/README.md, "First boot").
 *
 * NOTHING TO OFFER IS AN ANSWER, NOT AN ERROR. A device that is not reporting,
 * or a finger that is not on the sensor, is `available: false` with a reason
 * the model can say in its own words. See the header of tools/builtin.ts.
 *
 * THE SPEAKER IS NOT CONSULTED. This is a read; ADR 0015 §8 withholds writes
 * from a voice the device did not match, and `recent_vitals` does not ask
 * either.
 *
 * VOICE ONLY, without trying: typed chat does not use the tool registry.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { wallClockIn } from "../scheduler/timezone.ts";
import {
  SENSOR_METRICS,
  type DeviceSensorSnapshot,
  type SensorMetric,
} from "../store/sensor-readings.ts";
import type { ToolSpec } from "./registry.ts";
import { INSTANT_MS } from "./types.ts";

export const DEVICE_READINGS_TOOL = "device_readings";

export type DeviceReadingsDeps = {
  /**
   * The person's newest telemetry frame. Null when there is none inside the
   * freshness window: a stale reading is never presented as current. A fresh
   * frame may still have measured nothing (no finger on the sensor), which is
   * an empty `values`.
   */
  latest: (uid: string) => DeviceSensorSnapshot | null;
  now: () => number;
};

const UNITS: Record<SensorMetric, string> = {
  heart_rate_bpm: "bpm",
  spo2_percent: "%",
  pulse_rate_bpm: "bpm",
  temperature_c: "degrees C",
};

export function createDeviceReadings(deps: DeviceReadingsDeps): ToolSpec {
  return {
    name: DEVICE_READINGS_TOOL,
    description:
      "The USER'S OWN heart rate, blood oxygen, pulse and skin temperature right now, " +
      "measured by a sensor on their body (not the device's own state). Use it only when " +
      "the user asks about their current reading or how their heart/oxygen is. Not for " +
      'readings they told you or recorded earlier. Speak as "your heart rate is …": the ' +
      "number and unit, and that it is an estimate. Never say whether a reading is high, " +
      "low, normal or worrying, and never advise anything because of one.",
    // No arguments, on purpose: four numbers are cheaper to return than a `kind`
    // is to get right, and validateArgs tolerates the junk object the model
    // invents for a no-argument tool (see tools/registry.ts).
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    // In-process and synchronous: the capability's buffer, never the network.
    deadline_ms: INSTANT_MS,
    filler_threshold_ms: INSTANT_MS,

    handler: async (_args, ctx) => {
      const frame = deps.latest(ctx.uid);
      if (!frame) return { available: false, reason: "device_not_reporting" };

      const readings = SENSOR_METRICS.flatMap((kind) => {
        const value = frame.values[kind];
        return value === undefined ? [] : [{ kind, value, unit: UNITS[kind] }];
      });
      if (readings.length === 0) return { available: false, reason: "nothing_measured" };

      return {
        available: true,
        source: "device_estimate",
        // When the SERVER received the frame, not when the sensor sampled it:
        // the device sends no timestamp of its own.
        received_at: clockTime(frame.receivedAt, ctx.host.timezone()),
        // Computed here, because the model has no clock and does arithmetic
        // on times badly. Never negative.
        seconds_ago: Math.max(0, Math.floor((deps.now() - frame.receivedAt) / 1000)),
        readings,
      };
    },
  };
}

/**
 * `10:42` on the person's clock. No date: a frame is at most seconds old. An
 * unusable zone falls back to labelled UTC rather than failing the tool, as
 * orchestrator/prompt.ts does for the same reason.
 */
function clockTime(at: number, timezone: string): string {
  const instant = new Date(at);
  try {
    const w = wallClockIn(instant, timezone);
    return `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`;
  } catch {
    return `${instant.toISOString().slice(11, 16)} UTC`;
  }
}
