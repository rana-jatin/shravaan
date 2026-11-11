/**
 * The safety service's alert stream, and the watcher that answers it.
 *
 * WHAT THE ASSERTIONS ARE FOR. A ring is only "poll now", so most of what
 * could go wrong here is quiet: a stream that stops ringing and nobody
 * notices, a reconnect loop that hammers a service that is down, a connection
 * left open after shutdown, a ring that lands mid-poll and is lost until the
 * next tick. Each has a test. None of them can lose an alert, because the
 * timer keeps polling, and the last test is the path end to end: an alert
 * raised over there opens a ladder here on the ring, not on the timer.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { StreamFetch, StreamReader, HttpFetch } from "@sp-i/shared/providers/http.ts";
import { registerCapabilities } from "../src/capabilities/register.ts";
import { vitalsCapability } from "../src/capabilities/vitals.ts";
import { MemoryEscalationStore } from "../src/escalation/memory-escalation-store.ts";
import { ElderguardAlertStream, SseEvents } from "../src/providers/alert-stream.ts";
import type {
  AlertDoorbell,
  AlertFeed,
  OwnedAlert,
  RemoteAlert,
} from "../src/providers/elderguard.ts";
import { AlertWatcher } from "../src/vitals/alert-watcher.ts";
import { testConfig } from "./helpers.ts";

const API = "http://safety.local/api/v1";

async function until(what: string, ok: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
  assert.ok(ok(), what);
}

const settle = () => new Promise((r) => setTimeout(r, 30));

/** One response body, fed a chunk at a time by the test. */
class FakeBody {
  readonly #chunks: string[] = [];
  #wake: (() => void) | null = null;
  #ended = false;
  #error: Error | null = null;
  cancelled = false;

  constructor(signal: AbortSignal) {
    signal.addEventListener("abort", () => this.fail(new Error("This operation was aborted")));
  }

  send(text: string): void {
    this.#chunks.push(text);
    this.#wake?.();
  }
  end(): void {
    this.#ended = true;
    this.#wake?.();
  }
  fail(err: Error): void {
    this.#error = err;
    this.#wake?.();
  }

