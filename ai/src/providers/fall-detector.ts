/**
 * The fall model, from this side: a process on this machine that runs it.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY ANOTHER PROCESS. The model is a pickled scikit-learn ensemble, and its
 * preprocessing is SisFall_model/src/preprocess.py: one implementation, which
 * the Pi imports rather than copies. Scoring it in Node would mean a second
 * copy of the decimation filter, the window grid and every feature, which is
 * how a detector quietly stops computing what it was trained on. So a device's
 * frames go to `python -m pi_client.fall.serve`, which runs the Pi's own
 * streaming detector over that same code, and only the verdicts come back.
 *
 * WHAT GOES OUT is the device's frames as it sent them, under an id for the
 * connection they arrived on. Not the person's uid: the service needs to know
 * which frames follow which, and nothing about whose they are.
 *
 * WHAT COMES BACK is when each fall was, the window it was reported on, and why
 * that window fired: which parts of it the model leaned on, each as a decision
 * (pi/pi_client/fall/reasons.py), and its measurements beside SisFall's usual
 * ones. And, for the seconds the phone draws around a fall, each window scored
 * in the batch, as a span and a yes or no, and the total acceleration those
 * windows read, the model's own 50 Hz signal (pi/pi_client/fall/detector.py
 * says why not the raw frames). The probability stays in that process's log,
 * the same rule that keeps the Pi's in `raw_payload` (docs/adr/0014). An older
 * service sends some of this or none of it, and what it leaves out reads as
 * absent rather than as broken.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { HttpFetch } from "@sp-i/shared/providers/http.ts";

/** One `motion` message, under the connection it came on. */
export type MotionBatch = { stream: string; seq: number; hz: number; frames: string };

export type ScoreResult = {
  /** The artifact that scored it: `fall_detector_v1`. */
  model: string;
  threshold: number;
  /** The service started this stream's detector again: a hole in `seq`, or a stream new to it. */
  restarted: boolean;
  /** Each fall, as seconds before the newest frame of this batch. */
  falls: FallFound[];
  /** Each window scored in this batch, as seconds before its newest frame, and the decision. */
  windows: ScoredWindow[];
  /**
   * |a| as the model read it, for the seconds around a fall, newest last: empty for a
   * batch that completed no window, null from a service that sends none.
   */
  trace: MotionTrace | null;
};

export type ScoredWindow = { startAgoS: number; endAgoS: number; fire: boolean };

export type FallFound = {
  agoS: number;
  /** The window the fall was reported on; null from a service from before reasons. */
  window: { startAgoS: number; endAgoS: number } | null;
  /** Why that window fired; null when the service could not say. */
  why: FallWhy | null;
};

/** The six parts of a window the fall service groups the model's 41 features into. */
export const FALL_PARTS = [
  "impact",
  "free_fall",
  "sequence",
  "rotation",
  "orientation",
  "movement",
] as const;
export type FallPart = (typeof FALL_PARTS)[number];

/**
 * What the model did when that part was made to look like everyday movement:
 * needed (the window would not have been flagged), counted (it still would),
 * barely (it hardly moved), against (it moved toward a fall).
 */
export const FALL_EFFECTS = ["needed", "counted", "barely", "against"] as const;
export type FallEffect = (typeof FALL_EFFECTS)[number];

export type FallWhy = {
  /** Every part, the one that mattered most first. */
  reasons: { part: FallPart; effect: FallEffect }[];
  /** A measurement of the window, the middle half of SisFall's falls, and nine in ten of its everyday windows. */
  evidence: { name: string; value: number; falls: [number, number]; everyday: number }[];
};

export type MotionTrace = {
  hz: number;
  /** The newest value, as seconds before the batch's newest frame. */
  endAgoS: number;
  values: number[];
};

export interface FallScorer {
  /** Throws `FallStreamRefused` for a stream the model cannot score, and any other error when the service is not there. */
  score(batch: MotionBatch): Promise<ScoreResult>;
}

/**
 * The service answered, and said no: a rate the model was not trained at, or
 * frames it could not read. Every later batch on that connection would get the
 * same answer, which is why this is not the same error as "not there".
 */
export class FallStreamRefused extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(detail);
    this.name = "FallStreamRefused";
    this.status = status;
  }
}

/**
 * What pi_client/fall/serve.py answers about a stream it will not score: a
 * malformed batch, one too large, or a rate the model was not trained at.
 */
const REFUSALS = new Set([400, 413, 422]);

/**
 * The shared secret, as the header the fall service checks (FALL_DETECTOR_TOKEN
 * on both sides, pi/pi_client/fall/serve.py). None for a service on this
 * machine that has none.
 */
