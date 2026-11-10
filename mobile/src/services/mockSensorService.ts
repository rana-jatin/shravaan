import type {
  ActivityDay,
  ActivityView,
  Anomaly,
  ConnectionState,
  MetricId,
  Range,
  SamplePoint,
  Scenario,
  SensorService,
  SensorSnapshot,
  SensorState,
  Series,
  SleepNight,
  SleepStage,
  Trend,
} from "../types/sensors";
import { formatDuration } from "./format";

/**
 * A stand-in for a wearable, good enough to build the UI against and honest
 * about being one.
 *
 * DETERMINISTIC, NOT RANDOM. Every historical figure on every screen is a pure
 * function of (which day, which slot) — `hash01` below is a hash rather than a
 * sequence, so the chart drawn on the tenth render is the chart drawn on the
 * first and a screenshot is reproducible. `Math.random()` appears nowhere in
 * this file. What does move is the live reading, and it moves as a function of
 * (wall clock, tick count), so even that repeats for a given page load.
 *
 * THE CURVES ARE SHAPES, NOT SCATTER. A wearable's day has a shape: heart rate
 * sits in the high fifties overnight, climbs on waking, lifts twice where
 * somebody walked, and settles after dinner. Noise around a keyframed curve
 * looks like a recording; uniform noise between two bounds looks like a random
 * number generator, which is what "charts should not look artificially random"
 * is asking us to avoid.
 *
 * NOTHING HERE JUDGES A READING. The one comparison it makes is against this
 * person's own recent average, and what it emits is a value, a unit and a time.
 * Deciding whether a vital sign is *out of band* belongs to the anomaly service,
 * which is the only thing in this product holding those limits (CLAUDE.md).
 * Values therefore stay inside ordinary resting ranges: the mild deviation this
 * engine scripts peaks near 91 bpm for half a minute, which is what a staircase
 * looks like, not an event.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Seeds, distinct per series so two metrics never share a noise pattern. */
const SEED = { hr: 0x9e37, spo2: 0x85eb, temp: 0xc2b2, steps: 0x27d4, sleep: 0x165f, live: 0x6a09 };

const STEP_GOAL = 8000;
/** Km per step. 6,842 steps → 4.8 km, the figure the brief shows. */
const STRIDE_KM = 0.0007;
/** Steps per active minute. 6,842 → 58 min, also the brief's figure. */
const STEPS_PER_ACTIVE_MINUTE = 118;

const LIVE_TICK_MS = 3000;

/**
 * The scripted deviation, in ticks after the feed starts (3 s each), so the
 * anomaly state is reachable by waiting half a minute rather than by editing
 * code. A bell rather than a step: a heart rate that jumps 17 bpm between two
 * readings and back again is a sensor fault, not a person.
 */
const EPISODE = { from: 9, to: 16, peakLift: 17 };

