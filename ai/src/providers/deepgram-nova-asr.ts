/**
 * Deepgram Nova-3 — the standby's ear for the nine languages Flux cannot hear.
 * docs/adr/0020-nova-3-asr-standby.md
 *
 * Which language a socket is opened with is decided in
 * src/domain/asr-failover.ts: `multi` for Nova's multilingual group (it labels
 * every word with its language), or one bare subtag for Malayalam, Punjabi and
 * Odia, which are not in it. This file is only the client.
 *
 * NOVA HAS NO TURN-TAKING OF ITS OWN, and that is the whole difference from
 * Flux. It sends `Results` segments (`is_final`), marks a pause with
 * `speech_final`, and, given `utterance_end_ms`, sends `UtteranceEnd` once no
 * word has been heard for that long. Measured on a live socket, 2026-12-01:
 *
 *   - `speech_final` fired at the comma of "मुझे आज थोड़ा सरदर्द है, लेकिन मैंने
 *     दवा ले ली है" and split it in two. A session answering at the first would
 *     answer half a sentence. So it is NOT the end of a turn here.
 *   - `UtteranceEnd` came ~1.4 s after the last final. That is the end of a
 *     turn here: every `is_final` segment since the last one is joined into one
 *     `final`. Slower than Flux; the standby is the degraded path already.
 *   - In `multi`, one early PARTIAL of Hindi was labelled Farsi ("fa"); every
 *     final was right. So the language of a turn is counted from the words of
 *     its finals, and partials report none.
 *
 * KEEPALIVE: Nova closes a socket that has had no audio for about ten seconds.
 * A device streams all day, but one that holds its microphone until woken does
 * not, so a `KeepAlive` frame goes every five seconds regardless.
 *
 * Verified against a live key with the capture recorded in
 * test/deepgram-nova-asr.test.ts; `npm run verify:asr -- --nova` is the live
 * check through this client.
 */

import { EventEmitter } from "node:events";
import {
  nodeWsConnect,
  WS_OPEN,
  type WsConnect,
  type WsData,
  type WsSocket,
} from "./ws-connect.ts";
import type { Config } from "@sp-i/shared/config/env.ts";
import type { AsrClient, AsrEvents, AsrTranscript } from "./asr-client.ts";

export type DeepgramNovaOptions = {
  /** "multi", or one bare subtag ("ml") for a language outside Nova's multilingual group. */
  language: string;
};

const KEEPALIVE_MS = 5_000;

/**
 * Nova's default endpointing is 10 ms, which cuts a segment at every breath.
 * 300 ms is what the live capture used. It only shapes the `is_final` segments,
 * which are joined anyway; the turn ends at UtteranceEnd.
 */
const ENDPOINTING_MS = 300;

type Word = {
  word?: unknown;
  confidence?: unknown;
  start?: unknown;
  end?: unknown;
  language?: unknown;
};
type Segment = { text: string; words: Word[] };

export class DeepgramNovaAsr extends EventEmitter<AsrEvents> implements AsrClient {
  readonly provider = "deepgram" as const;
  #ws: WsSocket | null = null;
  readonly #connectWs: WsConnect;
  readonly #cfg: Config;
  #opts: DeepgramNovaOptions;
  #keepalive: NodeJS.Timeout | null = null;
  /** The `is_final` segments of the turn in progress. */
  #segments: Segment[] = [];

  constructor(cfg: Config, opts: DeepgramNovaOptions, connectWs: WsConnect = nodeWsConnect) {
    super();
    this.#cfg = cfg;
    this.#opts = opts;
    this.#connectWs = connectWs;
  }

  get language(): string {
    return this.#opts.language;
  }