function bearer(token: string | null | undefined): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** Said for a 401, because "HTTP 401" reads as the service being down. */
const WRONG_TOKEN =
  "the fall service refused FALL_DETECTOR_TOKEN: it is missing, or differs from the one set on that service";

export type HttpFallScorerOptions = {
  /** `http://127.0.0.1:8790`, without a trailing slash. */
  url: string;
  fetch: HttpFetch;
  /** Sent as `Authorization: Bearer`. Never logged, and never part of an error. */
  token?: string | null;
  /**
   * A batch is a quarter second of frames, and a batch on its way holds the
   * next one back. Longer than this and the service is not keeping up anyway.
   */
  timeoutMs?: number;
};

export class HttpFallScorer implements FallScorer {
  readonly #url: string;
  readonly #fetch: HttpFetch;
  readonly #timeoutMs: number;
  readonly #auth: Record<string, string>;

  constructor(opts: HttpFallScorerOptions) {
    this.#url = `${opts.url.replace(/\/+$/, "")}/v1/motion`;
    this.#fetch = opts.fetch;
    this.#timeoutMs = opts.timeoutMs ?? 2000;
    this.#auth = bearer(opts.token);
  }

  async score(batch: MotionBatch): Promise<ScoreResult> {
    // A POST, so shared/providers/http.ts would never retry it, and nothing
    // here does either: a batch that failed is a hole in the stream, which
    // the service already knows how to start again from.
    const res = await this.#fetch(this.#url, {
      method: "POST",
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(this.#timeoutMs),
      headers: { "content-type": "application/json", accept: "application/json", ...this.#auth },
    });
    const text = await res.text();
    if (REFUSALS.has(res.status)) {
      throw new FallStreamRefused(res.status, detailOf(text) ?? `HTTP ${res.status}`);
    }
    // Not a refusal of the device: every batch from every device would get it.
    if (res.status === 401) throw new Error(WRONG_TOKEN);
    // Anything else is the service not being there, including a 404 from
    // some other program on that port. That happened: 8765, this service's
    // first default, was taken on the machine it was built on, and a 404 read
    // as "refused this device" would have blamed the board for a wrong URL.
    if (!res.ok) {
      throw new Error(
        `fall detector returned HTTP ${res.status}` +
          (res.status === 404 ? `: is ${this.#url} the fall service?` : ""),
      );
    }
    const result = parseResult(text);
    if (!result) throw new Error("fall detector answered with something that is not a result");
    return result;
  }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * RECALIBRATION (pi/pi_client/fall/calibration.py). With `--calibrate`, the
 * service keeps the seconds around each moment it flags, and nothing else,
 * and after fifteen minutes of watching may offer a
 * higher threshold, which changes only when somebody accepts it. This side
 * reads where that stands and carries the answer; it decides nothing. What
 * crosses is thresholds, times and counts: the probabilities the proposal was
 * worked out from stay in that process, as a fall's do.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export type CalibrationState = "watching" | "checking" | "ready" | "stopped";
export const CALIBRATION_OUTCOMES = [
  "accepted",
  "declined",
  "kept",
  "set_aside",
  "failed",
] as const;
export type CalibrationOutcome = (typeof CALIBRATION_OUTCOMES)[number];

export type CalibrationProposal = {
  /** In force now, and offered. Offered is always higher, and a row of the model's own sweep. */
  from: number;
  threshold: number;
  /** Everyday movement it was worked out from: this round and every one accepted or kept. */
  watchedS: number;
  /** Events that much watching may hold at the model's false-alarm target. */
  allowed: number;
  /** When the threshold in force flagged something in it, epoch ms on the service's clock. */
  flagged: number[];
  flaggedCount: number;
  /** The share of SisFall's falls found at each; `from` is null for a threshold the sweep lacks. */
  sensitivity: { from: number | null; to: number };
};

export type CalibrationLast = {
  outcome: CalibrationOutcome;
  at: number;
  /** In force after it. */
  threshold: number;
  offered: number | null;
  watchedS: number | null;
  flaggedCount: number | null;
};

export type CalibrationReport = {
  /** The service's clock, epoch ms, which every time here is on. */
  now: number;
  state: CalibrationState;
  /** This round so far, toward `neededS`. */
  watchedS: number;
  neededS: number;
  threshold: number;
  trainedThreshold: number;
  model: string;
  proposal: CalibrationProposal | null;
  last: CalibrationLast | null;
  /** Why calibration stopped, when it has. */
  problem: string | null;
};

export interface FallCalibrator {
  /** Null from a service started without `--calibrate`, or one from before it. */
  status(): Promise<CalibrationReport | null>;
  /** Throws `CalibrationConflict` for an answer to a question not on offer. */
  decide(decision: "accept" | "decline", threshold: number): Promise<CalibrationReport>;
}

/** The answer was to another question: nothing waiting, or a different threshold. */
export class CalibrationConflict extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "CalibrationConflict";
  }
}

