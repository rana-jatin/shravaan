/**
 * The Nova-3 standby ear, against frames off a live socket.
 *
 * The rule of deepgram-asr.test.ts (D11): frames are COPIED from Deepgram, not
 * written from the docs. `HI_MULTI` is verbatim from wss://api.deepgram.com,
 * nova-3, language=multi, 2026-12-01, request_id
 * 01a22eca-b39c-7354-8d4f-1d7e38356675, with `words` cut to two and the
 * per-frame `metadata` block dropped. `SPLIT_*` are from an earlier run of the
 * same sentence that Nova cut in two at the comma; that capture printed only
 * the fields kept below.
 *
 * Driven through a real local WebSocket, so the binary/text split and the
 * query string travel the production path.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { DeepgramNovaAsr } from "../src/providers/deepgram-nova-asr.ts";
import type { AsrTranscript } from "../src/providers/asr-client.ts";
import { testConfig } from "./helpers.ts";

const PORT = 18104;

// ── Captured: one Hindi sentence, one turn ───────────────────────────────────
const SPEECH_STARTED = { type: "SpeechStarted", channel: [0, 1], timestamp: 0.09 };

/** The first partial: Hindi audio, labelled Turkish, written in Latin letters. */
const PARTIAL_TR = {
  type: "Results",
  channel_index: [0, 1],
  duration: 1.0,
  start: 0.0,
  is_final: false,
  speech_final: false,
  channel: {
    alternatives: [
      {
        transcript: "Mujaztura Serdar",
        confidence: 0.6781616,
        languages: ["tr"],
        languages_hinted: [],
        words: [
          {
            word: "mujaztura",
            start: 0.0,
            end: 0.71999997,
            confidence: 0.6781616,
            punctuated_word: "Mujaztura",
            language: "tr",
          },
          {
            word: "serdar",
            start: 0.71999997,
            end: 1.04,
            confidence: 0.62524414,
            punctuated_word: "Serdar",
            language: "tr",
          },
        ],
      },
    ],
  },
  from_finalize: false,
};

const PARTIAL_HI = {
  type: "Results",
  channel_index: [0, 1],
  duration: 2.0,
  start: 0.0,
  is_final: false,
  speech_final: false,
  channel: {
    alternatives: [
      {
        transcript: "मुझे आज थोड़ा सिरदर्द है लेकिन",
        confidence: 0.9951172,
        languages: ["hi"],
        languages_hinted: [],
        words: [
          {
            word: "मुझे",
            start: 0.0,
            end: 0.32,
            confidence: 1.0,
            punctuated_word: "मुझे",
            language: "hi",
          },
          {
            word: "आज",
            start: 0.32,
            end: 0.48,
            confidence: 0.98535156,
            punctuated_word: "आज",
            language: "hi",
          },
        ],
      },
    ],
  },
  from_finalize: false,
};

const FINAL_HI = {
  type: "Results",
  channel_index: [0, 1],
  duration: 3.35,
  start: 0.0,
  is_final: true,
  speech_final: true,
  channel: {
    alternatives: [
      {
        transcript: "मुझे आज थोड़ा सिरदर्द है, लेकिन मैंने दवा ले लिया है.",
        confidence: 0.9980469,
        languages: ["hi"],
        languages_hinted: [],
        words: [
          {
            word: "मुझे",
            start: 0.0,
            end: 0.32,
            confidence: 0.9980469,
            punctuated_word: "मुझे",
            language: "hi",
          },
          {
            word: "आज",
            start: 0.32,
            end: 0.48,
            confidence: 0.64746094,
            punctuated_word: "आज",
            language: "hi",
          },
        ],
      },
    ],
  },
  from_finalize: false,
};

const EMPTY_INTERIM = {
  type: "Results",
  channel_index: [0, 1],
  duration: 1.0100002,
  start: 3.35,
  is_final: false,
  speech_final: false,
  channel: { alternatives: [{ transcript: "", confidence: 0.0, languages_hinted: [], words: [] }] },
  from_finalize: false,
};

const UTTERANCE_END = { type: "UtteranceEnd", channel: [0, 1], last_word_end: 3.1999998 };

