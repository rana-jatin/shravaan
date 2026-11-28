/**
 * The falls a device's motion stream produced, written to a local file as they
 * happen, so a restart does not forget them (FALL_LOG_PATH).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ONE JSON OBJECT A LINE, APPENDED, AND THE LAST LINE FOR A FALL WINS. A fall
 * is written twice: once when the detector reports it, with the seconds before
 * it, and once more when nothing more will be added to it: the seconds after
 * it, and every window that began inside them, scored. The first write is
 * there for a crash in between, which would otherwise lose the fall itself and
 * not only its "after". Appending rather than rewriting means a crash mid-write
 * can cost at most the line being written, and `load` skips a line it cannot
 * read and counts it, rather than refusing the file.
 *
 * NEVER PRUNED. The process keeps a day of falls for the phone
 * (../capabilities/fall.ts); this file keeps every one, because keeping them is
 * what it is for. It grows by a few kilobytes a fall, and is read whole at
 * boot, which is fine for a detector that fires a few times a day and would not
 * be for one that fired every minute.
 *
 * WHAT IS IN A LINE is what the phone is shown about a fall: when, the window
 * it was reported on, why that window fired, and the total acceleration the
 * model read from four seconds before to five after. Plus whose it was and
 * which model said so. NOT the probability, which never reaches this process
 * (../providers/fall-detector.ts), and not the raw frames.
 *
 * THIS IS A RECORD OF SOMEBODY'S HEALTH ON THIS MACHINE'S DISK, outside the
 * safety service, which is why it is opt-in and the boot log names the path.
 * It is never sent anywhere. Created readable by its owner only, where the
 * filesystem has owners.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseWhy, type FallWhy } from "../providers/fall-detector.ts";

/** Bumped when a line's meaning changes; a line of another version is skipped, not guessed at. */
export const FALL_RECORD_VERSION = 1;

/** Times are epoch ms on the server's clock, as the phone's API gives them. */
export type FallRecord = {
  v: typeof FALL_RECORD_VERSION;
  /** One per fall: both of its lines carry it. */
  id: string;
  uid: string;
  at: number;
  /** `at`, for somebody reading the file. Never read back: `at` is the time. */
  time: string;
  /** The artifact that reported it, `fall_detector_v1`. */
  model: string | null;
  /**
   * True on a fall's last line once nothing more was coming: its seconds after
   * all scored, or the device stopped sending. False on the line written when
   * it was found, and on one written at shutdown before its after had arrived.
   */
  complete: boolean;
  window: { start: number; end: number } | null;
  why: FallWhy | null;
  /** |a| in g as the model read it, one run a batch: value k of n at `end - (n - 1 - k) * 1000 / hz`. */
  trace: { end: number; hz: number; restarted: boolean; values: number[] }[];
  windows: { start: number; end: number; fire: boolean }[];
};

export interface FallJournal {
  /** Where it writes, for the boot log. */
  readonly where: string;
  /** One record per fall, the newest line for each, oldest fall first. Throws when the file is there and cannot be read. */
  load(): { records: FallRecord[]; skipped: number };
  /** Throws when it could not be written. */
  append(record: FallRecord): void;
}

export class FileFallJournal implements FallJournal {
  readonly where: string;

  /** Creates the directory now, so a path that cannot exist fails at boot and not at the first fall. */
  constructor(path: string) {
    this.where = resolve(path);
    mkdirSync(dirname(this.where), { recursive: true });
  }

  load(): { records: FallRecord[]; skipped: number } {
    if (!existsSync(this.where)) return { records: [], skipped: 0 };
    return readRecords(readFileSync(this.where, "utf8"));
  }

  append(record: FallRecord): void {
    // Synchronous on purpose: a fall is rare, a line is a few kilobytes, and
    // the two lines of one fall must land in the order they were written. It
    // is also done before the log line that says the fall was saved.
    appendFileSync(this.where, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

/** Exported for the tests, which hand it what a crash or a hand edit leaves behind. */
export function readRecords(text: string): { records: FallRecord[]; skipped: number } {
  const byId = new Map<string, FallRecord>();
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const record = parseRecord(line);
    if (record === null) {
      skipped += 1;
      continue;
    }
    // Deleted first so a fall's place is its newest line, and then sorted by
    // when it happened anyway: the file's order is when it was written.
    byId.delete(record.id);
    byId.set(record.id, record);
  }
  const records = [...byId.values()].sort((a, b) => a.at - b.at);
  return { records, skipped };
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** What `Date` can hold: a larger number would throw on the way to `time`. */
const isTime = (v: unknown): v is number => isNumber(v) && v >= 0 && v <= 8.64e15;

/** Every field checked: a line nobody can draw is skipped, not handed to the phone. */
function parseRecord(line: string): FallRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r["v"] !== FALL_RECORD_VERSION) return null;
  const { id, uid, at, model, complete } = r;
  if (typeof id !== "string" || id === "" || typeof uid !== "string" || uid === "") return null;
  if (!isTime(at) || (model !== null && typeof model !== "string")) return null;
  if (typeof complete !== "boolean") return null;

  let window: FallRecord["window"] = null;
  if (r["window"] !== null) {
    const { start, end } = (r["window"] ?? {}) as Record<string, unknown>;
    if (!isNumber(start) || !isNumber(end) || end < start) return null;
    window = { start, end };
  }
  const why = parseWhy(r["why"]);
  if (why === undefined) return null;

  if (!Array.isArray(r["trace"]) || !Array.isArray(r["windows"])) return null;
  const trace: FallRecord["trace"] = [];
  for (const s of r["trace"] as unknown[]) {
    const { end, hz, restarted, values } = (s ?? {}) as Record<string, unknown>;
    if (!isNumber(end) || !isNumber(hz) || !(hz > 0) || typeof restarted !== "boolean") return null;
    if (!Array.isArray(values) || !values.every((v) => isNumber(v) && v >= 0)) return null;
    trace.push({ end, hz, restarted, values: values as number[] });
  }
  const windows: FallRecord["windows"] = [];
  for (const w of r["windows"] as unknown[]) {
    const { start, end, fire } = (w ?? {}) as Record<string, unknown>;
    if (!isNumber(start) || !isNumber(end) || end < start || typeof fire !== "boolean") return null;
    windows.push({ start, end, fire });
  }

  return {
    v: FALL_RECORD_VERSION,
    id,
    uid,
    at,
    time: new Date(at).toISOString(),
    model,
    complete,
    window,
    why,
    trace,
    windows,
  };
}
