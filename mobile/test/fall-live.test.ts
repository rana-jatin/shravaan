/**
 * The live graph's reading of `GET /api/cap/fall/live`: times moved onto the
 * phone's clock, the line broken where the motion was not measured, and
 * anything malformed refused rather than drawn.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { laneOf, parseFallLive } from "../src/services/fallLive.ts";

const SERVER_NOW = 1_000_000;
/** The phone's clock runs 5 s ahead of the server's. */
const PHONE_NOW = SERVER_NOW + 5000;

function body(over: Record<string, unknown> = {}) {
  return {
    now: SERVER_NOW,
    state: "watching",
    model: "fall_detector_v1",
    span_ms: 15_000,
    trace: [
      // Two batches that follow on: the second's first value is 20 ms after the first's last.
      { end: SERVER_NOW - 70, hz: 50, restarted: true, values: [1, 1, 1] },
      { end: SERVER_NOW - 10, hz: 50, restarted: false, values: [1, 4, 1] },
    ],
    windows: [{ start: SERVER_NOW - 3000, end: SERVER_NOW - 1000, fire: true }],
    falls: [{ at: SERVER_NOW - 2000 }],
    ...over,
  };
}

describe("parseFallLive", () => {
  it("puts every value, window and fall on the phone's clock", () => {
    const view = parseFallLive(body(), PHONE_NOW);
    assert.ok(view !== null);
    assert.equal(view.at, PHONE_NOW);
    // The newest value is the batch's end; each before it is 20 ms earlier.
    assert.deepEqual(view.trace.slice(-3), [
      { t: PHONE_NOW - 10 - 40, a: 1 },
      { t: PHONE_NOW - 10 - 20, a: 4 },
      { t: PHONE_NOW - 10, a: 1 },
    ]);
    assert.deepEqual(view.windows, [
      { start: PHONE_NOW - 3000, end: PHONE_NOW - 1000, fire: true },
    ]);
    assert.deepEqual(view.falls, [PHONE_NOW - 2000]);
  });

  it("breaks the line where batches never came, and where the detector started again", () => {
    const gap = parseFallLive(
      body({
        trace: [
          { end: SERVER_NOW - 2000, hz: 50, restarted: false, values: [1, 1] },
          { end: SERVER_NOW - 10, hz: 50, restarted: false, values: [1, 1] },
        ],
      }),
      PHONE_NOW,
    );
    assert.deepEqual(
      gap?.trace.map((p) => p.a),
      [1, 1, null, 1, 1],
    );

    const restart = parseFallLive(
      body({
        trace: [
          { end: SERVER_NOW - 260, hz: 50, restarted: false, values: [1, 1] },
          { end: SERVER_NOW - 240, hz: 50, restarted: true, values: [1] },
        ],
      }),
      PHONE_NOW,
    );
    assert.deepEqual(
      restart?.trace.map((p) => p.a),
      [1, 1, null, 1],
      "contiguous in time, but a new stream",
    );

    const contiguous = parseFallLive(body(), PHONE_NOW);
    assert.ok(
      contiguous?.trace.every((p) => p.a !== null),
      "batches that follow on are one line, and the first batch's restart breaks nothing",
    );
  });

  it("refuses what it cannot read, rather than drawing part of it", () => {
    for (const wrong of [
      null,
      "watching",
      body({ state: "fine" }),
      body({ span_ms: 0 }),
      body({ trace: [{ end: 1, hz: 0, values: [] }] }),
      body({ windows: [{ start: 1, end: 2, fire: "yes" }] }),
      body({ falls: "none" }),
    ]) {
      assert.equal(parseFallLive(wrong, PHONE_NOW), null, JSON.stringify(wrong));
    }
  });
});

describe("laneOf", () => {
  it("keeps a window in its row as older ones scroll away", () => {
    const grid = Array.from({ length: 12 }, (_, k) => ({
      start: 7_000_000 + k * 480,
      end: 0,
      fire: false,
    }));
    const lanes = grid.map((w) => laneOf(w, 5));
    // Five windows in a row never share a row, and dropping the first changes nobody's.
    for (let k = 0; k + 5 <= grid.length; k++) {
      assert.equal(new Set(lanes.slice(k, k + 5)).size, 5);
    }
    assert.deepEqual(
      grid.slice(3).map((w) => laneOf(w, 5)),
      lanes.slice(3),
    );
    // Arrival jitter does not move a bar.
    assert.equal(laneOf({ start: 7_000_000 + 4 * 480 + 60, end: 0, fire: false }, 5), lanes[4]);
  });
});
