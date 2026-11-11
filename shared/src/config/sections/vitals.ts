/**
 * The safety service: vitals, identity and preferences, and the health
 * snapshot. Its cross-checks run first, in loadConfig, before any section.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { num, opt } from "../read.ts";

export function vitalsSection({
  snapshotEnabled,
  snapshotMaxAgeHours,
  snapshotRefreshSeconds,
}: {
  snapshotEnabled: boolean;
  snapshotMaxAgeHours: number;
  snapshotRefreshSeconds: number;
}) {
  return {
    /**
     * Vitals — the seam to the safety service, not a store of our own.
     *
     * `elderguard-backend/` already owns telemetry: it ingests from the band
     * over MQTT, from a caregiver's CSV and from the device's own stream, and
     * it checks every reading against its anomaly bands. A second vitals store
     * here would mean two records of one person's health that disagree, and a
     * family reading whichever one their dashboard pointed at. So this is a
     * base URL and a key, and nothing about a reading is kept in this process.
     *
     * ⚠ WHAT THE COMPANION DOES WITH A READING IS: WRITE IT DOWN. It never
     * says whether one is high, low, normal or worrying — not in a tool result,
     * not in a log line, not in the family message. The single place a vital
     * sign is judged is the safety service's bands, and the only thing that
     * follows from one is the escalation ladder asking how the person is, in
     * copy a human reviewed. Anything else is a device improvising medical
     * advice to an eighty-year-old.
     *
     * UNSET MEANS THE TOOLS ARE NOT REGISTERED, the usual rule: a companion
     * that offers to remember your blood sugar and then cannot is worse than
     * one that never offered.
     */
    vitals: {
      /**
       * The safety service's API root — `http://localhost:8000/api/v1`.
       *
       * IN-COUNTRY BY CONSTRUCTION, unlike the weather hop: this is our own
       * service, wherever the deployment put it. It carries more than any other
       * outbound call in this product does — somebody's blood pressure rather
       * than a city name — so where it points is worth checking against
       * docs/05-open-questions.md Q14 before pointing it anywhere shared.
       */
      apiBase: process.env["VITALS_API_BASE"]?.trim() || null,
      /** Must equal COMPANION_API_KEY on the safety service. */
      apiKey: process.env["VITALS_API_KEY"]?.trim() || null,
      /**
       * One round trip on what should be a local network. Short, because a
       * tool call happens inside a turn with a person waiting in real time,
       * and the right answer to a service that is not responding is to say so.
       */
      timeoutMs: num("VITALS_TIMEOUT_MS", 4000),
      /**
       * How often to ask the safety service what it has raised.
       *
       * Thirty seconds because that is the sweep's interval too, so an alert
       * is picked up and acted on within roughly one minute of the reading. It
       * is a poll rather than a callback on purpose — see the header of
       * ai/src/vitals/alert-watcher.ts — and shortening it buys latency this
       * path does not need: an out-of-range reading is not an emergency, and
       * an SOS does not come through here at all.
       */
      pollSeconds: num("VITALS_POLL_SECONDS", 30),
      /**
       * Also hold the service's alert stream open, so a raised alert is
       * polled for at once rather than on the next tick.
       *
       * ON BY DEFAULT because it changes when, never what: a ring carries an
       * alert id and the watcher answers it with the same poll it makes on
       * its timer, which keeps running. The connection is outbound, like the
       * poll, with the same key. `false` is for a safety service from before
       * the stream existed, which answers it 404 (and the poll works anyway).
       * See ai/src/providers/alert-stream.ts.
       */
      alertStream: opt("VITALS_ALERT_STREAM", "true") !== "false",
      /**
       * The ladder for an alert, and it is the FASTEST one in the product.
       *
       * A tablet has a window measured in hours and a check-in has a morning.
       * A reading that fell outside its band, or a device reporting a fall, is
       * a question that stops being worth asking within minutes — either the
       * person answers and it is over, or nobody is answering and the useful
       * thing is a phone call from somebody who can go round.
       *
       * ⚠ ESCALATES TO `EMERGENCY_CONTACTS`, with the same caveat medication
       * and check-ins carry: it is the conservative reading and the two
       * questions are not identical. Here it is closer to the same question
       * than anywhere else in the product.
       */
      nudgeAfterMinutes: num("VITALS_NUDGE_MINUTES", 2),
      escalateAfterMinutes: num("VITALS_ESCALATE_MINUTES", 3),
      abandonAfterMinutes: num("VITALS_ABANDON_MINUTES", 30),
      /**
       * The newest reading of each kind, and the newest fall, rendered into the
       * system prompt on every turn as reference.
       *
       * ⚠ OFF BY DEFAULT, AND IT REVERSES A RULE. Without it the model sees a
       * reading only when the person asks and the `recent_vitals` tool runs.
       * With it the model always knows — and is told not to raise it, not to
       * judge it, and not to mention a fall first. That instruction is a
       * prompt, not a guarantee. docs/adr/0014-health-snapshot-in-prompt.md
       * records the decision and what it still forbids.
       *
       * Residency is unchanged — the readings go to the same in-country model
       * the tool result already reached — but the frequency is not: every turn
       * rather than when asked.
       */
      snapshot: {
        enabled: snapshotEnabled,
        /**
         * At most one fetch per session this often, started by a turn and
         * never waited on by one. Thirty seconds matches the alert poll: a
         * reading newer than that is at most one turn late to the model.
         */
        refreshSeconds: snapshotRefreshSeconds,
        /**
         * Older than this is absent. A month-old oxygen level beside today's
         * pulse, with nothing to set it apart, reads as current. Capped at 72
         * by the service.
         */
        maxAgeHours: snapshotMaxAgeHours,
      },
    },
  };
}
