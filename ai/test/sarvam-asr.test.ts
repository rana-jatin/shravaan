/**
 * Sarvam's realtime ASR, against a fake socket.
 *
 * Every rule in this client was learned against a live key, and each one
 * failed silently first: audio sent as base64 JSON was accepted and ignored,
 * frames read by `type` matched nothing, and a 4000 close was reported as a
 * sample-rate problem it was not. Until the socket was injectable
 * (providers/ws-connect.ts) none of that could be pinned by a test. These
 * tests pin it.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { SarvamAsr } from "../src/providers/sarvam-asr.ts";
import type { WsConnect, WsSocket } from "../src/providers/ws-connect.ts";
import type { AsrTranscript } from "../src/providers/asr-client.ts";
import { testConfig } from "./helpers.ts";

class FakeSocket extends EventEmitter implements WsSocket {
  readyState = 0;
  readonly sent: Array<{ data: string | Buffer; binary: boolean }> = [];
  closed = false;

  send(data: string | Buffer, opts?: { binary: true }): void {
    this.sent.push({ data, binary: opts?.binary === true });
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  // --- drive it --------------------------------------------------------------
  open(): void {
    this.readyState = 1;
    this.emit("open");
  }
  frame(msg: Record<string, unknown>): void {
    this.emit("message", Buffer.from(JSON.stringify(msg)));
  }
  /** The JSON control frames sent, parsed. */
  json(): Record<string, unknown>[] {
    return this.sent
      .filter((s) => !s.binary)
      .map((s) => JSON.parse(String(s.data)) as Record<string, unknown>);
  }
}

function connectTo(socket: FakeSocket): {
  connect: WsConnect;
  calls: Array<{ url: string; headers: Record<string, string> }>;
} {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  return {
    calls,
    connect: (url, opts) => {
      calls.push({ url: String(url), headers: opts.headers });
      return socket;
    },
  };
}

function asr(socket = new FakeSocket()) {
  const wire = connectTo(socket);
  const cfg = testConfig({ sarvam: { apiKey: "k-test" } });
  const client = new SarvamAsr(cfg, { languageCode: "hi-IN", mode: "codemix" }, wire.connect);
  client.connect();
  return { client, socket, calls: wire.calls, cfg };
}

describe("SarvamAsr on the wire", () => {
  it("connects once, with the parameters in the URL and the key in a header", () => {
    const { calls, cfg } = asr();
    assert.equal(calls.length, 1);
    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, "/speech-to-text-realtime/ws");
    assert.equal(url.searchParams.get("language_code"), "hi-IN");
    assert.equal(url.searchParams.get("mode"), "codemix");
    assert.equal(url.searchParams.get("encoding"), "linear16");
    assert.equal(url.searchParams.get("sample_rate"), String(cfg.audio.asrSampleRate));
    assert.deepEqual(calls[0]!.headers, { "api-subscription-key": "k-test" });
  });

  it("sends audio as a binary frame, never base64 in JSON, and nothing before open", () => {
    const { client, socket } = asr();
    client.sendAudio(Buffer.from([1, 2]));
    assert.equal(socket.sent.length, 0, "a frame sent before open is dropped, not queued");

    socket.open();
    const pcm = Buffer.from([1, 2, 3, 4]);
    client.sendAudio(pcm);
    assert.deepEqual(socket.sent, [{ data: pcm, binary: true }]);
  });

  it("reads frames keyed on `event`, which is what the live socket sends", () => {
    const { client, socket } = asr();
    const seen: string[] = [];
    let final: AsrTranscript | null = null;
    client.on("speech_start", () => seen.push("speech_start"));
    client.on("speech_end", () => seen.push("speech_end"));
    client.on("final", (t) => (final = t));
    socket.open();

    socket.frame({ event: "session.begin", request_id: "r1" });
    socket.frame({ event: "vad.speech_start" });
    socket.frame({ event: "vad.speech_end" });
    socket.frame({
      event: "transcript.final",
      transcript: "namaste",
      language: "hi-IN",
      language_probability: 0.9,
    });

    assert.deepEqual(seen, ["speech_start", "speech_end"]);
    assert.deepEqual(final, { text: "namaste", language: "hi-IN", languageProbability: 0.9 });
  });

  it("still accepts `type`, the guide's spelling, as a fallback", () => {
    const { client, socket } = asr();
    const partials: string[] = [];
    client.on("partial", (t) => partials.push(t.text));
    socket.open();
    socket.frame({ type: "transcript.partial", text: "nam" });
    assert.deepEqual(partials, ["nam"]);
  });

  it("reports a non-JSON frame as an error rather than dropping it", () => {
    const { client, socket } = asr();
    const errors: string[] = [];
    client.on("error", (e) => errors.push(e.message));
    socket.open();
    socket.emit("message", Buffer.from("<html>"));
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /non-JSON/);
  });

  it("reports a 4000 close with what the frame said and what was sent, not a guess", () => {
    const { client, socket } = asr();
    const errors: string[] = [];
    const closes: Array<{ code: number; reason: string }> = [];
    client.on("error", (e) => errors.push(e.message));
    client.on("close", (c) => closes.push(c));

    socket.emit("close", 4000, Buffer.from(" invalid api key "));

    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /code 4000: invalid api key/);
    assert.match(errors[0]!, /sample_rate=/);
    assert.deepEqual(closes, [{ code: 4000, reason: "invalid api key" }]);
  });

  it("switches language in place, and says `end` before closing", () => {
    const { client, socket } = asr();
    socket.open();
    client.updateLanguage("ta-IN");
    client.flush();
    client.close();

    assert.deepEqual(socket.json(), [
      { type: "config.update", language_code: "ta-IN" },
      { type: "flush" },
      { type: "end" },
    ]);
    assert.equal(socket.closed, true);
  });
});