/** Integer hash → [0, 1). Order-independent: a given (seed, i) always maps the same. */
function hash01(seed: number, i: number): number {
  let h = (seed ^ Math.imul(i + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  return h / 4294967296;
}

/** Signed noise within ±amp, stable for a given (seed, i). */
function wobble(seed: number, i: number, amp: number): number {
  return (hash01(seed, i) - 0.5) * 2 * amp;
}

type Keyframe = readonly [hour: number, value: number];

/** Smoothstep between keyframes, so a curve has no corners at the frames. */
function atHour(shape: readonly Keyframe[], hour: number): number {
  const h = ((hour % 24) + 24) % 24;
  let prev: Keyframe = shape[0] ?? [0, 0];
  for (const frame of shape) {
    if (frame[0] <= h) {
      prev = frame;
      continue;
    }
    const span = frame[0] - prev[0];
    const u = span === 0 ? 0 : (h - prev[0]) / span;
    const eased = u * u * (3 - 2 * u);
    return prev[1] + (frame[1] - prev[1]) * eased;
  }
  return prev[1];
}

/** Resting overnight, two walks, settled by bedtime. */
const HR_SHAPE: readonly Keyframe[] = [
  [0, 61],
  [2, 58],
  [4.5, 57],
  [6, 60],
  [6.75, 68],
  [7.5, 74],
  [8.5, 94],
  [9.25, 78],
  [11, 76],
  [12.5, 82],
  [13.5, 86],
  [15, 75],
  [17, 77],
  [18.5, 97],
  [19.5, 84],
  [21, 75],
  [22.5, 67],
  [24, 62],
];

/** A shallow overnight dip and an otherwise flat day — what a wrist SpO2 does. */
const SPO2_SHAPE: readonly Keyframe[] = [
  [0, 97.6],
  [3, 97],
  [5, 96.9],
  [7, 97.8],
  [10, 98.3],
  [14, 98.4],
  [18, 98.2],
  [21, 98],
  [24, 97.6],
];

/** The ordinary circadian half-degree. */
const TEMP_SHAPE: readonly Keyframe[] = [
  [0, 36.6],
  [4, 36.42],
  [7, 36.55],
  [10, 36.72],
  [14, 36.88],
  [17, 36.98],
  [20, 36.9],
  [22, 36.78],
  [24, 36.66],
];

/** Fraction of the day's steps taken by each hour. */
const STEP_CURVE: readonly Keyframe[] = [
  [0, 0],
  [6, 0.004],
  [7, 0.03],
  [8, 0.1],
  [9, 0.22],
  [10, 0.28],
  [11, 0.33],
  [12, 0.4],
  [13, 0.46],
  [14, 0.5],
  [15, 0.56],
  [16, 0.63],
  [17, 0.7],
  [18, 0.84],
  [19, 0.93],
  [20, 0.97],
  [21, 0.995],
  [24, 1],
];

/** Indexed by `Date#getDay()`, Sunday first. Weekends walk less here. */
const STEPS_BY_WEEKDAY = [6740, 7350, 8420, 6180, 9050, 7620, 8380] as const;

/**
 * A wearable comes off the wrist to charge. One deterministic gap in today's
 * record, which is what makes the missing-data path in the charts real rather
 * than theoretical.
 */
const TODAY_GAP = { fromHour: 7.5, toHour: 8.25 };

/** The day in the month view whose record is missing, for the same reason. */
const MONTH_GAP_DAY_OFFSET = 11;
/** The night in the week's sleep record that was not captured. */
const SLEEP_GAP_NIGHT_OFFSET = 4;

function startOfToday(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Midnight of the day `offset` days back. 0 is today. */
function startOfDay(now: number, offset: number): number {
  const d = new Date(startOfToday(now));
  d.setDate(d.getDate() - offset);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dateKey(ms: number): string {
  const d = new Date(ms);
  const month = `${d.getMonth() + 1}`.padStart(2, "0");
  const day = `${d.getDate()}`.padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day}`;
}

/** Days since the epoch, local — the stable index every per-day value hashes on. */
function dayIndex(ms: number): number {
  return Math.floor(startOfToday(ms) / DAY);
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

// ---------------------------------------------------------------------------
// The readings themselves
// ---------------------------------------------------------------------------

/**
 * A slow drift with the days, so "compared with last week" has something real to
 * compare: older days read a little higher, which is what makes this week's
 * average land a couple of bpm below last week's without anyone writing "-2".
 */
function heartRateDayBias(now: number, dayOff: number): number {
  return dayOff * 0.36 + wobble(SEED.hr, dayIndex(now) - dayOff, 1.6);
}

function heartRateAt(now: number, at: number): number {
  const dayOff = Math.round((startOfToday(now) - startOfToday(at)) / DAY);
  const hour = (at - startOfToday(at)) / HOUR;
  const slot = Math.round((at - startOfToday(at)) / (15 * MINUTE));
  return (
    atHour(HR_SHAPE, hour) +
    heartRateDayBias(now, dayOff) +
    wobble(SEED.hr, dayOff * 100 + slot, 2.2)
  );
}

function spo2At(at: number): number {
  const hour = (at - startOfToday(at)) / HOUR;
  const slot = Math.round((at - startOfToday(at)) / (15 * MINUTE));
  const value = atHour(SPO2_SHAPE, hour) + wobble(SEED.spo2, dayIndex(at) * 100 + slot, 0.55);
  return Math.min(99.4, Math.max(96.2, value));
}

function temperatureAt(at: number): number {
  const hour = (at - startOfToday(at)) / HOUR;
  const slot = Math.round((at - startOfToday(at)) / (30 * MINUTE));
  return atHour(TEMP_SHAPE, hour) + wobble(SEED.temp, dayIndex(at) * 100 + slot, 0.08);
}

/** The same heart counted at the wrist: heart rate, a touch lower, its own noise. */
function pulseAt(now: number, at: number): number {
  const slot = Math.round((at - startOfToday(at)) / (15 * MINUTE));
  return heartRateAt(now, at) - 1.8 + wobble(SEED.hr ^ 0x55, slot, 1.1);
}

function sampleAt(metric: MetricId, now: number, at: number): number {
  switch (metric) {
    case "heartRate":
      return heartRateAt(now, at);
    case "pulseRate":
      return pulseAt(now, at);
    case "spo2":
      return spo2At(at);
    case "temperature":
      return temperatureAt(at);
  }
}

function stepsForDay(now: number, dayOff: number): number {
  const dayStart = startOfDay(now, dayOff);
  const weekday = new Date(dayStart).getDay();
  const base = STEPS_BY_WEEKDAY[weekday] ?? 7500;
  const jitter = wobble(SEED.steps, dayIndex(dayStart), 700);
  // Each week further back sits ~11% lower, which is what makes this week's
  // "12% more than last week" a computed figure rather than a written-down one.
  const weeksBack = Math.floor(dayOff / 7);
  return Math.round((base + jitter) * Math.pow(0.89, weeksBack));
}

function averageSteps(now: number, offset: number): number {
  const values: number[] = [];
  for (let dayOff = offset; dayOff < offset + 7; dayOff += 1) values.push(stepsForDay(now, dayOff));
  return mean(values) ?? 0;
}

/** The scripted deviation's shape: a bell across the episode window. */
function liftAt(tick: number): number {
  if (tick < EPISODE.from || tick > EPISODE.to) return 0;
  const span = EPISODE.to - EPISODE.from;
  const u = span === 0 ? 0 : (tick - EPISODE.from) / span;
  return EPISODE.peakLift * Math.sin(Math.PI * u);
}

// ---------------------------------------------------------------------------
// Sleep
// ---------------------------------------------------------------------------

/**
 * The stage order across a night: shallow first, deep front-loaded, REM growing
 * towards morning, two brief wakings. Each stage's total is shared out across
 * its own occurrences by weight, and the last occurrence absorbs the rounding —
 * so the segments always add up to the stage totals exactly, with no drift to
 * hide behind a bar that is one pixel short.
 */
const HYPNOGRAM: readonly { stage: SleepStage; weight: number }[] = [
  { stage: "awake", weight: 0.45 },
  { stage: "light", weight: 1 },
  { stage: "deep", weight: 1.45 },
  { stage: "light", weight: 0.8 },
  { stage: "rem", weight: 0.55 },
  { stage: "light", weight: 1.1 },
  { stage: "deep", weight: 1.15 },
  { stage: "awake", weight: 0.3 },
  { stage: "light", weight: 1 },
  { stage: "rem", weight: 0.85 },
  { stage: "light", weight: 0.95 },
  { stage: "deep", weight: 0.55 },
  { stage: "light", weight: 0.85 },
  { stage: "rem", weight: 1.15 },
  { stage: "awake", weight: 0.25 },
  { stage: "light", weight: 0.6 },
  { stage: "rem", weight: 1.3 },
];

function buildNight(now: number, nightOff: number): SleepNight {
  // nightOff 0 is last night: the night that ended on this morning's date.
  const morning = startOfDay(now, nightOff);
  const seed = dayIndex(morning);

  // Last night is pinned to the brief's example, so the design is read against
  // known numbers. The other nights vary around it.
  const pinned = nightOff === 0;
  const bedMinutes = pinned ? 23 * 60 + 15 : 23 * 60 + 2 + Math.round(wobble(SEED.sleep, seed, 58));
  const wakeMinutes = pinned
    ? 6 * 60 + 57
    : 6 * 60 + 48 + Math.round(wobble(SEED.sleep, seed + 7, 38));

  const bedtimeAt = morning - DAY + bedMinutes * MINUTE;
  const wakeAt = morning + wakeMinutes * MINUTE;
  const totalMinutes = Math.round((wakeAt - bedtimeAt) / MINUTE);

  const awakeMinutes = pinned ? 18 : Math.max(9, 17 + Math.round(wobble(SEED.sleep, seed + 21, 9)));
  const asleep = totalMinutes - awakeMinutes;
  // Deep ~23% and REM ~19% of time asleep is the ordinary adult split; 1h 42m
  // deep and 1h 24m REM on the pinned night are the brief's own figures.
  const deep = pinned ? 102 : Math.round(asleep * (0.225 + wobble(SEED.sleep, seed + 33, 0.02)));
  const rem = pinned ? 84 : Math.round(asleep * (0.19 + wobble(SEED.sleep, seed + 41, 0.02)));

  const stages: Record<SleepStage, number> = {
    awake: awakeMinutes,
    light: asleep - deep - rem,
    deep,
    rem,
  };

  const weightTotals: Record<SleepStage, number> = { awake: 0, light: 0, deep: 0, rem: 0 };
  for (const slot of HYPNOGRAM) weightTotals[slot.stage] += slot.weight;

  const lastIndexOf: Record<SleepStage, number> = { awake: 0, light: 0, deep: 0, rem: 0 };
  HYPNOGRAM.forEach((slot, i) => {
    lastIndexOf[slot.stage] = i;
  });

  const spent: Record<SleepStage, number> = { awake: 0, light: 0, deep: 0, rem: 0 };
  const segments: SleepNight["segments"] = [];
  let cursor = 0;
  HYPNOGRAM.forEach((slot, i) => {
    const total = stages[slot.stage];
    const share =
      i === lastIndexOf[slot.stage]
        ? total - spent[slot.stage]
        : Math.round((total * slot.weight) / weightTotals[slot.stage]);
    spent[slot.stage] += share;
    if (share <= 0) return;
    segments.push({ stage: slot.stage, from: cursor, to: cursor + share });
    cursor += share;
  });

  // Time asleep against a 7h30m night, and how close bedtime sat to eleven. A
  // description of the record — which is why the UI never renders it as a grade.
  const durationScore = Math.min(1, asleep / 450);
  const consistency = 1 - Math.min(1, Math.abs(bedMinutes - 23 * 60) / 90);
  const quality = pinned ? 82 : Math.round(55 + durationScore * 30 + consistency * 13);

  return {
    date: dateKey(morning),
    bedtimeAt,
    wakeAt,
    totalMinutes,
    awakeMinutes,
    quality: Math.max(0, Math.min(100, quality)),
    stages,
    segments,
  };
}

// ---------------------------------------------------------------------------
// Chart plumbing
// ---------------------------------------------------------------------------

const UNITS: Record<MetricId, string> = {
  heartRate: "bpm",
  spo2: "%",
  pulseRate: "bpm",
  temperature: "°C",
};

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function gapsIn(points: SamplePoint[]): { from: number; to: number }[] {
  const gaps: { from: number; to: number }[] = [];
  let open: number | null = null;
  points.forEach((point, i) => {
    if (point.value === null && open === null) {
      open = points[i - 1]?.t ?? point.t;
    } else if (point.value !== null && open !== null) {
      gaps.push({ from: open, to: point.t });
      open = null;
    }
  });
  const last = points[points.length - 1];
  if (open !== null && last) gaps.push({ from: open, to: last.t });
  return gaps;
}

function xTicksFor(
  range: Range,
  points: SamplePoint[],
  now: number,
): { at: number; label: string }[] {
  const first = points[0]?.t;
  const last = points[points.length - 1]?.t;
  if (first === undefined || last === undefined) return [];

  if (range === "today") {
    const dayStart = startOfToday(now);
    return [6, 12, 18]
      .map((h) => ({ at: dayStart + h * HOUR, label: formatClock(dayStart + h * HOUR) }))
      .filter((tick) => tick.at >= first && tick.at <= last);
  }

  const ticks: { at: number; label: string }[] = [];
  if (range === "week") {
    for (let dayOff = 6; dayOff >= 0; dayOff -= 1) {
      const at = startOfDay(now, dayOff);
      if (at < first || at > last) continue;
      ticks.push({
        at,
        label: new Date(at).toLocaleDateString([], { weekday: "short" }).slice(0, 1),
      });
    }
    return ticks;
  }
  for (let dayOff = 28; dayOff >= 0; dayOff -= 7) {
    const at = startOfDay(now, dayOff);
    if (at < first || at > last) continue;
    ticks.push({
      at,
      label: new Date(at).toLocaleDateString([], { day: "numeric", month: "short" }),
    });
  }
  return ticks;
}

/**
 * The band's charge, as a function of the time of day.
 *
 * Deterministic like everything else in this file — a charge that wandered on
 * `Math.random()` would tick up and down inside one sitting, which is the one
 * thing a battery reading never does. It runs from a full charge at 7am down to
 * about 28% by midnight, which is the shape of a band that is charged
 * overnight. A real integration reads this off the device and deletes the
 * function; the field it fills is optional for exactly that reason.
 */
function batteryAt(now: number): number {
  const hour = (now - startOfToday(now)) / HOUR;
  // Before the morning charge comes off, the band is still on the cradle.
  const sinceCharge = hour < 7 ? hour + 17 : hour - 7;
  return Math.max(5, Math.round(100 - sinceCharge * 3));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export class MockSensorService implements SensorService {
  #listeners = new Set<(state: SensorState) => void>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #firstRead: ReturnType<typeof setTimeout> | null = null;
  #tick = 0;
  #scenario: Scenario = { status: "connected", temperature: true, sleep: true };
  #state: SensorState = {
    source: "band",
    status: "syncing",
    lastSyncedAt: null,
    snapshot: null,
    loading: true,
    availability: { temperature: true, sleep: true },
    anomaly: null,
  };
  /** Kept so a disconnected device shows its last reading rather than a zero. */
  #lastGood: SensorSnapshot | null = null;

  getState(): SensorState {
    return this.#state;
  }

  subscribe(listener: (state: SensorState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  start(): () => void {
    if (this.#timer === null) {
      // The first read is a round trip rather than an instant. The skeletons in
      // the UI are the honest state of a feed that has not answered yet, and
      // they only get to be seen if the mock actually takes a moment.
      this.#firstRead = setTimeout(() => this.#emit({ settled: true }), 700);
      this.#timer = setInterval(() => {
        this.#tick += 1;
        this.#emit({});
      }, LIVE_TICK_MS);
    }
    return () => {
      this.stop();
    };
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    if (this.#firstRead !== null) clearTimeout(this.#firstRead);
    this.#timer = null;
    this.#firstRead = null;
  }

  async refresh(): Promise<void> {
    if (this.#scenario.status === "no-device") return;
    this.#state = { ...this.#state, status: "syncing" };
    this.#publish();
    await delay(900);
    this.#scenario = { ...this.#scenario, status: "connected" };
    this.#emit({ settled: true, synced: true });
  }

  async reconnect(): Promise<void> {
    this.#state = { ...this.#state, status: "syncing" };
    this.#publish();
    await delay(1300);
    this.#scenario = { ...this.#scenario, status: "connected" };
    this.#emit({ settled: true, synced: true });
  }

  setScenario(patch: Partial<Scenario>): void {
    this.#scenario = { ...this.#scenario, ...patch };
    this.#emit({ settled: true });
  }

  series(metric: MetricId, range: Range): Series {
    const now = Date.now();
    const points: SamplePoint[] = [];

    if (range === "today") {
      const dayStart = startOfToday(now);
      const gapFrom = dayStart + TODAY_GAP.fromHour * HOUR;
      const gapTo = dayStart + TODAY_GAP.toHour * HOUR;
      for (let t = dayStart; t <= now; t += 15 * MINUTE) {
        const missing = t >= gapFrom && t < gapTo;
        points.push({ t, value: missing ? null : round1(sampleAt(metric, now, t)) });
      }
    } else if (range === "week") {
      // Four-hourly across seven days: enough shape to read a day inside a week.
      for (let dayOff = 6; dayOff >= 0; dayOff -= 1) {
        const dayStart = startOfDay(now, dayOff);
        for (let h = 0; h < 24; h += 4) {
          const t = dayStart + h * HOUR;
          if (t > now) break;
          points.push({ t, value: round1(sampleAt(metric, now, t)) });
        }
      }
    } else {
      // Daily means across thirty days, with one day missing — a month of
      // unbroken data would be its own kind of fiction.
      for (let dayOff = 29; dayOff >= 0; dayOff -= 1) {
        const dayStart = startOfDay(now, dayOff);
        if (dayOff === MONTH_GAP_DAY_OFFSET) {
          points.push({ t: dayStart, value: null });
          continue;
        }
        const hours: number[] = [];
        for (let h = 0; h < 24; h += 2) {
          const t = dayStart + h * HOUR;
          if (t > now) break;
          hours.push(sampleAt(metric, now, t));
        }
        const avg = mean(hours);
        points.push({ t: dayStart, value: avg === null ? null : round1(avg) });
      }
    }

    const values = points.map((p) => p.value).filter((v): v is number => v !== null);

    return {
      points,
      min: values.length > 0 ? Math.min(...values) : null,
      max: values.length > 0 ? Math.max(...values) : null,
      average: mean(values),
      unit: UNITS[metric],
      xTicks: xTicksFor(range, points, now),
      gaps: gapsIn(points),
    };
  }

  activity(range: Range): ActivityView {
    const now = Date.now();
    const count = range === "today" ? 1 : range === "week" ? 7 : 30;
    const days: ActivityDay[] = [];
    for (let dayOff = count - 1; dayOff >= 0; dayOff -= 1)
      days.push(this.#activityDay(now, dayOff));
    const today = days[days.length - 1] ?? this.#activityDay(now, 0);
    return { range, today, days };
  }

  sleepNights(count: number): (SleepNight | null)[] {
    const now = Date.now();
    const nights: (SleepNight | null)[] = [];
    for (let off = 0; off < count; off += 1) {
      if (off === 0 && !this.#scenario.sleep) {
        nights.push(null);
        continue;
      }
      // A night the band spent on its charger. The record has a hole in it, and
      // the UI has to say so rather than draw a bar of height zero.
      nights.push(off === SLEEP_GAP_NIGHT_OFFSET ? null : buildNight(now, off));
    }
    return nights;
  }

  lastNight(): SleepNight | null {
    return this.#scenario.sleep ? buildNight(Date.now(), 0) : null;
  }

  trends(): Trend[] {
    const now = Date.now();

    const hrThis = this.#weekAverage("heartRate", 0);
    const hrLast = this.#weekAverage("heartRate", 7);
    const hrDelta = hrThis !== null && hrLast !== null ? hrThis - hrLast : null;

    const stepsThis = averageSteps(now, 0);
    const stepsLast = averageSteps(now, 7);
    const stepsPct = stepsLast > 0 ? ((stepsThis - stepsLast) / stepsLast) * 100 : 0;

    const nights = this.sleepNights(7).filter((n): n is SleepNight => n !== null);
    const sleepAvg = mean(nights.map((n) => n.totalMinutes));

    const spo2Avg = this.#weekAverage("spo2", 0);

    return [
      {
        id: "heartRate",
        label: "Heart rate",
        value: hrThis === null ? "—" : `${Math.round(hrThis)} bpm`,
        note:
          hrDelta === null || Math.abs(hrDelta) < 1
            ? "Average this week"
            : `${Math.abs(Math.round(hrDelta))} bpm ${hrDelta < 0 ? "lower" : "higher"} than last week`,
        direction: hrDelta === null || Math.abs(hrDelta) < 1 ? "flat" : hrDelta < 0 ? "down" : "up",
      },
      {
        id: "steps",
        label: "Steps",
        value: `${Math.round(stepsThis).toLocaleString()} a day`,
        note:
          Math.abs(stepsPct) < 2
            ? "About the same as last week"
            : `${Math.abs(Math.round(stepsPct))}% ${stepsPct > 0 ? "more" : "fewer"} than last week`,
        direction: Math.abs(stepsPct) < 2 ? "flat" : stepsPct > 0 ? "up" : "down",
      },
      {
        id: "sleep",
        label: "Sleep",
        value: sleepAvg === null ? "—" : formatDuration(Math.round(sleepAvg)),
        note: "Average this week",
        direction: "flat",
      },
      {
        id: "spo2",
        label: "SpO₂",
        value: spo2Avg === null ? "—" : `${Math.round(spo2Avg)}%`,
        note: "Average of your recent readings",
        direction: "flat",
      },
    ];
  }

  // -- internals -----------------------------------------------------------

  #liveSnapshot(now: number): SensorSnapshot {
    const tick = this.#tick;
    const lift = liftAt(tick);
    const heartRate = heartRateAt(now, now) + wobble(SEED.live, tick, 1.4) + lift;
    // Pulse follows the same heart, so it inherits the deviation. A wrist pulse
    // that stayed at 72 while the chest read 91 would be a broken mock.
    const pulseRate = pulseAt(now, now) + wobble(SEED.live, tick + 977, 1) + lift * 0.92;
    // SpO2 moves on its own slower clock: a new figure every fourth tick.
    const spo2 = spo2At(now) + wobble(SEED.live, Math.floor(tick / 4) + 401, 0.3);

    const steps = this.#stepsNow(now);
    const night = this.#scenario.sleep ? buildNight(now, 0) : null;

    return {
      heartRate: Math.round(heartRate),
      pulseRate: Math.round(pulseRate),
      spo2: Math.round(spo2),
      steps,
      // Zero here is never read as a reading: `availability.sleep` is false in
      // exactly this case, and the sleep card renders its empty state instead.
      sleepDuration: night?.totalMinutes ?? 0,
      sleepQuality: night?.quality ?? 0,
      ...(this.#scenario.temperature
        ? { temperature: Math.round(temperatureAt(now) * 10) / 10 }
        : {}),
      distance: Math.round(steps * STRIDE_KM * 10) / 10,
      activeMinutes: Math.round(steps / STEPS_PER_ACTIVE_MINUTE),
      timestamp: now,
    };
  }

  /** Cumulative steps at this moment of today, plus the walking done since load. */
  #stepsNow(now: number): number {
    const hour = (now - startOfToday(now)) / HOUR;
    const walked = Math.round(stepsForDay(now, 0) * atHour(STEP_CURVE, hour));
    // Steps are slow-changing: a few per tick while the day is awake, none at
    // night. A step count climbing at three in the morning would be a tell.
    const awake = hour > 6.5 && hour < 22.5;
    return walked + (awake ? Math.round(this.#tick * 1.6) : 0);
  }

  #activityDay(now: number, dayOff: number): ActivityDay {
    const dayStart = startOfDay(now, dayOff);
    const isToday = dayOff === 0;
    const dayTotal = stepsForDay(now, dayOff);
    const nowHour = (now - startOfToday(now)) / HOUR;

    const hourly: (number | null)[] = [];
    for (let h = 0; h < 24; h += 1) {
      if (isToday && h > Math.floor(nowHour)) {
        // The hours that have not happened yet are unknown, not zero.
        hourly.push(null);
        continue;
      }
      const upto = isToday && h === Math.floor(nowHour) ? nowHour : h + 1;
      const share = atHour(STEP_CURVE, upto) - atHour(STEP_CURVE, h);
      hourly.push(Math.max(0, Math.round(dayTotal * share)));
    }

    const steps = isToday
      ? this.#stepsNow(now)
      : hourly.reduce<number>((sum, hour) => sum + (hour ?? 0), 0);

    return {
      date: dateKey(dayStart),
      steps,
      goal: STEP_GOAL,
      distanceKm: Math.round(steps * STRIDE_KM * 10) / 10,
      activeMinutes: Math.round(steps / STEPS_PER_ACTIVE_MINUTE),
      hourly,
    };
  }

  #emit(opts: { settled?: boolean; synced?: boolean }): void {
    const now = Date.now();
    const status: ConnectionState = this.#scenario.status;
    const loading = opts.settled ? false : this.#state.loading;

    let snapshot: SensorSnapshot | null;
    if (status === "no-device") {
      snapshot = null;
    } else if (status === "disconnected") {
      // Nothing is arriving, so the last reading stands and its own timestamp
      // labels it stale. It is not replaced with zeroes.
      snapshot = this.#lastGood;
    } else if (loading) {
      snapshot = null;
    } else {
      snapshot = this.#liveSnapshot(now);
      this.#lastGood = snapshot;
    }

    const lastSyncedAt =
      status === "no-device"
        ? null
        : status === "disconnected"
          ? (this.#state.lastSyncedAt ?? now - 18 * MINUTE)
          : (status === "connected" && !loading) || opts.synced
            ? now
            : this.#state.lastSyncedAt;

    this.#state = {
      source: "band",
      status,
      lastSyncedAt,
      snapshot,
      loading,
      // No band paired means no battery to report, and the row disappears. A
      // disconnected band still has a last-known charge, which is the useful
      // thing to show beside "last synced 18 min ago".
      ...(status === "no-device" ? {} : { batteryPercent: batteryAt(now) }),
      availability: { temperature: this.#scenario.temperature, sleep: this.#scenario.sleep },
      anomaly: snapshot !== null && status === "connected" ? this.#anomalyFor(snapshot) : null,
    };
    this.#publish();
  }

  #publish(): void {
    for (const listener of this.#listeners) listener(this.#state);
  }

  /**
   * One comparison: this reading against the average of the same reading over
   * the past week. Not a band, not a threshold, and it says nothing about what
   * to do next.
   */
  #anomalyFor(snapshot: SensorSnapshot): Anomaly | null {
    const recent = this.#recentAverage("heartRate");
    const now = snapshot.heartRate;
    if (recent === null || now === null || now < recent + 12) return null;
    return {
      metric: "heartRate",
      value: now,
      unit: "bpm",
      headline: "Higher than your recent average",
      detail: `Now ${now} bpm · your recent average is ${Math.round(recent)} bpm`,
    };
  }

  #recentAverage(metric: MetricId): number | null {
    const now = Date.now();
    const values: number[] = [];
    for (let dayOff = 1; dayOff <= 7; dayOff += 1) {
      const dayStart = startOfDay(now, dayOff);
      for (let h = 0; h < 24; h += 1) values.push(sampleAt(metric, now, dayStart + h * HOUR));
    }
    return mean(values);
  }

  /** Mean of `metric` across the seven days starting `offset` days back. */
  #weekAverage(metric: MetricId, offset: number): number | null {
    const now = Date.now();
    const values: number[] = [];
    for (let dayOff = offset; dayOff < offset + 7; dayOff += 1) {
      const dayStart = startOfDay(now, dayOff);
      for (let h = 0; h < 24; h += 2) {
        const t = dayStart + h * HOUR;
        if (t > now) break;
        values.push(sampleAt(metric, now, t));
      }
    }
    return mean(values);
  }
}

/** One feed per tab. Swapping in a real wearable API replaces this line. */
export const mockSensorService: SensorService = new MockSensorService();
