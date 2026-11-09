/**
 * The 🔊 on a photo reply: `POST /api/chat/speak { text, token }` -> PCM.
 *
 * Somebody who photographed a label because they cannot read the small print
 * was answered in text they cannot read either. This reads the answer aloud,
 * in Bulbul — the same voice the call uses, and in India, so a reply that was
 * written by Groq is not sent anywhere new to be heard.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * IT SPEAKS ONLY WHAT THIS SERVER WROTE. The chat endpoint signs each photo
 * reply as it sends it (`SpeechTokens.issue`), and this refuses any text whose
 * signature does not match. Without that it is an open, unauthenticated relay
 * to a paid voice that sounds like the companion, saying whatever anybody
 * posts. With it, the worst a stranger can do is have a reply read again.
 *
 * STATELESS, ON PURPOSE. The phone sends the text back with its signature, so
 * the server keeps no copy of a reply to be able to speak it — which matters
 * for somebody who switched memory off, for whom PhotoNotes keeps nothing
 * either. The key is made at boot and never written down: a restart makes
 * every earlier reply unspeakable, and the phone says so.
 *
 * RAW PCM, STREAMED, not a WAV file. linear16 at TTS_SAMPLE_RATE — the same
 * bytes the device socket carries — written as Bulbul produces them, so a long
 * label starts playing before its last line is synthesised. `X-Sample-Rate`
 * says the rate, for a phone built against a different default.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The language is read off the reply's script (ai/src/domain/script-language.ts),
 * with nothing known about the person: Marathi, written in Devanagari, is read
 * in the Hindi voice. Pace is the deployment's default, not the one somebody
 * asked the call for — this endpoint does not know who is asking, and a slower
 * reading would need it to.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { Config } from "@sp-i/shared/config/env.ts";
import { languageOfScript } from "@sp-i/ai/domain/script-language.ts";
import { createTts, type TtsFactory } from "@sp-i/ai/providers/factories.ts";
import type { Log } from "./types.ts";

export const SPEAK_PATH = "/api/chat/speak";

/**
 * A photo reply is capped at MAX_REPLY_TOKENS (800), which is nearer 3,200
 * characters than this. Anything longer did not come from the chat endpoint,
 * and its signature would fail anyway; this refuses it before hashing it.
 */
export const MAX_SPEAK_CHARS = 4000;

/** Room for the longest reply in a three-byte script, and its token. */
export const MAX_SPEAK_BODY_BYTES = 64 * 1024;

/**
 * Longest a reading may take, connect to last byte. Bulbul synthesises far
 * faster than it is heard — a five-second reply in under one (tts-client.ts)
 * — so this is for a socket that never opens, not for a long label.
 */
const SPEAK_DEADLINE_MS = 30_000;

/**
 * How long a reply stays speakable. Longer than the chat's thirty-minute idle
 * window, because the app keeps its transcript until a reload and a label read
 * at breakfast may be wanted again at lunch. Nothing is held here for it, so
 * the length costs nothing but how long a copied reply can be replayed — and a
 * restart ends every one of them regardless.
 */
export const SPEAK_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Proof that the server wrote a reply, carried by the phone rather than kept
 * here. `<expiry ms>.<hmac-sha256(expiry \n text)>`, base64url.
 */
export class SpeechTokens {
  readonly #key: Buffer;
  readonly #ttlMs: number;

  constructor(ttlMs: number, key: Buffer = randomBytes(32)) {
    this.#ttlMs = ttlMs;
    this.#key = key;
  }

  issue(text: string, now: Date): string {
    const exp = now.getTime() + this.#ttlMs;
    return `${exp}.${this.#sign(exp, text)}`;
  }

