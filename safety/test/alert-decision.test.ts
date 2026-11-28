/**
 * The alert decision. The rules of the wiring half of
 * elderguard-backend/tests/test_anomaly_eval.py, tested on the pure function
 * that now makes them. The same tests through a store and a route are stage 3
 * and stage 4 of docs/adr/0017: the defect there was a correct function
 * nothing called, so the wiring keeps its own tests.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ALERT_NOTE,
  alertDetails,
  decideBatchAlert,
  withinCooldown,
} from "../src/domain/alert-decision.ts";
import { point } from "./helpers.ts";

const at = (iso: string) => new Date(iso);

describe("decideBatchAlert", () => {
  it("raises nothing for ordinary readings", () => {
    assert.equal(decideBatchAlert([point({ heart_rate_bpm: 72, spo2_percent: 98 })]), null);
    assert.equal(decideBatchAlert([]), null);
  });

  it("raises an anomaly naming every band the reading crossed", () => {
    const alert = decideBatchAlert([point({ heart_rate_bpm: 195, spo2_percent: 84 })]);
    assert.equal(alert?.type, "anomaly");
    assert.deepEqual(
      new Set(alert?.findings.map((f) => f.metric)),
      new Set(["heart_rate_bpm", "spo2_percent"]),
    );
  });

  it("makes a batch of the same anomaly one alert, dated by its first reading", () => {
    const points = Array.from({ length: 20 }, (_, i) =>
      point({
        heart_rate_bpm: 190,
        recorded_at: `2026-11-28T09:00:${String(i).padStart(2, "0")}Z`,
      }),
    );
    const alert = decideBatchAlert(points);
    assert.equal(alert?.type, "anomaly");
    assert.deepEqual(alert?.observedAt, at("2026-11-28T09:00:00Z"));
  });

  it("files a fall and an anomaly in one batch as a fall, whichever came first", () => {
    const alert = decideBatchAlert([
      point({ heart_rate_bpm: 190, recorded_at: "2026-11-28T09:00:00Z" }),
      point({ heart_rate_bpm: 120, motion_state: "fall", recorded_at: "2026-11-28T09:00:05Z" }),
    ]);
    assert.equal(alert?.type, "fall");
    assert.deepEqual(alert?.observedAt, at("2026-11-28T09:00:05Z"));
    // The fall's own reading was ordinary, so it names no band.
    assert.deepEqual(alert?.findings, []);
  });

  it("keeps the first fall when there are two", () => {
    const alert = decideBatchAlert([
      point({ motion_state: "fall", recorded_at: "2026-11-28T09:00:00Z" }),
      point({ motion_state: "fall", recorded_at: "2026-11-28T09:00:05Z" }),
    ]);
    assert.deepEqual(alert?.observedAt, at("2026-11-28T09:00:00Z"));
  });
});

describe("withinCooldown", () => {
  const now = at("2026-11-28T10:00:00Z");

  it("is never in a cooldown when there is no earlier alert", () => {
    assert.equal(withinCooldown(null, now, 15), false);
  });

  it("folds a repeat inside the window into the alert already raised", () => {
    assert.equal(withinCooldown(at("2026-11-28T09:50:00Z"), now, 15), true);
  });

  it("reopens once the window has passed", () => {
    // A window rather than "is one still open": nothing resolves an alert on
    // its own, so an open-status check would suppress everything after the
    // first unattended one, forever.
    assert.equal(withinCooldown(at("2026-11-28T09:30:00Z"), now, 15), false);
    assert.equal(withinCooldown(at("2026-11-28T09:45:00Z"), now, 15), false);
  });
});

describe("alertDetails", () => {
  it("writes the keys the Python service wrote, and says it is not a diagnosis", () => {
    const alert = decideBatchAlert([
      point({ heart_rate_bpm: 195, recorded_at: "2026-11-28T09:00:00Z" }),
    ]);
    assert.ok(alert);
    assert.deepEqual(alertDetails(alert), {
      observed_at: "2026-11-28T09:00:00.000Z",
      readings: [{ metric: "heart_rate_bpm", value: 195, direction: "high", threshold: 180 }],
      note: ALERT_NOTE,
    });
    assert.match(ALERT_NOTE, /not a diagnosis/);
  });
});
