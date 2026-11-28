/**
 * Each fall the detector reported on this device, with the seconds around it
 * and why it fired (`GET /api/cap/fall/moments`, ai/src/capabilities/fall.ts).
 *
 * WHAT IT CARRIES: total acceleration at 50 Hz from four seconds before the
 * fall to five after, as the model read it; every window scored in that span,
 * flagged or not; the window the fall was reported on; and why that window
 * fired, which the fall service works out by scoring it again with each part
 * of it made to look like everyday movement (pi/pi_client/fall/reasons.py).
 * No probability, there or here: a reason is a decision of the same kind as
 * "flagged", which is the rule the fall card keeps.
 *
 * TIMES ARE FROM THE FALL. A moment's `at` is put on this phone's clock (the
 * server sends its own `now`, as for the fall card), and everything inside the
 * moment is milliseconds from `at`, which is what the chart's axis is.
 *
 * Pure, so `test/fall-moments.test.ts` runs it without a server.
 */

import { FEATURE_TEXT } from "./fallWindows.ts";

export const FALL_MOMENTS_PATH = "/api/cap/fall/moments";

/** The parts the fall service groups the model's 41 measurements into. */
export const FALL_PARTS = [
  "impact",
  "free_fall",
  "sequence",
  "rotation",
  "orientation",
  "movement",
] as const;
export type FallPart = (typeof FALL_PARTS)[number];

export const FALL_EFFECTS = ["needed", "counted", "barely", "against"] as const;
export type FallEffect = (typeof FALL_EFFECTS)[number];

export type FallEvidence = {
  name: string;
  value: number;
  /** The middle half of SisFall's fall windows. */
  falls: [number, number];
  /** Nine in ten of SisFall's everyday windows measure at most this. */
  everyday: number;
};

export type FallWhy = {
  /** Every part, the one the model leaned on most first. */
  reasons: { part: FallPart; effect: FallEffect }[];
  evidence: FallEvidence[];
};

/** `a: null` breaks the line: the detector started again, or batches never came. */
export type MomentPoint = { t: number; a: number | null };
export type MomentWindow = { start: number; end: number; fire: boolean };

export type FallMomentView = {
  /** When, on this phone's clock: the middle of the window the fall was reported on. */
  at: number;
  /** Ms from `at`. Null from a fall service from before reasons. */
  window: { start: number; end: number } | null;
  why: FallWhy | null;
  /** False while the seconds after the fall are still arriving. */
  complete: boolean;
  /** Ms from `at`, oldest first. */
  trace: MomentPoint[];
  /** Ms from `at`, oldest first. */
  windows: MomentWindow[];
};

export type FallMomentsView = {
  model: string | null;
  beforeMs: number;
  afterMs: number;
  /** Newest first. */
  moments: FallMomentView[];
};

/**
 * Longer than this between two values is batches that never arrived (the
 * server drops them when the detector falls behind), and the line breaks
 * rather than drawing a straight line across motion nobody measured.
 * Five values at 50 Hz: wider than the jitter in when batches arrive.
 */
const BREAK_MS = 100;

/** pi/pi_client/fall/detector.py MARGIN_S: a window is scored once half a second past its end has arrived. */
export const REPORT_DELAY_MS = 500;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/** The route's body, checked. `null` for anything else, which shows an error, not a chart. */
export function parseFallMoments(body: unknown, phoneNow: number): FallMomentsView | null {
  const b = record(body);
  const serverNow = num(b["now"]);
  const beforeMs = num(b["before_ms"]);
  const afterMs = num(b["after_ms"]);
  const model = b["model"];
  if (serverNow === null || beforeMs === null || afterMs === null) return null;
  if (beforeMs <= 0 || afterMs <= 0) return null;
  if (model !== null && typeof model !== "string") return null;
  if (!Array.isArray(b["moments"])) return null;

  const moments: FallMomentView[] = [];
  for (const raw of b["moments"] as unknown[]) {
    const m = parseMoment(record(raw));
    if (m === null) return null;
    moments.push({ ...m, at: m.at + phoneNow - serverNow });
  }
  moments.sort((x, y) => y.at - x.at);
  return { model, beforeMs, afterMs, moments };
}