  verify(text: string, token: string, now: Date): boolean {
    const dot = token.indexOf(".");
    const rawExp = dot === -1 ? "" : token.slice(0, dot);
    if (!/^\d{1,16}$/.test(rawExp)) return false;
    const exp = Number(rawExp);
    if (exp < now.getTime()) return false;
    const given = Buffer.from(token.slice(dot + 1), "base64url");
    const wanted = Buffer.from(this.#sign(exp, text), "base64url");
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  }

  #sign(exp: number, text: string): string {
    return createHmac("sha256", this.#key).update(`${exp}\n${text}`).digest("base64url");
  }
}

export type SpeechDeps = {
  tokens: SpeechTokens;
  /** Defaults to Bulbul. Tests pass a fake and open no socket. */
  makeTts?: TtsFactory | undefined;
  now: () => Date;
  /** Defaults to `SPEAK_DEADLINE_MS`. Tests shorten it. */
  deadlineMs?: number | undefined;
};

/**
 * Read one signed reply aloud onto `res`. `body` is already parsed; the
 * caller (chat.ts) owns routing, CORS and the size cap.
 */
export async function speakReply(
  cfg: Config,
  log: Log,
  deps: SpeechDeps,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<void> {
  const text = typeof body["text"] === "string" ? body["text"] : "";
  const token = typeof body["token"] === "string" ? body["token"] : "";
  if (text.trim() === "" || token === "") {
    fail(res, 400, { error: "text and token are required" });
    return;
  }
  if (text.length > MAX_SPEAK_CHARS || !deps.tokens.verify(text, token, deps.now())) {
    fail(res, 403, {
      error: "not_speakable",
      message: "That reply can't be read aloud any more. Send the photo again to hear it.",
    });
    return;
  }

  const language = languageOfScript(text);
  const chunks = readingChunks(text);

  const tts = (deps.makeTts ?? createTts)(cfg, {
    languageCode: language,
    speaker: cfg.audio.ttsSpeaker,
  });

  await new Promise<void>((resolve) => {
    let bytes = 0;
    let settled = false;

    const finish = (why: "done" | "timeout" | "error" | "gone", err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      tts.close();

      if (why === "gone") {
        log("info", "chat reply reading abandoned", { language, bytes });
      } else if (bytes > 0) {
        // Whatever was heard stands; a reading cut short by an error is still
        // most of a label, and a status line cannot be sent after the audio.
        res.end();
        log(why === "done" ? "info" : "warn", "chat reply read aloud", {
          language,
          chars: text.length,
          bytes,
          ...(why === "done" ? {} : { cut_short: why, ...(err ? { err: err.message } : {}) }),
        });
      } else if (why === "timeout") {
        log("warn", "chat reply reading timed out", { language });
        fail(res, 504, {
          error: "timeout",
          message: "The voice took too long to answer. Please try again.",
        });
      } else {
        log("error", "chat reply reading failed", { language, err: err?.message });
        fail(res, 502, {
          error: "tts_unavailable",
          message: "Couldn't read that aloud just now. Please try again.",
        });
      }
      resolve();
    };

    const deadline = setTimeout(() => finish("timeout"), deps.deadlineMs ?? SPEAK_DEADLINE_MS);
    deadline.unref?.();

    // The phone stopped listening — a second tap on 🔊, or the screen closed.
    // Bulbul would otherwise keep synthesising into nothing.
    res.on("close", () => {
      if (!res.writableEnded) finish("gone");
    });

    tts.on("audio", (buf) => {
      if (settled) return;
      if (bytes === 0) {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
          "X-Sample-Rate": String(cfg.audio.ttsSampleRate),
          "X-Language": language,
          "Access-Control-Expose-Headers": "X-Sample-Rate, X-Language",
        });
      }
      bytes += buf.length;
      res.write(buf);
    });
    tts.on("done", () => finish("done"));
    tts.on("error", (err) => finish("error", err));
    tts.on("unavailable", (err) => finish("error", err));
    // A socket that drops part way is not waited out: SarvamTts would reopen
    // it, but the reply is only spoken on the first open, so nothing more is
    // coming and the deadline would be thirty seconds of silence.
    tts.on("close", ({ code }) => finish("error", new Error(`voice socket closed (${code})`)));
    // Once, not on every open: SarvamTts reopens after a drop, and speaking the
    // whole reply again into a half-played one would read the label twice.
    tts.once("open", () => {
      for (const chunk of chunks) tts.speak(chunk);
      tts.flush();
    });
    tts.connect();
  });
}

/**
 * Under Sarvam's recommended 500 characters a message (its hard cap is 2500).
 * See sarvam-tts.ts.
 */
const READING_CHUNK_CHARS = 480;

/**
 * A whole reply, cut into messages for the voice's socket: a sentence each,
 * and a sentence too long for one message cut at a space.
 *
 * NOT the call's ClauseChunker, which is built for a reply arriving a few
 * tokens at a time. Handed a finished reply it takes everything up to the
 * LAST full stop as one piece — a 3,000-character label as one message, past
 * the cap. Fed a word at a time instead, it cuts wherever it sees a stop, and
 * "2.5 mg" becomes "2." and "5 mg". A sentence here ends at a stop FOLLOWED BY
 * A SPACE, so a strength, a date or "EXP.08/2027" is read whole.
 */
export function readingChunks(text: string, maxChars = READING_CHUNK_CHARS): string[] {
  const out: string[] = [];
  for (const sentence of text.split(/(?<=[।॥.!?])\s+/)) {
    let rest = sentence.trim();
    while (rest.length > maxChars) {
      const space = rest.lastIndexOf(" ", maxChars);
      const cut = space > 0 ? space : maxChars;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest !== "") out.push(rest);
  }
  return out;
}

function fail(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
