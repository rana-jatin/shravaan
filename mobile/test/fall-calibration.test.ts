/**
 * Recalibrating the fall threshold, as the phone reads and says it: the
 * route's body put on the phone's clock, anything malformed refused, and a
 * question that lists what is being labelled and what it costs, and is only
 * asked when there is one.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  calibrationCopy,
  parseFallCalibration,
  percent,
  thresholdText,
  type CalibrationView,
} from "../src/services/fallCalibration.ts";

const SERVER_NOW = 1_000_000_000;
/** Minutes since the epoch: a clock any locale reads the same. */
const clock = (ms: number) => `t${Math.round(ms / 60_000)}`;
/** The phone's clock runs 5 s ahead of the server's. */
const PHONE_NOW = SERVER_NOW + 5000;

const READY = {
  now: SERVER_NOW,
  state: "ready",
  watched_s: 30,
  needed_s: 900,
  threshold: 0.96,
  trained_threshold: 0.96,
  model: "fall_detector_v1",
  proposal: {
    from: 0.96,
    threshold: 0.98,
    watched_s: 905,
    allowed: 0,
    flagged: [SERVER_NOW - 600_000, SERVER_NOW - 300_000],
    flagged_count: 2,
    sensitivity: { from: 0.9888765, to: 0.9877641 },
  },
  last: null,
  problem: null,
};

function shown(body: unknown): Exclude<CalibrationView, { state: "off" }> {
  const view = parseFallCalibration(body, PHONE_NOW);
  assert.ok(view !== null && view.state !== "off", JSON.stringify(body));
  return view;
}

describe("reading the calibration route", () => {
  it("puts the flagged moments on this phone's clock", () => {
    const view = shown(READY);
    assert.deepEqual(view.proposal?.flagged, [PHONE_NOW - 600_000, PHONE_NOW - 300_000]);
    assert.equal(view.proposal?.threshold, 0.98);
  });

  it("is off when the fall service does not calibrate", () => {
    assert.deepEqual(parseFallCalibration({ now: SERVER_NOW, state: "off" }, PHONE_NOW), {
      state: "off",
    });
  });

  it("refuses what it cannot read, rather than offering a threshold nobody checked", () => {
    for (const wrong of [
      { ...READY, now: "soon" },
      { ...READY, state: "thinking" },
      { ...READY, proposal: null }, // a question with nothing in it
      { ...READY, state: "watching" }, // an offer while watching
      { ...READY, proposal: { ...READY.proposal, threshold: 0.95 } }, // never down
      { ...READY, proposal: { ...READY.proposal, flagged: ["10:42"] } },
      { ...READY, last: { outcome: "guessed", at: SERVER_NOW, threshold: 0.96 } },
    ]) {
      assert.equal(parseFallCalibration(wrong, PHONE_NOW), null, JSON.stringify(wrong));
    }
  });
});

describe("what the card says", () => {
  it("asks only when there is a question, naming the moments, the change and its cost", () => {
    const copy = calibrationCopy(shown(READY), clock);
    assert.equal(copy.heading, "Recalibrate the fall detector?");
    const [flagged, change, cost, caution] = copy.lines;
    assert.equal(
      flagged,
      `In 15 minutes of watching, the detector flagged 2 moments: ${clock(PHONE_NOW - 600_000)}, ${clock(PHONE_NOW - 300_000)}.`,
    );
    assert.match(
      change ?? "",
      /If none of them was a fall, raising its threshold from 0\.96 to 0\.98/,
    );
    assert.equal(cost, "On SisFall's recordings, that finds 98.8% of falls instead of 98.9%.");
    assert.match(caution ?? "", /only say yes if you are sure/i);
    assert.deepEqual(copy.ask, { accept: "None was a fall: recalibrate", decline: "Keep 0.96" });
    assert.ok(!copy.lines.join(" ").includes("proba"), "a threshold, never a probability");
  });

  it("lists five moments and counts the rest", () => {
    const flagged = Array.from({ length: 8 }, (_, i) => SERVER_NOW - (8 - i) * 60_000);
    const copy = calibrationCopy(
      shown({ ...READY, proposal: { ...READY.proposal, flagged, flagged_count: 8 } }),
      clock,
    );
    assert.match(copy.lines[0] ?? "", /8 moments: .* and 3 more\.$/);
  });

  it("while watching, shows how far to the next check and asks nothing", () => {
    const copy = calibrationCopy(
      shown({ ...READY, state: "watching", watched_s: 545, proposal: null }),
      clock,
    );
    assert.equal(copy.ask, null);
    assert.deepEqual(copy.progress, { fraction: 545 / 900, text: "9 minutes of 15 minutes" });
  });

  it("says what happened last, in words that do not judge anybody", () => {
    const at = SERVER_NOW - 60_000;
    const after = (last: Record<string, unknown>) =>
      calibrationCopy(
        shown({ ...READY, state: "watching", proposal: null, last: { at, ...last } }),
        clock,
      ).lines[1];
    assert.match(
      after({ outcome: "accepted", threshold: 0.98, offered: 0.98 }) ?? "",
      /you said yes: the threshold was raised to 0\.98/,
    );
    assert.match(
      after({ outcome: "declined", threshold: 0.96, offered: 0.98 }) ?? "",
      /kept the threshold at 0\.96\. Those moments will not be used to raise it/,
    );
    assert.match(
      after({ outcome: "kept", threshold: 0.96, watched_s: 905, flagged_count: 0 }) ?? "",
      /15 minutes of watching, with nothing flagged that needs a change/,
    );
    assert.match(
      after({ outcome: "set_aside", threshold: 0.96, flagged_count: 1 }) ?? "",
      /1 moment looked like falls .* kept for retraining/,
    );
  });

  it("says when calibration stopped, and that detection did not", () => {
    const copy = calibrationCopy(
      shown({ ...READY, state: "stopped", proposal: null, problem: "OSError: disk full" }),
      clock,
    );
    assert.equal(
      copy.lines[0],
      "Calibration stopped: OSError: disk full. Fall detection goes on at 0.96.",
    );
  });

  it("writes thresholds and shares the way the sweep has them", () => {
    assert.equal(thresholdText(0.985), "0.985");
    assert.equal(thresholdText(0.9400000000000001), "0.94");
    assert.equal(percent(0.9755283), "97.6%");
  });
});
