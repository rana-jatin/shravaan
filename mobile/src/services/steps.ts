/**
 * Steps, from a phone's accelerometer, and the day they add up to.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * HOW IT COUNTS. The magnitude of the acceleration, so it does not matter which
 * way up the phone is or which pocket it is in. A slow average of that is
 * gravity plus however the phone is being held, and is taken away; what is
 * left is smoothed, and each rise past `RISE` is a candidate step. A candidate
 * is a step only inside a rhythm: at least `MIN_STEP_MS` after the last one,
 * no more than `MAX_STEP_MS`, and `RUN_TO_COUNT` of them in a row. Picking the
 * phone up, putting it down or knocking the table is a jolt, not a walk, and
 * is never counted.
 *
 * ⚠ PROVISIONAL. Every constant below is judgement, not measurement. The tests
 * (test/steps.test.ts) hold it to synthetic traces: a walk, a run, a phone at
 * rest, isolated jolts, different sampling rates. None of it has been tuned on
 * a phone in a real pocket, and a shake at walking pace counts as walking. A
 * phone is not a pedometer; the card says "estimated" for that reason.
 *
 * ⚠ ONLY WHILE THE PAGE IS VISIBLE. A browser stops motion events for a hidden
 * tab, so this counts the walking done with the app open and nothing else.
 * Counting all day needs a native wrapper (docs/09 step 7.4).
 *
 * Pure: no clock, no storage, no DOM. Instants come in on the samples.
 * ─────────────────────────────────────────────────────────────────────────────
 */

/** One accelerometer reading, gravity included, in m/s². `t` is milliseconds. */
export type MotionSample = { t: number; x: number; y: number; z: number };

/** How fast the gravity estimate follows a phone being turned over. */
const GRAVITY_TAU_MS = 1000;
/** Smoothing: keeps a 1.5–3 Hz stride, drops the buzz on top of it. */
const SMOOTH_TAU_MS = 60;
/** m/s² above the gravity estimate that makes a candidate step. */
const RISE = 1.0;
/** It must fall back below this before the next candidate counts. */
const FALL = 0.2;
/** About 210 steps a minute: faster than anyone walks, so a second bump is the same step. */
const MIN_STEP_MS = 280;
/** A pause longer than this ends the rhythm, and the next walk has to prove itself again. */
const MAX_STEP_MS = 2000;
/** Steps in a row before any of them count. */
const RUN_TO_COUNT = 4;

export class StepCounter {
  #lastT: number | null = null;
  #gravity = 0;
  #smooth = 0;
  #armed = false;
  #lastStepAt: number | null = null;
  #run = 0;

