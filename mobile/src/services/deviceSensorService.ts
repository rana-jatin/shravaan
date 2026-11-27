/**
 * The Health tab fed by the companion device's own sensors, through the voice
 * server (`VITE_SENSORS=device`).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE PATH. The device (the ESP32 in esp32/) sends `telemetry` on its voice
 * socket every two seconds. The server's `sensors` capability keeps the last
 * day of it per person (ai/src/capabilities/sensors.ts), and this polls
 * `GET /api/cap/sensors/readings` every two seconds as the same person. That
 * route admits a caller the way the device socket does, so the phone's
 * `VITE_UID` must be the uid the device says hello with, and the server must
 * run DEV_TRUSTED_UID: a phone has no device token (docs/09 5.2).
 *
 * WHAT IT SHOWS. Heart rate, SpO₂, a second pulse and skin temperature, as the
 * device measured them. Nothing else: no steps (this device has no step
 * counter yet), no sleep, no battery, and no anomaly card. "Different from
 * your recent readings" needs a week of them, and the server keeps one day.
 * Trends need a week as well, and there are none.
 *
 * TIMES ARE THE SERVER'S, MOVED ONTO THIS PHONE'S CLOCK. "Connected" means
 * heard from in the last ten seconds, and a phone's clock and a laptop's
 * routinely disagree by more than that. The route answers with its own `now`,
 * and every time in it is shifted by the difference.
 *
 * Every boundary is injected (the fetch, the clock, the timer), so
 * test/device-sensor-service.test.ts drives it with no server.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type {
  ActivityView,
  FallDetectorState,
  FallReport,
  MotionReading,
  ConnectionState,
  MetricId,
  Range,
  SamplePoint,
  SensorService,
  SensorSnapshot,
  SensorState,
  Series,
  SleepNight,
  Trend,
} from "../types/sensors.ts";
import { gapsIn, startOfDay, startOfToday, xTicksFor } from "./chart.ts";
import { localDateKey } from "./steps.ts";

/** The route, relative to the server's HTTP base. */
export const READINGS_PATH = "/api/cap/sensors/readings";
/**
 * The fall detector's route (ai/src/capabilities/fall.ts). It exists only on a
 * server with FALL_DETECTOR_URL; elsewhere it answers 404, and the card is not
 * drawn.
 */
export const FALL_PATH = "/api/cap/fall/status";

/** How often the phone asks. The device reports every two seconds. */
const POLL_MS = 2000;
/** Not heard from for this long: the device is off, out of range, or asleep. */
const CONNECTED_WITHIN_MS = 10_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const UNITS: Record<MetricId, string> = {
  heartRate: "bpm",
  spo2: "%",
  pulseRate: "bpm",
  temperature: "°C",
};

/** The route's field for each metric on this screen. */
const WIRE: Record<MetricId, string> = {
  heartRate: "heart_rate_bpm",
  spo2: "spo2_percent",
  pulseRate: "pulse_rate_bpm",
  temperature: "temperature_c",
};

const METRICS = Object.keys(WIRE) as MetricId[];

type Values = Record<MetricId, number | null>;

/** The route's answer, on this phone's clock. */
export type DeviceReadings = {
  lastSeenAt: number | null;
  latest: ({ at: number } & Values) | null;
  motion: MotionReading | null;
  /** Oldest first. */
  minutes: ({ t: number } & Values)[];
};

export type DeviceSensorDeps = {
  /** One GET of the readings route: the parsed JSON body. Throws on any failure. */
  fetchReadings: () => Promise<unknown>;
  /**
   * One GET of the fall route: the parsed JSON body, or `null` when the server
   * runs no fall detector (a 404). Throws on any other failure. Absent, and the
   * feed has no fall card at all.
   */
  fetchFall?: () => Promise<unknown>;
  now?: () => number;
  /** Every so often, run this. Returns the stop. */
  every?: (ms: number, fn: () => void) => () => void;
  /** Told once per distinct failure, so a misconfigured server is visible in the console. */
  warn?: (message: string) => void;
};

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function valuesOf(raw: Obj): Values {
  const out = {} as Values;
  for (const metric of METRICS) out[metric] = num(raw[WIRE[metric]]);
  return out;
}