function parseMoment(m: Record<string, unknown>): FallMomentView | null {
  const at = num(m["at"]);
  if (at === null || typeof m["complete"] !== "boolean") return null;
  if (!Array.isArray(m["trace"]) || !Array.isArray(m["windows"])) return null;

  let window: FallMomentView["window"] = null;
  if (m["window"] !== null && m["window"] !== undefined) {
    const start = num(record(m["window"])["start"]);
    const end = num(record(m["window"])["end"]);
    if (start === null || end === null || end < start) return null;
    window = { start: start - at, end: end - at };
  }

  const why = m["why"] === null || m["why"] === undefined ? null : parseWhy(record(m["why"]));
  if (why === undefined) return null;

  const trace: MomentPoint[] = [];
  for (const raw of m["trace"] as unknown[]) {
    const seg = record(raw);
    const end = num(seg["end"]);
    const hz = num(seg["hz"]);
    const values = seg["values"];
    if (end === null || hz === null || hz <= 0 || !Array.isArray(values)) return null;
    const step = 1000 / hz;
    values.forEach((v, k) => {
      const a = num(v);
      if (a === null) return;
      const t = end - (values.length - 1 - k) * step - at;
      const last = trace[trace.length - 1];
      const broke = k === 0 && (seg["restarted"] === true || (last && t - last.t > BREAK_MS));
      if (broke && last && last.a !== null) trace.push({ t: (last.t + t) / 2, a: null });
      trace.push({ t, a });
    });
  }

  const windows: MomentWindow[] = [];
  for (const raw of m["windows"] as unknown[]) {
    const w = record(raw);
    const start = num(w["start"]);
    const end = num(w["end"]);
    if (start === null || end === null || typeof w["fire"] !== "boolean") return null;
    windows.push({ start: start - at, end: end - at, fire: w["fire"] });
  }
  windows.sort((x, y) => x.start - y.start);

  return { at, window, why, complete: m["complete"], trace, windows };
}

/** undefined for malformed, as the server's own parser treats it. */
function parseWhy(w: Record<string, unknown>): FallWhy | undefined {
  if (!Array.isArray(w["reasons"]) || !Array.isArray(w["evidence"])) return undefined;
  const why: FallWhy = { reasons: [], evidence: [] };
  for (const raw of w["reasons"] as unknown[]) {
    const { part, effect } = record(raw);
    if (!FALL_PARTS.includes(part as FallPart) || !FALL_EFFECTS.includes(effect as FallEffect)) {
      return undefined;
    }
    why.reasons.push({ part: part as FallPart, effect: effect as FallEffect });
  }
  for (const raw of w["evidence"] as unknown[]) {
    const e = record(raw);
    const value = num(e["value"]);
    const everyday = num(e["everyday"]);
    const falls = e["falls"];
    if (typeof e["name"] !== "string" || value === null || everyday === null) return undefined;
    if (!Array.isArray(falls) || falls.length !== 2) return undefined;
    const lo = num(falls[0]);
    const hi = num(falls[1]);
    if (lo === null || hi === null) return undefined;
    why.evidence.push({ name: e["name"], value, falls: [lo, hi], everyday });
  }
  return why;
}

/**
 * The row a window's bar sits in. From its start time on the 0.48 s grid, so
 * neighbouring windows, which overlap, never share a row.
 */
export function laneOf(w: MomentWindow, lanes: number, stepMs = 480): number {
  return ((Math.round(w.start / stepMs) % lanes) + lanes) % lanes;
}

// ─── The reasons, in words ──────────────────────────────────────────────────

/**
 * What each part is, in words, and which of the window's measurements are
 * printed under it. The model reads 41; these are the ones a person can find
 * on the chart above. Movement overall has none on purpose: it is thirteen
 * measurements of the whole two seconds, and no one number stands for it.
 */
