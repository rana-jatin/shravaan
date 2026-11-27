/**
 * Fall detection for a device that cannot run the model: the forwarder that
 * hands each connection's motion stream to the fall service, the HTTP client
 * it talks through, and the switch that turns it on.
 *
 * The model is not here. It runs in Python, and pi/tests/test_fall_service.py
 * tests that side.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Motion } from "@sp-i/protocol/device.ts";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import type { HttpFetch } from "@sp-i/shared/providers/http.ts";
import { registerCapabilities } from "../src/capabilities/register.ts";
import {
  createFallForwarder,
  fallCapability,
  LIVE_MS,
  MAX_BACKLOG,
} from "../src/capabilities/fall.ts";
import {
  FallStreamRefused,
  HttpFallScorer,
  type FallScorer,
  type MotionBatch,
  type ScoreResult,
} from "../src/providers/fall-detector.ts";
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
      scorer: { score: async () => answer({ falls: [{ agoS: 1.5 }] }) },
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
    const { fwd, advance } = clocked(async () => answer({ falls: [{ agoS: 1.5 }] }));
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

describe("the live graph", () => {
  /** Twelve values a batch, the newest 10 ms before the batch's newest frame, as serve.py sends. */
  const trace = (v: number) => ({ hz: 50, endAgoS: 0.01, values: Array<number>(12).fill(v) });

  function clocked(reply: (n: number) => ScoreResult) {
    let t = T0;
    let n = 0;
    const fwd = createFallForwarder({
      scorer: { score: async () => reply(n++) },
      log: () => {},
      now: () => t,
    });
    return {
      fwd,
      /** One batch, a quarter second after the last, answered. */
      async send() {
        fwd.push(A, batch(n * 50));
        await fwd.settled();
        t += 250;
      },
      at: () => t,
    };
  }

  it("is empty for somebody whose device never sent motion", () => {
    const { fwd } = clocked(() => answer());
    assert.deepEqual(fwd.live("nobody"), {
      now: T0,
      state: "no_motion",
      model: null,
      span_ms: LIVE_MS,
      trace: [],
      windows: [],
      falls: [],
    });
  });

  it("puts the motion and each window at the time they happened, counted back from each batch", async () => {
    const live = clocked((n) =>
      answer({
        restarted: n === 0,
        trace: trace(n === 2 ? 4 : 1),
        // A window scored with the third batch, ending 0.5 s before its newest frame.
        windows: n === 2 ? [{ startAgoS: 2.5, endAgoS: 0.5, fire: true }] : [],
        falls: n === 2 ? [{ agoS: 1.5 }] : [],
      }),
    );
    for (let i = 0; i < 3; i++) await live.send();
    const view = live.fwd.live("u1");

    assert.equal(view.state, "watching");
    assert.deepEqual(
      view.trace.map((s) => ({ end: s.end, restarted: s.restarted, first: s.values[0] })),
      [
        { end: T0 - 10, restarted: true, first: 1 },
        { end: T0 + 240, restarted: false, first: 1 },
        { end: T0 + 490, restarted: false, first: 4 },
      ],
    );
    assert.deepEqual(view.windows, [{ start: T0 + 500 - 2500, end: T0 + 500 - 500, fire: true }]);
    assert.deepEqual(view.falls, [{ at: T0 + 500 - 1500 }]);
    assert.ok(
      !JSON.stringify(view).includes("proba"),
      "a window is flagged or not; how sure the model was stays in the fall service",
    );
  });

  it("keeps only the last LIVE_MS, so it is a picture of now and not a history", async () => {
    const live = clocked(() =>
      answer({ trace: trace(1), windows: [{ startAgoS: 2.5, endAgoS: 0.5, fire: false }] }),
    );
    for (let i = 0; i < 100; i++) await live.send(); // 25 s
    const view = live.fwd.live("u1");
    const now = live.at();

    assert.ok(view.trace.length > 0 && view.windows.length > 0);
    assert.ok(view.trace.every((s) => now - s.end <= LIVE_MS));
    assert.ok(view.windows.every((w) => now - w.end <= LIVE_MS));
    assert.ok((view.trace[0]?.end ?? 0) >= now - LIVE_MS - 250, "and nothing more recent is lost");
  });

  it("draws nothing from a fall service older than the live graph, and still finds its falls", async () => {
    const live = clocked(() => answer({ falls: [{ agoS: 1 }] }));
    await live.send();
    const view = live.fwd.live("u1");
    assert.deepEqual(view.trace, []);
    assert.deepEqual(view.windows, []);
    assert.deepEqual(view.falls, [{ at: T0 - 1000 }]);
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
      falls: [{ agoS: 1.25 }],
      windows: [],
      trace: null,
    });
    assert.deepEqual(sent, [
      { url: "http://127.0.0.1:8790/v1/motion", method: "POST", body: JSON.stringify(b) },
    ]);
  });

  it("reads the live graph's windows and trace when the service sends them", async () => {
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
    wiring.dispose();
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

  it("is unset by default, and checked at boot when it is set", () => {
    assert.deepEqual(load({}).fallDetector, { url: null });
    assert.deepEqual(load({ FALL_DETECTOR_URL: "http://127.0.0.1:8790/" }).fallDetector, {
      url: "http://127.0.0.1:8790",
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
