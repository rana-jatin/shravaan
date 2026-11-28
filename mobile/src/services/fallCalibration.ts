/**
 * Recalibrating the fall detector's threshold from this device's own everyday
 * movement (`/api/cap/fall/calibration`, ai/src/capabilities/fall.ts, over
 * pi/pi_client/fall/calibration.py).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS APP ASKS; IT DOES NOT DECIDE. The fall service keeps the seconds around
 * each moment it flags, and nothing else, and after fifteen minutes of watching
 * and after fifteen minutes works out whether a higher threshold would stop it
 * flagging this person's ordinary movement. When it would, the card asks, and
 * the threshold changes only on "yes". Nothing here computes a threshold.
 *
 * THE QUESTION IS A LABEL, so the copy says what is being labelled: the
 * moments the detector flagged, by time, and that saying yes means none of
 * them was a fall. A person who is not sure says "keep", and that round is
 * never used to raise the threshold again.
 *
 * THE COST IS SAID AS A MEASURED NUMBER: the share of SisFall's falls the
 * model still finds at the new threshold, from the model's own sweep. It is
 * SisFall's number, and says so; nothing has measured this device's.
 *
 * Pure, so test/fall-calibration.test.ts runs it without a server. The clock
 * format is handed in (the card passes format.ts's), so a test reads the same
 * words on any machine's locale.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export const FALL_CALIBRATION_PATH = "/api/cap/fall/calibration";

export type CalibrationState = "watching" | "checking" | "ready" | "stopped";
export type CalibrationOutcome = "accepted" | "declined" | "kept" | "set_aside" | "failed";

export type CalibrationProposalView = {
  from: number;
  threshold: number;
  watchedS: number;
  /** When the threshold in force flagged something, on this phone's clock. Oldest first. */
  flagged: number[];
  flaggedCount: number;
  /** SisFall's falls found at each; `from` null when the sweep lacks it. */
  sensitivity: { from: number | null; to: number };
};

export type CalibrationLastView = {
  outcome: CalibrationOutcome;
  at: number;
  threshold: number;
  offered: number | null;
  watchedS: number | null;
  flaggedCount: number | null;
};

export type CalibrationView =
  | { state: "off" }
  | {
      state: CalibrationState;
      watchedS: number;
      neededS: number;
      threshold: number;
      trainedThreshold: number;
      model: string;
      proposal: CalibrationProposalView | null;
      last: CalibrationLastView | null;
      problem: string | null;
    };

const STATES: readonly CalibrationState[] = ["watching", "checking", "ready", "stopped"];
const OUTCOMES: readonly CalibrationOutcome[] = [
  "accepted",
  "declined",
  "kept",
  "set_aside",
  "failed",
];

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/**
 * The route's body, checked, on `phoneNow`'s clock. `null` for anything else,
 * which draws no question: a threshold the phone cannot read is not one to
 * offer anybody.
 */