export const PART_COPY: Record<FallPart, { title: string; about: string; shows: string[] }> = {
  orientation: {
    title: "Tilt",
    about: "How far the device turned within the window, and how far from upright it ended.",
    shows: ["orient_change_deg", "tilt_end_deg"],
  },
  movement: {
    title: "Movement overall",
    about:
      "How much the motion varied across the two seconds, and how much of it was sideways: 13 of the model's 41 measurements, none of them one moment.",
    shows: [],
  },
  rotation: {
    title: "Rotation",
    about: "How fast the device spun.",
    shows: ["gyr_max"],
  },
  impact: {
    title: "Impact",
    about:
      "The hardest jolt: its peak, how long it stayed over 2 g, how sharply it arrived, and the peaks along each axis.",
    shows: ["smv_max", "n_above_impact", "jerk_max"],
  },
  free_fall: {
    title: "Free fall",
    about: "Whether the device was briefly weightless, under 0.6 g, as a body is while it drops.",
    shows: ["smv_min", "n_below_freefall"],
  },
  sequence: {
    title: "Drop, then impact",
    about: "Whether the lowest moment came before the hardest jolt, as it does in a fall.",
    shows: [],
  },
};

export const EFFECT_COPY: Record<FallEffect, { label: string; detail: string }> = {
  needed: {
    label: "Needed",
    detail: "Had this part looked like everyday movement, the window would not have been flagged.",
  },
  counted: {
    label: "Counted",
    detail: "Pushed toward a fall, but the window would have been flagged without it.",
  },
  barely: {
    label: "Barely counted",
    detail: "The model hardly noticed it, either way.",
  },
  against: {
    label: "Pushed against",
    detail: "Looked less like a fall than everyday movement does; flagged in spite of it.",
  },
};

/** "the tilt and the movement overall" */
function listOf(parts: FallPart[]): string {
  const names = parts.map((p) => PART_COPY[p].title.toLowerCase());
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** One sentence: what the flag rested on. */
export function summarise(why: FallWhy): string {
  const by = (e: FallEffect) => why.reasons.filter((r) => r.effect === e).map((r) => r.part);
  const needed = by("needed");
  const counted = by("counted");
  if (needed.length > 0) {
    const lead =
      needed.length === 1
        ? `Flagged on the ${listOf(needed)}: without it, the window would not have been flagged.`
        : `Flagged on the ${listOf(needed)}: without any one of them, the window would not have been flagged.`;
    return counted.length > 0 ? `${lead} The ${listOf(counted)} counted too.` : lead;
  }
  if (counted.length === 1) {
    return `No one part decided it. The ${listOf(counted)} pushed toward a fall, and the window would still have been flagged without it.`;
  }
  if (counted.length > 1) {
    return `No one part decided it. The ${listOf(counted)} each pushed toward a fall, and the window would still have been flagged without any one of them.`;
  }
  return "No one part decided it: the window would still have been flagged with any one of them looking like everyday movement.";
}

const extraText: Record<string, { label: string; unit: string; decimals: number }> = {
  jerk_max: { label: "Sharpest change", unit: "g/s", decimals: 0 },
};

function textOf(name: string) {
  return extraText[name] ?? FEATURE_TEXT[name];
}

/** "4.97 g", "92°", "6 of 100"; just the number with `unit` false. */
function format(name: string, v: number, unit = true): string {
  const text = textOf(name);
  if (!text) return v.toFixed(2);
  const n = v.toFixed(text.decimals);
  if (!unit) return n;
  if (text.unit === "°") return `${n}°`;
  return `${n} ${text.unit}`;
}

/**
 * The measurements printed under a part, each beside SisFall's usual values.
 * The order-of-events part is a sentence rather than a number, from the two
 * measurements it is made of.
 */
export function evidenceFor(
  part: FallPart,
  why: FallWhy,
): { label: string; value: string; context: string | null }[] {
  const get = (name: string) => why.evidence.find((e) => e.name === name);
  if (part === "sequence") {
    const before = get("min_before_max");
    const gap = get("min_to_max_s");
    if (!before || !gap) return [];
    const s = Math.abs(gap.value).toFixed(2);
    return [
      {
        label: before.value >= 0.5 ? "The lowest moment came first" : "The hardest jolt came first",
        value: `${s} s apart`,
        context: null,
      },
    ];
  }
  return PART_COPY[part].shows.flatMap((name) => {
    const e = get(name);
    const text = textOf(name);
    if (!e || !text) return [];
    const [lo, hi] = e.falls;
    return [
      {
        label: text.label,
        value: format(name, e.value),
        context: `SisFall falls ${format(name, lo, false)}–${format(name, hi)} · everyday ≤ ${format(name, e.everyday)}, 9 in 10`,
      },
    ];
  });
}
