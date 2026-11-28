/**
 * Alerts from a device's own sensors: a reading outside the anomaly bands, or a
 * fall the fall model reported, opens the vitals alert ladder. The same
 * judgement labels each reading on the phone. See docs/adr/0018.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order.
 */

import { num, opt } from "../read.ts";

export function deviceAlertsSection() {
  const enabled = opt("DEVICE_ALERTS_ENABLED", "false") === "true";
  // Refused rather than ignored, like DEVICE_SENSORS_TOOL: the readings it
  // judges are the ones that store keeps, and without it this would boot a
  // deployment that believes its readings are watched and watches none.
  if (enabled && opt("DEVICE_SENSORS_ENABLED", "false") !== "true") {
    throw new Error(
      "DEVICE_ALERTS_ENABLED=true requires DEVICE_SENSORS_ENABLED=true — the alerts judge " +
        "the readings that store keeps (docs/adr/0018).",
    );
  }

  const sustainSeconds = num("DEVICE_ALERT_SUSTAIN_SECONDS", 10);
  if (!Number.isFinite(sustainSeconds) || sustainSeconds < 0 || sustainSeconds > 600) {
    throw new Error(`DEVICE_ALERT_SUSTAIN_SECONDS must be from 0 to 600. Got ${sustainSeconds}.`);
  }
  const cooldownMinutes = num("DEVICE_ALERT_COOLDOWN_MINUTES", 15);
  if (!Number.isFinite(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > 1440) {
    throw new Error(
      `DEVICE_ALERT_COOLDOWN_MINUTES must be from 1 to 1440. Got ${cooldownMinutes}.`,
    );
  }

  return {
    /**
     * Judge a device's readings against the anomaly bands, label them on the
     * phone, and alert on what stays out and on falls.
     *
     * ⚠ OFF BY DEFAULT, AND IT REVERSES TWO RULES (docs/adr/0018): that the
     * bands live in the Python service alone, and that nothing tells anybody a
     * reading looked wrong. On, the phone shows each device reading as inside
     * or outside its band, and the device asks the person about one that stays
     * outside, then tells EMERGENCY_CONTACTS when nobody answers: the ladder
     * the vitals capability already climbs, at its timings
     * (VITALS_NUDGE_MINUTES and the two after it), in its reviewed copy.
     */
    deviceAlerts: {
      enabled,
      /**
       * How long a reading must stay outside its band before an alert opens.
       *
       * Ten seconds is five of the ESP32's two-second frames. Its heart rate
       * comes from a fingertip sensor that read 57 and then 187 two seconds
       * apart on a moving finger (seen on hardware, see esp32/), and one frame
       * like that is a finger shifting, not an event. Judgement, not
       * calibration. The phone's label is not held back: it shows each frame.
       * A fall is not held back either.
       */
      sustainSeconds,
      /**
       * After an alert of one kind, how long before the same kind may open
       * another for the same person. The safety service's ANOMALY_COOLDOWN
       * rule, at its default: one episode, not one alert per frame. A ladder
       * that ended with nobody answering clears it, as a resolved alert did
       * there, so the next reading is news again.
       */
      cooldownMinutes,
    },
  };
}
