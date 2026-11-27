/**
 * The ops event stream on /events: who is let in, what they are sent first,
 * and what happens to a client that stops reading (docs/09 step 6.3).
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, describe, it } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import type { EventsServerMessage, EventsSnapshot } from "@sp-i/protocol/events.ts";
import { loadConfig, type Config } from "@sp-i/shared/config/env.ts";
import type { CapabilityReport } from "@sp-i/ai/capabilities/types.ts";
import { createOpsEventBus, type OpsEventBus } from "@sp-i/ai/events/bus.ts";
import type { LiveSession } from "@sp-i/ai/orchestrator/session-registry.ts";
import type { SessionState } from "@sp-i/shared/domain/types.ts";
import { buildOperatorAuth, operatorAuth } from "../src/composition/operator-auth.ts";
import { routeUpgrades } from "../src/transport/upgrade.ts";
import {
  attachWebSocketEvents,
  opsSnapshot,
  type EventsSocketDeps,
} from "../src/transport/ws-events.ts";

const TOKEN = "an-operator-token-of-at-least-32-characters";
const EMPTY: EventsSnapshot = { type: "snapshot", sessions: [], capabilities: [] };

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function serve(over: Partial<EventsSocketDeps> = {}): Promise<{
  url: string;
  bus: OpsEventBus;
  logged: string[];
}> {
  const logged: string[] = [];
  const bus = createOpsEventBus();
  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (ws: WebSocket) =>
    attachWebSocketEvents(ws, {
      log: (_level, msg) => void logged.push(msg),
      operator: operatorAuth(TOKEN),
      bus,
      snapshot: () => EMPTY,
      ...over,
    }),
  );
  const http = createServer();
  routeUpgrades(http, { "/events": { wss } }, { wss });
  servers.push(http);
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `ws://127.0.0.1:${port}/events`, bus, logged };
}

/** Opens, sends `first` (if any), and collects frames until `count` or the close. */
async function watch(
  url: string,
  first: string | Buffer | null,
  count = Infinity,
): Promise<{ frames: EventsServerMessage[]; close: number | null; ws: WebSocket }> {
  const ws = new WebSocket(url);
  const frames: EventsServerMessage[] = [];
  await new Promise<void>((r) => ws.on("open", () => r()));
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ frames, close: null, ws }), 1500);
    ws.on("message", (d) => {
      frames.push(JSON.parse(d.toString()) as EventsServerMessage);
      if (frames.length >= count) {
        clearTimeout(timer);
        resolve({ frames, close: null, ws });
      }
    });
    ws.on("close", (code) => {
      clearTimeout(timer);
      resolve({ frames, close: code, ws });
    });
    if (first !== null) ws.send(first);
  });
}

const subscribe = JSON.stringify({ type: "subscribe", token: TOKEN });

