/**
 * The step counter against synthetic accelerometer traces.
 *
 * SYNTHETIC, NOT RECORDED. Each trace is gravity plus a sine at the step rate
 * plus seeded noise, pointed in a fixed tilted direction. That is enough to
 * hold the counter to what it promises (a rhythm counts, rest and jolts do
 * not, and the sampling rate does not change the answer), and not enough to
 * say it is accurate in a pocket. Recorded traces from a phone are the next
 * thing this file should get.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVE_MINUTE_STEPS,
  localDateKey,
  StepCounter,
  StepLog,
  stepsIn,
  type MotionSample,
} from "../src/services/steps.ts";
import { G, trace } from "./traces.ts";

function count(samples: MotionSample[], counter = new StepCounter()): number {
  return samples.reduce((sum, s) => sum + counter.push(s), 0);
}

function near(actual: number, expected: number, within: number, what: string): void {
  assert.ok(
    Math.abs(actual - expected) <= within,
    `${what}: counted ${actual}, expected ${expected} ± ${within}`,
  );
}

describe("counting steps", () => {
  it("counts a minute's walk at 108 steps a minute", () => {
    near(count(trace({ seconds: 60, stepHz: 1.8 })), 108, 3, "walk");
  });

  it("gives the same answer whatever rate the browser samples at", () => {
    for (const hz of [25, 60, 100]) {
      near(count(trace({ seconds: 60, stepHz: 1.8, hz })), 108, 3, `${hz} Hz`);
    }
  });

  it("copes with uneven timing between samples", () => {
    near(count(trace({ seconds: 60, stepHz: 1.8, jitterMs: 8 })), 108, 3, "jittered");
  });

  it("counts a run, which is faster and harder", () => {
    near(count(trace({ seconds: 30, stepHz: 2.8, amp: 4 })), 84, 3, "run");
  });

  it("counts a slow walk", () => {
    near(count(trace({ seconds: 60, stepHz: 1.2, amp: 2 })), 72, 3, "slow walk");
  });

  it("counts nothing for a phone lying still", () => {
    assert.equal(count(trace({ seconds: 120, noise: 0.15 })), 0);
  });

  it("counts nothing for jolts: picking it up, putting it down, a knock", () => {
    const jolts = trace({
      seconds: 60,
      extra: (ms) => (ms % 3000 < 60 ? 6 : 0),
    });
    assert.equal(count(jolts), 0);
  });

  it("counts nothing for three steps and a stop, which is not a walk", () => {
    // At 1.8 Hz the stride peaks at 0.14 s, 0.69 s and 1.25 s; the fourth would be 1.81 s.
    assert.equal(count(trace({ seconds: 1.6, stepHz: 1.8 })), 0);
    assert.equal(count(trace({ seconds: 1.9, stepHz: 1.8 })), 4, "and the fourth makes it one");
  });

  it("starts again after the page was hidden, and invents nothing for the gap", () => {
    const counter = new StepCounter();
    const first = count(trace({ seconds: 20, stepHz: 1.8, start: 0 }), counter);
    // Thirty seconds with no samples: the tab was in the background.
    const second = count(trace({ seconds: 20, stepHz: 1.8, start: 50_000, seed: 2 }), counter);
    near(first, 36, 2, "before");
    near(second, 36, 2, "after");
  });

  it("ignores a sample that is not a number", () => {
    const counter = new StepCounter();
    assert.equal(counter.push({ t: 1, x: Number.NaN, y: 0, z: 0 }), 0);
    assert.equal(counter.push({ t: Number.NaN, x: 0, y: 0, z: G }), 0);
  });
});

describe("the day the steps add up to", () => {
  const at = (h: number, m = 0, s = 0, day = 10) => new Date(2026, 10, day, h, m, s).getTime();

  it("puts steps in the local hour they were walked", () => {
    const log = new StepLog();
    log.record(at(9, 15), 4);
    log.record(at(9, 59), 10);
    log.record(at(10, 0), 3);
    const day = log.day(localDateKey(at(9)))!;
    assert.equal(day.hourly[9], 14);
    assert.equal(day.hourly[10], 3);
    assert.equal(stepsIn(day), 17);
  });

  it("knows which hours it was listening in, steps or none", () => {
    const log = new StepLog();
    log.observe(at(6, 30));
    log.record(at(9, 15), 4);
    const day = log.day(localDateKey(at(9)))!;
    assert.deepEqual(
      day.observed.flatMap((seen, hour) => (seen ? [hour] : [])),
      [6, 9],
    );
    assert.equal(day.hourly[6], 0, "listened, and nobody walked");
  });

  it("calls a minute active once it holds enough steps, and only once", () => {
    const log = new StepLog();
    for (let s = 0; s < ACTIVE_MINUTE_STEPS + 20; s++) log.record(at(8, 0, s % 60), 1);
    log.record(at(8, 1), ACTIVE_MINUTE_STEPS - 1);
    assert.equal(log.day(localDateKey(at(8)))!.activeMinutes, 1);
  });

  it("starts a new day at local midnight, and keeps a month", () => {
    const log = new StepLog();
    for (let d = 1; d <= 40; d++) log.record(new Date(2026, 9, d, 12).getTime(), d);
    assert.equal(log.days().length, 31);
    assert.equal(log.days()[0]!.date, "2026-10-10");
    assert.equal(log.day("2026-10-01"), null);
  });

  it("survives a reload as plain data, and trusts storage only as far as its shape", () => {
    const log = new StepLog();
    log.record(at(7), 12);
    const stored = JSON.parse(JSON.stringify(log.days())) as unknown[];
    const back = new StepLog([
      ...stored,
      { date: "yesterday", hourly: [], observed: [], activeMinutes: 0 },
      {
        date: "2026-11-09",
        hourly: new Array(24).fill(-1),
        observed: new Array(24).fill(true),
        activeMinutes: 0,
      },
      { date: "2026-11-08", hourly: new Array(24).fill(0), activeMinutes: 0 },
      "not a day",
      null,
    ]);
    assert.deepEqual(back.days(), log.days());
  });
});
