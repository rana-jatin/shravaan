/**
 * A fall's moment as the phone reads `GET /api/cap/fall/moments`: the fall put
 * on the phone's clock, everything in it counted from the fall, the line
 * broken where the motion was not measured, anything malformed refused, and
 * the reasons put into words without a number that is not a measurement.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evidenceFor,
  laneOf,
  parseFallMoments,
  summarise,
  type FallWhy,
} from "../src/services/fallMoments.ts";

const SERVER_NOW = 1_000_000;
/** The phone's clock runs 5 s ahead of the server's. */
const PHONE_NOW = SERVER_NOW + 5000;
const AT = SERVER_NOW - 8000;

const WHY = {
  reasons: [
    { part: "orientation", effect: "needed" },
    { part: "movement", effect: "needed" },
    { part: "impact", effect: "counted" },
    { part: "rotation", effect: "counted" },
    { part: "free_fall", effect: "barely" },
    { part: "sequence", effect: "barely" },
  ],
  evidence: [
    { name: "smv_max", value: 4.97, falls: [4.05, 6.9], everyday: 3.43 },
    { name: "n_above_impact", value: 6, falls: [4, 7], everyday: 18 },
    { name: "orient_change_deg", value: 92.3, falls: [76, 108.1], everyday: 31 },
    { name: "min_before_max", value: 1, falls: [0, 1], everyday: 1 },
    { name: "min_to_max_s", value: 0.3, falls: [-0.08, 0.28], everyday: 0.9 },
  ],
};

function moment(over: Record<string, unknown> = {}) {
  return {
    at: AT,
    window: { start: AT - 1000, end: AT + 1000 },
    why: WHY,
    complete: true,
    trace: [
      // Two batches that follow on: the second's first value is 20 ms after the first's last.
      { end: AT - 40, hz: 50, restarted: false, values: [1, 1, 1] },
      { end: AT + 20, hz: 50, restarted: false, values: [1, 4, 1] },
    ],
    windows: [
      { start: AT - 520, end: AT + 1480, fire: false },
      { start: AT - 1000, end: AT + 1000, fire: true },
    ],
    ...over,
  };
}

function body(over: Record<string, unknown> = {}) {
  return {
    now: SERVER_NOW,
    model: "fall_detector_v1",
    before_ms: 4000,
    after_ms: 5000,
    moments: [moment()],
    ...over,
  };
}

