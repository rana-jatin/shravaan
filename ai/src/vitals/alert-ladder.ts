/**
 * The ladder for a reading outside its band, or a fall: ask the person, ask
 * again, then tell somebody.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ONE LADDER, TWO SOURCES. It was written inside the vitals capability, for
 * alerts the safety service raised. Device alerts (docs/adr/0018) raise the
 * same two kinds of event from a device's own sensors, and they climb this
 * same ladder, in the same reviewed copy, to the same contacts. Two copies of
 * "how a fall is asked about" would drift, and the person would hear one
 * sentence for a fall the band saw and another for a fall the ESP32 saw.
 *
 * WHAT DIFFERS BETWEEN THE TWO is only what `settled` does: the safety
 * service's alert is closed where it was raised, and a device alert tells its
 * own cooldown how the episode ended.
 *
 * The record's payload is the contract: `alert_type` ("fall" | "anomaly"),
 * `readings` (the findings, for the family message only) and `observed_at`.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Config } from "@sp-i/shared/config/env.ts";
import { answeredSinceAsked } from "../capabilities/asked-at.ts";
import { copyKeysFor, VITALS_COPY, vitalsNotice, type ObservedReading } from "../copy/vitals.ts";
import type { EscalationHandler } from "../escalation/runner.ts";
import type { Escalation } from "../escalation/types.ts";
import { t } from "../i18n/resolve.ts";
import { Notifier } from "../notify/notifier.ts";
import { buildTransport } from "../notify/transport.ts";
import type { Recipient } from "../notify/types.ts";
import type { SessionRegistry } from "../orchestrator/session-registry.ts";
import { parseContacts } from "../tools/emergency.ts";

export type AlertLadder = {
  handler: EscalationHandler;
  /** A mail transport and at least one contact: somebody can be told. */
  canEscalate: boolean;
  /** Who would be told, by name, for the boot log. */
  contactNames: string[];
};

export function vitalsAlertLadder(opts: {
  cfg: Config;
  sessions: SessionRegistry;
  /** The prefix of the ops event's `purpose`: `vitals` gives `vitals_fall_reminded`. */
  purpose: string;
  /** Once the ladder ends, acknowledged or abandoned. */
  settled: (record: Escalation) => Promise<void>;
}): AlertLadder {
  const { cfg, sessions } = opts;
  const { contacts } = parseContacts(cfg.emergency.contacts);
  const transport = buildTransport(cfg);
  const notifier = transport ? new Notifier({ channels: transport.channels }) : null;
  const canEscalate = notifier !== null && contacts.length > 0;
  const recipients: Recipient[] = contacts.map((c) => ({ name: c.name, email: c.email }));

  const handler: EscalationHandler = {
    ladder: {
      nudgeAfterMinutes: cfg.vitals.nudgeAfterMinutes,
      escalateAfterMinutes: cfg.vitals.escalateAfterMinutes,
      abandonAfterMinutes: cfg.vitals.abandonAfterMinutes,
    },

    speak: async (record, stage) => {
      const session = sessions.reach(record.uid);
      if (!session) return { spoken: false, reason: "no_session" };

      const keys = copyKeysFor(alertKind(record));
      const result = await session.speakProactively({
        reason: `${opts.purpose}_${alertKind(record)}_${stage}`,
        // ⚠ NO NUMBER IS EVER PASSED IN. The record holds the metric and the
        // value; the sentence holds neither. Telling somebody on their own
        // that their pulse was 195 is a device frightening a person about a
        // reading it cannot interpret, from a band that may have slipped.
        text: (language) => t(VITALS_COPY, stage === "reminded" ? keys.ask : keys.nudge, language),
      });
      if (!result.spoken) return { spoken: false, reason: result.reason };

      return {
        spoken: true,
        payload: { askedAt: { sid: session.sid, turn: session.state.turn_no } },
      };
    },

    /**
     * The same one bit as the daily check-in: has this conversation moved on
     * since we asked.
     *
     * Right for the same reason and more strongly. "Theek hoon", "kaun hai"
     * and a complaint about the strap are all somebody answering a question
     * about whether they are all right, and no tool call could represent
     * that — least of all one the model has to remember while a person is
     * possibly on the floor.
     */
    answered: (record) => answeredSinceAsked(sessions, record),

    notify: async (record) => {
      if (!notifier || !canEscalate) return { delivered: false, reason: "no_contacts" };

      const notice = vitalsNotice({
        kind: alertKind(record),
        observedAt: observedAt(record),
        timezone: cfg.defaultTimezone,
        readings: readingsOf(record),
        attempts: record.attempts,
        everSpoken: record.stage !== "pending",
      });

      const outcome = await notifier.send({
        // NOT `emergency`, even for a fall. Consumer fall detection is wrong
        // often enough that waking a phone at three in the morning on the
        // strength of one would teach the recipient to mute it — which is the
        // channel being spent on the wrong night.
        urgency: "reminder",
        subject: notice.subject,
        body: notice.body,
        short: notice.short,
        to: recipients,
      });

      return outcome.delivered
        ? { delivered: true }
        : { delivered: false, reason: Notifier.firstError(outcome) ?? "nobody reachable" };
    },

    settled: opts.settled,
  };

  return { handler, canEscalate, contactNames: contacts.map((c) => c.name) };
}

/** Which pair of sentences this record uses. Anything unrecognised reads as a reading. */
export function alertKind(record: Escalation): "fall" | "anomaly" {
  return record.payload["alert_type"] === "fall" ? "fall" : "anomaly";
}

export function observedAt(record: Escalation): Date {
  const at = record.payload["observed_at"];
  const parsed = typeof at === "string" ? new Date(at) : new Date(record.dueAt);
  return Number.isNaN(parsed.getTime()) ? new Date(record.dueAt) : parsed;
}

/**
 * The out-of-range values, as whoever judged them described them.
 *
 * Defensive because a remote alert crossed a network and a language boundary:
 * the family message is the last thing that should throw, and a malformed
 * entry costs a line of detail rather than the whole notice.
 */
export function readingsOf(record: Escalation): ObservedReading[] {
  const raw = record.payload["readings"];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (r): r is ObservedReading =>
      typeof r === "object" &&
      r !== null &&
      typeof (r as ObservedReading).metric === "string" &&
      typeof (r as ObservedReading).value === "number",
  );
}