/** Our own Finalize, answered with nothing left to say. */
const EMPTY_FINALIZE = {
  type: "Results",
  channel_index: [0, 1],
  duration: 1.3499999,
  start: 3.35,
  is_final: true,
  speech_final: true,
  channel: { alternatives: [{ transcript: "", confidence: 0.0, languages_hinted: [], words: [] }] },
  from_finalize: true,
};

// ── Captured earlier: the same sentence, cut in two at the comma ─────────────
function finalSegment(transcript: string, words: unknown[]) {
  return {
    type: "Results",
    is_final: true,
    speech_final: true,
    from_finalize: false,
    channel: { alternatives: [{ transcript, languages: ["hi"], words }] },
  };
}
const SPLIT_1 = finalSegment("मुझे आज थोड़ा सरदर्द है.", [
  {
    word: "मुझे",
    start: 0,
    end: 0.39999998,
    confidence: 0.99902344,
    punctuated_word: "मुझे",
    language: "hi",
  },
  {
    word: "आज",
    start: 0.39999998,
    end: 0.64,
    confidence: 0.37182617,
    punctuated_word: "आज",
    language: "hi",
  },
]);
const SPLIT_2 = finalSegment("लेकिन मैंने दवा ले ली है.", [
  {
    word: "लेकिन",
    start: 2.06,
    end: 2.46,
    confidence: 1,
    punctuated_word: "लेकिन",
    language: "hi",
  },
  { word: "मैंने", start: 2.46, end: 2.7, confidence: 1, punctuated_word: "मैंने", language: "hi" },
]);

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
  asr: DeepgramNovaAsr;
  socket: WsSocket;
  req: IncomingMessage;
  sent: Array<Record<string, unknown>>;
  events: string[];
  partials: AsrTranscript[];
  finals: AsrTranscript[];
};

