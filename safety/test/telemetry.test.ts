/**
 * The telemetry point: the ingest limits and the rules a point holds before
 * anything judges it. In Python these were pydantic's, exercised through every
 * route that took a point. Here they are one function, so they are pinned
 * directly, alongside the time and UUID forms existing devices send.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkBloodPressure, parseTelemetryPoint } from "../src/domain/telemetry.ts";
import { parseTimestamp } from "../src/domain/time.ts";
import { parseUuid } from "../src/domain/uuid.ts";
import { fixedDefaults } from "./helpers.ts";

const parse = (input: unknown) => parseTelemetryPoint(input, fixedDefaults());

describe("parseTelemetryPoint", () => {
  it("fills the defaults a device may leave out", () => {
    const result = parse({ heart_rate_bpm: 72 });
    assert.ok(result.ok);
    assert.equal(result.value.heart_rate_bpm, 72);
    assert.equal(result.value.spo2_percent, null);
    assert.equal(result.value.event_id, "00000000-0000-4000-8000-000000000001");
    // Arrival time, as POST /telemetry/stream stamped it.
    assert.deepEqual(result.value.recorded_at, new Date("2026-11-28T10:00:00Z"));
    assert.equal(result.value.motion_state, "unknown");
    assert.equal(result.value.source, "device");
    assert.deepEqual(result.value.raw_payload, {});
  });

  it("refuses a point with no reading at all", () => {
    // A row of timestamps carries no information and would pad the store.
    assert.equal(parse({ recorded_at: "2026-11-28T09:00:00Z" }).ok, false);
  });

  it("accepts a motion state on its own: a fall is a reading", () => {
    assert.equal(parse({ motion_state: "fall" }).ok, true);
  });

  for (const [metric, below, above] of [
    ["heart_rate_bpm", 19, 251],
    ["spo2_percent", 49, 101],
    ["temperature_c", 24.9, 45.1],
    ["glucose_mgdl", 19, 701],
  ] as const) {
    it(`refuses ${metric} outside what any person has`, () => {
      assert.equal(parse({ [metric]: below }).ok, false);
      assert.equal(parse({ [metric]: above }).ok, false);
    });
  }

  it("accepts the ingest limits themselves", () => {
    assert.equal(parse({ heart_rate_bpm: 20 }).ok, true);
    assert.equal(parse({ heart_rate_bpm: 250 }).ok, true);
    assert.equal(parse({ systolic_mmhg: 260, diastolic_mmhg: 160 }).ok, true);
    assert.equal(parse({ systolic_mmhg: 50, diastolic_mmhg: 30 }).ok, true);
  });

  it("refuses a pulse of 400 as a sensor fault, naming the field", () => {
    const result = parse({ heart_rate_bpm: 400 });
    assert.equal(result.ok, false);
    if (!result.ok)
      assert.deepEqual(result.errors, [
        { field: "heart_rate_bpm", message: "must be between 20 and 250" },
      ]);
  });

  it("refuses a number sent as a string, and a boolean", () => {
    // Deliberately stricter than pydantic's lax mode (docs/adr/0017).
    assert.equal(parse({ heart_rate_bpm: "72" }).ok, false);
    assert.equal(parse({ heart_rate_bpm: true }).ok, false);
  });

  it("treats a null metric as absent", () => {
    assert.equal(parse({ heart_rate_bpm: 72, spo2_percent: null }).ok, true);
  });

  it("refuses an explicit null where the schema has a default", () => {
    // pydantic refused these, and the MQTT parser leaves absent keys out for
    // exactly this reason.
    for (const key of ["event_id", "recorded_at", "motion_state", "source", "raw_payload"]) {
      assert.equal(parse({ heart_rate_bpm: 72, [key]: null }).ok, false, key);
    }
  });

  it("refuses a motion state that is not one of the four", () => {
    assert.equal(parse({ motion_state: "running" }).ok, false);
  });

  it("refuses a source longer than its column", () => {
    assert.equal(parse({ heart_rate_bpm: 72, source: "x".repeat(33) }).ok, false);
    assert.equal(parse({ heart_rate_bpm: 72, source: "x".repeat(32) }).ok, true);
  });

  it("ignores a key it does not name", () => {
    const result = parse({ heart_rate_bpm: 72, firmware: "1.2" });
    assert.ok(result.ok);
    assert.equal("firmware" in result.value, false);
  });

  it("refuses something that is not an object", () => {
    assert.equal(parse([{ heart_rate_bpm: 72 }]).ok, false);
    assert.equal(parse(null).ok, false);
    assert.equal(parse("72").ok, false);
  });

  it("canonicalises the event id", () => {
    const result = parse({ heart_rate_bpm: 72, event_id: "{3F2B8C1E5A4D4E6F9B7A0C1D2E3F4A5B}" });
    assert.ok(result.ok);
    assert.equal(result.value.event_id, "3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b");
  });
});

describe("blood pressure", () => {
  it("is a pair or nothing", () => {
    assert.equal(checkBloodPressure(140, null), "blood pressure needs both systolic and diastolic");
    assert.equal(checkBloodPressure(null, 90), "blood pressure needs both systolic and diastolic");
    assert.equal(checkBloodPressure(null, null), null);
    assert.equal(checkBloodPressure(138, 86), null);
  });

  it("refuses a diastolic at or above the systolic", () => {
    assert.equal(checkBloodPressure(120, 120), "systolic must be higher than diastolic");
    assert.equal(parse({ systolic_mmhg: 90, diastolic_mmhg: 140 }).ok, false);
  });

  it("refuses a lone systolic as a 422, not as a failure building the row", () => {
    assert.equal(parse({ systolic_mmhg: 140 }).ok, false);
  });
});

describe("parseTimestamp", () => {
  const utc = (iso: string) => new Date(iso).getTime();

  it("reads RFC 3339 with Z, with an offset, and with a space", () => {
    assert.equal(parseTimestamp("2026-09-01T09:00:00Z")?.getTime(), utc("2026-09-01T09:00:00Z"));
    assert.equal(
      parseTimestamp("2026-09-01T14:30:00+05:30")?.getTime(),
      utc("2026-09-01T09:00:00Z"),
    );
    assert.equal(
      parseTimestamp("2026-09-01 09:00:00+0000")?.getTime(),
      utc("2026-09-01T09:00:00Z"),
    );
    assert.equal(
      parseTimestamp("2026-09-01T09:00:00.123456Z")?.getTime(),
      utc("2026-09-01T09:00:00.123Z"),
    );
  });

  it("reads a time with no offset as UTC, whatever zone this process is in", () => {
    assert.equal(parseTimestamp("2026-09-01T09:00:00")?.getTime(), utc("2026-09-01T09:00:00Z"));
    assert.equal(parseTimestamp("2026-09-01T09:00")?.getTime(), utc("2026-09-01T09:00:00Z"));
  });

  it("reads a bare date as midnight UTC", () => {
    assert.equal(parseTimestamp("2026-09-01")?.getTime(), utc("2026-09-01T00:00:00Z"));
  });

  it("reads a number as Unix seconds, or milliseconds past 2e10", () => {
    assert.equal(parseTimestamp(1_788_253_200)?.getTime(), 1_788_253_200_000);
    assert.equal(parseTimestamp(1_788_253_200_000)?.getTime(), 1_788_253_200_000);
  });

  it("refuses what is not a time, including a day the calendar does not have", () => {
    for (const bad of [
      "",
      "yesterday",
      "2026-02-31T00:00:00Z",
      "2026-13-01",
      "2026-09-01T24:00:00Z",
      NaN,
      null,
      {},
    ]) {
      assert.equal(parseTimestamp(bad), null, String(bad));
    }
  });
});

describe("parseUuid", () => {
  it("accepts what Python's uuid.UUID accepts, and writes one form", () => {
    const canonical = "3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b";
    for (const form of [
      canonical,
      canonical.toUpperCase(),
      canonical.replaceAll("-", ""),
      `{${canonical}}`,
      `urn:uuid:${canonical}`,
    ]) {
      assert.equal(parseUuid(form), canonical, form);
    }
  });

  it("refuses what is not one", () => {
    for (const bad of ["not-a-uuid", "", "3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5", 42, null]) {
      assert.equal(parseUuid(bad), null, String(bad));
    }
  });
});
