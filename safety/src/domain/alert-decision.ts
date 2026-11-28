/**
 * Whether a batch of readings raises an alert, and what the alert says.
 *
 * The pure half of `raise_alerts_for` and `_recently_alerted` in
 * elderguard-backend/app/services/telemetry_service.py. The half that reads the
 * latest alert and writes the new one is the ingest service (stage 3 of
 * docs/adr/0017); everything it decides is decided here.
 *
 * ⚠ NOTHING DECIDED HERE IS EMAILED. An out-of-range reading or a reported fall
 * is not a confirmed emergency, and telling a family one occurred before
 * anybody has asked the person how they are is precisely the false alarm the
 * wide bands exist to avoid. The alert is a row; the companion's ladder asks,
 * and escalates only if nobody answers. Only an SOS emails at once.
 */

import { alertTypeFor, evaluateAnomaly, type Finding } from "./bands.ts";
import type { TelemetryPoint } from "./telemetry.ts";

export type BatchAlert = {
  type: "fall" | "anomaly";
  /** The bands the deciding reading fell outside. Empty for a fall with ordinary readings. */
  findings: readonly Finding[];
  /** When the deciding reading was taken: the moment the event started. */
  observedAt: Date;
};

/**
 * At most one alert for the whole batch, or null.
 *
 * ONE PER BATCH, NOT ONE PER READING. A band streaming every five seconds
 * sends the same out-of-range pulse a dozen times a minute, and a device
 * replaying a backlog after a dropout can deliver a hundred of them at once.
 * Each of those is the same event, and a hundred rows would make the alert
 * table useless exactly when somebody needs to read it.
 *
 * A FALL WINS OVER A READING when the batch has both: it is the more urgent
 * thing to be asked about, and otherwise the two would race on whichever point
 * happened to come first in the list. Among equals the first one wins, which
 * is the earliest reading in the batch that showed it.
 */
export function decideBatchAlert(points: readonly TelemetryPoint[]): BatchAlert | null {
  let decided: BatchAlert | null = null;
  for (const point of points) {
    const type = alertTypeFor(point);
    if (type === null) continue;
    const promotes = decided === null || (type === "fall" && decided.type !== "fall");
    if (promotes) {
      decided = { type, findings: evaluateAnomaly(point), observedAt: point.recorded_at };
    }
  }
  return decided;
}

/**
 * Has this device raised this kind of alert too recently to raise another?
 *
 * `latestUnresolvedAt` is when the newest alert of the same device and kind
 * that is not `resolved` was created, or null when there is none. A RESOLVED
 * ALERT IS A CLOSED EPISODE: the next reading of the same kind is news again,
 * however recently the last one was filed, so the store leaves resolved rows
 * out of the lookup.
 *
 * A TIME WINDOW RATHER THAN "IS ONE STILL OPEN", and the difference matters.
 * An open-status check reads better and fails worse: nothing resolves an alert
 * unless somebody acts on it, so one unattended anomaly would suppress every
 * anomaly after it, forever, silently. A window always reopens.
 *
 * The cooldown is per KIND. A fall and a pulse are different things to be
 * asked about, and one must not hide the other.
 */
export function withinCooldown(
  latestUnresolvedAt: Date | null,
  now: Date,
  cooldownMinutes: number,
): boolean {
  if (latestUnresolvedAt === null) return false;
  return now.getTime() - latestUnresolvedAt.getTime() < cooldownMinutes * 60_000;
}

/**
 * Said in the row itself, because `details` is what a dashboard renders and
 * what an email quotes. Nobody reading it should have to know how the bands
 * work to know what it does not claim.
 */
export const ALERT_NOTE = "a reading fell outside its expected range; this is not a diagnosis";

/** The alert's `details`, exactly the keys the Python service wrote. */
export function alertDetails(alert: BatchAlert): {
  observed_at: string;
  readings: Finding[];
  note: string;
} {
  return {
    observed_at: alert.observedAt.toISOString(),
    readings: alert.findings.map((f) => ({ ...f })),
    note: ALERT_NOTE,
  };
}
