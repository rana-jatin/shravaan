/**
 * The device's own sensors, on the phone's Health tab.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A DEVICE ON THE VOICE SOCKET MAY SEND `telemetry`: heart rate, SpO₂, a
 * second pulse and skin temperature, as it measured them (the ESP32 firmware
 * in esp32/ does, every two seconds). This keeps the last day of those for
 * the person the device was admitted as, and serves them back at
 * `GET /api/cap/sensors/readings`. That route is admitted exactly like the
 * device socket: a device token, or `X-Claimed-Uid` under DEV_TRUSTED_UID.
 * A phone never logs in (docs/09 5.2), so in practice it is the second.
 *
 * WHAT IT DOES NOT DO, on purpose:
 *
 *   It does not send the readings to the safety service. That service's
 *   anomaly bands and its alerts to the family never see them, so a reading
 *   here that would have raised an alert there raises nothing. docs/09 8.4 is
 *   the path that would: the band posts to the safety service, and the phone
 *   reads it from there. That path needs a phone credential, which was
 *   decided against.
 *
 *   It does not judge a reading itself. A value that no person has (the
 *   safety service's own INGEST limits, mirrored in domain/vitals.ts) is a
 *   sensor fault and is dropped. Every other value is kept as measured.
 *
 *   UNDER DEVICE_ALERTS_ENABLED IT HANDS EACH FRAME ON (docs/adr/0018) to
 *   `CapabilityContext.deviceAlerts`, which judges it against the anomaly
 *   bands from `@sp-i/safety`. Then the readings route also carries each
 *   newest value's status, `in_range` or `out_of_range`, for the phone to
 *   label, and a reading that stays out opens the alert ladder. Off, there is
 *   no `statuses` field and nothing is judged, as before.
 *
 *   The voice model does not see these unless DEVICE_SENSORS_TOOL is
 *   explicitly enabled. Then it may ASK, through `device_readings`, for the
 *   newest frame while it is fresh; nothing is put in the prompt, and nothing
 *   judges a reading. Typed chat never sees them. See tools/device-sensors.ts.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Telemetry } from "@sp-i/protocol/device.ts";
import { VITALS } from "../domain/vitals.ts";
import {
  SENSOR_METRICS,
  SensorReadings,
  type DeviceSensorSnapshot,
  type MotionSample,
  type SensorMetric,
} from "../store/sensor-readings.ts";
import { createDeviceReadings, DEVICE_READINGS_TOOL } from "../tools/device-sensors.ts";
import type { Capability, CapabilityReport } from "./types.ts";

export const SENSORS_CAPABILITY = "sensors";
const TELEMETRY_STALE_AFTER_MS = 10_000;

/** The safety service's ingest limits. A second pulse is a heart rate. */
const PLAUSIBLE: Record<SensorMetric, { min: number; max: number }> = {
  heart_rate_bpm: VITALS.heart_rate,
  spo2_percent: VITALS.spo2,
  pulse_rate_bpm: VITALS.heart_rate,
  temperature_c: VITALS.temperature,
};

/** What a telemetry message measured, less any value no person has. */
export function plausibleValues(reading: Telemetry): Partial<Record<SensorMetric, number>> {
  const out: Partial<Record<SensorMetric, number>> = {};
  for (const metric of Object.keys(PLAUSIBLE) as SensorMetric[]) {
    const value = reading[metric];
    const { min, max } = PLAUSIBLE[metric];
    if (value !== undefined && value >= min && value <= max) out[metric] = value;
  }
  return out;
}

/**
 * The MPU-6050 sample in a telemetry message, or `null` unless all six channels
 * arrived and are physically possible (the part's ranges are ±16 g and
 * ±2000 °/s). A half sample would draw a vector that never existed.
 */
export function motionOf(reading: Telemetry): MotionSample | null {
  const { accel_x_g: ax, accel_y_g: ay, accel_z_g: az } = reading;
  const { gyro_x_dps: gx, gyro_y_dps: gy, gyro_z_dps: gz } = reading;
  if (ax === undefined || ay === undefined || az === undefined) return null;
  if (gx === undefined || gy === undefined || gz === undefined) return null;
  if ([ax, ay, az].some((v) => Math.abs(v) > 16)) return null;
  if ([gx, gy, gz].some((v) => Math.abs(v) > 2000)) return null;
  return { at: 0, accel_g: { x: ax, y: ay, z: az }, gyro_dps: { x: gx, y: gy, z: gz } };
}

export const sensorsCapability: Capability = {
  name: SENSORS_CAPABILITY,

  isConfigured: (cfg) => cfg.deviceSensors.enabled,

  register(registry, { cfg, now, deviceAlerts }): CapabilityReport {
    const readings = new SensorReadings({ now });
    const alerts = deviceAlerts ?? null;
    const tools: string[] = [];
    if (cfg.deviceSensors.toolEnabled) {
      // The same freshness rule the phone's "connected" uses: a frame older
      // than that is not "now", and the tool says so rather than offering it.
      const latest = (uid: string): DeviceSensorSnapshot | null => {
        const frame = readings.readLatest(uid);
        if (!frame || now() - frame.at > TELEMETRY_STALE_AFTER_MS) return null;
        const values: Partial<Record<SensorMetric, number>> = {};
        for (const metric of SENSOR_METRICS) {
          const value = frame[metric];
          if (value !== null) values[metric] = value;
        }
        return { receivedAt: frame.at, values };
      };
      registry.register(createDeviceReadings({ latest, now }));
      tools.push(DEVICE_READINGS_TOOL);
    }

    return {
      name: SENSORS_CAPABILITY,
      registered: true,
      tools,
      detail: {
        device_sensors: "kept in-process for 24h, not sent to the safety service",
        device_sensors_tool: cfg.deviceSensors.toolEnabled ? "on" : "off",
        device_sensors_judged: alerts ? "against the anomaly bands (docs/adr/0018)" : "no",
      },
      onTelemetry: (uid, reading) => {
        const values = plausibleValues(reading);
        readings.record(uid, values, motionOf(reading));
        // The same values the store kept: a reading dropped as no person's is
        // not judged either.
        alerts?.observeReadings(uid, values);
      },
      routes: [
        {
          method: "GET",
          path: "readings",
          handler: async (principal) => {
            const record = readings.read(principal.uid);
            if (!alerts) return { ok: true, body: record };
            // The newest frame's statuses only. A minute's average is not a
            // reading anybody took, and judging one would label something
            // nobody measured.
            const statuses = record.latest ? alerts.statuses(record.latest) : {};
            return { ok: true, body: { ...record, statuses } };
          },
        },
        {
          method: "GET",
          path: "status",
          handler: async (principal) => {
            const record = readings.read(principal.uid);
            const ageMs =
              record.last_seen_at === null ? null : Math.max(0, record.now - record.last_seen_at);
            const connected = ageMs !== null && ageMs <= TELEMETRY_STALE_AFTER_MS;
            return {
              ok: true,
              body: {
                status:
                  record.last_seen_at === null ? "never_seen" : connected ? "connected" : "stale",
                connected,
                last_seen_at: record.last_seen_at,
                age_ms: ageMs,
                stale_after_ms: TELEMETRY_STALE_AFTER_MS,
              },
            };
          },
        },
      ],
    };
  },
};
