/**
 * Deepgram Flux TTS — the standby voice. docs/adr/0019-deepgram-tts-standby.md
 *
 * Only ever opened by Session after Bulbul has exhausted its reconnects, and
 * only for a language in the failover plan (src/domain/tts-failover.ts, which
 * is where coverage is decided; this file is only the client).
 *
 * `speaker` in TtsOptions is a Deepgram voice name here ("ajay"), and the model
 * is `flux-<voice>-<primary subtag>`. THE LANGUAGE IS IN THE MODEL NAME, so a
 * language change is a new socket, not a config frame as on Bulbul. Pace is a
 * `Configure` frame and needs no reconnect.
 *
 * WHAT A LIVE KEY SHOWED, 2026-12-01 (`npm run verify:tts`, hi / ta / en), and
 * what this client is written against rather than the docs alone:
 *
 *   - `Flushed` arrives BEFORE `SpeechMetadata`, in all three languages. So
 *     `done` is SpeechMetadata, which comes after the turn's last audio byte.
 *     Mapping it to Flushed would call a reply synthesised while audio was
 *     still arriving, and Session would time the end of playback from too early.
 *   - linear16 at our 24 kHz, byte-for-byte the server's own audio_duration_ms.
 *     The device path needs no special case, as with Bulbul.
 *   - `Interrupt` ends a turn with `SpeechInterrupted` and no audio after it.
 *     But audio already on the wire arrives BEFORE that acknowledgement — 320 ms
 *     of it in a live run — so the client drops audio until it comes. That is
 *     `clearQueue()`, which Session does not yet call (D2), so the barge-in
 *     path is ready here before it is used.
 *   - `Configure {speed}` was accepted for every language tried, Early Access
 *     included. Speed moves in steps of 0.05, so pace is rounded to one.
 *
 * And from the docs, not measured: a socket with no inbound message for 60 s is
 * closed (NET-0004), and a WebSocket ping counts as one. A companion is quiet
 * for much longer than that, so the keepalive is a correctness requirement, as
 * it is for Bulbul. A session is capped at an hour (NET-0003); the reconnect
 * below covers it, and a reconnect after a clean open resets the budget.
 *
 * Speak messages are concatenated with no space between them, by Deepgram's
 * own statement, and Session sends a reply as clauses. So every Speak after the
 * first in a turn is sent with a leading space.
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
import { SOCKET_RECONNECT, delayFor, type BackoffPolicy } from "@sp-i/shared/domain/backoff.ts";
import type { TtsClient, TtsEvents, TtsOptions } from "./tts-client.ts";

/** Deepgram's idle close is 60 s. Ping well inside it. */
const KEEPALIVE_MS = 25_000;

/** The same age limit as SarvamTts, for the same reason: see its header. */
const QUEUE_MAX_AGE_MS = 3000;
const QUEUE_MAX_ITEMS = 24;

/** Warnings that mean an Interrupt was ignored (docs/flux-tts/server-messages). */
const INTERRUPT_IGNORED = new Set([
  "NO_AUDIO_GENERATED",
  "INTERRUPT_IN_PROGRESS",
  "INVALID_INTERRUPT_OFFSET",
]);

/** Deepgram's speed range and step. Outside either, Configure is refused. */
const SPEED_MIN = 0.5;
const SPEED_MAX = 1.5;

/** Bulbul's pace onto Deepgram's speed grid. 1.0 means "normal" to both. */
export function toDeepgramSpeed(pace: number): number {
  const stepped = Math.round(pace * 20) / 20;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, Number(stepped.toFixed(2))));
}

/** `flux-ajay-hi` from ("ajay", "hi-IN"). */
export function fluxModel(voice: string, languageCode: string): string {
  return `flux-${voice}-${languageCode.split("-")[0]!.toLowerCase()}`;
}

export class DeepgramTts extends EventEmitter<TtsEvents> implements TtsClient {
  #ws: WsSocket | null = null;
  readonly #connectWs: WsConnect;
  readonly #cfg: Config;
  readonly #policy: BackoffPolicy;
  #opts: TtsOptions;
  #keepalive: NodeJS.Timeout | null = null;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #intentionallyClosed = false;
  #attempt = 0;
  #queue: Array<{ text: string; at: number }> = [];
  /** Text has gone out since the last Flush: the next Speak needs a space. */
  #midTurn = false;
  /** A turn is synthesising (Speak sent, no SpeechMetadata yet): Interrupt means something. */
  #synthesising = false;
  /**
   * An Interrupt is out and not yet acknowledged. Audio already on the wire
   * keeps arriving until SpeechInterrupted: measured live on 2026-12-01, 320 ms
   * of it. Deepgram's own instruction is to discard it, and played it is the
   * reply carrying on after the person spoke over it.
   */
  #discarding = false;