export function parseFallCalibration(body: unknown, phoneNow: number): CalibrationView | null {
  const b = rec(body);
  const serverNow = num(b?.["now"]);
  if (b === null || serverNow === null) return null;
  if (b["state"] === "off") return { state: "off" };
  const state = b["state"];
  if (typeof state !== "string" || !STATES.includes(state as CalibrationState)) return null;
  const shift = phoneNow - serverNow;

  const watchedS = num(b["watched_s"]);
  const neededS = num(b["needed_s"]);
  const threshold = num(b["threshold"]);
  const trainedThreshold = num(b["trained_threshold"]);
  const model = b["model"];
  const problem = b["problem"];
  if (watchedS === null || neededS === null || !(neededS > 0)) return null;
  if (threshold === null || trainedThreshold === null || typeof model !== "string") return null;
  if (problem !== null && problem !== undefined && typeof problem !== "string") return null;

  let proposal: CalibrationProposalView | null = null;
  const p = rec(b["proposal"]);
  if (p !== null) {
    const from = num(p["from"]);
    const to = num(p["threshold"]);
    const watched = num(p["watched_s"]);
    const count = num(p["flagged_count"]);
    const sensitivity = rec(p["sensitivity"]);
    const sTo = num(sensitivity?.["to"]);
    const flagged = p["flagged"];
    if (from === null || to === null || !(to > from) || watched === null || count === null) {
      return null;
    }
    if (sTo === null || !Array.isArray(flagged)) return null;
    const times = flagged.map(num);
    if (times.some((t) => t === null)) return null;
    proposal = {
      from,
      threshold: to,
      watchedS: watched,
      flagged: (times as number[]).map((t) => t + shift),
      flaggedCount: count,
      sensitivity: { from: num(sensitivity?.["from"]), to: sTo },
    };
  }
  if ((state === "ready") !== (proposal !== null)) return null;

  let last: CalibrationLastView | null = null;
  const l = rec(b["last"]);
  if (l !== null) {
    const at = num(l["at"]);
    const lThreshold = num(l["threshold"]);
    if (
      !OUTCOMES.includes(l["outcome"] as CalibrationOutcome) ||
      at === null ||
      lThreshold === null
    ) {
      return null;
    }
    last = {
      outcome: l["outcome"] as CalibrationOutcome,
      at: at + shift,
      threshold: lThreshold,
      offered: num(l["offered"]),
      watchedS: num(l["watched_s"]),
      flaggedCount: num(l["flagged_count"]),
    };
  }

  return {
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

/** What the card says. Lines in order; `ask` only when there is a question. */
export type CalibrationCopy = {
  heading: string;
  lines: string[];
  /** Toward the next check, while watching. */
  progress: { fraction: number; text: string } | null;
  ask: { accept: string; decline: string } | null;
};

const MAX_TIMES = 5;

export function minutes(seconds: number): string {
  const m = Math.floor(seconds / 60);
  return m === 1 ? "1 minute" : `${m} minutes`;
}

/** 0.98 → "0.98", 0.985 → "0.985": the threshold as the sweep wrote it. */
export function thresholdText(t: number): string {
  return String(Math.round(t * 1000) / 1000);
}

/** 0.98775 → "98.8%". One decimal: the sweep's steps differ in the tenths. */
export function percent(share: number): string {
  return `${(Math.round(share * 1000) / 10).toFixed(1)}%`;
}

/** A time of day as the screen shows one: format.ts `formatClock`, in the app. */
export type ClockFormat = (ms: number) => string;

function times(at: number[], count: number, clock: ClockFormat): string {
  const shown = at.slice(0, MAX_TIMES).map(clock);
  const more = count - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

function moments(n: number): string {
  return n === 1 ? "1 moment" : `${n} moments`;
}

/** The last thing that happened, said in one sentence, or null. */
export function lastCopy(last: CalibrationLastView | null, clock: ClockFormat): string | null {
  if (last === null) return null;
  const when = clock(last.at);
  const watched = last.watchedS === null ? "" : `${minutes(last.watchedS)} of `;
  switch (last.outcome) {
    case "accepted":
      return `At ${when} you said yes: the threshold was raised to ${thresholdText(last.threshold)}.`;
    case "declined":
      return `At ${when} you kept the threshold at ${thresholdText(last.threshold)}. Those moments will not be used to raise it.`;
    case "kept":
      return `At ${when}: ${watched}watching, with nothing flagged that needs a change. The threshold stays at ${thresholdText(last.threshold)}.`;
    case "set_aside":
      return `At ${when}: ${moments(last.flaggedCount ?? 0)} looked like falls to the model at every threshold it was measured at. Recalibrating cannot fix that; their seconds are kept for retraining it.`;
    case "failed":
      return `At ${when} the check failed. The fall service's log says why.`;
  }
}

export function calibrationCopy(
  view: Exclude<CalibrationView, { state: "off" }>,
  clock: ClockFormat,
): CalibrationCopy {
  const last = lastCopy(view.last, clock);
  switch (view.state) {
    case "stopped":
      return {
        heading: "Learning this device",
        lines: [
          `Calibration stopped${view.problem ? `: ${view.problem}` : ""}. Fall detection goes on at ${thresholdText(view.threshold)}.`,
        ],
        progress: null,
        ask: null,
      };
    case "checking":
      return {
        heading: "Learning this device",
        lines: [`Checking what the detector flagged in ${minutes(view.neededS)} of watching…`],
        progress: null,
        ask: null,
      };
    case "watching":
      return {
        heading: "Learning this device",
        lines: [
          `Watching this device's movement to check the detector's threshold (${thresholdText(view.threshold)}). Only the seconds around a moment it flags are kept.`,
          ...(last === null ? [] : [last]),
        ],
        progress: {
          fraction: view.watchedS / view.neededS,
          text: `${minutes(view.watchedS)} of ${minutes(view.neededS)}`,
        },
        ask: null,
      };
    case "ready": {
      const p = view.proposal;
      if (p === null)
        throw new Error("a ready report always has a proposal (parseFallCalibration checks)");
      const cost =
        p.sensitivity.from === null
          ? `On SisFall's recordings it finds ${percent(p.sensitivity.to)} of falls at that threshold.`
          : `On SisFall's recordings, that finds ${percent(p.sensitivity.to)} of falls instead of ${percent(p.sensitivity.from)}.`;
      return {
        heading: "Recalibrate the fall detector?",
        lines: [
          `In ${minutes(p.watchedS)} of watching, the detector flagged ${moments(p.flaggedCount)}: ${times(p.flagged, p.flaggedCount, clock)}.`,
          `If none of them was a fall, raising its threshold from ${thresholdText(p.from)} to ${thresholdText(p.threshold)} stops it flagging movement like that.`,
          cost,
          "Only say yes if you are sure none of them was a real fall.",
        ],
        progress: null,
        ask: {
          accept: "None was a fall: recalibrate",
          decline: `Keep ${thresholdText(p.from)}`,
        },
      };
    }
  }
}
