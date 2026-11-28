/**
 * Alerts from a device's own sensors: a reading that stays outside its band,
 * or a fall the fall model reported. See docs/adr/0018.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS DOES. The ESP32's readings and falls never reach the safety
 * service (CLAUDE.md), so the alert ladder never heard of them: a fall was a
 * log line saying `told: nobody`. Under DEVICE_ALERTS_ENABLED this opens the
 * same ladder the safety service's alerts open (./alert-ladder.ts), so the
 * device asks the person, asks again, and then tells EMERGENCY_CONTACTS.
 *
 * THE JUDGEMENT IS HANDED IN, NOT IMPORTED. The anomaly bands live in
 * `@sp-i/safety`, which this package may not import (docs/adr/0017: the
 * language model's package does not hold the bands). backend/composition
 * passes `judgeDeviceReadings` in as a `ReadingJudge`, and nothing in `ai/`
 * knows a single threshold.
 *
 * IT NEVER SPEAKS AND NEVER NOTIFIES, like the alert watcher. It opens a record
 * and stops. Every utterance nobody asked for goes through the sweep, so one
 * code path decides whether a question landed and one decides when a family
 * is called.
 *
 * ONE EPISODE, ONE LADDER. A reading must stay out for `sustainMs` before
 * anything opens: one frame of a fingertip sensor on a moving finger is not
 * an event. While a ladder of a kind is open for a person, nothing opens a
 * second one of that kind: two ladders asking about one pulse would be two
 * questions and two family emails about one event. After one opens, the same
 * kind waits `cooldownMs`, the safety service's cooldown rule.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Log } from "@sp-i/shared/domain/log.ts";
import { openEscalation } from "../escalation/ladder.ts";
import type { EscalationStage, EscalationStore } from "../escalation/types.ts";
import { alertKind, observedAt, readingsOf } from "./alert-ladder.ts";

export const DEVICE_ALERTS_CAPABILITY = "device_alerts";

/** Inside or outside the reading's band. NOT "safe": the bands are wide on purpose. */
export type VitalStatus = "in_range" | "out_of_range";

export type JudgedFinding = {
  metric: string;
  value: number;
  direction: "low" | "high";
  threshold: number;
};

/**
 * The anomaly bands, applied to one frame. Implemented by `judgeDeviceReadings`
 * in safety/src/domain/device-readings.ts and handed in by composition.
 */
export type ReadingJudge = (values: Readonly<Partial<Record<string, number | null>>>) => {
  statuses: Partial<Record<string, VitalStatus>>;
  findings: JudgedFinding[];
};

/** One open alert, as the phone's banner shows it. Names, never values. */
export type DeviceAlertView = {
  id: string;
  kind: "fall" | "anomaly";
  /** When the fall happened, or when the reading first went out. */
  observed_at: string;
  stage: EscalationStage;
  /** The family message was delivered: the ladder's last rung. */
  family_told: boolean;
  /** Which readings were out, by name. Empty for a fall. */
  metrics: string[];
};

type Kind = "fall" | "anomaly";

type Person = {
  /** When the current run of out-of-range frames began, or null. */
  outSince: number | null;
  /** Until when each kind may not open another ladder. */
  quietUntil: Partial<Record<Kind, number>>;
  /** Opening is a read then a write, so one person's opens run one at a time. */
  chain: Promise<void>;
};

export type DeviceAlertsOptions = {
  judge: ReadingJudge;
  escalations: EscalationStore;
  now: () => number;
  log: Log;
  sustainMs: number;
  cooldownMs: number;
};

export class DeviceAlerts {
  readonly #judge: ReadingJudge;
  readonly #escalations: EscalationStore;
  readonly #now: () => number;
  readonly #log: Log;
  readonly #sustainMs: number;
  readonly #cooldownMs: number;
  readonly #people = new Map<string, Person>();

  constructor(opts: DeviceAlertsOptions) {
    this.#judge = opts.judge;
    this.#escalations = opts.escalations;
    this.#now = opts.now;
    this.#log = opts.log;
    this.#sustainMs = opts.sustainMs;
    this.#cooldownMs = opts.cooldownMs;
  }

  /** Each measured metric, inside or outside its band. What the phone labels. */
  statuses(
    values: Readonly<Partial<Record<string, number | null>>>,
  ): Partial<Record<string, VitalStatus>> {
    return this.#judge(values).statuses;
  }