  getReader(): StreamReader {
    const encoder = new TextEncoder();
    return {
      read: async () => {
        for (;;) {
          if (this.#error) throw this.#error;
          const next = this.#chunks.shift();
          if (next !== undefined) return { done: false, value: encoder.encode(next) };
          if (this.#ended) return { done: true };
          await new Promise<void>((r) => (this.#wake = r));
        }
      },
      cancel: async () => {
        this.cancelled = true;
      },
    };
  }
}

/** The safety service's end of the stream. */
class FakeService {
  readonly requests: Array<{ url: string; headers: Record<string, string>; signal: AbortSignal }> =
    [];
  /** Statuses for the next requests, in order; a stream (200) once they run out. */
  readonly statuses: number[] = [];
  body: FakeBody | null = null;

  readonly fetch: StreamFetch = async (url, init) => {
    this.requests.push({ url, headers: init.headers, signal: init.signal });
    const status = this.statuses.shift() ?? 200;
    if (status !== 200) return { ok: false, status, body: null };
    this.body = new FakeBody(init.signal);
    return { ok: true, status, body: this.body };
  };

  ready(): void {
    this.body?.send("event: ready\ndata: {}\n\n");
  }
  alert(id = "a1"): void {
    this.body?.send(`event: alert\ndata: {"id": "${id}"}\n\n`);
  }
}

function logged() {
  const lines: Array<{ level: string; msg: string; extra: Record<string, unknown> }> = [];
  const log = (level: string, msg: string, extra: Record<string, unknown> = {}) =>
    void lines.push({ level, msg, extra });
  return { lines, log };
}

// ---------------------------------------------------------------------------
// Reading the events
// ---------------------------------------------------------------------------

describe("reading server-sent events", () => {
  it("names each event once its block is complete, across chunks", () => {
    const events = new SseEvents();
    assert.deepEqual(events.push("event: al"), []);
    assert.deepEqual(events.push('ert\ndata: {"id": "a1"}\n'), []);
    assert.deepEqual(events.push("\nevent: ready\ndata: {}\n\n"), ["alert", "ready"]);
  });

  it("names nothing for the heartbeat, and reads CRLF line ends", () => {
    const events = new SseEvents();
    assert.deepEqual(events.push(": keepalive\n\n"), []);
    assert.deepEqual(events.push("event: alert\r\ndata: {}\r"), []);
    assert.deepEqual(events.push("\n\r\n"), ["alert"]);
  });

  it("refuses a body that never ends an event", () => {
    // A proxy's error page served as 200 is not an event stream, and keeping
    // all of it in memory waiting for a blank line is how that becomes a leak.
    const events = new SseEvents();
    assert.throws(() => events.push("x".repeat(70_000)), /longer than/);
  });
});

// ---------------------------------------------------------------------------
// The stream
// ---------------------------------------------------------------------------

describe("holding the safety service's alert stream", () => {
  function stream(service: FakeService, over: { idleMs?: number } = {}) {
    const { lines, log } = logged();
    const s = new ElderguardAlertStream({
      apiBase: `${API}/`,
      apiKey: "k",
      fetch: service.fetch,
      log,
      idleMs: over.idleMs ?? 5_000,
      retryMs: { first: 5, max: 20 },
      reconnectMs: 1,
    });
    return { s, lines };
  }

  it("asks with the key, and rings on ready and on each alert, not on the heartbeat", async () => {
    const service = new FakeService();
    const { s, lines } = stream(service);
    let rings = 0;
    const stop = s.listen(() => rings++);

    await until("a request", () => service.requests.length === 1);
    assert.equal(service.requests[0]!.url, `${API}/companion/alerts/stream`);
    assert.equal(service.requests[0]!.headers["x-companion-key"], "k");

    // Ready rings too: whatever was raised while nobody was connected rang
    // nobody, so a new stream starts with a look.
    service.ready();
    await until("a ring on ready", () => rings === 1);
    service.body!.send(": keepalive\n\n");
    service.alert();
    await until("a ring on the alert", () => rings === 2);
    await settle();
    assert.equal(rings, 2, "the heartbeat rang");

    assert.deepEqual(
      lines.map((l) => `${l.level}:${l.msg}`),
      ["info:holding the safety service's alert stream"],
    );
    stop();
  });

  it("reconnects when the service ends a stream, without calling it a failure", async () => {
    // The service ends every stream after five minutes on purpose.
    const service = new FakeService();
    const { s, lines } = stream(service);
    let rings = 0;
    const stop = s.listen(() => rings++);

    await until("a request", () => service.requests.length === 1);
    service.ready();
    service.body!.end();
    await until("a second request", () => service.requests.length === 2);
    service.ready();
    await until("a ring on the new stream", () => rings === 2);

    assert.ok(!lines.some((l) => l.level === "warn"), JSON.stringify(lines));
    stop();
  });

  it("backs off while the service refuses, says so once, and says when it is back", async () => {
    const service = new FakeService();
    service.statuses.push(503, 503, 503);
    const { s, lines } = stream(service);
    const stop = s.listen(() => {});

    await until("a fourth attempt", () => service.requests.length === 4);
    service.ready();
    await until("the line saying it is back", () => lines.length === 2);

    const warns = lines.filter((l) => l.level === "warn");
    assert.equal(warns.length, 1, "one line per outage, not one per attempt");
    assert.equal(warns[0]!.extra["err"], "HTTP 503");
    assert.equal(lines[1]!.msg, "the safety service's alert stream is back");
    stop();
  });

  it("says a 404 may be a safety service from before the stream", async () => {
    const service = new FakeService();
    service.statuses.push(404);
    const { s, lines } = stream(service);
    const stop = s.listen(() => {});
    await until("a warning", () => lines.length === 1);
    assert.match(String(lines[0]!.extra["err"]), /404 \(a safety service without the stream\?\)/);
    stop();
  });

  it("takes a silent connection for dead and opens another", async () => {
    const service = new FakeService();
    const { s, lines } = stream(service, { idleMs: 30 });
    const stop = s.listen(() => {});

    await until("a request", () => service.requests.length === 1);
    service.ready();
    // ...and then nothing, not even a heartbeat.
    await until("a reconnect", () => service.requests.length === 2);
    assert.ok(service.requests[0]!.signal.aborted, "the dead connection was left open");
    const warn = lines.find((l) => l.level === "warn");
    assert.equal(warn?.extra["err"], "nothing for 30 ms");
    stop();
  });

  it("calls a stream that ends before ready a failure", async () => {
    const service = new FakeService();
    const { s, lines } = stream(service);
    const stop = s.listen(() => {});
    await until("a request", () => service.requests.length === 1);
    service.body!.end();
    await until("a warning", () => lines.some((l) => l.level === "warn"));
    assert.equal(
      lines.find((l) => l.level === "warn")?.extra["err"],
      "the stream ended before it said ready",
    );
    stop();
  });

  it("hangs up when the last listener leaves, and opens nothing after", async () => {
    const service = new FakeService();
    const { s } = stream(service);
    const first = s.listen(() => {});
    const second = s.listen(() => {});
    await until("a request", () => service.requests.length === 1);

    first();
    await settle();
    assert.ok(!service.requests[0]!.signal.aborted, "hung up with a listener left");

    second();
    assert.ok(service.requests[0]!.signal.aborted, "the connection outlived its listeners");
    await settle();
    assert.equal(service.requests.length, 1, "it reconnected with nobody listening");
  });

  it("keeps ringing the others when one listener throws", async () => {
    const service = new FakeService();
    const { s } = stream(service);
    let heard = 0;
    const a = s.listen(() => {
      throw new Error("not mine to handle");
    });
    const b = s.listen(() => heard++);
    await until("a request", () => service.requests.length === 1);
    service.ready();
    service.alert();
    await until("both rings", () => heard === 2);
    a();
    b();
  });
});

// ---------------------------------------------------------------------------
// The watcher, woken
// ---------------------------------------------------------------------------

class FakeFeed implements AlertFeed {
  alerts: OwnedAlert[] = [];
  polls = 0;
  /** While set, a poll waits for it. */
  gate: Promise<void> | null = null;

  async allOpen(): Promise<OwnedAlert[]> {
    this.polls++;
    if (this.gate) await this.gate;
    return this.alerts;
  }
  async open(): Promise<RemoteAlert[]> {
    return this.alerts;
  }
  async settle(): Promise<void> {}
}

class FakeDoorbell implements AlertDoorbell {
  ring: (() => void) | null = null;
  listen(ring: () => void): () => void {
    this.ring = ring;
    return () => (this.ring = null);
  }
}

describe("a watcher with a doorbell", () => {
  it("polls when it rings, and stops listening when stopped", async () => {
    const feed = new FakeFeed();
    const doorbell = new FakeDoorbell();
    const w = new AlertWatcher({
      feed,
      doorbell,
      escalations: new MemoryEscalationStore(),
      capability: "vitals",
    });

    w.start();
    assert.ok(doorbell.ring, "started without listening");
    doorbell.ring();
    await until("a poll on the ring", () => feed.polls === 1);

    w.stop();
    assert.equal(doorbell.ring, null, "stopped and still listening");
  });

  it("runs one more pass for rings that land during a pass, not one per ring", async () => {
    // The pass in flight may have read the feed a moment before the alert was
    // written. Dropping the ring would leave it for the next tick.
    const feed = new FakeFeed();
    let open!: () => void;
    feed.gate = new Promise<void>((r) => (open = r));
    const w = new AlertWatcher({
      feed,
      escalations: new MemoryEscalationStore(),
      capability: "vitals",
    });

    const first = w.poll();
    w.wake();
    w.wake();
    w.wake();
    feed.gate = null;
    open();
    await first;

    await until("the pass after", () => feed.polls === 2);
    await settle();
    assert.equal(feed.polls, 2);
  });
});

// ---------------------------------------------------------------------------
// The capability
// ---------------------------------------------------------------------------

describe("the vitals capability and the stream", () => {
  const configured = { vitals: { apiBase: API, apiKey: "k" } };

  function armedLine(lines: ReturnType<typeof logged>["lines"]) {
    return lines.find((l) => l.msg === "vitals ARMED")?.extra ?? {};
  }

  it("holds the stream where it can, and hangs up on dispose", async () => {
    const service = new FakeService();
    const { lines, log } = logged();
    const wiring = registerCapabilities(testConfig(configured), log, {
      capabilities: [vitalsCapability],
      streamFetch: service.fetch,
    });

    await until("a stream", () => service.requests.length === 1);
    assert.equal(service.requests[0]!.url, `${API}/companion/alerts/stream`);
    assert.match(String(armedLine(lines)["alert_stream"]), /^on/);
    assert.match(String(armedLine(lines)["watching"]), /alert stream rings/);

    wiring.dispose();
    assert.ok(service.requests[0]!.signal.aborted, "the stream outlived the server");
  });

  it("opens nothing when the deployment turned it off, or had nothing to open it with", async () => {
    const service = new FakeService();
    const off = logged();
    const a = registerCapabilities(
      testConfig({ vitals: { ...configured.vitals, alertStream: false } }),
      off.log,
      { capabilities: [vitalsCapability], streamFetch: service.fetch },
    );
    const none = logged();
    const b = registerCapabilities(testConfig(configured), none.log, {
      capabilities: [vitalsCapability],
    });

    await settle();
    assert.equal(service.requests.length, 0);
    assert.equal(armedLine(off.lines)["alert_stream"], "off — VITALS_ALERT_STREAM=false");
    assert.equal(armedLine(none.lines)["alert_stream"], "off — nothing to open it with");
    a.dispose();
    b.dispose();
  });

  it("opens a ladder for an alert raised over there on the ring, not the timer", async () => {
    const raised: OwnedAlert = {
      id: "alert-7",
      uid: "u1",
      device_id: "d1",
      alert_type: "fall",
      status: "open",
      source: "telemetry",
      details: { observed_at: "2026-09-01T09:00:00.000Z" },
      created_at: "2026-09-01T09:00:00.000Z",
    };
    let feed: OwnedAlert[] = [];
    const fetch: HttpFetch = async (url) =>
      url === `${API}/companion/alerts`
        ? { ok: true, status: 200, text: async () => JSON.stringify(feed) }
        : { ok: false, status: 404, text: async () => "{}" };

    const service = new FakeService();
    const escalations = new MemoryEscalationStore();
    const wiring = registerCapabilities(testConfig(configured), () => {}, {
      capabilities: [vitalsCapability],
      escalations,
      fetch,
      streamFetch: service.fetch,
    });

    await until("a stream", () => service.requests.length === 1);
    service.ready();
    await settle();
    assert.deepEqual(await escalations.open(), [], "a ladder for an alert nobody raised");

    // The band reports a fall; the service writes the row and rings.
    feed = [raised];
    service.alert(raised.id);
    const deadline = Date.now() + 2000;
    while ((await escalations.open()).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2));
    }
    const [ladder] = await escalations.open();
    assert.equal(ladder?.payload["alert_id"], "alert-7");
    wiring.dispose();
  });
});
