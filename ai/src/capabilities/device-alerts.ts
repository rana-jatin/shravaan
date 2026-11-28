/**
 * Device alerts: a device's own readings and falls, onto the alert ladder.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THREE CAPABILITIES SHARE ONE PIECE OF STATE, and this is the one with the
 * ladder. The sensors capability hands every telemetry frame to
 * `CapabilityContext.deviceAlerts`, the fall capability hands it every fall,
 * and it opens a record when either needs asking about (../vitals/
 * device-alerts.ts). This capability climbs those records, with the same
 * ladder, copy and contacts as a safety-service alert (../vitals/
 * alert-ladder.ts), and serves the phone the ones still open.
 *
 * ⚠ IT REVERSES TWO RULES, and docs/adr/0018 is where that was decided: the
 * anomaly bands now judge readings in this process too (from `@sp-i/safety`,
 * handed in by composition), and the phone shows each device reading as
 * inside or outside its band. The device itself still never says a number,
 * never says high or low, and never says anything but the vitals copy's
 * question.
 *
 * OFF UNLESS DEVICE_ALERTS_ENABLED, which needs DEVICE_SENSORS_ENABLED
 * (shared/src/config/sections/device-alerts.ts). Falls need FALL_DETECTOR_URL
 * as well; without it, readings alert and falls do not, and the boot line
 * says which.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { pendingVitalsReview } from "../copy/vitals.ts";
import { transportGaps } from "../notify/transport.ts";
import { vitalsAlertLadder } from "../vitals/alert-ladder.ts";
import { DEVICE_ALERTS_CAPABILITY } from "../vitals/device-alerts.ts";
import { notRegistered, type Capability, type CapabilityReport } from "./types.ts";

export const deviceAlertsCapability: Capability = {
  name: DEVICE_ALERTS_CAPABILITY,

  isConfigured: (cfg) => cfg.deviceAlerts.enabled,

  register(_registry, { cfg, log, sessions, now, deviceAlerts }): CapabilityReport {
    if (!deviceAlerts) {
      // Composition did not hand in the bands. Refused out loud: a deployment
      // that set DEVICE_ALERTS_ENABLED believes falls are being asked about.
      log("error", "device alerts NOT registered — no judge was handed in", {
        effect: "readings are not labelled, and nobody is asked about a fall",
        fix: "registerCapabilities({ judge }) — see backend/src/composition/device-alerts.ts",
      });
      return notRegistered(DEVICE_ALERTS_CAPABILITY, { device_alerts: false });
    }

    const { handler, canEscalate, contactNames } = vitalsAlertLadder({
      cfg,
      sessions,
      purpose: "device_alert",
      // Nothing to close anywhere else: the record was ours alone, and the
      // cooldown is counted from when it opened, not from how it ended.
      settled: async () => {},
    });

    log("info", "device alerts ARMED", {
      watches: cfg.fallDetector.url
        ? "the device's readings against the anomaly bands, and falls from the fall model"
        : "the device's readings against the anomaly bands; NOT falls (no FALL_DETECTOR_URL)",
      opens_after: `a reading out of range for ${cfg.deviceAlerts.sustainSeconds}s; a fall at once`,
      cooldown: `${cfg.deviceAlerts.cooldownMinutes}m per kind per person`,
      ladder:
        `ask, again after ${cfg.vitals.nudgeAfterMinutes}m, tell somebody after a further ` +
        `${cfg.vitals.escalateAfterMinutes}m, stop at ${cfg.vitals.abandonAfterMinutes}m`,
      phone: "each reading labelled in or out of range; open alerts at /api/cap/device_alerts/open",
      never: "the device does not say a number, or whether one is high or low",
      alerts_to: canEscalate ? contactNames : [],
      unreviewed_languages: [...new Set(pendingVitalsReview().map((e) => e.language))],
      ...(canEscalate
        ? {}
        : {
            effect: "the device asks, and nobody is told when there is no answer",
            ...transportGaps(cfg),
            hint: "set EMERGENCY_CONTACTS and a mail transport to arm the alert",
          }),
    });

    return {
      name: DEVICE_ALERTS_CAPABILITY,
      registered: true,
      tools: [],
      detail: {
        device_alerts: canEscalate ? "labels+ask+tell" : "labels+ask, nobody told",
      },
      escalation: handler,
      routes: [
        {
          method: "GET",
          path: "open",
          // `now` so the phone can move every time onto its own clock, as it
          // does for the readings.
          handler: async (principal) => ({
            ok: true,
            body: { now: now(), alerts: await deviceAlerts.open(principal.uid) },
          }),
        },
      ],
    };
  },
};
