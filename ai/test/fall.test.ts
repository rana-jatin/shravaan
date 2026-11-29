/**
 * Fall detection for a device that cannot run the model: the forwarder that
 * hands each connection's motion stream to the fall service, the HTTP client
 * it talks through, and the switch that turns it on.
 *
 * The model is not here. It runs in Python, and pi/tests/test_fall_service.py
 * tests that side.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Motion } from "@sp-i/protocol/device.ts";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import type { HttpFetch } from "@sp-i/shared/providers/http.ts";
import { registerCapabilities } from "../src/capabilities/register.ts";
import {
  AFTER_MS,
  BEFORE_MS,
  calibrationRoutes,
  createFallForwarder,
  fallCapability,
  MAX_BACKLOG,
  MAX_MOMENTS,
} from "../src/capabilities/fall.ts";
import {
  CalibrationConflict,
  FallStreamRefused,
  HttpFallCalibrator,
  HttpFallScorer,
  parseCalibration,
  type CalibrationReport,
  type FallCalibrator,
  type FallFound,
  type FallScorer,
  type FallWhy,
  type MotionBatch,
  type ScoreResult,
} from "../src/providers/fall-detector.ts";
import {
  FileFallJournal,
  readRecords,
  type FallJournal,
  type FallRecord,
} from "../src/store/fall-journal.ts";
import { testConfig } from "./helpers.ts";

const T0 = Date.UTC(2026, 10, 27, 9, 0, 0);
const FRAME = "AAD4AAAAAAAAAAAA";
const A = { uid: "u1", connection: "conn-a" };

function batch(seq: number): Motion {
  return { type: "motion", seq, hz: 200, frames: FRAME };
}

function answer(over: Partial<ScoreResult> = {}): ScoreResult {
  return {
    model: "fall_detector_v1",
    threshold: 0.9,
    restarted: false,
    falls: [],
    windows: [],
    trace: null,
    ...over,
  };
}

/** A fall, as a fall service from before reasons sent it unless told more. */
function fell(agoS: number, more: Partial<FallFound> = {}): FallFound {
  return { agoS, window: null, why: null, ...more };
}

const WHY: FallWhy = {
  reasons: [
    { part: "orientation", effect: "needed" },
    { part: "movement", effect: "needed" },
    { part: "impact", effect: "counted" },
    { part: "rotation", effect: "counted" },
    { part: "free_fall", effect: "barely" },
    { part: "sequence", effect: "barely" },
  ],
  evidence: [{ name: "smv_max", value: 4.97, falls: [4.05, 6.9], everyday: 3.43 }],
};

function recorder() {
  const lines: Array<{ level: string; msg: string; extra: Record<string, unknown> }> = [];
  return {
    lines,
    log: (level: string, msg: string, extra: Record<string, unknown> = {}) =>
      lines.push({ level, msg, extra }),
    said: (msg: string) => lines.filter((l) => l.msg === msg),
  };
}

/** A scorer whose answers are released by hand, one at a time. */
function heldScorer(reply: (b: MotionBatch) => ScoreResult = () => answer()) {
  const calls: MotionBatch[] = [];
  const waiting: Array<() => void> = [];
  const scorer: FallScorer = {
    score(b) {
      calls.push(b);
      return new Promise((resolve) => waiting.push(() => resolve(reply(b))));
    },
  };
  return {
    scorer,
    calls,
    /** Answer whatever is in flight, and let the next one go out. */
    async release(): Promise<void> {
      waiting.shift()?.();
      await ticks();
    },
  };
}