  constructor(
    cfg: Config,
    opts: TtsOptions,
    policy: BackoffPolicy = SOCKET_RECONNECT,
    connectWs: WsConnect = nodeWsConnect,
  ) {
    super();
    this.#cfg = cfg;
    this.#opts = opts;
    this.#policy = policy;
    this.#connectWs = connectWs;
  }

  get connected(): boolean {
    return this.#ws?.readyState === WS_OPEN;
  }

  get model(): string {
    return fluxModel(this.#opts.speaker, this.#opts.languageCode);
  }

  connect(): void {
    const key = this.#cfg.deepgram.apiKey;
    if (!key) {
      // Session only fails over when the key is set, so this is a wiring bug.
      // `unavailable` rather than `error`: there is nothing to retry.
      this.emit(
        "unavailable",
        new Error("DEEPGRAM_API_KEY is unset — the standby voice cannot connect"),
      );
      return;
    }
    this.#intentionallyClosed = false;

    const url = new URL("/v2/speak", this.#cfg.deepgram.ttsBase);
    url.searchParams.set("model", this.model);
    url.searchParams.set("encoding", "linear16");
    url.searchParams.set("sample_rate", String(this.#cfg.audio.ttsSampleRate));
    url.searchParams.set(
      "speed",
      String(toDeepgramSpeed(this.#opts.pace ?? this.#cfg.audio.ttsPace)),
    );

    const ws = this.#connectWs(url, { headers: { Authorization: `Token ${key}` } });
    this.#ws = ws;

    ws.on("open", () => {
      if (this.#ws !== ws) return;
      this.#attempt = 0;
      this.#startKeepalive();
      this.#drainQueue();
      this.emit("open");
    });
    ws.on("message", (raw, isBinary) => {
      if (this.#ws === ws) this.#onMessage(raw, isBinary);
    });
    ws.on("error", (err) => {
      if (this.#ws === ws) this.emit("error", err instanceof Error ? err : new Error(String(err)));
    });
    ws.on("close", (code, reason) => {
      // A socket replaced by reconfigure() closes after its successor exists.
      // Its close is not this client's.
      if (this.#ws !== ws) return;
      this.#stopKeepalive();
      this.#midTurn = false;
      this.#synthesising = false;
      this.#discarding = false;
      this.emit("close", { code, reason: reason.toString() });
      if (!this.#intentionallyClosed) this.#scheduleReconnect(code);
    });
  }

  /**
   * Voice or language: a new socket, since both are in the model name. Pace: a
   * Configure frame. Text spoken while the new socket opens is queued under the
   * usual age limit.
   */
  reconfigure(opts: Partial<TtsOptions>): void {
    const before = this.model;
    this.#opts = { ...this.#opts, ...opts };

    if (this.model !== before) {
      if (!this.#ws) return; // not connected yet; connect() will use the new model
      const old = this.#ws;
      this.#ws = null;
      this.#stopKeepalive();
      this.#midTurn = false;
      this.#synthesising = false;
      this.#discarding = false;
      old.close();
      this.connect();
      return;
    }
    if (opts.pace !== undefined) {
      this.#send({ type: "Configure", speed: toDeepgramSpeed(opts.pace) });
    }
  }

  speak(text: string): void {
    const trimmed = text.trim();
    if (trimmed === "") return;
    if (!this.connected) {
      this.#enqueue(trimmed);
      return;
    }
    this.#sendText(trimmed);
  }

  flush(): void {
    // A Flush with nothing spoken draws a NO_ACTIVE_SPEECH warning and nothing
    // else. Session flushes freely, so do not send one that means nothing.
    if (!this.#midTurn) return;
    this.#send({ type: "Flush" });
    this.#midTurn = false;
  }

  /** Barge-in: drop what is queued here, and stop what Deepgram is still making. */
  clearQueue(): void {
    this.#queue = [];
    if (this.#synthesising && !this.#discarding) {
      this.#send({ type: "Interrupt" });
      this.#discarding = true;
    }
    this.#midTurn = false;
  }

  close(): void {
    this.#intentionallyClosed = true;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#stopKeepalive();
    this.#queue = [];
    // Not a `Close` frame: that asks Deepgram to finish the queued audio first,
    // and a session that is closing wants no more of it.
    this.#ws?.close();
    this.#ws = null;
  }

  #sendText(text: string): void {
    this.#send({ type: "Speak", text: this.#midTurn ? ` ${text}` : text });
    this.#midTurn = true;
    this.#synthesising = true;
  }

  #onMessage(raw: WsData, isBinary: boolean | undefined): void {
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw);
    // `ws` says which frame this is. A fake may not, and then the shape decides.
    const msg = isBinary === true ? null : asJson(buf, isBinary === false);
    if (msg === null) {
      if (isBinary === false) {
        this.emit(
          "error",
          new Error(
            `Deepgram TTS sent a text frame that is not JSON: ${buf.toString("utf8", 0, 200)}`,
          ),
        );
      } else if (buf.length > 0 && !this.#discarding) {
        this.emit("audio", buf);
      }
      return;
    }

    switch (msg["type"]) {
      case "SpeechMetadata":
        // After the turn's last audio byte. See the header: NOT Flushed.
        this.#synthesising = false;
        // The Interrupt lost the race with the end of the turn: there is
        // nothing left of it to discard, and no SpeechInterrupted is coming.
        if (this.#discarding) {
          this.#discarding = false;
          return;
        }
        this.emit("done");
        return;
      case "Warning":
        // The three interrupt-scoped warnings mean the Interrupt was ignored and
        // no SpeechInterrupted is coming. Stop discarding, or the next reply
        // would be swallowed whole. Every other warning changes nothing heard.
        if (INTERRUPT_IGNORED.has(String(msg["code"]))) this.#discarding = false;
        return;
      case "SpeechInterrupted":
        // Ends an interrupted turn in place of SpeechMetadata. No `done`: the
        // caller interrupted it and is not waiting for it to finish.
        this.#synthesising = false;
        this.#discarding = false;
        return;
      case "Error":
        // Fatal; the socket closes next and the close handler reconnects.
        this.emit(
          "error",
          new Error(
            `Deepgram TTS ${String(msg["code"] ?? "error")}: ${String(msg["description"] ?? "")}`,
          ),
        );
        return;
      case "ConfigureFailure":
        this.emit(
          "error",
          new Error(
            `Deepgram refused a pace change: ${String(msg["code"])} ${String(msg["description"] ?? "")}`,
          ),
        );
        return;
      default:
        // Connected, SpeechStarted, Flushed, ConfigureSuccess, SessionMetadata.
        return;
    }
  }

  #scheduleReconnect(closeCode: number): void {
    if (this.#reconnectTimer) return;
    if (this.#attempt >= this.#policy.maxAttempts) {
      this.emit(
        "unavailable",
        new Error(
          `Deepgram TTS unreachable after ${this.#attempt} reconnect attempts (last close ${closeCode}). ` +
            `It was the standby voice; there is no third.`,
        ),
      );
      return;
    }
    const delayMs = delayFor(this.#attempt, this.#policy);
    this.#attempt += 1;
    this.emit("reconnecting", { attempt: this.#attempt, delayMs });
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#intentionallyClosed) this.connect();
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  #enqueue(text: string): void {
    this.#queue.push({ text, at: Date.now() });
    if (this.#queue.length > QUEUE_MAX_ITEMS) {
      const dropped = this.#queue.shift();
      if (dropped) this.emit("dropped", { chars: dropped.text.length, ageMs: 0 });
    }
  }

  #drainQueue(): void {
    if (this.#queue.length === 0) return;
    const now = Date.now();
    const pending = this.#queue;
    this.#queue = [];
    let spoke = false;
    for (const item of pending) {
      const ageMs = now - item.at;
      if (ageMs > QUEUE_MAX_AGE_MS) {
        this.emit("dropped", { chars: item.text.length, ageMs });
        continue;
      }
      this.#sendText(item.text);
      spoke = true;
    }
    if (spoke) this.flush();
  }

  #startKeepalive(): void {
    this.#stopKeepalive();
    this.#keepalive = setInterval(() => {
      if (this.#ws?.readyState === WS_OPEN) this.#ws.ping?.();
    }, KEEPALIVE_MS);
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

/**
 * A JSON control message, or null. When the socket did not say which kind of
 * frame this was (a fake), a PCM frame can still begin with `{`, so it counts
 * as JSON only if it parses to an object with a string `type`.
 */
function asJson(buf: Buffer, knownText: boolean): Record<string, unknown> | null {
  if (!knownText && buf[0] !== 0x7b) return null;
  try {
    const parsed: unknown = JSON.parse(buf.toString("utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>)["type"] === "string"
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // audio that happened to begin with 0x7b
  }
  return null;
}
