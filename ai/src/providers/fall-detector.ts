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
 * WHAT COMES BACK is when each fall was, and nothing else about it, plus what
 * the phone's live graph draws: each window scored in the batch, as a span and
 * a yes or no, and the batch's total acceleration at 50 Hz. The probability
 * stays in that process's log, the same rule that keeps the Pi's in
 * `raw_payload` (docs/adr/0014). A service from before the live graph sends
 * neither, and reads as no windows and no trace rather than as broken.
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
  falls: { agoS: number }[];
  /** Each window scored in this batch, as seconds before its newest frame, and the decision. */
  windows: ScoredWindow[];
  /** |a| for the live graph, newest last; null from a service that sends none. */
  trace: MotionTrace | null;
};

export type ScoredWindow = { startAgoS: number; endAgoS: number; fire: boolean };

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

export type HttpFallScorerOptions = {
  /** `http://127.0.0.1:8790`, without a trailing slash. */
  url: string;
  fetch: HttpFetch;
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

  constructor(opts: HttpFallScorerOptions) {
    this.#url = `${opts.url.replace(/\/+$/, "")}/v1/motion`;
    this.#fetch = opts.fetch;
    this.#timeoutMs = opts.timeoutMs ?? 2000;
  }

  async score(batch: MotionBatch): Promise<ScoreResult> {
    // A POST, so shared/providers/http.ts would never retry it, and nothing
    // here does either: a batch that failed is a hole in the stream, which
    // the service already knows how to start again from.
    const res = await this.#fetch(this.#url, {
      method: "POST",
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(this.#timeoutMs),
      headers: { "content-type": "application/json", accept: "application/json" },
    });
    const text = await res.text();
    if (REFUSALS.has(res.status)) {
      throw new FallStreamRefused(res.status, detailOf(text) ?? `HTTP ${res.status}`);
    }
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
  const falls: { agoS: number }[] = [];
  for (const e of events) {
    const ago = (e as Record<string, unknown> | null)?.["ago_s"];
    if (!isAgo(ago)) return null;
    falls.push({ agoS: ago });
  }
  const windows = parseWindows((body as Record<string, unknown>)["windows"]);
  const trace = parseTrace(body as Record<string, unknown>);
  if (windows === null || trace === undefined) return null;
  return { model, threshold, restarted: reset, falls, windows, trace };
}

function isAgo(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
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
