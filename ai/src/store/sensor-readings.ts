/**
 * What a device's sensors reported, per person, for the last day: so the
 * phone's Health tab can draw today and show the newest reading.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * IN THE PROCESS, AND ONLY THE LAST 24 HOURS. A restart forgets every reading,
 * and a second replica would hold different ones (the boot log already says
 * this server is one replica). That is enough for "what is my heart rate now,
 * and how has today looked", and not enough for a record of anybody. The
 * record is the safety service's job. These readings never reach it (see
 * ai/src/capabilities/sensors.ts).
 *
 * PER MINUTE, NOT PER MESSAGE. A device reports every two seconds, so a day
 * of raw messages is 43,200 entries a person. A minute's mean is all a phone
 * chart can draw anyway. The newest message is kept as sent, because "now"
 * should not be a minute's average.
 *
 * NOTHING IS JUDGED HERE. A value outside what any person has is dropped
 * before it arrives (the capability checks the safety service's ingest
 * limits). Everything else is stored as measured, with no band and no
 * verdict, for the same reason a vitals tool result carries none.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export type SensorMetric = "heart_rate_bpm" | "spo2_percent" | "pulse_rate_bpm" | "temperature_c";

export const SENSOR_METRICS: readonly SensorMetric[] = [
  "heart_rate_bpm",
  "spo2_percent",
  "pulse_rate_bpm",
  "temperature_c",
];

/**
 * The MPU-6050's newest sample, as sent. Latest only: a motion sample every two
 * seconds is a snapshot of how the device was moving at that instant, not a
 * series worth keeping a day of, and nothing here counts steps from it.
 */
export type MotionSample = {
  at: number;
  accel_g: { x: number; y: number; z: number };
  gyro_dps: { x: number; y: number; z: number };
};

/** `null` is "not measured", never zero. */
export type SensorValues = Record<SensorMetric, number | null>;

/** One minute: `t` is its start, in epoch ms, and each value its mean. */
export type SensorMinute = { t: number } & SensorValues;

/** What the readings route answers. Times are epoch ms, on this server's clock. */
export type SensorRecord = {
  /**
   * This server's clock when it answered. A phone's clock is not this one, and
   * "connected" is a matter of seconds, so the phone measures every age
   * against this rather than against its own time.
   */
  now: number;
  /** The last time the device reported anything, even nothing measured. `null`: never, since this process started. */
  last_seen_at: number | null;
  /** The newest message, as sent. */
  latest: ({ at: number } & SensorValues) | null;
  /** The newest MPU-6050 sample, or `null` if the device has none. */
  motion: MotionSample | null;
  /** Oldest first. Only minutes in which something was measured. */
  minutes: SensorMinute[];
};

/**
 * The newest frame, for the opted-in `device_readings` tool. Latest only: the
 * model is never handed the minutes. An empty `values` is a fresh frame that
 * measured nothing.
 */
export type DeviceSensorSnapshot = {
  receivedAt: number;
  values: Partial<Record<SensorMetric, number>>;
};

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

type Bucket = { t: number; sum: Record<SensorMetric, number>; n: Record<SensorMetric, number> };

type Person = {
  lastSeenAt: number;
  latest: { at: number } & SensorValues;
  motion: MotionSample | null;
  buckets: Bucket[];
};

export type SensorReadingsOptions = {
  now?: () => number;
  /** How long a minute is kept. A day, so "today" is whole until midnight. */
  keepMs?: number;
  /**
   * How many people are held at once. The least recently heard from goes
   * first. A day of minutes is about 150 KB a person, and under
   * DEV_TRUSTED_UID a device may claim any uid it likes.
   */
  maxPeople?: number;
};

function zeros(): Record<SensorMetric, number> {
  return { heart_rate_bpm: 0, spo2_percent: 0, pulse_rate_bpm: 0, temperature_c: 0 };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export class SensorReadings {
  readonly #now: () => number;
  readonly #keepMs: number;
  readonly #maxPeople: number;
  /** Insertion order is recency: a person is moved to the end on every report. */
  readonly #people = new Map<string, Person>();

  constructor(opts: SensorReadingsOptions = {}) {
    this.#now = opts.now ?? Date.now;
    this.#keepMs = opts.keepMs ?? DAY_MS;
    this.#maxPeople = opts.maxPeople ?? 200;
  }

  /** One report. Absent metrics were not measured. An empty report still counts as heard from. */
  record(
    uid: string,
    values: Partial<Record<SensorMetric, number>>,
    motion: MotionSample | null = null,
  ): void {
    const now = this.#now();
    const person = this.#people.get(uid) ?? {
      lastSeenAt: now,
      latest: { at: now, ...nothing() },
      motion: null,
      buckets: [],
    };
    this.#people.delete(uid);
    this.#people.set(uid, person);
    while (this.#people.size > this.#maxPeople) {
      const oldest = this.#people.keys().next().value;
      if (oldest === undefined) break;
      this.#people.delete(oldest);
    }

    person.lastSeenAt = now;
    person.latest = { at: now, ...nothing() };
    if (motion) person.motion = { ...motion, at: now };
    const measured = SENSOR_METRICS.filter((m) => values[m] !== undefined);
    for (const metric of measured) person.latest[metric] = values[metric] ?? null;

    this.#prune(person, now);
    if (measured.length === 0) return;
    const t = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    let bucket = person.buckets[person.buckets.length - 1];
    if (bucket?.t !== t) {
      bucket = { t, sum: zeros(), n: zeros() };
      person.buckets.push(bucket);
    }
    for (const metric of measured) {
      bucket.sum[metric] += values[metric] ?? 0;
      bucket.n[metric] += 1;
    }
  }

  read(uid: string): SensorRecord {
    const now = this.#now();
    const person = this.#people.get(uid);
    if (!person) return { now, last_seen_at: null, latest: null, motion: null, minutes: [] };
    this.#prune(person, now);
    return {
      now,
      last_seen_at: person.lastSeenAt,
      latest: { ...person.latest },
      motion: person.motion ? { ...person.motion } : null,
      minutes: person.buckets.map((b) => {
        const minute: SensorMinute = { t: b.t, ...nothing() };
        for (const metric of SENSOR_METRICS) {
          minute[metric] = b.n[metric] > 0 ? round1(b.sum[metric] / b.n[metric]) : null;
        }
        return minute;
      }),
    };
  }

  readLatest(uid: string): ({ at: number } & SensorValues) | null {
    const person = this.#people.get(uid);
    return person ? { ...person.latest } : null;
  }

  #prune(person: Person, now: number): void {
    const from = now - this.#keepMs;
    let drop = 0;
    while (drop < person.buckets.length && (person.buckets[drop]?.t ?? 0) < from) drop += 1;
    if (drop > 0) person.buckets.splice(0, drop);
  }
}

function nothing(): SensorValues {
  return { heart_rate_bpm: null, spo2_percent: null, pulse_rate_bpm: null, temperature_c: null };
}