export class HttpFallCalibrator implements FallCalibrator {
  readonly #url: string;
  readonly #fetch: HttpFetch;
  readonly #auth: Record<string, string>;

  constructor(opts: { url: string; fetch: HttpFetch; token?: string | null }) {
    this.#url = `${opts.url.replace(/\/+$/, "")}/v1/calibration`;
    this.#fetch = opts.fetch;
    this.#auth = bearer(opts.token);
  }

  async status(): Promise<CalibrationReport | null> {
    // A GET, so shared/providers/http.ts may retry it; nothing here changes.
    const res = await this.#fetch(this.#url, {
      method: "GET",
      signal: AbortSignal.timeout(5000),
      headers: { accept: "application/json", ...this.#auth },
    });
    const text = await res.text();
    if (res.status === 401) throw new Error(WRONG_TOKEN);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`fall calibration returned HTTP ${res.status}`);
    return reportOrThrow(text);
  }

  async decide(decision: "accept" | "decline", threshold: number): Promise<CalibrationReport> {
    // Never retried: an accept that landed and whose answer was lost would be
    // refused the second time as a question no longer asked, which is right,
    // but says the wrong thing to whoever tapped it.
    const res = await this.#fetch(this.#url, {
      method: "POST",
      body: JSON.stringify({ decision, threshold }),
      signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", accept: "application/json", ...this.#auth },
    });
    const text = await res.text();
    if (res.status === 401) throw new Error(WRONG_TOKEN);
    if (res.status === 409)
      throw new CalibrationConflict(detailOf(text) ?? "not the question on offer");
    if (!res.ok) throw new Error(`fall calibration returned HTTP ${res.status}`);
    return reportOrThrow(text);
  }
}

function reportOrThrow(text: string): CalibrationReport {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const report = parseCalibration(body);
  if (!report) throw new Error("fall calibration answered with something that is not a report");
  return report;
}

const STATES: readonly CalibrationState[] = ["watching", "checking", "ready", "stopped"];
const isUnit = (v: unknown): v is number => isNumber(v) && v > 0 && v < 1;
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const nullable = <T>(v: unknown, check: (x: unknown) => x is T): T | null | undefined =>
  v === null || v === undefined ? null : check(v) ? v : undefined;

/** Every field checked, as a score is: a report that does not read is the service misbehaving. */
export function parseCalibration(raw: unknown): CalibrationReport | null {
  if (typeof raw !== "object" || raw === null) return null;
  const b = raw as Record<string, unknown>;
  const { now_ms: now, state, watched_s: watchedS, needed_s: neededS, model } = b;
  const { threshold, trained_threshold: trainedThreshold } = b;
  if (!isAgo(now) || !STATES.includes(state as CalibrationState)) return null;
  if (!isAgo(watchedS) || !isNumber(neededS) || !(neededS > 0)) return null;
  if (!isUnit(threshold) || !isUnit(trainedThreshold) || typeof model !== "string") return null;
  const problem = b["problem"];
  if (problem !== null && problem !== undefined && typeof problem !== "string") return null;

  let proposal: CalibrationProposal | null = null;
  if (b["proposal"] !== null && b["proposal"] !== undefined) {
    const p = b["proposal"] as Record<string, unknown>;
    const sensitivity = (p["sensitivity"] ?? {}) as Record<string, unknown>;
    const sFrom = nullable(sensitivity["from"], isNumber);
    const flagged = p["flagged"];
    if (!isUnit(p["from"]) || !isUnit(p["threshold"]) || !(p["threshold"] > p["from"])) return null;
    if (!isAgo(p["watched_s"]) || !isCount(p["allowed"]) || !isCount(p["flagged_count"]))
      return null;
    if (!Array.isArray(flagged) || !flagged.every(isAgo)) return null;
    if (sFrom === undefined || !isNumber(sensitivity["to"])) return null;
    proposal = {
      from: p["from"],
      threshold: p["threshold"],
      watchedS: p["watched_s"],
      allowed: p["allowed"],
      flagged: [...flagged],
      flaggedCount: p["flagged_count"],
      sensitivity: { from: sFrom, to: sensitivity["to"] },
    };
  }
  if ((state === "ready") !== (proposal !== null)) return null;

  let last: CalibrationLast | null = null;
  if (b["last"] !== null && b["last"] !== undefined) {
    const l = b["last"] as Record<string, unknown>;
    const offered = nullable(l["offered"], isUnit);
    const watched = nullable(l["watched_s"], isAgo);
    const flaggedCount = nullable(l["flagged_count"], isCount);
    if (!CALIBRATION_OUTCOMES.includes(l["outcome"] as CalibrationOutcome)) return null;
    if (!isAgo(l["at_ms"]) || !isUnit(l["threshold"])) return null;
    if (offered === undefined || watched === undefined || flaggedCount === undefined) return null;
    last = {
      outcome: l["outcome"] as CalibrationOutcome,
      at: l["at_ms"],
      threshold: l["threshold"],
      offered,
      watchedS: watched,
      flaggedCount,
    };
  }

  return {
    now,
    state: state as CalibrationState,
    watchedS,
    neededS,
    threshold,
    trainedThreshold,
    model,
    proposal,
    last,
    problem: typeof problem === "string" ? problem : null,
  };
}