function triple(raw: unknown): { x: number; y: number; z: number } | null {
  if (!isObj(raw)) return null;
  const x = num(raw["x"]);
  const y = num(raw["y"]);
  const z = num(raw["z"]);
  return x === null || y === null || z === null ? null : { x, y, z };
}

/**
 * The route's body, checked, with every time moved onto `phoneNow`'s clock.
 * `null` for anything that is not the route's answer: a server and a phone
 * that disagree about its shape show no readings rather than wrong ones.
 */
export function parseReadings(body: unknown, phoneNow: number): DeviceReadings | null {
  if (!isObj(body)) return null;
  const serverNow = num(body["now"]);
  if (serverNow === null || !Array.isArray(body["minutes"])) return null;
  const shift = phoneNow - serverNow;

  const lastSeen = num(body["last_seen_at"]);
  const rawLatest = body["latest"];
  const latestAt = isObj(rawLatest) ? num(rawLatest["at"]) : null;
  const latest =
    isObj(rawLatest) && latestAt !== null ? { at: latestAt + shift, ...valuesOf(rawLatest) } : null;

  const minutes: DeviceReadings["minutes"] = [];
  for (const raw of body["minutes"] as unknown[]) {
    if (!isObj(raw)) continue;
    const t = num(raw["t"]);
    if (t !== null) minutes.push({ t: t + shift, ...valuesOf(raw) });
  }

  const rawMotion = body["motion"];
  const accel = isObj(rawMotion) ? triple(rawMotion["accel_g"]) : null;
  const gyro = isObj(rawMotion) ? triple(rawMotion["gyro_dps"]) : null;
  const motionAt = isObj(rawMotion) ? num(rawMotion["at"]) : null;
  const motion: MotionReading | null =
    accel && gyro && motionAt !== null ? { accel, gyro, at: motionAt + shift } : null;

  return { lastSeenAt: lastSeen === null ? null : lastSeen + shift, latest, motion, minutes };
}

const FALL_STATES: readonly FallDetectorState[] = [
  "watching",
  "starting",
  "not_answering",
  "refused",
  "no_motion",
];

/**
 * The fall route's body, checked, on `phoneNow`'s clock. `null` for anything
 * else, which draws no card: a fall list the phone cannot read is not one it
 * should show as empty.
 */