  /**
   * One telemetry frame, as the sensor store kept it. Returns once it has
   * decided; an alert it opens is written in the background, in order.
   */
  observeReadings(uid: string, values: Readonly<Partial<Record<string, number | null>>>): void {
    const { findings } = this.#judge(values);
    const person = this.#person(uid);
    const t = this.#now();
    // A frame with nothing outside a band ends the run, and so does a frame
    // that measured nothing (a finger lifted): "out for ten seconds" means
    // ten seconds of readings that said so.
    if (findings.length === 0) {
      person.outSince = null;
      return;
    }
    person.outSince ??= t;
    if (t - person.outSince < this.#sustainMs) return;
    const since = person.outSince;
    this.#enqueue(uid, person, () =>
      this.#open(uid, person, "anomaly", {
        decidedAt: t,
        // One record per opening. A run still out after the cooldown opens a
        // second ladder, and it must not share the first one's id.
        scheduleId: `anomaly:${uid}:${t}`,
        observedAt: since,
        readings: findings,
      }),
    );
  }

  /** The fall model reported a fall at `at`. `id` is the fall's own, so one fall is one record. */
  observeFall(uid: string, at: number, id: string): void {
    const person = this.#person(uid);
    const t = this.#now();
    this.#enqueue(uid, person, () =>
      this.#open(uid, person, "fall", {
        decidedAt: t,
        scheduleId: `fall:${id}`,
        observedAt: at,
        readings: [],
      }),
    );
  }

  /** This person's open device alerts, oldest first. For the phone's banner. */
  async open(uid: string): Promise<DeviceAlertView[]> {
    const records = await this.#escalations.openFor(uid);
    return records
      .filter((r) => r.capability === DEVICE_ALERTS_CAPABILITY)
      .map((r) => ({
        id: r.id,
        kind: alertKind(r),
        observed_at: observedAt(r).toISOString(),
        stage: r.stage,
        family_told: r.stage === "escalated",
        metrics: readingsOf(r).map((f) => f.metric),
      }));
  }

  /** Resolves once every open this person has queued is written. For tests and shutdown. */
  async settle(uid: string): Promise<void> {
    await this.#people.get(uid)?.chain;
  }

  #person(uid: string): Person {
    let person = this.#people.get(uid);
    if (!person) {
      person = { outSince: null, quietUntil: {}, chain: Promise.resolve() };
      this.#people.set(uid, person);
    }
    return person;
  }

  #enqueue(uid: string, person: Person, work: () => Promise<void>): void {
    person.chain = person.chain.then(work).catch((err: unknown) => {
      // The record could not be written. Said loudly, because this is a fall
      // or a reading nobody will now be asked about.
      this.#log("error", "device alert NOT opened: the escalation store failed", {
        uid,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async #open(
    uid: string,
    person: Person,
    kind: Kind,
    event: {
      /**
       * When the frame or the fall arrived, read then rather than here: the
       * write runs behind the queue, and the moment the decision was made is
       * the one the ladder and the cooldown count from.
       */
      decidedAt: number;
      scheduleId: string;
      observedAt: number;
      readings: JudgedFinding[];
    },
  ): Promise<void> {
    const t = event.decidedAt;
    if ((person.quietUntil[kind] ?? 0) > t) return;
    const open = await this.#escalations.openFor(uid);
    if (open.some((r) => r.capability === DEVICE_ALERTS_CAPABILITY && alertKind(r) === kind)) {
      return;
    }
    const record = openEscalation(
      {
        uid,
        capability: DEVICE_ALERTS_CAPABILITY,
        scheduleId: event.scheduleId,
        // DUE NOW, NOT WHEN IT WAS OBSERVED. The ladder gives up a fixed time
        // after `dueAt`, and a pulse still out of range when the cooldown ends
        // went out fifteen minutes earlier: dated from then, its second ladder
        // would be half spent before it asked anything. When it went out is
        // kept in `observed_at`, for the family message.
        dueAt: new Date(t),
        payload: {
          alert_type: kind,
          // For the family message only. The device never says a number.
          readings: event.readings,
          observed_at: new Date(event.observedAt).toISOString(),
        },
      },
      new Date(t),
    );
    await this.#escalations.put(record);
    person.quietUntil[kind] = t + this.#cooldownMs;
    this.#log(
      "warn",
      kind === "fall" ? "device alert: a fall" : "device alert: a reading out of range",
      {
        uid,
        // The metric and never the value, as the vitals capability logs.
        metrics: event.readings.map((f) => f.metric),
        next: "the device asks; EMERGENCY_CONTACTS are told if nobody answers",
      },
    );
  }
}
