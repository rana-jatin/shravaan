/**
 * The Deepgram Flux TTS standby, against frames off a live socket.
 *
 * The same rule as deepgram-asr.test.ts, for the same reason (D11): the JSON
 * frames below are COPIED VERBATIM from api.in.deepgram.com, flux-ajay-hi,
 * 2026-12-01, request_id 01a22eb6-d9a6-70cf-af8c-0ed1e98e220b. Do not tidy
 * them into what you expect them to say. The capture also fixed their ORDER,
 * which is what `done` hangs on: SpeechStarted and Flushed arrived together,
 * and SpeechMetadata 1.2 s later, after the last of 24 audio frames.
 *
 * The client is driven through a real local WebSocket, so the binary/text split
 * travels the path it does in production. `npm run verify:tts` is the live
 * counterpart.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { DeepgramTts, fluxModel, toDeepgramSpeed } from "../src/providers/deepgram-tts.ts";
import type { TtsOptions } from "../src/providers/tts-client.ts";
import { testConfig } from "./helpers.ts";

const PORT = 18103;

// ── Captured ─────────────────────────────────────────────────────────────────
const CONNECTED = {
  type: "Connected",
  request_id: "01a22eb6-d9a6-70cf-af8c-0ed1e98e220b",
  model_name: "ajay",
  model_version: "2026-10-20.0",
  model_uuids: ["4835ba64-0275-4db7-8741-010261bbe053", "6108bb8e-1874-4d6f-baee-e54a865d85e3"],
};
const NO_ACTIVE_SPEECH = {
  type: "Warning",
  code: "NO_ACTIVE_SPEECH",
  description: "There is no active turn. The request will be ignored.",
};
const SPEECH_STARTED = { type: "SpeechStarted", speech_id: "dg_sp_a16c3d34c6a7" };
const FLUSHED = { type: "Flushed", speech_id: "dg_sp_a16c3d34c6a7" };
const SPEECH_METADATA = {
  type: "SpeechMetadata",
  speech_id: "dg_sp_a16c3d34c6a7",
  audio_duration_ms: 1840,
  input_character_count: 20,
  billable_character_count: 20,
  controls_applied: { pronunciations_applied: 0, breaks_applied: 0, pronunciation_warnings: 0 },
};
const CONFIGURE_SUCCESS = { type: "ConfigureSuccess", applied: { speed: 0.9 } };
const SPEECH_INTERRUPTED = {
  type: "SpeechInterrupted",
  audio_played_ms: 2880,
  metadata: {
    speech_id: "dg_sp_ccd31c7e44ed",
    audio_duration_ms: 1040,
    input_character_count: 67,
    billable_character_count: 67,
    controls_applied: { pronunciations_applied: 0, breaks_applied: 0, pronunciation_warnings: 0 },
  },
};
// From Deepgram's error table (docs/flux-tts/server-messages), not a capture:
// provoking one live means idling a socket for a minute.
const ERROR_IDLE = {
  type: "Error",
  code: "NET-0004",
  description: "No messages received within the inactivity window.",
};

/**
 * A PCM frame that begins with `{`, as one in 256 real frames does. Sent binary,
 * it is audio, and must not be mistaken for a control message.
 */
const BRACE_PCM = Buffer.from([0x7b, 0x22, 0x74, 0x79, 0x00, 0x01, 0x02, 0x03]);

// ── Harness ──────────────────────────────────────────────────────────────────

let wss: WebSocketServer;
let nextConn: Promise<{ socket: WsSocket; req: IncomingMessage }>;

function armNextSocket(): void {
  nextConn = once(wss, "connection").then(([s, r]) => ({
    socket: s as WsSocket,
    req: r as IncomingMessage,
  }));
}

async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

type Capture = {
  tts: DeepgramTts;
  socket: WsSocket;
  req: IncomingMessage;
  /** What the client sent, parsed. */
  sent: Array<Record<string, unknown>>;
  /** What the client emitted, in order. */
  events: string[];
  audio: Buffer[];
  errors: Error[];
};

const HINDI: TtsOptions = { languageCode: "hi-IN", speaker: "ajay", pace: 1.0 };

