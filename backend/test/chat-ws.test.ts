/**
 * The typed chat on its WebSocket, `/chat`.
 *
 * A real loopback server, a real `ws` client and a fake model, as chat.test.ts
 * does for the POST. The point to prove is the one the service split exists
 * for: the socket answers exactly what the POST answers, plus the deltas, and
 * nothing the POST would refuse gets through the socket.
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, describe, it } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import type { ChatServerMessage } from "@sp-i/protocol/chat.ts";
import { loadConfig, type Config } from "@sp-i/shared/config/env.ts";
import type { MemWriteEvent } from "@sp-i/shared/domain/types.ts";
import type { GroqMessage, GroqStreamOptions } from "@sp-i/ai/providers/groq-llm.ts";
import type { StreamChunk } from "@sp-i/ai/providers/llm-client.ts";
import type { MemWriteStream } from "@sp-i/ai/memory/stream.ts";
import { MemorySessionStore } from "@sp-i/ai/store/memory-store.ts";
import { InMemoryRecentExchanges } from "@sp-i/ai/store/recent-exchanges.ts";
import { buildChatHandler, MAX_BODY_BYTES, type ChatLlm } from "../src/composition/chat.ts";
import { VISION_EXTRACTOR_SYSTEM_PROMPT } from "../src/composition/chat-photo.ts";
import { trustedDeviceAuth } from "../src/composition/device-auth.ts";
import { createRouter, originAllowed, type CorsPolicy } from "../src/transport/http.ts";
import { routeUpgrades } from "../src/transport/upgrade.ts";
import { attachWebSocketChat } from "../src/transport/ws-chat.ts";

function config(env: Record<string, string>): Config {
  const saved = process.env;
  try {
    process.env = {
      SARVAM_API_KEY: "test-key-never-used-no-sockets-are-opened",
      ...env,
    };
    return loadConfig();
  } finally {
    process.env = saved;
  }
}

const GROQ = { GROQ_ENABLED: "true", GROQ_API_KEY: "test-key-never-used" };

/** Streams its reply in pieces, or waits to be abandoned. */
class StreamingLlm implements ChatLlm {
  chunks = ["It is ", "**Monday**", "."];
  /** What the vision model answers a photo's reading with: the record, in one piece. */
  extraction = JSON.stringify({
    category: "medicine_or_health",
    visual_notes: "A white carton of tablets.",
    printed_text: "GLUCONORM-500",
    safety_flags: [],
    needs_closer_photo: false,
  });
  hang = false;
  aborted = false;
  calls = 0;
  async *stream(
    messages: GroqMessage[],
    opts: GroqStreamOptions = {},
  ): AsyncGenerator<StreamChunk> {
    this.calls++;
    if (messages[0]?.content === VISION_EXTRACTOR_SYSTEM_PROMPT) {
      yield { type: "text", text: this.extraction };
      return;
    }
    if (this.hang) {
      const signal = opts.signal;
      await new Promise<void>((_, reject) => {
        if (!signal) return reject(new Error("no signal was passed to the model call"));
        signal.addEventListener(
          "abort",
          () => {
            this.aborted = true;
            reject(signal.reason as Error);
          },
          { once: true },
        );
      });
    }
    for (const text of this.chunks) yield { type: "text", text };
  }
}

type Harness = {
  llm: StreamingLlm;
  written: MemWriteEvent[];
  logged: string[];
  /** One request over the socket; resolves with every frame up to the answer. */
  ask(frame: unknown, ws?: WebSocket): Promise<ChatServerMessage[]>;
  open(headers?: Record<string, string>): Promise<WebSocket>;
  post(body: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
};

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function harness(opts: { env?: Record<string, string>; cors?: CorsPolicy } = {}) {
  const cfg = config(opts.env ?? { ...GROQ, CHAT_SHARED_MEMORY: "true" });
  const llm = new StreamingLlm();
  const written: MemWriteEvent[] = [];
  const logged: string[] = [];
  const memStream: MemWriteStream = {
    append: async (e) => void written.push(e),
    read: async () => [],
    ack: async () => {},
    pendingCount: async () => 0,
    close: async () => {},
  };
  const log = (_level: string, msg: string) => logged.push(msg);
  const handler = buildChatHandler(cfg, log, {
    deviceAuth: trustedDeviceAuth(),
    store: new MemorySessionStore(),
    memStream,
    recent: new InMemoryRecentExchanges(),
    llm,
  });

  // Mounted as server.ts mounts it: the same handler behind both transports.
  const router = createRouter({ cors: "*", log });
  router.mount(handler.routes);
  const server = createServer((req, res) => void router.handle(req, res));
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES });
  wss.on("connection", (ws: WebSocket) => attachWebSocketChat(ws, handler.service, log));
  const cors = opts.cors ?? "*";
  routeUpgrades(
    server,
    { "/chat": { wss, admit: (req) => originAllowed(cors, req.headers.origin) } },
    { wss },
  );
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const h: Harness = {
    llm,
    written,
    logged,
    async open(headers = {}) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/chat`, { headers });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
        ws.once("error", reject);
      });
      return ws;
    },
    async ask(frame, given) {
      const ws = given ?? (await h.open());
      const frames: ChatServerMessage[] = [];
      const done = new Promise<ChatServerMessage[]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no answer within 3s")), 3000);
        ws.on("message", (d) => {
          const msg = JSON.parse(d.toString()) as ChatServerMessage;
          frames.push(msg);
          if (msg.type !== "delta") {
            clearTimeout(timer);
            resolve(frames);
          }
        });
      });
      ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
      const out = await done;
      if (!given) ws.close();
      return out;
    },
    async post(body) {
      const res = await fetch(`http://127.0.0.1:${port}/api/chat/text`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    },
  };
  return h;
}

