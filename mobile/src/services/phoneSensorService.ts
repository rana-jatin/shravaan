/**
 * The Health tab fed by the phone itself (docs/09 step 7.4).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT A BROWSER WILL TELL A PAGE, AND NOTHING MORE.
 *
 *   Motion    `devicemotion`, the accelerometer: steps (./steps.ts), the hours
 *             they were walked in, and minutes spent walking. iOS asks the
 *             person first, and only from a tap: that is `reconnect`.
 *   Battery   `navigator.getBattery()`, where it exists (Chrome on Android).
 *             Absent elsewhere, and then the row is absent, never 0%.
 *
 * Heart rate, SpO₂, pulse, temperature and sleep have no browser API at all.
 * They are `null` and `availability` says so, and the dashboard shows a phone
 * feed as what it is rather than a band with every reading missing. The same
 * rule as a tool nobody configured: never show what cannot be measured.
 *
 * ⚠ ONLY WHILE THE PAGE IS VISIBLE. A hidden tab gets no motion events, so the
 * day's count is what was walked with the app open, and the hours it was closed
 * are gaps, not zeros. Counting all day needs a native wrapper (Capacitor with
 * Health Connect or HealthKit).
 *
 * Every boundary is injected (motion, battery, storage, clock, timers), so
 * test/phone-sensor-service.test.ts drives it without a browser.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type {
  ActivityDay,
  ActivityView,
  ConnectionState,
  MetricId,
  Range,
  SensorService,
  SensorSnapshot,
  SensorState,
  Series,
  SleepNight,
  Trend,
} from "../types/sensors.ts";
import {
  localDateKey,
  StepCounter,
  StepLog,
  stepsIn,
  type MotionSample,
  type StepDay,
} from "./steps.ts";

export type MotionAccess = "granted" | "denied" | "unsupported";

/** The phone's accelerometer, as the service needs it. `browserMotion()` is the real one. */
export type MotionSource = {
  /** The browser has motion events at all. */
  readonly supported: boolean;
  /** iOS: nothing arrives until `request` has been answered, from a tap. */
  readonly needsPermission: boolean;
  request(): Promise<MotionAccess>;
  subscribe(onSample: (sample: MotionSample) => void): () => void;
};

export type PhoneSensorDeps = {
  motion: MotionSource;
  /** 0–1, or null where the browser does not say. */
  battery?: () => Promise<number | null>;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
  /** Every so often: is anything still arriving? Returns the stop. */
  every?: (ms: number, fn: () => void) => () => void;
};

/** The mock's goal and stride, so the two feeds read the same. Both are estimates. */
const STEP_GOAL = 8000;
const STRIDE_KM = 0.0007;

/** Nothing for this long is a sensor that has stopped, or a browser that never had one. */
const SILENT_AFTER_MS = 4000;
/** The screen does not need sixty updates a second, and React should not do them. */
const PUBLISH_EVERY_MS = 1000;
const STORE_EVERY_MS = 10_000;
const STORAGE_KEY = "shravaan.steps";

const UNITS: Record<MetricId, string> = {
  heartRate: "bpm",
  spo2: "%",
  pulseRate: "bpm",
  temperature: "°C",
};

export class PhoneSensorService implements SensorService {
  readonly #deps: PhoneSensorDeps;
  readonly #now: () => number;
  readonly #listeners = new Set<(state: SensorState) => void>();
  readonly #counter = new StepCounter();
  readonly #log: StepLog;