  connect(): void {
    const key = this.#cfg.deepgram.apiKey;
    if (!key) {
      this.emit("error", new Error("DEEPGRAM_API_KEY is unset — the standby cannot connect"));
      return;
    }

    const url = new URL("/v1/listen", this.#cfg.deepgram.wsBase);
    url.searchParams.set("model", this.#cfg.nova.model);
    url.searchParams.set("language", this.#opts.language);
    url.searchParams.set("encoding", "linear16");
    url.searchParams.set("sample_rate", String(this.#cfg.audio.asrSampleRate));
    url.searchParams.set("channels", "1");
    url.searchParams.set("interim_results", "true");
    url.searchParams.set("endpointing", String(ENDPOINTING_MS));
    url.searchParams.set("utterance_end_ms", String(this.#cfg.nova.utteranceEndMs));
    url.searchParams.set("vad_events", "true");
    url.searchParams.set("punctuate", "true");

    const ws = this.#connectWs(url, { headers: { Authorization: `Token ${key}` } });
    this.#ws = ws;
    this.#segments = [];

    ws.on("open", () => {
      if (this.#ws !== ws) return;
      this.#startKeepalive();
      this.emit("open");
    });
    ws.on("message", (raw, isBinary) => {
      if (this.#ws === ws && isBinary !== true) this.#onMessage(raw);
    });
    ws.on("error", (err) => {
      if (this.#ws === ws) this.emit("error", err instanceof Error ? err : new Error(String(err)));
    });
    ws.on("close", (code, reason) => {
      // A socket replaced by updateLanguage() is not this client's to report.
      if (this.#ws !== ws) return;
      this.#stopKeepalive();
      this.emit("close", { code, reason: reason.toString() });
    });
  }

  sendAudio(pcm: Buffer): void {
    if (this.#ws?.readyState !== WS_OPEN) return;
    this.#ws.send(pcm, { binary: true });
  }

  /**
   * `multi` hears a switch by itself, so nothing changes. A pinned socket hears
   * one language only, and Nova has no mid-stream language change: a new socket.
   * Session does not call this on the standby yet (D4); it is here so that
   * fixing D4 is a change to Session alone.
   */
  updateLanguage(languageCode: string): void {
    if (this.#opts.language === "multi") return;
    const next = languageCode.split("-")[0]!.toLowerCase();
    if (next === this.#opts.language) return;
    this.#opts = { ...this.#opts, language: next };
    if (!this.#ws) return;
    const old = this.#ws;
    this.#ws = null;
    this.#stopKeepalive();
    old.close();
    this.connect();
  }

  /** Nova's manual end: finalise what is buffered. Its Results carry `from_finalize`. */
  flush(): void {
    this.#send({ type: "Finalize" });
  }

  close(): void {
    this.#stopKeepalive();
    this.#ws?.close();
    this.#ws = null;
    this.#segments = [];
  }

  #onMessage(raw: WsData): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      this.emit("error", new Error("Deepgram Nova sent a non-JSON text frame"));
      return;
    }

    switch (msg["type"]) {
      case "SpeechStarted":
        this.emit("speech_start");
        return;

      case "Results": {
        const alt = firstAlternative(msg);
        const text = alt.transcript.trim();
        if (msg["is_final"] === true) {
          if (text !== "") this.#segments.push({ text, words: alt.words });
          if (this.#segments.length > 0) this.emit("partial", { text: this.#joined() });
          // The answer to our own Finalize: nothing more is coming for this turn.
          if (msg["from_finalize"] === true) this.#endTurn();
        } else if (text !== "") {
          // The interim covers only what is not final yet; the echo guard and
          // the barge-in rule want everything heard so far in this turn.
          this.emit("partial", { text: [this.#joined(), text].filter((s) => s !== "").join(" ") });
        }
        return;
      }

      case "UtteranceEnd":
        this.#endTurn();
        return;

      case "Error":
        this.emit(
          "error",
          new Error(String(msg["description"] ?? msg["message"] ?? "Deepgram Nova error")),
        );
        return;

      default:
        // Metadata, and anything added later.
        return;
    }
  }

  /** One turn's finals as one `final`. A turn with no words is a cough: speech_end only. */
  #endTurn(): void {
    const segments = this.#segments;
    this.#segments = [];
    this.emit("speech_end");
    if (segments.length === 0) return;
    this.emit("final", toTranscript(segments, this.#opts.language));
  }

  #joined(): string {
    return this.#segments.map((s) => s.text).join(" ");
  }

  #startKeepalive(): void {
    this.#stopKeepalive();
    this.#keepalive = setInterval(() => this.#send({ type: "KeepAlive" }), KEEPALIVE_MS);
    this.#keepalive.unref();
  }

  #stopKeepalive(): void {
    if (this.#keepalive) clearInterval(this.#keepalive);
    this.#keepalive = null;
  }

  #send(payload: Record<string, unknown>): void {
    if (this.#ws?.readyState !== WS_OPEN) return;
    this.#ws.send(JSON.stringify(payload));
  }
}

function firstAlternative(msg: Record<string, unknown>): { transcript: string; words: Word[] } {
  const channel = msg["channel"] as { alternatives?: unknown } | undefined;
  const alts = Array.isArray(channel?.alternatives) ? channel.alternatives : [];
  const alt = (alts[0] ?? {}) as { transcript?: unknown; words?: unknown };
  return {
    transcript: typeof alt.transcript === "string" ? alt.transcript : "",
    words: Array.isArray(alt.words) ? (alt.words as Word[]) : [],
  };
}

/**
 * The turn's text, its language, and its mean word confidence.
 *
 * Language: on `multi`, the language most of the turn's words were labelled
 * with — never a partial's, which is where the live capture's "fa" was. On a
 * pinned socket, the language it was pinned to: Nova transcribes anything else
 * into that script rather than saying it heard something else.
 */
function toTranscript(segments: Segment[], socketLanguage: string): AsrTranscript {
  const words = segments.flatMap((s) => s.words);
  const out: AsrTranscript = { text: segments.map((s) => s.text).join(" ") };

  if (socketLanguage === "multi") {
    const counts = new Map<string, number>();
    for (const w of words) {
      if (typeof w.language === "string") counts.set(w.language, (counts.get(w.language) ?? 0) + 1);
    }
    let best: string | undefined;
    for (const [lang, n] of counts)
      if (best === undefined || n > (counts.get(best) ?? 0)) best = lang;
    if (best !== undefined) out.language = best;
  } else {
    out.language = socketLanguage;
  }

  const scores = words.map((w) => w.confidence).filter((c): c is number => typeof c === "number");
  if (scores.length > 0) out.confidence = scores.reduce((a, b) => a + b, 0) / scores.length;
  const first = words[0];
  const last = words[words.length - 1];
  if (typeof first?.start === "number") out.startS = first.start;
  if (typeof last?.end === "number") out.endS = last.end;
  return out;
}
