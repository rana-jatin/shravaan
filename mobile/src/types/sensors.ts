/**
 * The contract between the sensor feed and every component that draws it.
 *
 * `SensorService` is the seam. Everything in `components/` and `screens/` reads
 * this interface and nothing else, so swapping `mockSensorService` for a real
 * wearable API is one new implementation and one line in `useSensorData` — the
 * same injectable-boundary rule the rest of this repo follows for providers.
 *
 * Two shapes in here are load-bearing for honesty rather than for rendering:
 *
 *  - A missing reading is `null`, never `0`. A sample point carries
 *    `value: number | null` so a gap in the record renders as a gap rather than
 *    a plunge to zero, and a card can say "no data" instead of "0 bpm".
 *  - Nothing here carries a severity, a band, or a verdict. An `Anomaly` is a
 *    comparison against this person's own recent readings, phrased as one; it is
 *    not a judgement about the reading, and there is no field in which one could
 *    be smuggled to the UI.
 */

/** A vital with a live value, its own detail view, and a place in the grid. */
export type MetricId = "heartRate" | "spo2" | "pulseRate" | "temperature";

export type Range = "today" | "week" | "month";

export type ConnectionState = "connected" | "syncing" | "disconnected" | "no-device";

/**
 * Where the readings come from. A band measures the vitals; a phone measures
 * only how it moves, so a phone feed has no heart rate, SpO₂, pulse,
 * temperature or sleep, and the screen says that plainly rather than drawing
 * dashes that read as "waiting" (docs/09 step 7.4).
 */
export type SensorSource = "band" | "phone";

/**
 * The snapshot shape the brief specifies. Units: see each field. A vital is
 * `null` where the source cannot measure it at all: a phone has no sensor
 * for any of them. Never a zero.
 */
export type SensorSnapshot = {
  /** % */
  spo2: number | null;
  /** bpm */
  heartRate: number | null;
  /** bpm */
  pulseRate: number | null;
  /** count, today, cumulative */
  steps: number;
  /** minutes, last night */
  sleepDuration: number | null;
  /** 0–100, last night */
  sleepQuality: number | null;
  /** °C — absent when the paired device has no skin-temperature sensor */
  temperature?: number;
  /** km, today */
  distance?: number;
  /** minutes, today */
  activeMinutes?: number;
  timestamp: number;
};

/** One point on a chart. `value: null` means "no reading", which is not zero. */
export type SamplePoint = { t: number; value: number | null };

export type Series = {
  points: SamplePoint[];
  /** Over the points that have a value. `null` when none do. */
  min: number | null;
  max: number | null;
  average: number | null;
  unit: string;
  /** Where to label the x axis, in the same units as `t`. */
  xTicks: { at: number; label: string }[];
  /** Spans with no reading, so a chart can shade them. */
  gaps: { from: number; to: number }[];
};

export type SleepStage = "awake" | "light" | "deep" | "rem";

export type SleepNight = {
  /** Local date the night is filed under — the morning it ended. */
  date: string;
  bedtimeAt: number;
  wakeAt: number;
  /** Time asleep: total in bed less time awake. */
  totalMinutes: number;
  awakeMinutes: number;
  /** 0–100. A consistency-and-duration score over the mock record, not a grade. */
  quality: number;
  stages: Record<SleepStage, number>;
  /** The hypnogram, in minutes from `bedtimeAt`. */
  segments: { stage: SleepStage; from: number; to: number }[];
};

export type ActivityDay = {
  date: string;
  steps: number;
  goal: number;
  distanceKm: number;
  activeMinutes: number;
  /** 24 entries, steps per hour. `null` past the current hour of today. */
  hourly: (number | null)[];
};

export type ActivityView = {
  range: Range;
  today: ActivityDay;
  /** Newest last. One entry for today; seven for a week; thirty for a month. */
  days: ActivityDay[];
};

/**
 * "Different from your recent readings" — a comparison, deliberately not a
 * classification. `headline` goes on the card, `detail` under it, and both are
 * reviewed copy rather than an interpolated template, so a number can never
 * land inside a sentence that reads as advice.
 */
export type Anomaly = {
  metric: MetricId;
  value: number;
  unit: string;
  headline: string;
  detail: string;
};

export type Trend = {
  id: string;
  label: string;
  /** The figure, formatted. e.g. "7h 35m", "98%". */
  value: string;
  /** How it compares with the previous window, in words. */
  note: string;
  direction: "up" | "down" | "flat";
};

export type Availability = {
  /** The paired device reports skin temperature. */
  temperature: boolean;
  /** There is a sleep record for last night. */
  sleep: boolean;
};

export type SensorState = {
  source: SensorSource;
  status: ConnectionState;
  lastSyncedAt: number | null;
  /**
   * The band's own charge, 0–100. OPTIONAL, and absent rather than zero when the
   * paired device does not report one — the device sheet drops the row instead
   * of printing "0%", which would read as a flat battery rather than as a
   * missing field. The same "a gap is not a zero" rule the sample points keep.
   */
  batteryPercent?: number;
  /** `null` before the first read completes, and when no device is paired. */
  snapshot: SensorSnapshot | null;
  /** True only for the very first read, which is what draws skeletons. */
  loading: boolean;
  availability: Availability;
  anomaly: Anomaly | null;
};

/** What the ⋮ menu can force, so every state in the brief is reachable by hand. */
export type Scenario = {
  status: ConnectionState;
  temperature: boolean;
  sleep: boolean;
};

export interface SensorService {
  getState(): SensorState;
  subscribe(listener: (state: SensorState) => void): () => void;
  /** Begin live ticking. Returns the stop function; safe to call twice. */
  start(): () => void;
  /** Pull-to-refresh and "sync now": a short round trip, then a fresh reading. */
  refresh(): Promise<void>;
  reconnect(): Promise<void>;
  setScenario(patch: Partial<Scenario>): void;
  series(metric: MetricId, range: Range): Series;
  activity(range: Range): ActivityView;
  /** Newest first. An entry is `null` where the record has no night. */
  sleepNights(count: number): (SleepNight | null)[];
  lastNight(): SleepNight | null;
  trends(): Trend[];
}