describe("deepgram nova-3 standby ear", () => {
  before(async () => {
    wss = new WebSocketServer({ port: PORT });
    await once(wss, "listening");
  });

  after(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await once(wss, "close");
  });

  async function connect(language = "multi"): Promise<Capture> {
    armNextSocket();
    const cfg = testConfig({ deepgram: { apiKey: "test-key", wsBase: `ws://127.0.0.1:${PORT}` } });
    const asr = new DeepgramNovaAsr(cfg, { language });
    const cap = { asr, sent: [], events: [], partials: [], finals: [] } as unknown as Capture;
    asr.on("speech_start", () => cap.events.push("speech_start"));
    asr.on("speech_end", () => cap.events.push("speech_end"));
    asr.on("partial", (t) => {
      cap.partials.push(t);
      cap.events.push("partial");
    });
    asr.on("final", (t) => {
      cap.finals.push(t);
      cap.events.push("final");
    });
    asr.on("close", () => cap.events.push("close"));
    asr.connect();
    await once(asr, "open");
    const conn = await nextConn;
    cap.socket = conn.socket;
    cap.req = conn.req;
    cap.socket.on("message", (d, isBinary) => {
      if (!isBinary) cap.sent.push(JSON.parse(d.toString()) as Record<string, unknown>);
    });
    return cap;
  }

  async function deliver(cap: Capture, ...frames: unknown[]): Promise<void> {
    for (const f of frames) cap.socket.send(JSON.stringify(f));
    await drain();
  }

  it("opens Nova-3 with the language, our wire format and an utterance end", async () => {
    const cap = await connect("multi");
    const url = new URL(cap.req.url ?? "", "ws://x");
    assert.equal(url.pathname, "/v1/listen");
    assert.equal(url.searchParams.get("model"), "nova-3");
    assert.equal(url.searchParams.get("language"), "multi");
    assert.equal(url.searchParams.get("encoding"), "linear16");
    assert.equal(url.searchParams.get("sample_rate"), String(testConfig().audio.asrSampleRate));
    assert.equal(url.searchParams.get("interim_results"), "true");
    assert.equal(url.searchParams.get("utterance_end_ms"), "1000");
    assert.equal(url.searchParams.get("vad_events"), "true");
    assert.equal(cap.req.headers["authorization"], "Token test-key");
    cap.asr.close();
  });

  it("calls the turn over at UtteranceEnd, in the language of its words, not its first partial", async () => {
    const cap = await connect();
    await deliver(cap, SPEECH_STARTED, PARTIAL_TR, PARTIAL_HI, FINAL_HI, EMPTY_INTERIM);
    assert.equal(cap.finals.length, 0, "speech_final is not the end of a turn here");
    assert.equal(cap.events[0], "speech_start", "barge-in fires on the VAD event");

    await deliver(cap, UTTERANCE_END, EMPTY_FINALIZE);
    assert.equal(cap.finals.length, 1, "one turn, one final; the empty Finalize adds none");
    const f = cap.finals[0]!;
    assert.equal(f.text, "मुझे आज थोड़ा सिरदर्द है, लेकिन मैंने दवा ले लिया है.");
    assert.equal(f.language, "hi", "the partial said tr; the words of the final say hi");
    assert.ok(
      f.confidence !== undefined && Math.abs(f.confidence - (0.9980469 + 0.64746094) / 2) < 1e-9,
    );
    assert.equal(f.startS, 0);
    assert.equal(f.endS, 0.48);
    assert.ok(
      cap.partials.every((p) => p.language === undefined),
      "a partial names no language",
    );
    cap.asr.close();
  });

  it("joins a sentence Nova cut at its comma into one turn", async () => {
    const cap = await connect();
    await deliver(cap, SPLIT_1);
    await deliver(cap, {
      ...PARTIAL_HI,
      channel: { alternatives: [{ transcript: "लेकिन मैंने", words: [] }] },
    });
    assert.equal(
      cap.partials.at(-1)?.text,
      "मुझे आज थोड़ा सरदर्द है. लेकिन मैंने",
      "a partial carries the whole turn so far, for the echo guard",
    );
    await deliver(cap, SPLIT_2, UTTERANCE_END);
    assert.equal(cap.finals.length, 1);
    assert.equal(cap.finals[0]!.text, "मुझे आज थोड़ा सरदर्द है. लेकिन मैंने दवा ले ली है.");
    assert.equal(cap.finals[0]!.endS, 2.7);
    cap.asr.close();
  });

  it("ends a turn on its own Finalize, which is what flush() sends", async () => {
    const cap = await connect();
    await deliver(cap, PARTIAL_HI);
    cap.asr.flush();
    await drain();
    assert.deepEqual(cap.sent.at(-1), { type: "Finalize" });
    await deliver(cap, { ...FINAL_HI, from_finalize: true });
    assert.equal(cap.finals.length, 1);
    cap.asr.close();
  });

  it("treats a turn with no words as a cough: speech_end and nothing to answer", async () => {
    const cap = await connect();
    await deliver(cap, SPEECH_STARTED, EMPTY_INTERIM, UTTERANCE_END);
    assert.deepEqual(cap.events, ["speech_start", "speech_end"]);
    cap.asr.close();
  });

  it("reports the language a pinned socket was opened with", async () => {
    // Nova pinned to Malayalam writes anything it hears in Malayalam script
    // (live: a Tamil clip came back as Malayalam letters). It never says "other".
    const cap = await connect("ml");
    await deliver(cap, SPLIT_1, UTTERANCE_END);
    assert.equal(cap.finals[0]?.language, "ml");
    cap.asr.close();
  });

  it("needs no new socket for a switch in multi, and a quiet one when pinned", async () => {
    const multi = await connect("multi");
    multi.asr.updateLanguage("ta-IN");
    await drain();
    assert.equal(wss.clients.size, 1);
    multi.asr.close();

    const pinned = await connect("ml");
    armNextSocket();
    const oldClosed = once(pinned.socket, "close");
    pinned.asr.updateLanguage("pa-IN");
    const { req } = await nextConn;
    assert.equal(new URL(req.url ?? "", "ws://x").searchParams.get("language"), "pa");
    await oldClosed;
    await drain();
    assert.ok(!pinned.events.includes("close"), "the replaced socket's close is not the client's");
    pinned.asr.close();
  });
});