function detailOf(text: string): string | null {
  try {
    const body = JSON.parse(text) as { detail?: unknown };
    return typeof body.detail === "string" ? body.detail.slice(0, 200) : null;
  } catch {
    return null;
  }
}

/** Every field checked: a malformed answer is the service misbehaving, not "no fall". */
function parseResult(text: string): ScoreResult | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const { model, threshold, reset, events } = body as Record<string, unknown>;
  if (typeof model !== "string" || typeof threshold !== "number") return null;
  if (typeof reset !== "boolean" || !Array.isArray(events)) return null;
  const falls: FallFound[] = [];
  for (const e of events) {
    const event = (e ?? {}) as Record<string, unknown>;
    const ago = event["ago_s"];
    const window = parseSpan(event["window"]);
    const why = parseWhy(event["why"]);
    if (!isAgo(ago) || window === undefined || why === undefined) return null;
    falls.push({ agoS: ago, window, why });
  }
  const windows = parseWindows((body as Record<string, unknown>)["windows"]);
  const trace = parseTrace(body as Record<string, unknown>);
  if (windows === null || trace === undefined) return null;
  return { model, threshold, restarted: reset, falls, windows, trace };
}

function isAgo(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** null for absent or none, undefined for present and wrong: the same rule as below. */
function parseSpan(raw: unknown): FallFound["window"] | undefined {
  if (raw === undefined || raw === null) return null;
  const { start_ago_s: start, end_ago_s: end } = raw as Record<string, unknown>;
  if (!isAgo(start) || !isAgo(end) || end > start) return undefined;
  return { startAgoS: start, endAgoS: end };
}

const EVIDENCE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Exported for ../store/fall-journal.ts, which writes `FallWhy` in this same
 * shape and reads it back: one checker for both, so a field the service adds
 * cannot be accepted off the wire and refused from the file.
 */
export function parseWhy(raw: unknown): FallWhy | null | undefined {
  if (raw === undefined || raw === null) return null;
  const { reasons, evidence } = raw as Record<string, unknown>;
  if (!Array.isArray(reasons) || !Array.isArray(evidence)) return undefined;
  const why: FallWhy = { reasons: [], evidence: [] };
  for (const r of reasons) {
    const { part, effect } = (r ?? {}) as Record<string, unknown>;
    if (!FALL_PARTS.includes(part as FallPart) || !FALL_EFFECTS.includes(effect as FallEffect)) {
      return undefined;
    }
    why.reasons.push({ part: part as FallPart, effect: effect as FallEffect });
  }
  for (const e of evidence) {
    const { name, value, falls, everyday } = (e ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || !EVIDENCE_NAME.test(name) || !isNumber(value)) return undefined;
    const [lo, hi, ...more] = Array.isArray(falls) ? (falls as unknown[]) : [];
    if (!isNumber(lo) || !isNumber(hi) || more.length > 0 || !isNumber(everyday)) return undefined;
    why.evidence.push({ name, value, falls: [lo, hi], everyday });
  }
  return why;
}

/** Absent is none (an older service); present and wrong is a service misbehaving. */
function parseWindows(raw: unknown): ScoredWindow[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const windows: ScoredWindow[] = [];
  for (const w of raw) {
    const { start_ago_s: start, end_ago_s: end, fire } = (w ?? {}) as Record<string, unknown>;
    if (!isAgo(start) || !isAgo(end) || typeof fire !== "boolean" || end > start) return null;
    windows.push({ startAgoS: start, endAgoS: end, fire });
  }
  return windows;
}

/** null for none (an older service), undefined for a trace that is malformed. */
function parseTrace(body: Record<string, unknown>): MotionTrace | null | undefined {
  const { trace, trace_hz: hz, trace_end_ago_s: endAgoS } = body;
  if (trace === undefined) return null;
  if (!Array.isArray(trace) || typeof hz !== "number" || !(hz > 0) || !isAgo(endAgoS)) {
    return undefined;
  }
  const values: number[] = [];
  for (const v of trace) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return undefined;
    values.push(v);
  }
  return { hz, endAgoS, values };
}
