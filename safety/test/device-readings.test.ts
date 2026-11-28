/**
 * Device readings against the bands: the status the phone shows, and the
 * findings an alert carries.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { deviceBands, judgeDeviceReadings } from "../src/domain/device-readings.ts";

describe("judgeDeviceReadings", () => {
  it("marks every measured metric, and only those", () => {
    const { statuses, findings } = judgeDeviceReadings({
      heart_rate_bpm: 72,
      spo2_percent: 97,
      pulse_rate_bpm: null,
    });
    assert.deepEqual(statuses, { heart_rate_bpm: "in_range", spo2_percent: "in_range" });
    assert.deepEqual(findings, []);
  });

  it("marks a reading outside its band, and names the device's own metric", () => {
    const { statuses, findings } = judgeDeviceReadings({ spo2_percent: 86, temperature_c: 36.6 });
    assert.deepEqual(statuses, { spo2_percent: "out_of_range", temperature_c: "in_range" });
    assert.deepEqual(findings, [
      { metric: "spo2_percent", value: 86, direction: "low", threshold: 90 },
    ]);
  });

  it("judges the second pulse sensor as a heart rate", () => {
    const { statuses, findings } = judgeDeviceReadings({ pulse_rate_bpm: 190 });
    assert.deepEqual(statuses, { pulse_rate_bpm: "out_of_range" });
    assert.deepEqual(findings, [
      { metric: "pulse_rate_bpm", value: 190, direction: "high", threshold: 180 },
    ]);
    assert.deepEqual(deviceBands().pulse_rate_bpm, deviceBands().heart_rate_bpm);
  });

  it("keeps the band edges in range, as every other reading does", () => {
    const { statuses } = judgeDeviceReadings({
      heart_rate_bpm: 180,
      spo2_percent: 90,
      temperature_c: 39,
    });
    assert.deepEqual(Object.values(statuses), ["in_range", "in_range", "in_range"]);
  });

  it("calls a resting pulse of 175 in range: the bands are wide on purpose", () => {
    // The reason the status is `in_range` and not `safe` on the wire.
    assert.equal(judgeDeviceReadings({ heart_rate_bpm: 175 }).statuses.heart_rate_bpm, "in_range");
  });

  it("ignores what is not a number, and a metric it does not know", () => {
    const { statuses } = judgeDeviceReadings({ heart_rate_bpm: Number.NaN, accel_x_g: 9 });
    assert.deepEqual(statuses, {});
  });
});
