/**
 * The bands. Ported from the pure half of
 * elderguard-backend/tests/test_anomaly_eval.py, case for case.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BANDS, alertTypeFor, evaluateAnomaly } from "../src/domain/bands.ts";
import { INGEST_LIMITS, METRIC_FIELDS } from "../src/domain/telemetry.ts";

describe("evaluateAnomaly", () => {
  it("says nothing about an ordinary reading", () => {
    assert.deepEqual(
      evaluateAnomaly({ heart_rate_bpm: 72, spo2_percent: 98, temperature_c: 36.6 }),
      [],
    );
  });

  it("does not count a missing metric as a finding", () => {
    // A band with no SpO2 sensor is not a band failing its SpO2 check.
    assert.deepEqual(evaluateAnomaly({ heart_rate_bpm: 72 }), []);
    assert.deepEqual(evaluateAnomaly({}), []);
  });

  it("names the metric, the value and the bound, and nothing else", () => {
    assert.deepEqual(evaluateAnomaly({ spo2_percent: 84 }), [
      { metric: "spo2_percent", value: 84, direction: "low", threshold: 90 },
    ]);
  });

  for (const metrics of [
    { heart_rate_bpm: 35 },
    { heart_rate_bpm: 195 },
    { spo2_percent: 86 },
    { temperature_c: 34.2 },
    { temperature_c: 39.8 },
    { systolic_mmhg: 200, diastolic_mmhg: 95 },
    { systolic_mmhg: 150, diastolic_mmhg: 130 },
    { glucose_mgdl: 42 },
    { glucose_mgdl: 380 },
  ]) {
    it(`fires on its own for ${JSON.stringify(metrics)}`, () => {
      assert.ok(evaluateAnomaly(metrics).length > 0);
    });
  }

  // The edges themselves are inside. A bound is where "quiet is wrong" starts,
  // and a person sitting exactly on one is not an event.
  for (const metrics of [
    { heart_rate_bpm: 40 },
    { heart_rate_bpm: 180 },
    { spo2_percent: 90 },
    { temperature_c: 35.0 },
    { temperature_c: 39.0 },
    { systolic_mmhg: 180, diastolic_mmhg: 120 },
    { glucose_mgdl: 60 },
    { glucose_mgdl: 300 },
  ]) {
    it(`keeps the bound itself inside for ${JSON.stringify(metrics)}`, () => {
      assert.deepEqual(evaluateAnomaly(metrics), []);
    });
  }

  it("makes several out-of-range metrics several findings", () => {
    const findings = evaluateAnomaly({ heart_rate_bpm: 190, spo2_percent: 84 });
    assert.deepEqual(
      new Set(findings.map((f) => f.metric)),
      new Set(["heart_rate_bpm", "spo2_percent"]),
    );
  });

  it("ignores a non-numeric reading rather than throwing", () => {
    assert.deepEqual(evaluateAnomaly({ heart_rate_bpm: "faulty" }), []);
    assert.deepEqual(evaluateAnomaly({ heart_rate_bpm: true }), []);
  });

  it("reads a numeric string, as Python's float() did", () => {
    assert.equal(evaluateAnomaly({ heart_rate_bpm: "195" }).length, 1);
  });
});

describe("alertTypeFor", () => {
  it("files a fall as a fall, even with a pulse out of range", () => {
    assert.equal(alertTypeFor({ motion_state: "fall" }), "fall");
    assert.equal(alertTypeFor({ motion_state: "fall", heart_rate_bpm: 190 }), "fall");
  });

  it("does not alert on walking with an ordinary pulse", () => {
    assert.equal(alertTypeFor({ motion_state: "walking", heart_rate_bpm: 110 }), null);
  });

  it("files an out-of-range reading as an anomaly", () => {
    assert.equal(alertTypeFor({ heart_rate_bpm: 190 }), "anomaly");
  });
});

describe("the bands and the ingest limits", () => {
  it("cover the same metrics", () => {
    assert.deepEqual(Object.keys(BANDS), [...METRIC_FIELDS]);
    assert.deepEqual(Object.keys(INGEST_LIMITS), [...METRIC_FIELDS]);
  });

  it("keep every band inside what ingest accepts, so a band can be reached at all", () => {
    // A band outside the ingest limit would be dead: no reading that crosses it
    // could ever be stored. This is the relationship the two comments assert.
    for (const metric of METRIC_FIELDS) {
      const [low, high] = BANDS[metric];
      const { min, max } = INGEST_LIMITS[metric];
      if (low !== null) assert.ok(low > min, `${metric} low band ${low} <= ingest min ${min}`);
      if (high !== null) assert.ok(high < max, `${metric} high band ${high} >= ingest max ${max}`);
    }
  });
});