  #state: SensorState = {
    source: "phone",
    scripted: false,
    status: "syncing",
    lastSyncedAt: null,
    snapshot: null,
    loading: true,
    // Neither is something a phone can report. Steps are what it can.
    availability: { temperature: false, sleep: false, steps: true },
    anomaly: null,
  };
  #unsubscribe: (() => void) | null = null;
  #stopWatch: (() => void) | null = null;
  #listeningSince: number | null = null;
  #lastSampleAt: number | null = null;
  #lastPublish = 0;
  #lastStore = 0;
  #battery: number | null = null;

  constructor(deps: PhoneSensorDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#log = new StepLog(this.#load());
  }

  getState(): SensorState {
    return this.#state;
  }

  subscribe(listener: (state: SensorState) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  start(): () => void {
    if (this.#stopWatch === null) {
      const every = this.#deps.every ?? defaultEvery;
      this.#stopWatch = every(1000, () => this.#watch());
      void this.#readBattery();
      const { motion } = this.#deps;
      // Unsupported, or waiting on a tap that only the person can give. Both
      // are "no device" to the screen, which offers the tap.
      if (!motion.supported || motion.needsPermission) this.#set("no-device");
      else this.#listen();
    }
    return () => this.stop();
  }

  stop(): void {
    this.#stopWatch?.();
    this.#stopWatch = null;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#listeningSince = null;
    this.#store(true);
  }

  /** "Allow motion" on the screen: from a tap, which is the only place iOS will ask. */
  async reconnect(): Promise<void> {
    const access = await this.#deps.motion.request();
    if (access !== "granted") {
      this.#set("no-device");
      return;
    }
    this.#listen();
  }

  async refresh(): Promise<void> {
    await this.#readBattery();
    this.#publish(true);
  }

  /** The mock's ⋮ menu forces states by hand. A phone's state is whatever it is. */
  setScenario(): void {}

  series(metric: MetricId): Series {
    return {
      points: [],
      min: null,
      max: null,
      average: null,
      unit: UNITS[metric],
      xTicks: [],
      gaps: [],
    };
  }

  activity(range: Range): ActivityView {
    const now = this.#now();
    const today = this.#activityDay(this.#log.day(localDateKey(now)), localDateKey(now), now);
    if (range === "today") return { range, today, days: [today] };
    const span = range === "week" ? 7 : 30;
    const earliest = localDateKey(now - (span - 1) * 24 * 60 * 60 * 1000);
    // Only the days this phone saw. A day the app was never opened is not a
    // day with no steps, so it gets no bar rather than an empty one.
    const days = this.#log
      .days()
      .filter((d) => d.date >= earliest && d.date < today.date)
      .map((d) => this.#activityDay(d, d.date, now));
    return { range, today, days: [...days, today] };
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

  #listen(): void {
    if (this.#unsubscribe) return;
    this.#listeningSince = this.#now();
    this.#set("syncing");
    this.#unsubscribe = this.#deps.motion.subscribe((sample) => this.#onSample(sample));
  }

  #onSample(sample: MotionSample): void {
    this.#lastSampleAt = sample.t;
    this.#log.observe(sample.t);
    const steps = this.#counter.push(sample);
    if (steps > 0) this.#log.record(sample.t, steps);
    const arriving = this.#state.status !== "connected";
    if (arriving) this.#set("connected");
    else this.#publish(false);
    this.#store(false);
  }

  /** Once a second: a sensor that has gone quiet is not still "connected". */
  #watch(): void {
    if (this.#listeningSince === null) return;
    const now = this.#now();
    const last = this.#lastSampleAt;
    if (last === null) {
      // Desktop browsers have the event and never fire it.
      if (now - this.#listeningSince > SILENT_AFTER_MS) this.#set("no-device");
      return;
    }
    if (now - last > SILENT_AFTER_MS && this.#state.status === "connected") {
      this.#set("disconnected");
    }
  }

  /** Skeletons only until the first answer, of whatever kind. */
  #set(status: ConnectionState): void {
    const loading = status === "syncing" ? this.#state.loading : false;
    this.#state = { ...this.#state, status, loading };
    this.#publish(true);
  }

  #publish(force: boolean): void {
    const now = this.#now();
    if (!force && now - this.#lastPublish < PUBLISH_EVERY_MS) return;
    this.#lastPublish = now;
    const status = this.#state.status;
    const { batteryPercent: _old, ...rest } = this.#state;
    this.#state = {
      ...rest,
      lastSyncedAt: this.#lastSampleAt,
      snapshot: status === "no-device" ? null : this.#snapshot(now),
      ...(this.#battery === null ? {} : { batteryPercent: Math.round(this.#battery * 100) }),
    };
    for (const listener of [...this.#listeners]) listener(this.#state);
  }

  #snapshot(now: number): SensorSnapshot {
    const day = this.#log.day(localDateKey(now));
    const steps = stepsIn(day);
    return {
      heartRate: null,
      spo2: null,
      pulseRate: null,
      sleepDuration: null,
      sleepQuality: null,
      steps,
      distance: Math.round(steps * STRIDE_KM * 10) / 10,
      activeMinutes: day?.activeMinutes ?? 0,
      timestamp: this.#lastSampleAt ?? now,
    };
  }

  #activityDay(day: StepDay | null, date: string, now: number): ActivityDay {
    const steps = stepsIn(day);
    const isToday = date === localDateKey(now);
    const currentHour = new Date(now).getHours();
    return {
      date,
      steps,
      goal: STEP_GOAL,
      distanceKm: Math.round(steps * STRIDE_KM * 10) / 10,
      activeMinutes: day?.activeMinutes ?? 0,
      // An hour the phone was not listening in, and an hour still to come, are
      // unknown rather than still.
      hourly: Array.from({ length: 24 }, (_, hour) =>
        day === null || !day.observed[hour] || (isToday && hour > currentHour)
          ? null
          : (day.hourly[hour] ?? 0),
      ),
    };
  }

  async #readBattery(): Promise<void> {
    try {
      const level = (await this.#deps.battery?.()) ?? null;
      this.#battery =
        level !== null && Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : null;
    } catch {
      this.#battery = null;
    }
  }

  #load(): unknown[] {
    try {
      const raw = this.#deps.storage?.getItem(STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as unknown[]) : [];
    } catch {
      return [];
    }
  }

  #store(force: boolean): void {
    const now = this.#now();
    if (!force && now - this.#lastStore < STORE_EVERY_MS) return;
    this.#lastStore = now;
    try {
      this.#deps.storage?.setItem(STORAGE_KEY, JSON.stringify(this.#log.days()));
    } catch {
      // A private window, or storage switched off: today's count lives as long
      // as the page does, which is still a count.
    }
  }
}

