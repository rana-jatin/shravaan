/**
 * The Bulbul socket, on the wire.
 *
 * WHY THIS FILE EXISTS: until 2026-09-19 nothing ever handed `SarvamTts` a frame
 * or looked at the URL it opens. It asked for Bulbul's completion event inside
 * the config frame, where the live service accepts the field and ignores it —
 * so `done` never fired, and every session stayed `speaking` from its first
 * reply to its last: no reminder found a gap, and a woken device never went
 * back to sleep. Found by running W-1 against a live key.
 *
 * THE EVENT FRAME BELOW IS COPIED VERBATIM off a live socket (bulbul:v3,
 * 2026-09-19), as is the finding that it only arrives when the flag is in the
 * query string. Do not tidy either into what you expect them to be.
 *
 * Driven through a real local WebSocket, like deepgram-asr.test.ts, so the URL
 * travels the same path it does in production.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { SarvamTts } from "../src/providers/sarvam-tts.ts";
import { testConfig } from "./helpers.ts";

const PORT = 18102;

/** Captured after a flush, with the flag in the query string. */
const COMPLETION = { type: "event", data: { event_type: "final" } };

let wss: WebSocketServer;

describe("sarvam tts — the end of an utterance", () => {
  before(async () => {
    wss = new WebSocketServer({ port: PORT });
    await once(wss, "listening");
  });

  after(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await once(wss, "close");
  });

  async function connect(): Promise<{ tts: SarvamTts; socket: WsSocket; req: IncomingMessage }> {
    const conn = once(wss, "connection");
    const cfg = testConfig({ sarvam: { apiKey: "test-key", wsBase: `ws://127.0.0.1:${PORT}` } });
    const tts = new SarvamTts(cfg, { languageCode: "hi-IN", speaker: "shubh" });
    tts.on("error", () => {});
    tts.connect();
    const [socket, req] = (await conn) as [WsSocket, IncomingMessage];
    await once(tts, "open");
    return { tts, socket, req };
  }

  it("asks for the completion event in the query string, where Bulbul reads it", async () => {
    const { tts, req } = await connect();
    try {
      const url = new URL(req.url ?? "", `ws://127.0.0.1:${PORT}`);
      assert.equal(url.searchParams.get("send_completion_event"), "true");
    } finally {
      tts.close();
    }
  });

  it("turns Bulbul's completion event into `done`", async () => {
    const { tts, socket } = await connect();
    try {
      const done = once(tts, "done");
      socket.send(JSON.stringify(COMPLETION));
      await done;
    } finally {
      tts.close();
    }
  });
});