async function ticks(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

describe("the fall forwarder", () => {
  it("sends a connection's batches one at a time, in the order they came", async () => {
    const held = heldScorer();
    const r = recorder();
    const fwd = createFallForwarder({ scorer: held.scorer, log: r.log, now: () => T0 });
    fwd.push(A, batch(0));
    fwd.push(A, batch(50));
    fwd.push(A, batch(100));
    await ticks();

    assert.deepEqual(
      held.calls.map((c) => c.seq),
      [0],
      "the second waits for the first's answer",
    );
    await held.release();
    await held.release();
    await held.release();
    assert.deepEqual(
      held.calls.map((c) => c.seq),
      [0, 50, 100],
    );
    assert.deepEqual(held.calls[0], { stream: "conn-a", seq: 0, hz: 200, frames: FRAME });
    assert.equal(r.said("fall detection streaming").length, 1);
  });

  it("logs a fall at the time it happened, counted back from when its batch arrived", async () => {
    const r = recorder();
    const fwd = createFallForwarder({
      scorer: { score: async () => answer({ falls: [fell(1.5)] }) },
      log: r.log,
      now: () => T0,
    });
    fwd.push(A, batch(0));
    await fwd.settled();

    const [fall] = r.said("FALL detected");
    assert.equal(fall?.level, "warn");
    assert.equal(fall?.extra["uid"], "u1");
    assert.equal(fall?.extra["at"], new Date(T0 - 1500).toISOString());
    assert.match(String(fall?.extra["told"]), /nobody/);
    assert.ok(!("first_proba" in (fall?.extra ?? {})), "the probability never reaches this side");
  });

  it("drops batches once the service is MAX_BACKLOG behind, and says so once", async () => {
    const held = heldScorer();
    const r = recorder();
    const fwd = createFallForwarder({ scorer: held.scorer, log: r.log, now: () => T0 });
    for (let seq = 0; seq < MAX_BACKLOG + 3; seq++) fwd.push(A, batch(seq));
    assert.equal(r.said("fall detector is behind; dropping motion until it catches up").length, 1);

    for (let i = 0; i < MAX_BACKLOG; i++) await held.release();
    // Only what fit in the backlog went out. The service sees the hole in
    // seq when the next one arrives, and starts its detector again.
    assert.equal(held.calls.length, MAX_BACKLOG);
    fwd.push(A, batch(1000));
    await held.release();
    assert.equal(held.calls.at(-1)?.seq, 1000);
  });

  it("says once that the service stopped answering, and once that it came back", async () => {
    let up = false;
    const r = recorder();
    const fwd = createFallForwarder({
      scorer: {
        score: async () => {
          if (!up) throw new Error("connect ECONNREFUSED 127.0.0.1:8790");
          return answer();
        },
      },
      log: r.log,
      now: () => T0,
    });
    for (let seq = 0; seq < 4; seq++) fwd.push(A, batch(seq));
    await fwd.settled();
    up = true;
    for (let seq = 4; seq < 8; seq++) fwd.push(A, batch(seq));
    await fwd.settled();

    const down = r.said("fall detector not answering: falls are NOT being detected");
    assert.equal(down.length, 1);
    assert.equal(down[0]?.level, "error");
    assert.equal(r.said("fall detector answering again").length, 1);
  });

  it("stops sending a connection the service refused, and only that one", async () => {
    const calls: string[] = [];
    const r = recorder();
    const fwd = createFallForwarder({
      scorer: {
        score: async (b) => {
          calls.push(b.stream);
          if (b.stream === "conn-a") {
            throw new FallStreamRefused(422, "the fall model takes 200 Hz; this device sends 100");
          }
          return answer();
        },
      },
      log: r.log,
      now: () => T0,
    });
    fwd.push(A, batch(0));
    await fwd.settled();
    fwd.push(A, batch(50));
    fwd.push({ uid: "u2", connection: "conn-b" }, batch(0));
    await fwd.settled();

    assert.deepEqual(calls, ["conn-a", "conn-b"]);
    const [refused] = r.said("fall detector refused this device's motion; none of it is scored");
    assert.equal(refused?.extra["status"], 422);
    assert.equal(r.said("fall detector not answering: falls are NOT being detected").length, 0);
  });
});

describe("what the phone is told", () => {
  function clocked(score: FallScorer["score"]) {
    let t = T0;
    const fwd = createFallForwarder({ scorer: { score }, log: () => {}, now: () => t });
    return {
      fwd,
      advance: (ms: number) => {
        t += ms;
      },
    };
  }

  it("knows nothing about somebody whose device never sent motion", () => {
    const { fwd } = clocked(async () => answer());
    assert.deepEqual(fwd.status("nobody"), {
      now: T0,
      state: "no_motion",
      model: null,
      last_scored_at: null,
      falls: [],
    });
  });

  it("is watching while motion arrives and is scored, and says when the device goes quiet", async () => {
    const { fwd, advance } = clocked(async () => answer());
    fwd.push(A, batch(0));
    assert.equal(fwd.status("u1").state, "starting", "sent, not yet answered");
    await fwd.settled();
    assert.deepEqual(fwd.status("u1"), {
      now: T0,
      state: "watching",
      model: "fall_detector_v1",
      last_scored_at: T0,
      falls: [],
    });
    advance(11_000);
    assert.equal(fwd.status("u1").state, "no_motion");
  });

  it("lists the falls newest first, at the time each happened, for a day", async () => {
    const { fwd, advance } = clocked(async () => answer({ falls: [fell(1.5)] }));
    fwd.push(A, batch(0));
    await fwd.settled();
    advance(60_000);
    fwd.push(A, batch(50));
    await fwd.settled();

    assert.deepEqual(fwd.status("u1").falls, [{ at: T0 + 60_000 - 1500 }, { at: T0 - 1500 }]);
    assert.deepEqual(fwd.status("someone-else").falls, [], "one person's falls are theirs");
    assert.ok(!("first_proba" in (fwd.status("u1").falls[0] ?? {})));

    advance(24 * 60 * 60_000 - 30_000);
    assert.deepEqual(fwd.status("u1").falls, [{ at: T0 + 60_000 - 1500 }], "a day old is gone");
  });

  it("says the detector is not there, or refused the device, while motion is arriving", async () => {
    const down = clocked(async () => {
      throw new Error("fetch failed");
    });
    down.fwd.push(A, batch(0));
    await down.fwd.settled();
    assert.equal(down.fwd.status("u1").state, "not_answering");

    const refusing = clocked(async () => {
      throw new FallStreamRefused(422, "the fall model takes 200 Hz; this device sends 100");
    });
    refusing.fwd.push(A, batch(0));
    await refusing.fwd.settled();
    assert.equal(refusing.fwd.status("u1").state, "refused");
    // A reconnect is a new stream, and a new chance.
    refusing.fwd.push({ uid: "u1", connection: "conn-b" }, batch(0));
    assert.equal(refusing.fwd.status("u1").state, "starting");
  });
});

describe("the seconds around a fall", () => {
  /** Twelve values a batch, the newest 10 ms before the batch's newest frame, as serve.py sends. */
  const trace = (v: number) => ({ hz: 50, endAgoS: 0.01, values: Array<number>(12).fill(v) });

  function clocked(reply: (n: number) => ScoreResult, journal?: FallJournal) {
    let t = T0;
    let n = 0;
    const fwd = createFallForwarder({
      scorer: { score: async () => reply(n++) },
      log: () => {},
      now: () => t,
      journal,
    });
    return {
      fwd,
      /** Batches a quarter second apart, each answered before the next. */
      async send(batches = 1) {
        for (let i = 0; i < batches; i++) {
          fwd.push(A, batch(n * 50));
          await fwd.settled();
          t += 250;
        }
      },
      advance(ms: number) {
        t += ms;
      },
    };
  }

  /** Batch n arrives at T0 + 250 n. A fall with batch 30, 1.5 s before it: at = T0 + 6000, 4 s after the stream began. */
  const FALL_BATCH = 30;
  const AT = T0 + FALL_BATCH * 250 - 1500;
  const falling = (n: number) =>
    answer({
      restarted: n === 0,
      trace: trace(n === FALL_BATCH ? 4 : 1),
      windows: [{ startAgoS: 2.5, endAgoS: 0.5, fire: n === FALL_BATCH }],
      falls:
        n === FALL_BATCH ? [fell(1.5, { window: { startAgoS: 2.5, endAgoS: 0.5 }, why: WHY })] : [],
    });

  it("has nothing for somebody whose device never sent motion", () => {
    const { fwd } = clocked(() => answer());
    assert.deepEqual(fwd.moments("nobody"), {
      now: T0,
      model: null,
      before_ms: BEFORE_MS,
      after_ms: AFTER_MS,
      moments: [],
    });
  });

  it("keeps a fall's window, why it fired, and the motion from BEFORE_MS before to AFTER_MS after", async () => {
    const live = clocked(falling);
    await live.send(60); // 15 s, the fall at 6 s
    const { moments } = live.fwd.moments("u1");

    assert.equal(moments.length, 1);
    const [m] = moments;
    assert.ok(m);
    assert.equal(m.at, AT);
    assert.deepEqual(m.window, { start: AT - 1000, end: AT + 1000 });
    assert.deepEqual(m.why, WHY);
    assert.equal(m.complete, true);

    const ends = m.trace.map((s) => s.end);
    const first = ends[0] ?? 0;
    const last = ends[ends.length - 1] ?? 0;
    // Each batch is 12 values, 220 ms, ending at its own time: the trace starts
    // within a value of BEFORE_MS before (50 Hz is 20 ms a value), and ends
    // within a value of AFTER_MS after.
    assert.ok(
      first >= AT - BEFORE_MS && first - 220 <= AT - BEFORE_MS + 20,
      `begins at ${first - AT}`,
    );
    assert.ok(last > AT + AFTER_MS - 20 && last <= AT + AFTER_MS, `ends at ${last - AT}`);
    assert.deepEqual(ends, [...new Set(ends)].sort(), "each batch once, in order");
    assert.ok(
      m.trace.some((s) => s.values[0] === 4),
      "the batch the fall came with",
    );
    assert.ok(m.windows.every((w) => w.end >= AT - BEFORE_MS && w.start <= AT + AFTER_MS));
    assert.equal(m.windows.filter((w) => w.fire).length, 1);
    assert.ok(
      !JSON.stringify(m).includes("proba"),
      "why is decisions and measurements; how sure the model was stays in the fall service",
    );
  });

  it("is not complete until the seconds after the fall have arrived", async () => {
    const live = clocked(falling);
    await live.send(FALL_BATCH + 3);
    const [early] = live.fwd.moments("u1").moments;
    assert.equal(early?.complete, false);
    assert.ok((early?.trace.length ?? 0) > 0, "the before is there already");

    await live.send(20);
    assert.equal(live.fwd.moments("u1").moments[0]?.complete, true);
  });

  it("stops waiting for the seconds after when the device stops sending", async () => {
    const live = clocked(falling);
    await live.send(FALL_BATCH + 1);
    assert.equal(live.fwd.moments("u1").moments[0]?.complete, false);
    live.advance(11_000);
    assert.equal(live.fwd.moments("u1").moments[0]?.complete, true);
  });

  it("keeps the newest MAX_MOMENTS falls with their motion, newest first, and lists every one", async () => {
    // A fall every twenty batches, five seconds apart.
    const live = clocked((n) =>
      answer({ trace: trace(1), falls: n % 20 === 19 ? [fell(1.5)] : [] }),
    );
    await live.send(20 * (MAX_MOMENTS + 2));
    const { moments } = live.fwd.moments("u1");

    assert.equal(moments.length, MAX_MOMENTS);
    assert.equal(live.fwd.status("u1").falls.length, MAX_MOMENTS + 2);
    assert.deepEqual(
      moments.map((m) => m.at),
      live.fwd
        .status("u1")
        .falls.slice(0, MAX_MOMENTS)
        .map((f) => f.at),
    );
  });

  it("makes a moment from a fall service from before reasons, with nothing it did not send", async () => {
    const live = clocked(() => answer({ falls: [fell(1)] }));
    await live.send();
    const [m] = live.fwd.moments("u1").moments;
    assert.deepEqual(m, {
      at: T0 - 1000,
      window: null,
      why: null,
      complete: false,
      trace: [],
      windows: [],
    });
    assert.deepEqual(live.fwd.status("u1").falls, [{ at: T0 - 1000 }]);
  });

  it("forgets a fall a day old, with its motion", async () => {
    const live = clocked(falling);
    await live.send(60);
    live.advance(24 * 60 * 60_000);
    assert.deepEqual(live.fwd.moments("u1").moments, []);
  });

  describe("with a fall log", () => {
    /** A FileFallJournal without the disk: the same lines, read back the same way. */
    function memoryJournal(text: string[] = []) {
      let full = false;
      const journal: FallJournal = {
        where: "/data/falls.jsonl",
        load: () => readRecords(text.join("\n")),
        append(record) {
          if (full) throw new Error("ENOSPC: no space left on device");
          text.push(JSON.stringify(record));
        },
      };
      return {
        journal,
        text,
        lines: () => text.map((l) => JSON.parse(l) as FallRecord),
        fill() {
          full = true;
        },
      };
    }

    /** A restart: a new forwarder over a copy of the same file. */
    function restart(text: string[], at: number) {
      const r = recorder();
      const file = memoryJournal([...text]);
      const fwd = createFallForwarder({
        scorer: { score: async () => answer() },
        log: r.log,
        now: () => at,
        journal: file.journal,
      });
      return { fwd, r, file };
    }

    it("writes a fall when it is found, with its before, and again once its after is in", async () => {
      const j = memoryJournal();
      const live = clocked(falling, j.journal);
      await live.send(FALL_BATCH + 3);
      const [first] = j.lines();
      assert.equal(j.lines().length, 1);
      assert.ok(first);
      assert.equal(first.uid, "u1");
      assert.equal(first.at, AT);
      assert.equal(first.time, new Date(AT).toISOString());
      assert.equal(first.model, "fall_detector_v1");
      assert.equal(first.complete, false);
      assert.deepEqual(first.window, { start: AT - 1000, end: AT + 1000 });
      assert.deepEqual(first.why, WHY);
      assert.ok(first.trace.length > 0, "the before, already");

      await live.send(20);
      assert.equal(live.fwd.moments("u1").moments[0]?.complete, true, "the phone has the after");
      assert.equal(j.lines().length, 1, "windows that began inside it are still being scored");
      // Batch n's window starts 2.5 s before it arrives: 55's is the first to
      // start past AT + AFTER_MS.
      await live.send(3);
      assert.equal(j.lines().length, 2);
      await live.send(10);
      const [m] = live.fwd.moments("u1").moments;
      assert.equal(j.lines().length, 2, "and only once more");
      const last = j.lines()[1];
      assert.equal(last?.id, first.id, "the second line replaces the first");
      assert.equal(last?.complete, true);
      assert.ok((last?.trace.length ?? 0) > first.trace.length, "the after too");
      assert.deepEqual(last?.trace, m?.trace, "the line holds what the phone draws");
      assert.deepEqual(last?.windows, m?.windows);
      assert.ok(!j.text.join("\n").includes("proba"), "the probability never reaches the file");
    });

    it("after a restart, shows the last day's falls as it did before", async () => {
      const j = memoryJournal();
      const before = clocked(falling, j.journal);
      await before.send(60);
      const t = T0 + 60 * 250;

      const after = restart(j.text, t);
      assert.deepEqual(after.fwd.status("u1").falls, before.fwd.status("u1").falls);
      assert.deepEqual(after.fwd.moments("u1").moments, before.fwd.moments("u1").moments);
      assert.equal(
        after.fwd.status("u1").state,
        "no_motion",
        "the file says what happened, not that anything is watching now",
      );
      const [read] = after.r.said("fall log read");
      assert.equal(read?.level, "info");
      assert.equal(read?.extra["shown_from_the_last_day"], 1);

      after.fwd.stop();
      assert.equal(after.file.text.length, j.text.length, "reading the file back writes nothing");
    });

    it("keeps in the file a fall the phone no longer shows", async () => {
      const j = memoryJournal();
      const before = clocked(falling, j.journal);
      await before.send(60);

      const after = restart(j.text, AT + 24 * 60 * 60_000 + 1);
      assert.deepEqual(after.fwd.status("u1").falls, []);
      assert.deepEqual(after.fwd.moments("u1").moments, []);
      const [read] = after.r.said("fall log read");
      assert.equal(read?.extra["falls"], 1);
      assert.equal(read?.extra["shown_from_the_last_day"], 0);
    });

    it("writes a fall whose device went quiet before its after, when the phone next asks", async () => {
      const j = memoryJournal();
      const live = clocked(falling, j.journal);
      await live.send(FALL_BATCH + 1);
      live.advance(11_000);
      assert.equal(j.lines().length, 1, "nothing has arrived to settle it on");
      live.fwd.status("u1");
      assert.deepEqual(
        j.lines().map((l) => l.complete),
        [false, true],
      );
    });

    it("at shutdown, writes a fall still waiting on its after as it stands", async () => {
      const j = memoryJournal();
      const live = clocked(falling, j.journal);
      await live.send(FALL_BATCH + 3);
      live.fwd.stop();
      const lines = j.lines();
      assert.deepEqual(
        lines.map((l) => l.complete),
        [false, false],
      );
      assert.ok((lines[1]?.trace.length ?? 0) > (lines[0]?.trace.length ?? 0), "what had arrived");

      // Nothing more will come for it, so after a restart it is done waiting.
      const after = restart(j.text, T0 + 60 * 250);
      assert.equal(after.fwd.moments("u1").moments[0]?.complete, true);
    });

    it("costs the record and not the detector when the file cannot be written, and says so each time", async () => {
      let t = T0;
      const j = memoryJournal();
      const r = recorder();
      const fwd = createFallForwarder({
        scorer: { score: async () => answer({ falls: [fell(1.5)] }) },
        log: r.log,
        now: () => t,
        journal: j.journal,
      });
      fwd.push(A, batch(0));
      await fwd.settled();
      j.fill();
      t += 60_000;
      fwd.push(A, batch(50));
      await fwd.settled();

      assert.deepEqual(
        r.said("FALL detected").map((l) => l.extra["saved_to"]),
        ["/data/falls.jsonl", null],
      );
      const lost = r.said("could not save a fall to FALL_LOG_PATH: a restart will forget it");
      assert.equal(lost.length, 1);
      assert.equal(lost[0]?.level, "error");
      assert.equal(lost[0]?.extra["uid"], "u1");
      assert.equal(
        lost[0]?.extra["at"],
        new Date(t - 1500).toISOString(),
        "the log line is the record",
      );
      assert.equal(fwd.status("u1").falls.length, 2, "still found and shown");
    });
  });
});

describe("the fall log file", () => {
  function record(over: Partial<FallRecord> = {}): FallRecord {
    const at = over.at ?? T0;
    return {
      v: 1,
      id: "a",
      uid: "u1",
      at,
      time: new Date(at).toISOString(),
      model: "fall_detector_v1",
      complete: false,
      window: { start: at - 1000, end: at + 1000 },
      why: WHY,
      trace: [{ end: at, hz: 50, restarted: false, values: [1, 3.5] }],
      windows: [{ start: at - 1000, end: at + 1000, fire: true }],
      ...over,
    };
  }

  it("keeps each fall's newest line, oldest fall first, and skips a line it cannot read", () => {
    const text = [
      JSON.stringify(record({ id: "b", at: T0 + 5000 })),
      JSON.stringify(record({ id: "a" })),
      JSON.stringify(record({ id: "a", complete: true })),
      "",
      JSON.stringify(record({ id: "c" })).slice(0, 40), // a crash mid-line
      JSON.stringify({ ...record({ id: "d" }), v: 2 }),
      JSON.stringify({
        ...record({ id: "e" }),
        why: { reasons: [{ part: "elbow" }], evidence: [] },
      }),
      JSON.stringify({ ...record({ id: "f" }), at: 1e20 }),
      JSON.stringify({
        ...record({ id: "g" }),
        trace: [{ end: T0, hz: 50, restarted: false, values: [-1] }],
      }),
    ].join("\n");
    const { records, skipped } = readRecords(text);
    assert.deepEqual(
      records.map((r) => [r.id, r.complete]),
      [
        ["a", true],
        ["b", false],
      ],
    );
    assert.equal(skipped, 5);
    assert.deepEqual(records[0], record({ id: "a", complete: true }));
  });

  it("appends to a file it creates, directory and all, and reads it back", () => {
    const dir = mkdtempSync(join(tmpdir(), "falls-"));
    try {
      const path = join(dir, "nested", "falls.jsonl");
      const journal = new FileFallJournal(path);
      assert.deepEqual(journal.load(), { records: [], skipped: 0 }, "no file yet is no falls");
      journal.append(record());
      journal.append(record({ complete: true }));
      assert.equal(readFileSync(path, "utf8").split("\n").filter(Boolean).length, 2);
      assert.deepEqual(new FileFallJournal(path).load(), {
        records: [record({ complete: true })],
        skipped: 0,
      });
      if (process.platform !== "win32") {
        assert.equal(statSync(path).mode & 0o777, 0o600, "readable by its owner only");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("HttpFallScorer", () => {
  function fetchAnswering(status: number, body: string) {
    const sent: Array<{ url: string; method?: string; body?: string }> = [];
    const fetch: HttpFetch = async (url, init) => {
      sent.push({
        url,
        ...(init?.method ? { method: init.method } : {}),
        ...(init?.body ? { body: init.body } : {}),
      });
      return { ok: status >= 200 && status < 300, status, text: async () => body };
    };
    return { fetch, sent };
  }
  const b: MotionBatch = { stream: "conn-a", seq: 0, hz: 200, frames: FRAME };

  it("posts the batch and reads back when each fall was", async () => {
    const { fetch, sent } = fetchAnswering(
      200,
      JSON.stringify({ model: "m", threshold: 0.9, reset: true, events: [{ ago_s: 1.25 }] }),
    );
    const result = await new HttpFallScorer({ url: "http://127.0.0.1:8790/", fetch }).score(b);
    assert.deepEqual(result, {
      model: "m",
      threshold: 0.9,
      restarted: true,
      falls: [{ agoS: 1.25, window: null, why: null }],
      windows: [],
      trace: null,
    });
    assert.deepEqual(sent, [
      { url: "http://127.0.0.1:8790/v1/motion", method: "POST", body: JSON.stringify(b) },
    ]);
  });

  it("reads a fall's window and why it fired, and refuses either malformed", async () => {
    const event = {
      ago_s: 1.5,
      window: { start_ago_s: 2.5, end_ago_s: 0.5 },
      why: {
        reasons: WHY.reasons,
        evidence: [{ name: "smv_max", value: 4.97, falls: [4.05, 6.9], everyday: 3.43 }],
      },
    };
    const base = { model: "m", threshold: 0.9, reset: false };
    const { fetch } = fetchAnswering(200, JSON.stringify({ ...base, events: [event] }));
    const result = await new HttpFallScorer({ url: "http://x", fetch }).score(b);
    assert.deepEqual(result.falls, [
      { agoS: 1.5, window: { startAgoS: 2.5, endAgoS: 0.5 }, why: WHY },
    ]);

    const why = event.why;
    for (const wrong of [
      { ...event, window: { start_ago_s: 0.5, end_ago_s: 2.5 } },
      { ...event, why: { ...why, reasons: [{ part: "elbow", effect: "needed" }] } },
      { ...event, why: { ...why, reasons: [{ part: "impact", effect: "certain" }] } },
      { ...event, why: { ...why, evidence: [{ ...why.evidence[0], name: "Peak!" }] } },
      { ...event, why: { ...why, evidence: [{ ...why.evidence[0], falls: [4.05] }] } },
      { ...event, why: { reasons: why.reasons } },
    ]) {
      const scorer = new HttpFallScorer({
        url: "http://x",
        fetch: fetchAnswering(200, JSON.stringify({ ...base, events: [wrong] })).fetch,
      });
      await assert.rejects(() => scorer.score(b), /not a result/, JSON.stringify(wrong));
    }
  });

  it("reads each batch's windows and trace when the service sends them", async () => {
    const { fetch } = fetchAnswering(
      200,
      JSON.stringify({
        model: "m",
        threshold: 0.9,
        reset: false,
        events: [],
        windows: [{ start_ago_s: 2.74, end_ago_s: 0.74, fire: false }],
        trace: [1.01, 0.98],
        trace_hz: 50,
        trace_end_ago_s: 0.01,
      }),
    );
    const result = await new HttpFallScorer({ url: "http://x", fetch }).score(b);
    assert.deepEqual(result.windows, [{ startAgoS: 2.74, endAgoS: 0.74, fire: false }]);
    assert.deepEqual(result.trace, { hz: 50, endAgoS: 0.01, values: [1.01, 0.98] });

    const base = { model: "m", threshold: 0.9, reset: false, events: [] };
    for (const wrong of [
      { ...base, windows: [{ start_ago_s: 0.5, end_ago_s: 2.5, fire: true }] }, // ends before it starts
      { ...base, windows: [{ start_ago_s: 2.5, end_ago_s: 0.5, fire: "yes" }] },
      { ...base, trace: [1], trace_hz: 0, trace_end_ago_s: 0 },
      { ...base, trace: [-1], trace_hz: 50, trace_end_ago_s: 0 },
    ]) {
      const scorer = new HttpFallScorer({
        url: "http://x",
        fetch: fetchAnswering(200, JSON.stringify(wrong)).fetch,
      });
      await assert.rejects(() => scorer.score(b), /not a result/, JSON.stringify(wrong));
    }
  });

  it("tells a refusal from a service that is not there, or not making sense", async () => {
    const refused = new HttpFallScorer({
      url: "http://x",
      fetch: fetchAnswering(422, JSON.stringify({ detail: "takes 200 Hz" })).fetch,
    });
    await assert.rejects(
      () => refused.score(b),
      (err: unknown) => err instanceof FallStreamRefused && err.message === "takes 200 Hz",
    );

    const broken = new HttpFallScorer({ url: "http://x", fetch: fetchAnswering(500, "").fetch });
    await assert.rejects(
      () => broken.score(b),
      (err: unknown) => !(err instanceof FallStreamRefused) && /HTTP 500/.test(String(err)),
    );

    // Some other program on that port. A wrong URL is the service not being
    // there, said once for everybody, not a refusal of this one device.
    const stranger = new HttpFallScorer({
      url: "http://127.0.0.1:8765",
      fetch: fetchAnswering(404, JSON.stringify({ detail: "Not Found" })).fetch,
    });
    await assert.rejects(
      () => stranger.score(b),
      (err: unknown) =>
        !(err instanceof FallStreamRefused) &&
        String(err).includes("is http://127.0.0.1:8765/v1/motion the fall service?"),
    );

    for (const nonsense of [
      "not json",
      "{}",
      JSON.stringify({ model: "m", threshold: 0.9, reset: false, events: [{ ago_s: -1 }] }),
    ]) {
      const scorer = new HttpFallScorer({
        url: "http://x",
        fetch: fetchAnswering(200, nonsense).fetch,
      });
      await assert.rejects(() => scorer.score(b), /not a result/, nonsense);
    }
  });
});

describe("the fall capability", () => {
  it("is off without FALL_DETECTOR_URL, and then nobody reads motion", () => {
    const wiring = registerCapabilities(testConfig(), undefined, {
      capabilities: [fallCapability],
    });
    assert.deepEqual(wiring.unconfigured, ["fall"]);
    assert.deepEqual(wiring.motionHandlers, []);
  });

  it("forwards motion to the configured service", async () => {
    const urls: string[] = [];
    const fetch: HttpFetch = async (url) => {
      urls.push(url);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ model: "m", threshold: 0.9, reset: true, events: [] }),
      };
    };
    const r = recorder();
    const wiring = registerCapabilities(
      testConfig({ fallDetector: { url: "http://127.0.0.1:8790" } }),
      r.log,
      { capabilities: [fallCapability], fetch },
    );
    assert.equal(wiring.motionHandlers.length, 1);
    assert.match(String(r.said("fall detection ARMED")[0]?.extra["on_a_fall"]), /nothing else/);

    wiring.motionHandlers[0]?.(A, batch(0));
    await ticks();
    assert.deepEqual(urls, ["http://127.0.0.1:8790/v1/motion"]);

    // The phone's route, answered for whoever the caller was admitted as.
    const report = wiring.reports.find((rep) => rep.name === "fall");
    const route = report?.routes?.find((rt) => rt.path === "status");
    assert.equal(route?.method, "GET");
    const reply = await route?.handler({ uid: "u1", deviceId: null }, {});
    assert.ok(reply?.ok);
    assert.equal(reply.body["state"], "watching");
    assert.match(String(r.said("fall detection ARMED")[0]?.extra["saved_to"]), /^nowhere/);
    wiring.dispose();
  });

  it("saves each fall to FALL_LOG_PATH, and says where at boot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "falls-"));
    try {
      const path = join(dir, "falls.jsonl");
      const fetch: HttpFetch = async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ model: "m", threshold: 0.9, reset: true, events: [{ ago_s: 1 }] }),
      });
      const r = recorder();
      const wiring = registerCapabilities(
        testConfig({ fallDetector: { url: "http://127.0.0.1:8790", logPath: path } }),
        r.log,
        { capabilities: [fallCapability], fetch },
      );
      assert.equal(r.said("fall detection ARMED")[0]?.extra["saved_to"], path);
      wiring.motionHandlers[0]?.(A, batch(0));
      await ticks();
      wiring.dispose();

      const { records } = new FileFallJournal(path).load();
      assert.deepEqual(
        records.map((rec) => [rec.uid, rec.model]),
        [["u1", "m"]],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still detects when FALL_LOG_PATH cannot be opened, and says falls are not saved", () => {
    const dir = mkdtempSync(join(tmpdir(), "falls-"));
    try {
      // A file where the directory would have to be.
      writeFileSync(join(dir, "taken"), "");
      const r = recorder();
      const wiring = registerCapabilities(
        testConfig({
          fallDetector: {
            url: "http://127.0.0.1:8790",
            logPath: join(dir, "taken", "falls.jsonl"),
          },
        }),
        r.log,
        { capabilities: [fallCapability] },
      );
      assert.equal(wiring.motionHandlers.length, 1, "the detector is not the file");
      const [cannot] = r.said(
        "cannot open FALL_LOG_PATH: falls are detected and shown, and NOT saved",
      );
      assert.equal(cannot?.level, "error");
      assert.match(String(r.said("fall detection ARMED")[0]?.extra["saved_to"]), /^nowhere/);
      wiring.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FALL_DETECTOR_URL", () => {
  function load(env: Record<string, string>) {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "test-key", ...env };
      return loadConfig();
    } finally {
      process.env = saved;
    }
  }

  it("keeps FALL_LOG_PATH as given, and refuses it without FALL_DETECTOR_URL", () => {
    assert.equal(
      load({ FALL_DETECTOR_URL: "http://127.0.0.1:8790", FALL_LOG_PATH: "data/falls.jsonl" })
        .fallDetector.logPath,
      "data/falls.jsonl",
    );
    assert.throws(
      () => load({ FALL_LOG_PATH: "data/falls.jsonl" }),
      /FALL_LOG_PATH requires FALL_DETECTOR_URL/,
    );
  });

  it("is unset by default, and checked at boot when it is set", () => {
    assert.deepEqual(load({}).fallDetector, { url: null, token: null, logPath: null });
    assert.deepEqual(load({ FALL_DETECTOR_URL: "http://127.0.0.1:8790/" }).fallDetector, {
      url: "http://127.0.0.1:8790",
      token: null,
      logPath: null,
    });
    assert.throws(
      () => load({ FALL_DETECTOR_URL: "not a url" }),
      /FALL_DETECTOR_URL must be a URL/,
    );
    assert.throws(
      () => load({ FALL_DETECTOR_URL: "ws://127.0.0.1:8790" }),
      /FALL_DETECTOR_URL must be http/,
    );
  });
});

describe("recalibrating the threshold", () => {
  /** What pi/pi_client/fall/calibration.py answers with a proposal waiting. */
  const READY = {
    now_ms: 1_000_000,
    state: "ready",
    watched_s: 12.5,
    needed_s: 900,
    threshold: 0.96,
    trained_threshold: 0.96,
    model: "fall_detector_v1",
    proposal: {
      from: 0.96,
      threshold: 0.98,
      watched_s: 905,
      allowed: 0,
      flagged: [400_000, 700_000],
      flagged_count: 2,
      sensitivity: { from: 0.9889, to: 0.9878 },
    },
    last: null,
    problem: null,
  };

  function service(status: number, body: unknown) {
    const sent: Array<{ url: string; method?: string; body?: string }> = [];
    const fetch: HttpFetch = async (url, init) => {
      sent.push({
        url,
        ...(init?.method ? { method: init.method } : {}),
        ...(init?.body ? { body: init.body } : {}),
      });
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(body),
      };
    };
    return { calibrator: new HttpFallCalibrator({ url: "http://127.0.0.1:8790/", fetch }), sent };
  }

  it("reads where it stands, and says nothing for a service started without --calibrate", async () => {
    const ready = await service(200, READY).calibrator.status();
    assert.equal(ready?.state, "ready");
    assert.deepEqual(ready?.proposal, {
      from: 0.96,
      threshold: 0.98,
      watchedS: 905,
      allowed: 0,
      flagged: [400_000, 700_000],
      flaggedCount: 2,
      sensitivity: { from: 0.9889, to: 0.9878 },
    });
    assert.equal(await service(404, { detail: "calibration is off" }).calibrator.status(), null);
  });

  it("refuses a report that does not read, rather than drawing half of one", () => {
    for (const wrong of [
      { ...READY, proposal: { ...READY.proposal, threshold: 0.95 } }, // lower: never offered
      { ...READY, proposal: null }, // ready with nothing to ask
      { ...READY, state: "watching" }, // a proposal while recording
      { ...READY, threshold: 1.2 },
      { ...READY, proposal: { ...READY.proposal, flagged: ["10:42"] } },
      { ...READY, last: { outcome: "guessed", at_ms: 1, threshold: 0.96 } },
    ]) {
      assert.equal(parseCalibration(wrong), null, JSON.stringify(wrong));
    }
  });

  it("carries the answer with the threshold that was shown, and a conflict as its own error", async () => {
    const answered = service(200, {
      ...READY,
      state: "watching",
      threshold: 0.98,
      proposal: null,
    });
    const report = await answered.calibrator.decide("accept", 0.98);
    assert.equal(report.threshold, 0.98);
    assert.deepEqual(answered.sent, [
      {
        url: "http://127.0.0.1:8790/v1/calibration",
        method: "POST",
        body: JSON.stringify({ decision: "accept", threshold: 0.98 }),
      },
    ]);
    await assert.rejects(
      () =>
        service(409, { detail: "no recalibration is waiting" }).calibrator.decide("accept", 0.98),
      (err: unknown) => err instanceof CalibrationConflict && /no recalibration/.test(err.message),
    );
  });

  /** A calibrator answering from a script, and what it was asked. */
  function scripted(report: CalibrationReport | null, onDecide?: () => CalibrationReport) {
    const asked: Array<[string, number]> = [];
    const calibrator: FallCalibrator = {
      status: async () => report,
      decide: async (decision, threshold) => {
        asked.push([decision, threshold]);
        if (!onDecide) throw new CalibrationConflict("no recalibration is waiting for an answer");
        return onDecide();
      },
    };
    return { calibrator, asked };
  }

  const parsed = parseCalibration(READY);
  assert.ok(parsed);
  const SERVER_NOW = 1_000_500;
  const route = (calibrator: FallCalibrator, method: "GET" | "POST", log = recorder().log) => {
    const r = calibrationRoutes(calibrator, log, () => SERVER_NOW).find(
      (x) => x.method === method && x.path === "calibration",
    );
    assert.ok(r);
    return r;
  };
  const PERSON = { uid: "u1", deviceId: null };

  it("hands the phone the question on this server's clock", async () => {
    const reply = await route(scripted(parsed).calibrator, "GET").handler(PERSON, {});
    assert.ok(reply.ok);
    const proposal = reply.body["proposal"] as Record<string, unknown>;
    assert.equal(reply.body["now"], SERVER_NOW);
    // The service's clock was 500 ms behind this one.
    assert.deepEqual(proposal["flagged"], [400_500, 700_500]);
    assert.equal(proposal["threshold"], 0.98);

    const off = await route(scripted(null).calibrator, "GET").handler(PERSON, {});
    assert.ok(off.ok);
    assert.deepEqual(off.body, { now: SERVER_NOW, state: "off" });
  });

  it("raises the threshold only on an accept naming it, and says who did", async () => {
    const r = recorder();
    const after = { ...parsed, state: "watching" as const, threshold: 0.98, proposal: null };
    const s = scripted(parsed, () => after);
    const post = route(s.calibrator, "POST", r.log);

    const bad = await post.handler(PERSON, { decision: "accept" });
    assert.equal(bad.ok, false, "no threshold, no answer");
    assert.deepEqual(s.asked, []);

    const reply = await post.handler(PERSON, { decision: "accept", threshold: 0.98 });
    assert.ok(reply.ok);
    assert.equal(reply.body["decided"], true);
    assert.equal(reply.body["threshold"], 0.98);
    assert.deepEqual(s.asked, [["accept", 0.98]]);
    const [raised] = r.said("fall threshold RAISED");
    assert.equal(raised?.level, "warn");
    assert.equal(raised?.extra["uid"], "u1");
  });

  it("answers an out-of-date screen with the question as it stands", async () => {
    const reply = await route(scripted(parsed).calibrator, "POST").handler(PERSON, {
      decision: "accept",
      threshold: 0.98,
    });
    assert.ok(reply.ok);
    assert.equal(reply.body["decided"], false);
    assert.match(String(reply.body["detail"]), /no recalibration/);
    assert.equal(reply.body["state"], "ready");
  });
});

describe("the fall service's secret", () => {
  const TOKEN = "k".repeat(24) + "0123456789abcdef";
  const URL = "https://fall-service.example.com";

  function recording(
    status = 200,
    body: unknown = { model: "m", threshold: 0.9, reset: true, events: [] },
  ) {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetch: HttpFetch = async (url, init) => {
      seen.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
      return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
    };
    return { fetch, seen };
  }
  const batchBody: MotionBatch = { stream: "conn-a", seq: 0, hz: 200, frames: FRAME };

  it("sends it as a bearer token on a batch and on both calibration calls, and only when set", async () => {
    const withToken = recording();
    await new HttpFallScorer({ url: URL, fetch: withToken.fetch, token: TOKEN }).score(batchBody);
    assert.equal(withToken.seen[0]?.headers["authorization"], `Bearer ${TOKEN}`);

    const without = recording();
    await new HttpFallScorer({ url: URL, fetch: without.fetch }).score(batchBody);
    assert.ok(
      !("authorization" in (without.seen[0]?.headers ?? {})),
      "none for a service that has none",
    );

    const cal = recording(200, { now_ms: 1, state: "off" });
    const calibrator = new HttpFallCalibrator({ url: URL, fetch: cal.fetch, token: TOKEN });
    await calibrator.status().catch(() => undefined);
    await calibrator.decide("accept", 0.98).catch(() => undefined);
    assert.deepEqual(
      cal.seen.map((c) => c.headers["authorization"]),
      [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`],
    );
  });

  it("says a refused secret is a refused secret, and not a service that is down", async () => {
    const refused = recording(401, { detail: "unauthorized" });
    const scorer = new HttpFallScorer({ url: URL, fetch: refused.fetch, token: TOKEN });
    await assert.rejects(
      () => scorer.score(batchBody),
      (err: unknown) =>
        !(err instanceof FallStreamRefused) &&
        /refused FALL_DETECTOR_TOKEN/.test(String(err)) &&
        !String(err).includes(TOKEN),
    );
    const calibrator = new HttpFallCalibrator({ url: URL, fetch: refused.fetch, token: TOKEN });
    await assert.rejects(() => calibrator.status(), /refused FALL_DETECTOR_TOKEN/);
    await assert.rejects(() => calibrator.decide("accept", 0.98), /refused FALL_DETECTOR_TOKEN/);
  });

  it("is in the boot line as a yes or no, and in no log line as a value", () => {
    const r = recorder();
    const wiring = registerCapabilities(
      testConfig({ fallDetector: { url: URL, token: TOKEN } }),
      r.log,
      { capabilities: [fallCapability], fetch: recording().fetch },
    );
    assert.equal(r.said("fall detection ARMED")[0]?.extra["authenticated"], true);
    assert.ok(!JSON.stringify(r.lines).includes(TOKEN));
    wiring.dispose();
  });

  describe("FALL_DETECTOR_TOKEN", () => {
    function load(env: Record<string, string>) {
      const saved = process.env;
      try {
        process.env = { SARVAM_API_KEY: "test-key", ...env };
        return loadConfig();
      } finally {
        process.env = saved;
      }
    }

    it("is read when it is long enough and the address is one it can safely go to", () => {
      assert.equal(
        load({ FALL_DETECTOR_URL: URL, FALL_DETECTOR_TOKEN: TOKEN }).fallDetector.token,
        TOKEN,
      );
      assert.equal(load({ FALL_DETECTOR_URL: URL }).fallDetector.token, null);
      // On this machine, in the clear, is fine: it never leaves it.
      assert.equal(
        load({ FALL_DETECTOR_URL: "http://127.0.0.1:8790", FALL_DETECTOR_TOKEN: TOKEN })
          .fallDetector.token,
        TOKEN,
      );
    });

    it("refuses to boot with a bad one, rather than run unprotected or leak it", () => {
      assert.throws(() => load({ FALL_DETECTOR_TOKEN: TOKEN }), /requires FALL_DETECTOR_URL/);
      assert.throws(
        () => load({ FALL_DETECTOR_URL: URL, FALL_DETECTOR_TOKEN: "short" }),
        /at least 24 characters/,
      );
      assert.throws(
        () => load({ FALL_DETECTOR_URL: "http://fall.internal:8790", FALL_DETECTOR_TOKEN: TOKEN }),
        /plain http:\/\/ to another machine/,
      );
    });
  });
});