function defaultEvery(ms: number, fn: () => void): () => void {
  const timer = setInterval(fn, ms);
  return () => clearInterval(timer);
}

/** The browser's accelerometer. Reads `window` only when asked, never at import. */
export function browserMotion(): MotionSource {
  const ctor =
    typeof window !== "undefined" && "DeviceMotionEvent" in window
      ? (window.DeviceMotionEvent as unknown as {
          requestPermission?: () => Promise<"granted" | "denied">;
        })
      : null;
  const needsPermission = typeof ctor?.requestPermission === "function";
  return {
    supported: ctor !== null,
    needsPermission,
    async request() {
      if (ctor === null) return "unsupported";
      if (!ctor.requestPermission) return "granted";
      try {
        return (await ctor.requestPermission()) === "granted" ? "granted" : "denied";
      } catch {
        return "denied";
      }
    },
    subscribe(onSample) {
      const handler = (event: DeviceMotionEvent) => {
        const a = event.accelerationIncludingGravity;
        if (a?.x == null || a.y == null || a.z == null) return;
        onSample({ t: Date.now(), x: a.x, y: a.y, z: a.z });
      };
      window.addEventListener("devicemotion", handler);
      return () => window.removeEventListener("devicemotion", handler);
    },
  };
}

/** The Battery Status API, where the browser has it. */
export async function browserBattery(): Promise<number | null> {
  const nav = navigator as Navigator & { getBattery?: () => Promise<{ level: number }> };
  if (!nav.getBattery) return null;
  return (await nav.getBattery()).level;
}

function browserStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The service the app uses when `VITE_SENSORS=phone`. */
export function createPhoneSensorService(): PhoneSensorService {
  return new PhoneSensorService({
    motion: browserMotion(),
    battery: browserBattery,
    storage: browserStorage(),
  });
}
