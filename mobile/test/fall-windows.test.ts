/**
 * The Health tab's fall-window charts against the rules of the model they draw.
 *
 * The data is generated (scripts/make-fall-windows.py) and the charts trust it:
 * where a window starts, what it was labelled and when the detector would have
 * spoken. So these tests check the file against SisFall_model's own rules, the
 * window grid, the label bands and the report time, rather than against itself.
 * A regenerated file that drifts from preprocess.py or detector.py fails here.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  defaultWindow,
  fires,
  nearestWindow,
  niceTicks,
  reportDelayS,
  windowCentreS,
  windowEndS,
  type FallWindowData,
} from "../src/services/fallWindows.ts";

const data = JSON.parse(
  readFileSync(new URL("../src/data/fall-windows.json", import.meta.url), "utf8"),
) as FallWindowData;

describe("fall-windows.json", () => {
  it("is the model's window: 2 s at 50 Hz, stepping 0.48 s", () => {
    assert.equal(data.fs, 50);
    assert.equal(data.win, 100);
    assert.equal(data.stride_eval, 24);
    assert.equal(data.win / data.fs, 2);
  });

  it("puts every window on the evaluation grid, inside its recording", () => {
    for (const trial of data.trials) {
      trial.windows.forEach((w, i) => {
        assert.equal(w.s, i * data.stride_eval, `${trial.id} window ${i}`);
        assert.ok(w.s + data.win <= trial.n, `${trial.id} window ${i} runs past the end`);
      });
      // The grid stops at the last window that fits, and none is missing.
      assert.ok(trial.windows.length * data.stride_eval + data.win > trial.n, trial.id);
      for (const axis of [trial.ax, trial.ay, trial.az, trial.gx, trial.gy, trial.gz]) {
        assert.equal(axis.length, trial.n, trial.id);
      }
    }
  });

  it("labels windows by their centre's distance from the impact", () => {
    for (const trial of data.trials) {
      for (const w of trial.windows) {
        if (trial.impact === null) {
          assert.equal(w.l, 0, `${trial.id}: an activity has no positive window`);
          continue;
        }
        const off = Math.abs(windowCentreS(data, w) - trial.impact / data.fs);
        const expected = off <= data.pos_s ? 1 : off <= data.guard_s ? -1 : 0;
        assert.equal(w.l, expected, `${trial.id} window at ${w.s}`);
      }
    }
  });

  it("reports at the first firing window, once its margin has arrived", () => {
    for (const trial of data.trials) {
      const first = trial.windows.find((w) => fires(w));
      if (first === undefined) {
        assert.equal(trial.report, null, trial.id);
        continue;
      }
      assert.ok(trial.report !== null, trial.id);
      assert.equal(trial.report.s, first.s, trial.id);
      assert.ok(
        Math.abs(trial.report.t_report_s - (windowEndS(data, first) + data.margin_s)) < 1e-6,
        trial.id,
      );
    }
  });

  it("agrees between probability, score and the fire flag", () => {
    for (const trial of data.trials) {
      for (const w of trial.windows) {
        // Rounding of p and z can only blur a window sitting on the threshold.
        if (Math.abs(w.z - data.threshold_logit) > 0.05) {
          assert.equal(fires(w), w.z >= data.threshold_logit, `${trial.id} window at ${w.s}`);
        }
        assert.equal(w.f.length, data.key_features.length);
      }
    }
  });

  it("catches every fall shown, within two seconds, and flags no activity", () => {
    for (const trial of data.trials) {
      const delay = reportDelayS(data, trial);
      if (trial.is_fall) {
        assert.ok(delay !== null && delay > 0 && delay < 2, `${trial.id}: ${delay}`);
      } else {
        assert.equal(trial.report, null, `${trial.id} fired on an activity`);
      }
    }
  });
});

describe("nearestWindow", () => {
  const trial = data.trials[0];
  assert.ok(trial !== undefined);

  it("maps each window's centre back to that window", () => {
    trial.windows.forEach((w, i) => {
      assert.equal(nearestWindow(data, trial, windowCentreS(data, w)), i);
    });
  });

  it("clamps outside the recording", () => {
    assert.equal(nearestWindow(data, trial, -5), 0);
    assert.equal(nearestWindow(data, trial, 1e6), trial.windows.length - 1);
  });
});

describe("defaultWindow", () => {
  it("opens a fall on the window the detector reported", () => {
    for (const trial of data.trials.filter((t) => t.report !== null)) {
      assert.equal(trial.windows[defaultWindow(trial)]?.s, trial.report?.s, trial.id);
    }
  });

  it("opens an activity on the window that came closest to firing", () => {
    for (const trial of data.trials.filter((t) => t.report === null)) {
      const best = Math.max(...trial.windows.map((w) => w.z));
      assert.equal(trial.windows[defaultWindow(trial)]?.z, best, trial.id);
    }
  });
});

describe("niceTicks", () => {
  it("contains the range on round steps", () => {
    const ticks = niceTicks(-0.83, 4.94, 4);
    assert.ok((ticks[0] ?? 0) <= -0.83 && (ticks[ticks.length - 1] ?? 0) >= 4.94);
    assert.deepEqual(ticks, [-2, 0, 2, 4, 6]);
  });
});
