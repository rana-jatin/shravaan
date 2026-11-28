/**
 * CSV telemetry. Ported from elderguard-backend/tests/test_telemetry_csv.py,
 * case for case, plus the quoting the Python `csv` module did for free.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseCsv, parseCsvPoints, type CsvOutcome } from "../src/domain/csv.ts";
import { fixedDefaults } from "./helpers.ts";

const HEADER = "recorded_at,heart_rate_bpm,spo2_percent,temperature_c,motion_state";

const parse = (text: string, maxPoints?: number) =>
  parseCsvPoints(text, { ...fixedDefaults(), ...(maxPoints === undefined ? {} : { maxPoints }) });

function points(outcome: CsvOutcome) {
  if (!outcome.ok) throw new Error(`expected points, got: ${outcome.reason}`);
  return outcome.points;
}

describe("parseCsvPoints", () => {
  it("parses a well-formed file", () => {
    const parsed = points(
      parse(
        `${HEADER}\n2026-09-01T09:00:00Z,72,98,36.6,still\n2026-09-01T09:01:00Z,74,97,36.7,walking\n`,
      ),
    );
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.heart_rate_bpm, 72);
    assert.equal(parsed[1]?.motion_state, "walking");
  });

  it("skips blank rows rather than rejecting them", () => {
    // A trailing row of commas from a spreadsheet export is not a broken file.
    assert.equal(
      points(parse(`${HEADER}\n2026-09-01T09:00:00Z,72,98,36.6,still\n,,,,\n`)).length,
      1,
    );
  });

  it("keeps unknown columns as raw_payload", () => {
    const parsed = points(
      parse(`${HEADER},device_note\n2026-09-01T09:00:00Z,72,98,36.6,still,after breakfast\n`),
    );
    assert.deepEqual(parsed[0]?.raw_payload, { device_note: "after breakfast" });
  });

  it("names a missing recorded_at column", () => {
    const outcome = parse("heart_rate_bpm\n72\n");
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /recorded_at/);
  });

  it("rejects an empty file", () => {
    assert.equal(parse("").ok, false);
    assert.equal(parse("  \n \n").ok, false);
  });

  it("rejects a row with no metric at all", () => {
    assert.equal(parse(`${HEADER}\n2026-09-01T09:00:00Z,,,,unknown\n`).ok, false);
  });

  it("rejects an out-of-range reading", () => {
    // 400 bpm is a sensor fault. Accepting it would eventually send a family
    // an anomaly alert for a hardware problem.
    assert.equal(parse(`${HEADER}\n2026-09-01T09:00:00Z,400,98,36.6,still\n`).ok, false);
  });

  it("enforces the row cap", () => {
    const rows = "2026-09-01T09:00:00Z,72,98,36.6,still\n".repeat(6);
    const outcome = parse(`${HEADER}\n${rows}`, 4);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /more than 4/);
  });

  it("reads the blood pressure and glucose columns", () => {
    const parsed = points(
      parse(
        "recorded_at,systolic_mmhg,diastolic_mmhg,glucose_mgdl\n2026-09-01T09:00:00Z,138,86,124\n",
      ),
    );
    assert.deepEqual([parsed[0]?.systolic_mmhg, parsed[0]?.diastolic_mmhg], [138, 86]);
    assert.equal(parsed[0]?.glucose_mgdl, 124);
  });

  it("rejects a lone systolic", () => {
    assert.equal(parse("recorded_at,systolic_mmhg\n2026-09-01T09:00:00Z,140\n").ok, false);
  });

  it("does not let an uploaded file claim to be a sensor", () => {
    const parsed = points(
      parse(`${HEADER},source\n2026-09-01T09:00:00Z,72,98,36.6,still,device\n`),
    );
    assert.equal(parsed[0]?.source, "csv_upload");
    // ...and the column it lied in is not kept as a note either.
    assert.deepEqual(parsed[0]?.raw_payload, {});
  });

  it("refuses a row with no time instead of stamping it with the upload's", () => {
    assert.equal(parse(`${HEADER}\n,72,98,36.6,still\n`).ok, false);
  });

  it("says which cell was not a number", () => {
    const outcome = parse(`${HEADER}\n2026-09-01T09:00:00Z,seventy,98,36.6,still\n`);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /seventy/);
  });

  it("reads a file saved with a byte order mark and Windows line endings", () => {
    const parsed = points(
      parse(`${String.fromCharCode(0xfeff)}${HEADER}\r\n2026-09-01T09:00:00Z,72,98,36.6,still\r\n`),
    );
    assert.equal(parsed.length, 1);
  });

  it("keeps cells past the end of the header, under _extra", () => {
    // Python stored these under the JSON key "null".
    const parsed = points(parse(`${HEADER}\n2026-09-01T09:00:00Z,72,98,36.6,still,extra\n`));
    assert.deepEqual(parsed[0]?.raw_payload, { _extra: ["extra"] });
  });

  it("skips a row of blank named cells with an overflow, where Python crashed", () => {
    // Python's blank-row check called .strip() on the overflow list: a 500.
    // The row has no time and no reading, so it is a blank row.
    const parsed = points(parse("recorded_at,heart_rate_bpm\n,,extra\n2026-09-01T09:00:00Z,72\n"));
    assert.equal(parsed.length, 1);
  });
});

describe("parseCsv", () => {
  it("reads quoted fields, doubled quotes and line breaks inside quotes", () => {
    assert.deepEqual(parseCsv('a,"b,c","say ""hi""","two\nlines"\n1,2,3,4'), [
      ["a", "b,c", 'say "hi"', "two\nlines"],
      ["1", "2", "3", "4"],
    ]);
  });

  it("keeps empty fields, and skips empty lines", () => {
    assert.deepEqual(parseCsv("a,,c\n\n\n,,\n"), [
      ["a", "", "c"],
      ["", "", ""],
    ]);
  });

  it("treats a quote in the middle of a field as a character", () => {
    assert.deepEqual(parseCsv("5'10\",x"), [["5'10\"", "x"]]);
  });
});