describe("deepgram flux tts", () => {
  before(async () => {
    wss = new WebSocketServer({ port: PORT });
    await once(wss, "listening");
  });

  after(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await once(wss, "close");
  });

  function watch(socket: WsSocket, sent: Array<Record<string, unknown>>): void {
    socket.on("message", (d) => sent.push(JSON.parse(d.toString()) as Record<string, unknown>));
  }

  async function connect(
    opts: TtsOptions = HINDI,
    policy?: ConstructorParameters<typeof DeepgramTts>[2],
  ): Promise<Capture> {
    armNextSocket();
    const cfg = testConfig({
      deepgram: { apiKey: "test-key", ttsBase: `ws://127.0.0.1:${PORT}` },
    });
    const tts = new DeepgramTts(cfg, opts, policy);
    const cap = { tts, sent: [], events: [], audio: [], errors: [] } as unknown as Capture;
    tts.on("audio", (b) => {
      cap.audio.push(b);
      cap.events.push("audio");
    });
    tts.on("done", () => cap.events.push("done"));
    tts.on("error", (e) => cap.errors.push(e));
    tts.on("unavailable", () => cap.events.push("unavailable"));
    tts.on("close", () => cap.events.push("close"));
    tts.connect();
    await once(tts, "open");
    const conn = await nextConn;
    cap.socket = conn.socket;
    cap.req = conn.req;
    watch(cap.socket, cap.sent);
    await deliver(cap, CONNECTED);
    return cap;
  }

  async function deliver(cap: Capture, ...frames: Array<unknown>): Promise<void> {
    for (const f of frames) {
      if (Buffer.isBuffer(f)) cap.socket.send(f, { binary: true });
      else cap.socket.send(JSON.stringify(f));
    }
    await drain();
  }

  it("asks for the voice, the language, our wire format and the pace, with a Token", async () => {
    const cap = await connect({ languageCode: "hi-IN", speaker: "ajay", pace: 0.93 });
    const url = new URL(cap.req.url ?? "", "ws://x");
    assert.equal(url.pathname, "/v2/speak");
    assert.equal(url.searchParams.get("model"), "flux-ajay-hi");
    assert.equal(url.searchParams.get("encoding"), "linear16");
    assert.equal(url.searchParams.get("sample_rate"), "24000");
    assert.equal(url.searchParams.get("speed"), "0.95", "pace on Deepgram's 0.05 grid");
    assert.equal(cap.req.headers["authorization"], "Token test-key");
    cap.tts.close();
  });

  it("sends a reply's clauses as one turn, with the spaces Deepgram will not add", async () => {
    const cap = await connect();
    cap.tts.speak("नमस्ते।");
    cap.tts.speak("आप कैसे हैं?");
    cap.tts.flush();
    await drain();
    assert.deepEqual(cap.sent, [
      { type: "Speak", text: "नमस्ते।" },
      { type: "Speak", text: " आप कैसे हैं?" },
      { type: "Flush" },
    ]);
    cap.tts.close();
  });

  it("does not send a Flush with nothing spoken", async () => {
    // Session flushes freely. Each empty one would draw NO_ACTIVE_SPEECH.
    const cap = await connect();
    cap.tts.flush();
    cap.tts.speak("नमस्ते।");
    cap.tts.flush();
    cap.tts.flush();
    await drain();
    assert.deepEqual(
      cap.sent.map((m) => m["type"]),
      ["Speak", "Flush"],
    );
    cap.tts.close();
  });

  it("calls a reply done at SpeechMetadata, after its audio, and not at Flushed", async () => {
    const cap = await connect();
    cap.tts.speak("नमस्ते।");
    cap.tts.flush();
    // The captured order: Flushed comes with SpeechStarted, before any audio.
    await deliver(cap, SPEECH_STARTED, FLUSHED);
    assert.deepEqual(cap.events, [], "nothing is done before a byte has arrived");
    await deliver(cap, Buffer.alloc(3680, 1), BRACE_PCM, SPEECH_METADATA);
    assert.deepEqual(cap.events, ["audio", "audio", "done"]);
    assert.deepEqual(cap.audio[1], BRACE_PCM, "a binary frame is audio, whatever its first byte");
    cap.tts.close();
  });

  it("passes over warnings, connection and configure frames without a word", async () => {
    const cap = await connect();
    await deliver(cap, NO_ACTIVE_SPEECH, CONFIGURE_SUCCESS);
    assert.deepEqual(cap.events, []);
    assert.deepEqual(cap.errors, []);
    cap.tts.close();
  });

  it("interrupts a reply it is still making, and only then", async () => {
    const cap = await connect();
    cap.tts.clearQueue();
    await drain();
    assert.deepEqual(cap.sent, [], "nothing in flight: an Interrupt would replay the last one");

    cap.tts.speak("मेरी आवाज़ में कुछ दिक्कत आ रही है।");
    cap.tts.flush();
    await deliver(cap, SPEECH_STARTED, FLUSHED, Buffer.alloc(960, 1));
    cap.tts.clearQueue();
    await deliver(cap, SPEECH_INTERRUPTED);
    assert.deepEqual(cap.sent.at(-1), { type: "Interrupt" });
    assert.ok(!cap.events.includes("done"), "an interrupted reply is not waited on");

    cap.tts.clearQueue();
    await drain();
    assert.equal(cap.sent.filter((m) => m["type"] === "Interrupt").length, 1);
    cap.tts.close();
  });

  it("drops the audio still on the wire until the interrupt is acknowledged", async () => {
    // Live, 2026-12-01: 15,360 bytes (320 ms) arrived between clearQueue() and
    // SpeechInterrupted. Played, that is the reply carrying on over the person.
    const cap = await connect();
    cap.tts.speak("This reply will be interrupted.");
    cap.tts.flush();
    await deliver(cap, SPEECH_STARTED, FLUSHED, Buffer.alloc(960, 1));
    cap.tts.clearQueue();
    await deliver(cap, Buffer.alloc(960, 2), Buffer.alloc(960, 3));
    assert.equal(cap.audio.length, 1, "only what came before the interrupt");

    await deliver(cap, SPEECH_INTERRUPTED);
    cap.tts.speak("The next reply.");
    cap.tts.flush();
    await deliver(cap, SPEECH_STARTED, FLUSHED, Buffer.alloc(960, 4), SPEECH_METADATA);
    assert.equal(cap.audio.length, 2, "the next reply is heard");
    assert.equal(cap.events.at(-1), "done");
    cap.tts.close();
  });

  it("stops dropping audio when Deepgram ignores the interrupt", async () => {
    const cap = await connect();
    cap.tts.speak("Short.");
    cap.tts.flush();
    await deliver(cap, SPEECH_STARTED, FLUSHED);
    cap.tts.clearQueue();
    // From the docs' table: the Interrupt was ignored, and no SpeechInterrupted
    // follows. Waiting for one would swallow every later reply.
    await deliver(cap, {
      type: "Warning",
      code: "NO_AUDIO_GENERATED",
      description: "No audio has been generated yet.",
    });
    await deliver(cap, Buffer.alloc(960, 5));
    assert.equal(cap.audio.length, 1);
    cap.tts.close();
  });

  it("changes pace with a Configure frame, on the socket it has", async () => {
    const cap = await connect();
    cap.tts.reconfigure({ pace: 0.9 });
    await drain();
    assert.deepEqual(cap.sent, [{ type: "Configure", speed: 0.9 }]);
    assert.equal(wss.clients.size, 1);
    cap.tts.close();
  });

  it("changes language on a new socket, quietly closing the old one", async () => {
    const cap = await connect();
    armNextSocket();
    const oldClosed = once(cap.socket, "close");
    cap.tts.reconfigure({ languageCode: "ta-IN", speaker: "gokul" });
    const { req } = await nextConn;
    assert.equal(new URL(req.url ?? "", "ws://x").searchParams.get("model"), "flux-gokul-ta");
    await oldClosed;
    await drain();
    assert.ok(!cap.events.includes("close"), "the replaced socket's close is not the client's");
    assert.ok(!cap.events.includes("unavailable"));
    cap.tts.close();
  });

  it("holds text spoken before the socket opens, and says it once it does", async () => {
    armNextSocket();
    const cfg = testConfig({ deepgram: { apiKey: "test-key", ttsBase: `ws://127.0.0.1:${PORT}` } });
    const tts = new DeepgramTts(cfg, HINDI);
    const sent: Array<Record<string, unknown>> = [];
    tts.connect();
    tts.speak("नमस्ते।");
    const { socket } = await nextConn;
    watch(socket, sent);
    await once(tts, "open");
    await drain();
    assert.deepEqual(sent, [{ type: "Speak", text: "नमस्ते।" }, { type: "Flush" }]);
    tts.close();
  });

  it("reports a fatal frame as an error, and gives up when the budget is spent", async () => {
    const cap = await connect(HINDI, {
      baseMs: 1,
      maxDelayMs: 1,
      maxAttempts: 0,
      budgetMs: 1,
      jitter: false,
    });
    await deliver(cap, ERROR_IDLE);
    assert.match(cap.errors[0]?.message ?? "", /NET-0004/);
    cap.socket.close();
    await once(cap.tts, "unavailable");
    assert.deepEqual(cap.events.slice(-2), ["close", "unavailable"]);
  });

  it("puts any pace on Deepgram's grid and inside its range", () => {
    assert.equal(toDeepgramSpeed(1), 1);
    assert.equal(toDeepgramSpeed(0.6), 0.6);
    assert.equal(toDeepgramSpeed(0.93), 0.95);
    assert.equal(toDeepgramSpeed(1.37), 1.35);
    assert.equal(toDeepgramSpeed(0.2), 0.5);
    assert.equal(toDeepgramSpeed(2), 1.5);
  });

  it("names the model by voice and primary subtag", () => {
    assert.equal(fluxModel("ajay", "hi-IN"), "flux-ajay-hi");
    assert.equal(fluxModel("naveen", "en-IN"), "flux-naveen-en");
  });
});
