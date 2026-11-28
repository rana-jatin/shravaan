/**
 * Telemetry from a CSV file a caregiver uploaded.
 *
 * Ported from `parse_csv_points` in elderguard-backend/app/services/
 * telemetry_service.py (docs/adr/0017). Every failure is one a caregiver could
 * plausibly cause by uploading the wrong file, so each comes back as a stated
 * reason, never a thrown error. The HTTP layer turns the reason into a 400.
 */

import {
  METRIC_FIELDS,
  describeErrors,
  parseTelemetryPoint,
  type PointDefaults,
  type TelemetryPoint,
} from "./telemetry.ts";

export type CsvOutcome = { ok: true; points: TelemetryPoint[] } | { ok: false; reason: string };

const BOM = String.fromCharCode(0xfeff);

/** The route's own cap. A file is a batch, and a batch is at most this. */
export const DEFAULT_MAX_POINTS = 100;

/**
 * Columns read as something other than a metric. Everything else in the file
 * is kept as `raw_payload`, so a caregiver's own notes column survives the trip.
 */
const KNOWN_COLUMNS = new Set<string>(["recorded_at", "motion_state", "source", ...METRIC_FIELDS]);

export function parseCsvPoints(
  text: string,
  defaults: PointDefaults & { maxPoints?: number },
): CsvOutcome {
  const maxPoints = defaults.maxPoints ?? DEFAULT_MAX_POINTS;
  // A spreadsheet saved as "CSV UTF-8" on Windows starts with a byte order
  // mark, which would otherwise become part of the first column's name.
  const rows = parseCsv((text.startsWith(BOM) ? text.slice(1) : text).trim());
  const header = rows.shift();
  if (header === undefined)
    return { ok: false, reason: "CSV file is empty or missing a header row" };
  if (!header.includes("recorded_at")) {
    return { ok: false, reason: "CSV is missing required columns: recorded_at" };
  }

  const points: TelemetryPoint[] = [];
  for (const cells of rows) {
    const row = new Map<string, string>();
    header.forEach((name, i) => {
      const cell = cells[i];
      if (cell !== undefined) row.set(name, cell);
    });
    if (![...row.values()].some((v) => v.trim() !== "")) continue;

    const input: Record<string, unknown> = {
      // Missing is sent as null rather than left out, so that a row without a
      // time is refused rather than stamped with the time of upload: a file's
      // rows are history, and "now" would be a false date on every one.
      recorded_at: row.get("recorded_at") ?? null,
      motion_state: row.get("motion_state") || "unknown",
      // A file is a file, whoever typed it. Reading this from the file would
      // let a spreadsheet claim its numbers came off a sensor.
      source: "csv_upload",
      raw_payload: extraColumns(row, cells.slice(header.length)),
    };
    for (const metric of METRIC_FIELDS) {
      const cell = row.get(metric);
      if (cell === undefined || cell.trim() === "") continue;
      const value = Number(cell.trim());
      if (Number.isNaN(value)) {
        return { ok: false, reason: `could not convert string to float: '${cell}'` };
      }
      input[metric] = value;
    }

    const point = parseTelemetryPoint(input, defaults);
    if (!point.ok)
      return { ok: false, reason: `Invalid telemetry row: ${describeErrors(point.errors)}` };
    points.push(point.value);
    if (points.length > maxPoints) {
      return { ok: false, reason: `CSV contains more than ${maxPoints} telemetry rows` };
    }
  }

  if (points.length === 0) return { ok: false, reason: "No valid telemetry rows found in CSV" };
  return { ok: true, points };
}

/**
 * Non-empty cells of columns this schema does not read, as written.
 *
 * Cells past the end of the header go under `_extra`. Python's DictReader put
 * them under the key `None`, which was stored as the JSON key "null". When
 * every named cell of such a row was blank, the blank-row check then called
 * `.strip()` on that list and the upload was a 500 (`,,extra` under a
 * two-column header, measured). Keeping them is what a notes column is for.
 */
function extraColumns(row: Map<string, string>, overflow: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of row) {
    if (KNOWN_COLUMNS.has(name) || value.trim() === "") continue;
    out[name] = value;
  }
  const extra = overflow.filter((v) => v.trim() !== "");
  if (extra.length > 0) out["_extra"] = extra;
  return out;
}

/**
 * RFC 4180 as Python's `csv` module reads it by default (the "excel" dialect):
 * comma-separated, `"` quotes a field, `""` inside quotes is one quote, and a
 * row ends at CRLF, LF or CR. A quote in the middle of an unquoted field is a
 * literal character, and text after a closing quote is appended, as Python's
 * non-strict reader does. Blank lines are skipped, as DictReader skips them.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let atFieldStart = true;
  let lineHasContent = false;

  const endField = () => {
    row.push(field);
    field = "";
    atFieldStart = true;
  };
  const endRow = () => {
    endField();
    if (lineHasContent) rows.push(row);
    row = [];
    lineHasContent = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && atFieldStart) {
      quoted = true;
      atFieldStart = false;
      lineHasContent = true;
    } else if (ch === ",") {
      endField();
      lineHasContent = true;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else {
      field += ch;
      atFieldStart = false;
      lineHasContent = true;
    }
  }
  if (lineHasContent || field !== "" || row.length > 0) endRow();
  return rows;
}