  /**
   * Steps this sample completes. Almost always 0; `RUN_TO_COUNT` when a rhythm
   * is first confirmed, since those steps were walked; 1 for each step after.
   */
  push(sample: MotionSample): number {
    const magnitude = Math.hypot(sample.x, sample.y, sample.z);
    if (!Number.isFinite(magnitude) || !Number.isFinite(sample.t)) return 0;

    const last = this.#lastT;
    // The first sample, a clock that went backwards, or a gap (the page was
    // hidden): start again from here rather than invent what happened.
    if (last === null || sample.t <= last || sample.t - last > MAX_STEP_MS) {
      this.#reset(sample.t, magnitude);
      return 0;
    }
    const dt = sample.t - last;
    this.#lastT = sample.t;

    this.#gravity += (1 - Math.exp(-dt / GRAVITY_TAU_MS)) * (magnitude - this.#gravity);
    const signal = magnitude - this.#gravity;
    this.#smooth += (1 - Math.exp(-dt / SMOOTH_TAU_MS)) * (signal - this.#smooth);

    if (this.#smooth < FALL) {
      this.#armed = true;
      return 0;
    }
    if (!this.#armed || this.#smooth < RISE) return 0;
    this.#armed = false;

    const since = this.#lastStepAt === null ? Infinity : sample.t - this.#lastStepAt;
    if (since < MIN_STEP_MS) return 0;
    this.#lastStepAt = sample.t;
    this.#run = since > MAX_STEP_MS ? 1 : this.#run + 1;

    if (this.#run < RUN_TO_COUNT) return 0;
    return this.#run === RUN_TO_COUNT ? RUN_TO_COUNT : 1;
  }

  #reset(t: number, magnitude: number): void {
    this.#lastT = t;
    this.#gravity = magnitude;
    this.#smooth = 0;
    this.#armed = false;
    this.#lastStepAt = null;
    this.#run = 0;
  }
}

/** One local day of counted steps. */
export type StepDay = {
  /** Local date, `YYYY-MM-DD`. */
  date: string;
  /** Steps in each local hour, 0–23. */
  hourly: number[];
  /**
   * Whether the phone was listening at all in each hour. An hour it was not
   * is unknown, not zero: the app was closed, and the person may have walked
   * all of it.
   */
  observed: boolean[];
  /** Minutes in which at least `ACTIVE_MINUTE_STEPS` steps were counted. */
  activeMinutes: number;
};

/** About a slow walk. Judgement, like the counter's constants. */
export const ACTIVE_MINUTE_STEPS = 60;

/** How much history is kept: the month view, and no more. */
const KEEP_DAYS = 31;

export function localDateKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The days the counted steps fall in, by local hour, plus the minutes spent
 * walking. Kept as plain data so the phone can store it and a reload does not
 * start the day again from zero.
 */
export class StepLog {
  #days: StepDay[];
  /** The minute being counted now, and its steps so far. */
  #minute: { at: number; steps: number } | null = null;

  /** Whatever came back from storage: anything that is not a day is dropped. */
  constructor(days: readonly unknown[] = []) {
    this.#days = days.filter(isStepDay).slice(-KEEP_DAYS);
  }

  /** The phone heard motion at `t`, steps or not. */
  observe(t: number): void {
    const day = this.#dayFor(t);
    day.observed[new Date(t).getHours()] = true;
  }

  record(t: number, steps: number): void {
    if (steps <= 0) return;
    const day = this.#dayFor(t);
    const hour = new Date(t).getHours();
    day.hourly[hour] = (day.hourly[hour] ?? 0) + steps;
    day.observed[hour] = true;

    const minute = Math.floor(t / 60_000);
    if (this.#minute?.at !== minute) this.#minute = { at: minute, steps: 0 };
    const before = this.#minute.steps;
    this.#minute.steps += steps;
    // Counted once, on the step that crosses the line.
    if (before < ACTIVE_MINUTE_STEPS && this.#minute.steps >= ACTIVE_MINUTE_STEPS) {
      day.activeMinutes += 1;
    }
  }

  /** The record for one local date, or null when this phone saw nothing that day. */
  day(date: string): StepDay | null {
    return this.#days.find((d) => d.date === date) ?? null;
  }

  /** Oldest first. */
  days(): StepDay[] {
    return this.#days;
  }

  #dayFor(t: number): StepDay {
    const date = localDateKey(t);
    const existing = this.#days.find((d) => d.date === date);
    if (existing) return existing;
    const made: StepDay = {
      date,
      hourly: new Array<number>(24).fill(0),
      observed: new Array<boolean>(24).fill(false),
      activeMinutes: 0,
    };
    this.#days = [...this.#days, made].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-KEEP_DAYS);
    return made;
  }
}

export function stepsIn(day: StepDay | null): number {
  return day === null ? 0 : day.hourly.reduce((sum, n) => sum + n, 0);
}

/** What came back from storage is only trusted as far as its shape. */
function isStepDay(v: unknown): v is StepDay {
  if (typeof v !== "object" || v === null) return false;
  const d = v as Record<string, unknown>;
  return (
    typeof d["date"] === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(d["date"]) &&
    Array.isArray(d["hourly"]) &&
    d["hourly"].length === 24 &&
    d["hourly"].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0) &&
    Array.isArray(d["observed"]) &&
    d["observed"].length === 24 &&
    d["observed"].every((b) => typeof b === "boolean") &&
    typeof d["activeMinutes"] === "number"
  );
}