describe("the /events socket", () => {
  it("answers a subscribe with the snapshot, then every event after it", async () => {
    const snapshot: EventsSnapshot = {
      type: "snapshot",
      sessions: [{ sid: "s-1", uid: "u-1", language: "hi-IN", degraded: [], since: "t" }],
      capabilities: [],
    };
    const { url, bus, logged } = await serve({ snapshot: () => snapshot });
    const first = await watch(url, subscribe, 1);
    assert.deepEqual(first.frames, [snapshot]);

    const more = new Promise<EventsServerMessage[]>((resolve) => {
      const got: EventsServerMessage[] = [];
      first.ws.on("message", (d) => {
        got.push(JSON.parse(d.toString()) as EventsServerMessage);
        if (got.length === 2) resolve(got);
      });
    });
    bus.emit({ type: "recovered", sid: "s-1", key: "llm_retrying" });
    bus.emit({ type: "session_closed", sid: "s-1", reason: "device_disconnected", turns: 3 });

    const events = await more;
    assert.deepEqual(
      events.map((e) => e.type === "event" && e.event.type),
      ["recovered", "session_closed"],
    );
    assert.ok(events.every((e) => e.type === "event" && typeof e.at === "string"));
    assert.ok(logged.includes("events subscriber joined"));
    first.ws.close();
  });

  it("closes a wrong token with 1008 and sends nothing", async () => {
    const { url, bus, logged } = await serve();
    const r = await watch(url, JSON.stringify({ type: "subscribe", token: "x".repeat(40) }));
    assert.equal(r.close, 1008);
    assert.deepEqual(r.frames, []);
    assert.equal(bus.subscribers, 0);
    assert.ok(logged.includes("events subscriber refused"));
  });

  it("closes a first frame that is not a subscribe, whatever it is", async () => {
    const { url } = await serve();
    for (const first of [
      "not json",
      JSON.stringify({ type: "chat", id: "a", message: "hi" }),
      JSON.stringify({ type: "subscribe" }),
      Buffer.from([1, 2, 3]),
    ]) {
      const r = await watch(url, first);
      assert.equal(r.close, 1008, String(first));
      assert.deepEqual(r.frames, []);
    }
  });

  it("closes a client that never says anything", async () => {
    const { url } = await serve({ subscribeWithinMs: 30 });
    const r = await watch(url, null);
    assert.equal(r.close, 1008);
  });

  it("leaves the bus when the client goes", async () => {
    const { url, bus, logged } = await serve();
    const r = await watch(url, subscribe, 1);
    assert.equal(bus.subscribers, 1);
    r.ws.close();
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (bus.subscribers === 0 && logged.includes("events subscriber left")) {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });
  });

  it("closes a client that has stopped reading rather than buffering for it", async () => {
    // A threshold below zero is crossed by the first event: the same path as a
    // screen a megabyte behind, without having to stall a real one.
    const { url, bus, logged } = await serve({ maxBufferedBytes: -1 });
    const r = await watch(url, subscribe, 1);
    const closed = new Promise<number>((resolve) => r.ws.on("close", (code) => resolve(code)));
    bus.emit({ type: "recovered", sid: "s-1", key: "llm_retrying" });
    assert.equal(await closed, 1013);
    assert.equal(bus.subscribers, 0);
    assert.ok(logged.includes("events subscriber too slow, closed"));
  });

  it("answers a path it knows and does not serve with 404", async () => {
    const http = createServer();
    const wss = new WebSocketServer({ noServer: true });
    routeUpgrades(http, { "/events": null }, { wss });
    servers.push(http);
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
    const port = (http.address() as { port: number }).port;
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/events`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => resolve(101));
    });
    assert.equal(status, 404);
  });
});

describe("the snapshot", () => {
  it("shows live sessions and registered capabilities, and nothing anybody said", () => {
    const live = {
      sid: "s-1",
      uid: "u-1",
      phase: "listening",
      closed: false,
      state: {
        language: "ta-IN",
        degraded: ["asr_failover_active"],
        started_at: "2026-11-09T04:00:00.000Z",
        last_activity_at: "2026-11-09T04:05:00.000Z",
      } as unknown as SessionState,
      wakesOnDemand: false,
      listening: true,
      speakProactively: async () => ({ spoken: false, reason: "busy" }) as const,
      wake: () => {},
      sleep: () => {},
    } satisfies LiveSession;
    const reports: CapabilityReport[] = [
      {
        name: "medication",
        registered: true,
        tools: ["confirm_medication"],
        detail: { medication: "reminders only" },
        routes: [
          { method: "GET", path: "schedules", handler: async () => ({ ok: true, body: {} }) },
        ],
      },
      { name: "weather", registered: false, tools: [], detail: {} },
    ];

    assert.deepEqual(opsSnapshot([live], reports), {
      type: "snapshot",
      sessions: [
        {
          sid: "s-1",
          uid: "u-1",
          language: "ta-IN",
          degraded: ["asr_failover_active"],
          since: "2026-11-09T04:00:00.000Z",
        },
      ],
      capabilities: [
        {
          name: "medication",
          tools: ["confirm_medication"],
          routes: ["GET /api/cap/medication/schedules"],
        },
      ],
    });
  });
});

describe("the operator credential", () => {
  function config(env: Record<string, string>): Config {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "test-key-never-used", ...env };
      return loadConfig();
    } finally {
      process.env = saved;
    }
  }

  it("is no stream at all when unset", () => {
    assert.equal(
      buildOperatorAuth(config({}), () => {}),
      null,
    );
  });

  it("refuses to boot on a token too short to be one", () => {
    assert.throws(
      () => buildOperatorAuth(config({ OPERATOR_TOKEN: "short" }), () => {}),
      /OPERATOR_TOKEN must be at least 32/,
    );
  });

  it("admits exactly the token, and says at boot that the stream is on", () => {
    const logged: string[] = [];
    const auth = buildOperatorAuth(config({ OPERATOR_TOKEN: TOKEN }), (_l, msg) => {
      logged.push(msg);
    })!;
    assert.equal(auth.verify(TOKEN), true);
    for (const wrong of ["", TOKEN.slice(1), `${TOKEN} `, TOKEN.toUpperCase()]) {
      assert.equal(auth.verify(wrong), false, JSON.stringify(wrong));
    }
    assert.deepEqual(logged, ["ops event stream"]);
  });
});
