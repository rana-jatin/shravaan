/**
 * The fall detector's last fifteen seconds on this device, read for the live
 * graph (`GET /api/cap/fall/live`, ai/src/capabilities/fall.ts).
 *
 * WHAT IT CARRIES: total acceleration at 50 Hz, every window the detector
 * scored with whether it fired, and any fall in the span. No probability: the
 * server never has one to send (pi/pi_client/fall/serve.py), and a window is
 * drawn as flagged or not, which is the detector's decision, the same rule as
 * the fall card.
 *
 * ON THIS PHONE'S CLOCK. The server stamps everything on its own clock and
 * sends its `now`; every time here is shifted by the difference, as
 * `parseFall` does, so "two seconds ago" means two seconds ago on this screen
 * however far the two clocks disagree.
 *
 * Pure, so `test/fall-live.test.ts` runs it without a server.
 */

import type { FallDetectorState } from "../types/sensors.ts";

export const FALL_LIVE_PATH = "/api/cap/fall/live";

/** `a: null` breaks the line: the detector started again, or batches never came. */
export type LivePoint = { t: number; a: number | null };
export type LiveWindow = { start: number; end: number; fire: boolean };

export type FallLiveView = {
  state: FallDetectorState;
  model: string | null;
  spanMs: number;
  /** Oldest first. */
  trace: LivePoint[];
  /** Oldest first. */
  windows: LiveWindow[];
  /** Newest first. */
  falls: number[];
  /** When this was read: the right-hand edge of the graph. */
  at: number;
};

const STATES: readonly FallDetectorState[] = [
  "watching",
  "starting",
  "not_answering",
  "refused",
  "no_motion",
];

/**
 * Longer than this between two values is batches that never arrived (the
 * server drops them when the detector falls behind), and the line breaks
 * rather than drawing a straight line across motion nobody measured.
 * Five values at 50 Hz: wider than the jitter in when batches arrive.
 */
const BREAK_MS = 100;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The route's body, checked. `null` for anything else, which draws an error, not a graph. */
export function parseFallLive(body: unknown, phoneNow: number): FallLiveView | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const serverNow = num(b["now"]);
  const spanMs = num(b["span_ms"]);
  const state = b["state"];
  const model = b["model"];
  if (serverNow === null || spanMs === null || spanMs <= 0) return null;
  if (typeof state !== "string" || !STATES.includes(state as FallDetectorState)) return null;
  if (model !== null && typeof model !== "string") return null;
  if (!Array.isArray(b["trace"]) || !Array.isArray(b["windows"]) || !Array.isArray(b["falls"])) {
    return null;
  }
  const shift = phoneNow - serverNow;

  const trace: LivePoint[] = [];
  for (const raw of b["trace"] as unknown[]) {
    const seg = (raw ?? {}) as Record<string, unknown>;
    const end = num(seg["end"]);
    const hz = num(seg["hz"]);
    const values = seg["values"];
    if (end === null || hz === null || hz <= 0 || !Array.isArray(values)) return null;
    const step = 1000 / hz;
    values.forEach((v, k) => {
      const a = num(v);
      if (a === null) return;
      const t = end - (values.length - 1 - k) * step + shift;
      const last = trace[trace.length - 1];
      const broke = k === 0 && (seg["restarted"] === true || (last && t - last.t > BREAK_MS));
      if (broke && last && last.a !== null) trace.push({ t: (last.t + t) / 2, a: null });
      trace.push({ t, a });
    });
  }

  const windows: LiveWindow[] = [];
  for (const raw of b["windows"] as unknown[]) {
    const w = (raw ?? {}) as Record<string, unknown>;
    const start = num(w["start"]);
    const end = num(w["end"]);
    if (start === null || end === null || typeof w["fire"] !== "boolean") return null;
    windows.push({ start: start + shift, end: end + shift, fire: w["fire"] });
  }

  const falls: number[] = [];
  for (const raw of b["falls"] as unknown[]) {
    const at = num((raw as Record<string, unknown> | null)?.["at"]);
    if (at !== null) falls.push(at + shift);
  }
  falls.sort((x, y) => y - x);

  return {
    state: state as FallDetectorState,
    model,
    spanMs,
    trace,
    windows,
    falls,
    at: phoneNow,
  };
}

/**
 * The row a window's bar sits in. From its start time on the 0.48 s grid, not
 * its place in the list, so a bar stays in its row as the graph scrolls and
 * older windows drop off the front.
 */
export function laneOf(w: LiveWindow, lanes: number, stepMs = 480): number {
  return ((Math.round(w.start / stepMs) % lanes) + lanes) % lanes;
}