/** Wait for the event loop to deliver what the server did after a close. */
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("chat over a WebSocket", () => {
  it("streams the reply as written, then sends it cleaned and final", async () => {
    const h = await harness();
    const frames = await h.ask({ type: "chat", id: "m-1", message: "What day is it?" });
    assert.deepEqual(frames, [
      { type: "delta", id: "m-1", text: "It is " },
      { type: "delta", id: "m-1", text: "**Monday**" },
      { type: "delta", id: "m-1", text: "." },
      // Deltas are provisional; done is what the POST would have said.
      { type: "done", id: "m-1", reply: "It is Monday." },
    ]);
  });

  it("answers exactly what the POST answers for the same request", async () => {
    const h = await harness();
    const body = { message: "What day is it?", uid: "u-1", thread: "thread-0001" };
    const posted = await h.post(body);
    const frames = await h.ask({ type: "chat", id: "m-2", ...body, thread: "thread-0002" });
    const done = frames.at(-1);
    assert.equal(posted.status, 200);
    assert.ok(done?.type === "done");
    const { type: _t, id: _i, ...overSocket } = done;
    assert.deepEqual(overSocket, posted.body);
  });

  it("streams a photo's reply once it has been read, and never the reading", async () => {
    const h = await harness();
    h.llm.chunks = ["A carton ", "of tablets."];
    const frames = await h.ask({
      type: "chat",
      id: "m-3",
      image: "data:image/png;base64,iVBORw0KGgo=",
    });
    assert.deepEqual(
      frames.slice(0, -1),
      [
        { type: "delta", id: "m-3", text: "A carton " },
        { type: "delta", id: "m-3", text: "of tablets." },
      ],
      "the record is never shown, in pieces or whole",
    );
    const done = frames.at(-1);
    assert.ok(done?.type === "done");
    assert.equal(done.reply, "A carton of tablets.");
    assert.equal(typeof done.speak, "string");
    assert.equal(h.llm.calls, 2, "one call to read it, one to answer");
  });

  it("refuses what the POST refuses, with the same sentence, as a code", async () => {
    const h = await harness();
    assert.deepEqual(await h.ask({ type: "chat", id: "m-4" }), [
      { type: "error", id: "m-4", code: "invalid_request", message: "message is required" },
    ]);
    assert.equal(h.llm.calls, 0);
  });

  it("answers a frame it cannot attribute with id null, and keeps the socket", async () => {
    const h = await harness();
    const ws = await h.open();
    for (const [frame, pattern] of [
      ["not json", /not JSON/],
      [{ type: "hello" }, /only frame/],
      [{ type: "chat", message: "hi" }, /id is required/],
      [{ type: "chat", id: "has spaces", message: "hi" }, /id is required/],
    ] as const) {
      const [err] = await h.ask(frame, ws);
      assert.ok(err?.type === "error");
      assert.equal(err.id, null);
      assert.equal(err.code, "invalid_request");
      assert.match(err.message, pattern);
    }
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.close();
  });

  it("takes one request at a time and says busy to a second", async () => {
    const h = await harness();
    h.llm.hang = true;
    const ws = await h.open();
    ws.send(JSON.stringify({ type: "chat", id: "first", message: "hello" }));
    const [busy] = await h.ask({ type: "chat", id: "second", message: "again" }, ws);
    assert.deepEqual(busy, {
      type: "error",
      id: "second",
      code: "busy",
      message: "One message at a time: wait for the reply to the last one.",
    });
    ws.close();
  });

  it("abandons the model call when the socket closes, and remembers nothing", async () => {
    const h = await harness();
    h.llm.hang = true;
    const ws = await h.open();
    ws.send(JSON.stringify({ type: "chat", id: "m-5", message: "hello", uid: "u-gone" }));
    await settle();
    ws.close();
    await settle();
    assert.equal(h.llm.aborted, true, "the model call was cancelled");
    assert.deepEqual(h.written, [], "a reply nobody saw is not remembered");
    assert.ok(!h.logged.includes("groq chat failed"), "a hang-up is not a model failure");
  });

  it("remembers a completed exchange, as the POST does", async () => {
    const h = await harness();
    await h.ask({
      type: "chat",
      id: "m-6",
      message: "hello",
      uid: "u-kept",
      thread: "thread-0003",
    });
    assert.equal(h.written.length, 1);
    assert.equal(h.written[0]?.uid, "u-kept");
    assert.equal(h.written[0]?.kind, "turn_completed");
  });

  it("says chat_disabled per request when GROQ is off, rather than refusing the socket", async () => {
    const h = await harness({ env: {} });
    const [err] = await h.ask({ type: "chat", id: "m-7", message: "hello" });
    assert.ok(err?.type === "error");
    assert.equal(err.code, "chat_disabled");
  });

  it("refuses the handshake from an origin the CORS policy does not list", async () => {
    const h = await harness({ cors: ["https://app.example"] });
    await assert.rejects(h.open({ Origin: "https://evil.example" }), /HTTP 403/);
    const ok = await h.open({ Origin: "https://app.example" });
    ok.close();
    // No Origin at all is not a browser, and CORS was never its rule.
    const script = await h.open();
    script.close();
  });
});