describe("parseFallMoments", () => {
  it("puts the fall on the phone's clock and everything in it in ms from the fall", () => {
    const view = parseFallMoments(body(), PHONE_NOW);
    assert.ok(view !== null);
    const [m] = view.moments;
    assert.ok(m);
    assert.equal(m.at, AT + 5000);
    assert.deepEqual(m.window, { start: -1000, end: 1000 });
    assert.deepEqual(
      m.trace.map((p) => p.t),
      [-80, -60, -40, -20, 0, 20],
    );
    assert.deepEqual(m.windows, [
      { start: -1000, end: 1000, fire: true },
      { start: -520, end: 1480, fire: false },
    ]);
    assert.deepEqual(m.why, WHY);
    assert.equal(view.beforeMs, 4000);
  });

  it("breaks the line where the detector started again, or batches never came", () => {
    const restarted = parseFallMoments(
      body({
        moments: [
          moment({
            trace: [
              { end: AT - 40, hz: 50, restarted: false, values: [1, 1] },
              { end: AT + 20, hz: 50, restarted: true, values: [1, 1] },
            ],
          }),
        ],
      }),
      PHONE_NOW,
    );
    assert.deepEqual(
      restarted?.moments[0]?.trace.map((p) => p.a),
      [1, 1, null, 1, 1],
    );
    const gap = parseFallMoments(
      body({
        moments: [
          moment({
            trace: [
              { end: AT - 1000, hz: 50, restarted: false, values: [1] },
              { end: AT, hz: 50, restarted: false, values: [1] },
            ],
          }),
        ],
      }),
      PHONE_NOW,
    );
    assert.deepEqual(
      gap?.moments[0]?.trace.map((p) => p.a),
      [1, null, 1],
    );
  });

  it("lists falls newest first", () => {
    const view = parseFallMoments(
      body({ moments: [moment({ at: AT - 60_000 }), moment()] }),
      PHONE_NOW,
    );
    assert.deepEqual(
      view?.moments.map((m) => m.at),
      [AT + 5000, AT - 60_000 + 5000],
    );
  });

  it("takes a fall from a service from before reasons, with neither its window nor why", () => {
    const view = parseFallMoments(
      body({ moments: [moment({ window: null, why: null, trace: [], windows: [] })] }),
      PHONE_NOW,
    );
    assert.equal(view?.moments[0]?.why, null);
    assert.equal(view?.moments[0]?.window, null);
  });

  it("refuses a body that is not what the server sends", () => {
    const wrong: unknown[] = [
      null,
      body({ now: "soon" }),
      body({ before_ms: 0 }),
      body({ moments: "none" }),
      body({ moments: [moment({ complete: "yes" })] }),
      body({ moments: [moment({ window: { start: AT + 1000, end: AT - 1000 } })] }),
      body({
        moments: [moment({ why: { ...WHY, reasons: [{ part: "elbow", effect: "needed" }] } })],
      }),
      body({
        moments: [moment({ why: { ...WHY, reasons: [{ part: "impact", effect: "sure" }] } })],
      }),
      body({ moments: [moment({ why: { reasons: [], evidence: [{ name: "x", value: 1 }] } })] }),
      body({ moments: [moment({ trace: [{ end: AT, hz: 0, values: [1] }] })] }),
      body({ moments: [moment({ windows: [{ start: AT, end: AT + 1, fire: 1 }] })] }),
    ];
    for (const b of wrong) assert.equal(parseFallMoments(b, PHONE_NOW), null, JSON.stringify(b));
  });
});

describe("the reasons, in words", () => {
  const why = WHY as FallWhy;

  it("says what the flag needed, and what counted besides", () => {
    assert.equal(
      summarise(why),
      "Flagged on the tilt and movement overall: without any one of them, the window would not have been flagged. The impact and rotation counted too.",
    );
    assert.equal(
      summarise({ ...why, reasons: [{ part: "impact", effect: "needed" }] }),
      "Flagged on the impact: without it, the window would not have been flagged.",
    );
    assert.equal(
      summarise({ ...why, reasons: [{ part: "impact", effect: "counted" }] }),
      "No one part decided it. The impact pushed toward a fall, and the window would still have been flagged without it.",
    );
  });

  it("prints a part's measurements beside SisFall's, and nothing it was not sent", () => {
    assert.deepEqual(evidenceFor("impact", why), [
      {
        label: "Peak total acceleration",
        value: "4.97 g",
        context: "SisFall falls 4.05–6.90 g · everyday ≤ 3.43 g, 9 in 10",
      },
      {
        label: "Samples over 2 g",
        value: "6 of 100",
        context: "SisFall falls 4–7 of 100 · everyday ≤ 18 of 100, 9 in 10",
      },
    ]);
    assert.deepEqual(evidenceFor("orientation", why), [
      {
        label: "Tilt change, start to end",
        value: "92°",
        context: "SisFall falls 76–108° · everyday ≤ 31°, 9 in 10",
      },
    ]);
    assert.deepEqual(evidenceFor("movement", why), []);
    assert.deepEqual(evidenceFor("sequence", why), [
      { label: "The lowest moment came first", value: "0.30 s apart", context: null },
    ]);
  });
});

describe("laneOf", () => {
  it("never puts two neighbouring windows in one row", () => {
    const lanes = [-1000, -520, -40, 440, 920].map((start) =>
      laneOf({ start, end: start + 2000, fire: false }, 5),
    );
    assert.equal(new Set(lanes).size, 5);
  });
});