export function parseFall(body: unknown, phoneNow: number): FallReport | null {
  if (!isObj(body)) return null;
  const serverNow = num(body["now"]);
  const state = body["state"];
  if (serverNow === null || !Array.isArray(body["falls"])) return null;
  if (typeof state !== "string" || !FALL_STATES.includes(state as FallDetectorState)) return null;
  const shift = phoneNow - serverNow;
  const scored = num(body["last_scored_at"]);
  const falls: { at: number }[] = [];
  for (const raw of body["falls"] as unknown[]) {
    const at = isObj(raw) ? num(raw["at"]) : null;
    if (at !== null) falls.push({ at: at + shift });
  }
  falls.sort((a, b) => b.at - a.at);
  return {
    state: state as FallDetectorState,
    model: typeof body["model"] === "string" ? body["model"] : null,
    lastScoredAt: scored === null ? null : scored + shift,
    falls,
  };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export class DeviceSensorService implements SensorService {
  readonly #deps: DeviceSensorDeps;
  readonly #now: () => number;
  readonly #listeners = new Set<(state: SensorState) => void>();
  readonly #warned = new Set<string>();

  #readings: DeviceReadings = { lastSeenAt: null, latest: null, motion: null, minutes: [] };
  /** Undefined until the fall route first answers, and for a feed with no `fetchFall`. */
  #fall: FallReport | null | undefined = undefined;
  #state: SensorState = {
    source: "band",
    scripted: false,
    status: "syncing",
    lastSyncedAt: null,
    snapshot: null,
    loading: true,
    availability: { temperature: false, sleep: false, steps: false },
    anomaly: null,
  };
  #stop: (() => void) | null = null;
  #inFlight: Promise<void> | null = null;

  constructor(deps: DeviceSensorDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  getState(): SensorState {
    return this.#state;
  }

  subscribe(listener: (state: SensorState) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  start(): () => void {
    if (this.#stop === null) {
      const every = this.#deps.every ?? defaultEvery;
      this.#stop = every(POLL_MS, () => void this.#poll());
      void this.#poll();
    }
    return () => this.stop();
  }

  stop(): void {
    this.#stop?.();
    this.#stop = null;
  }

  refresh(): Promise<void> {
    return this.#poll();
  }

  reconnect(): Promise<void> {
    return this.#poll();
  }

  /** The mock's ⋮ menu forces states by hand. A device's state is whatever it reports. */
  setScenario(): void {}

  series(metric: MetricId, range: Range): Series {
    const now = this.#now();
    const slot = range === "today" ? 15 * MINUTE : range === "week" ? 4 * HOUR : DAY;
    const from = range === "today" ? startOfToday(now) : startOfDay(now, range === "week" ? 6 : 29);

    // A slot's value is the mean of the minutes in it that measured this.
    const slots = new Map<number, { sum: number; n: number }>();
    for (const minute of this.#readings.minutes) {
      const value = minute[metric];
      if (value === null || minute.t < from || minute.t > now) continue;
      const at = from + Math.floor((minute.t - from) / slot) * slot;
      const s = slots.get(at) ?? { sum: 0, n: 0 };
      s.sum += value;
      s.n += 1;
      slots.set(at, s);
    }

    // From the first slot with a reading to now. Before the device was first
    // heard from there is no record at all, which is not a gap in one.
    const points: SamplePoint[] = [];
    if (slots.size > 0) {
      const first = Math.min(...slots.keys());
      const last = from + Math.floor((now - from) / slot) * slot;
      for (let t = first; t <= last; t += slot) {
        const s = slots.get(t);
        points.push({ t, value: s ? round1(s.sum / s.n) : null });
      }
    }

    const values = points.map((p) => p.value).filter((v): v is number => v !== null);
    return {
      points,
      min: values.length > 0 ? Math.min(...values) : null,
      max: values.length > 0 ? Math.max(...values) : null,
      average: values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null,
      unit: UNITS[metric],
      xTicks: xTicksFor(range, points, now),
      gaps: gapsIn(points),
    };
  }

  /** No step counter: `availability.steps` is false, and the card says so. */
  activity(range: Range): ActivityView {
    const today = {
      date: localDateKey(this.#now()),
      steps: 0,
      goal: 0,
      distanceKm: 0,
      activeMinutes: 0,
      hourly: new Array<number | null>(24).fill(null),
    };
    return { range, today, days: [today] };
  }

  sleepNights(count: number): (SleepNight | null)[] {
    return new Array<SleepNight | null>(count).fill(null);
  }

  lastNight(): SleepNight | null {
    return null;
  }

  trends(): Trend[] {
    return [];
  }

  // -- internals -----------------------------------------------------------

  /** One at a time: a slow server must not stack up requests every two seconds. */
  #poll(): Promise<void> {
    this.#inFlight ??= this.#fetch().finally(() => {
      this.#inFlight = null;
    });
    return this.#inFlight;
  }

  async #fetch(): Promise<void> {
    // Side by side, and neither waits on the other: a fall detector that is
    // slow or gone must not cost the vitals, nor the other way round.
    const { fetchFall } = this.#deps;
    const [readings, fall] = await Promise.allSettled([
      this.#deps.fetchReadings(),
      fetchFall ? fetchFall() : Promise.resolve(undefined),
    ]);
    if (fetchFall) this.#takeFall(fall);
    if (readings.status === "rejected") {
      const err: unknown = readings.reason;
      this.#fail(err instanceof Error ? err.message : String(err));
      return;
    }
    this.#take(readings.value);
  }

  /** What the fall route said, or null (no card) when it said nothing usable. */
  #takeFall(result: PromiseSettledResult<unknown>): void {
    if (result.status === "rejected") {
      const err: unknown = result.reason;
      this.#warnOnce(
        `Health tab: could not read the fall detector (${err instanceof Error ? err.message : String(err)}).`,
      );
      this.#fall = null;
      return;
    }
    if (result.value === null) {
      // 404: the server runs no fall detector. Not an error, and no card.
      this.#fall = null;
      return;
    }
    this.#fall = parseFall(result.value, this.#now());
    if (this.#fall === null)
      this.#warnOnce("Health tab: the fall route answered with something else.");
  }

  #take(body: unknown): void {
    const now = this.#now();
    const readings = parseReadings(body, now);
    if (readings === null) {
      this.#fail("the readings route answered with something else");
      return;
    }
    this.#readings = readings;
    this.#publish(now);
  }

  /** Unreachable is "not connected", with whatever was last read still shown. */
  #fail(reason: string): void {
    this.#warnOnce(
      `Health tab: could not read the device's sensors (${reason}). ` +
        "Is DEVICE_SENSORS_ENABLED=true on the server, and DEV_TRUSTED_UID?",
    );
    this.#set({
      status: "disconnected",
      loading: false,
      ...(this.#fall === undefined ? {} : { fall: this.#fall }),
    });
  }

  #warnOnce(message: string): void {
    if (this.#warned.has(message)) return;
    this.#warned.add(message);
    (this.#deps.warn ?? console.warn)(message);
  }

  #publish(now: number): void {
    const { lastSeenAt, latest, minutes, motion } = this.#readings;
    const status: ConnectionState =
      lastSeenAt === null
        ? "no-device"
        : now - lastSeenAt <= CONNECTED_WITHIN_MS
          ? "connected"
          : "disconnected";
    // The device has a thermometer if anything it sent today had a temperature.
    const temperature = latest?.temperature != null || minutes.some((m) => m.temperature !== null);
    this.#set({
      status,
      loading: false,
      lastSyncedAt: lastSeenAt,
      snapshot: status === "no-device" || latest === null ? null : snapshotOf(latest),
      availability: { temperature, sleep: false, steps: false },
      motion: status === "no-device" ? null : motion,
      ...(this.#fall === undefined ? {} : { fall: this.#fall }),
    });
  }

  #set(patch: Partial<SensorState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of [...this.#listeners]) listener(this.#state);
  }
}

function snapshotOf(latest: { at: number } & Values): SensorSnapshot {
  return {
    heartRate: latest.heartRate,
    spo2: latest.spo2,
    pulseRate: latest.pulseRate,
    // Never shown: `availability.steps` is false.
    steps: 0,
    sleepDuration: null,
    sleepQuality: null,
    ...(latest.temperature === null ? {} : { temperature: latest.temperature }),
    timestamp: latest.at,
  };
}

function defaultEvery(ms: number, fn: () => void): () => void {
  const timer = setInterval(fn, ms);
  return () => clearInterval(timer);
}

/** The service the app uses when `VITE_SENSORS=device`. */
export function createDeviceSensorService(httpBase: string, uid: string): DeviceSensorService {
  const get = (path: string) =>
    fetch(`${httpBase}${path}`, {
      headers: { "X-Claimed-Uid": uid },
    });
  return new DeviceSensorService({
    fetchReadings: async () => {
      const res = await get(READINGS_PATH);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as unknown;
    },
    fetchFall: async () => {
      const res = await get(FALL_PATH);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as unknown;
    },
  });
}
