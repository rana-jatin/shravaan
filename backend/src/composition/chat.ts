/**
 * The mobile app's TEXT chat mode:
 * `POST /api/chat/text { message, history?, image?, uid?, device_token?, thread? }`
 *   -> `{ reply, speak?, shared? }`.
 *
 * `speak` rides on a photo's reply only: a signature the app sends back to
 * `POST /api/chat/speak` to have that reply read aloud (chat-speech.ts).
 * `shared: true` says the exchange was written where the voice line reads, so
 * the app may tell somebody they can ask about it out loud.
 *
 * `image` is a base64 `data:` URL the phone attached, and it makes the answer
 * TWO calls: `cfg.groq.visionModel` reads the photo into a fixed record
 * (nobody is shown that), and `cfg.groq.model` — which cannot see — writes the
 * reply from the record, under the rules of the photo's category. Only one model
 * on Groq's current lineup can see, which is why they are two. What the record
 * is, how it is scrubbed of identity documents, and what is kept for a
 * follow-up are all in chat-photo.ts.
 *
 * DELIBERATELY NOT THE VOICE `Session`. That machine is turn-loop-shaped —
 * barge-in, the echo guard, an ASR socket and a TTS socket per turn — for a
 * device that streams audio. Typed text has none of that: forcing it through
 * `Session` would mean standing up a fake ASR/TTS pair for every keystroke to
 * satisfy a constructor that does not need them. This is the plain
 * request/response its own shape calls for, talking to Groq
 * (`ai/src/providers/groq-llm.ts`) directly.
 *
 * VOICE MODE FROM THE SAME MOBILE APP DOES NOT COME THROUGH HERE. Tapping
 * "voice" in the app opens the existing device WebSocket (see server.ts) and
 * runs the unmodified Sarvam ASR/LLM/TTS pipeline.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * BUT THE TWO MODES SHARE ONE MEMORY, under CHAT_SHARED_MEMORY. One companion
 * that forgets on the voice line what it was just shown in the chat is two
 * strangers with the same name. So when this endpoint knows who it is talking
 * to, it reads what the voice line reads and writes where the voice line
 * writes:
 *
 *   read   the person's chosen preferences, the distilled profile (facts,
 *          open threads, recent episodes) and the last hour of their voice
 *          exchanges — rendered by the same functions the voice prompt uses
 *          (ai/src/orchestrator/prompt.ts), so the two cannot drift.
 *   write  every exchange as a `turn_completed` on `mem:writes`, for the same
 *          worker and the same distiller, and into the recent-exchange bridge
 *          so the voice line knows it before the distiller has decided
 *          anything. A chat conversation closes after the same idle window a
 *          voice one does, and becomes an episode.
 *
 * A PHOTO IS REMEMBERED AS WHAT THE REPLY SAID ABOUT IT. The picture itself
 * goes nowhere but Groq, as before; what is kept is the caption, a
 * "(sent a photo)" marker and the reply. That is the only form of an image
 * the voice model — which cannot see — can use. Neither the extraction's notes
 * nor its printed words are ever written here: a reading on a monitor's display
 * is in the notes, and the vitals rule says the voice line is told it by
 * nobody. A photo of an ID or a card is not remembered at all, not even as a
 * reply.
 *
 * MEMORY OFF MEANS OFF HERE TOO. `memory_enabled: false` renders no profile and
 * no bridge, writes nothing and tracks no thread — the same switch the voice
 * line honours, in both directions.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHO IS ASKING IS DECIDED BY THE SAME `DeviceAuth` THE SOCKET USES, and that is
 * the whole of the security story. Under DEV_TRUSTED_UID the body's `uid` is
 * believed, as a hello's is. With DEVICE_TOKEN_SECRET a bare `uid` admits
 * nobody: the request must carry the device's token, the same one a hello
 * would, in the body or (on the POST) as `Authorization: Bearer`, which wins.
 * What it presents reaches DeviceAuth as `Credentials` (`chatCredentials`).
 * Anything that is not admitted gets the chat this endpoint always was —
 * answered, and memoryless — so nobody reads a memory they merely claimed. It
 * never falls back to a shared "anonymous" person, whose memory would be
 * everybody's.
 *
 * The endpoint itself is still unauthenticated for memoryless chat, unlike the
 * voice path, which refuses a device it cannot identify. Fine for the prototype
 * this is; not the bar for a real person's conversation.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChatErrorBody, ChatErrorCode, ChatTextResponse } from "@sp-i/protocol/chat.ts";
import type { Config } from "@sp-i/shared/config/env.ts";
import type { JsonContext, Profile } from "@sp-i/shared/domain/types.ts";
import { TTL } from "@sp-i/shared/domain/redis-keys.ts";
import {
  GroqLlm,
  GroqRequestError,
  type GroqMessage,
  type GroqStreamOptions,
} from "@sp-i/ai/providers/groq-llm.ts";
import { RateLimitError, type StreamChunk } from "@sp-i/ai/providers/llm-client.ts";
import { plainText } from "@sp-i/ai/domain/plain-text.ts";
import { languageOfScript } from "@sp-i/ai/domain/script-language.ts";
import {
  preferencesBlock,
  profileBlock,
  recentExchangesBlock,
} from "@sp-i/ai/orchestrator/prompt.ts";
import type { SessionStore } from "@sp-i/ai/store/session-store.ts";
import type { RecentExchanges } from "@sp-i/ai/store/recent-exchanges.ts";
import type { MemWriteEvent } from "@sp-i/shared/domain/types.ts";
import type { MemWriteStream } from "@sp-i/ai/memory/stream.ts";
import type { TtsFactory } from "@sp-i/ai/providers/factories.ts";
import {
  EXTRACTION_USER_TEXT,
  PHOTO_EXTRACTION_JSON_SCHEMA,
  PhotoNotes,
  VISION_EXTRACTOR_SYSTEM_PROMPT,
  followUpBlock,
  isPrivate,
  parseExtraction,
  photoReplyPrompt,
  type PhotoExtraction,
} from "./chat-photo.ts";
import {
  MAX_SPEAK_BODY_BYTES,
  SPEAK_PATH,
  SPEAK_TOKEN_TTL_MS,
  SpeechTokens,
  speakReply,
} from "./chat-speech.ts";
import { bearerToken, readJsonObject, respond, type HttpRoute } from "../transport/http.ts";
import type { Credentials, DeviceAuth } from "./device-auth.ts";
import type { Log } from "./types.ts";

const CHAT_PATH = "/api/chat/text";
const MAX_HISTORY_TURNS = 20;

/**
 * Big enough for one downscaled photo, and no bigger.
 *
 * The app shrinks what the camera gave it before sending (mobile/src/
 * imageInput.ts) — a 1536px JPEG is roughly 250-700 KB (2.25 times the pixels
 * of the 1024px it used to send), up to ~1 MB once base64 inflates it by a
 * third. 6 MB leaves room for a phone that ignores the
 * downscale while still bounding what one POST can make this process hold in
 * memory. It was 32 KB before images existed, which would have rejected every
 * one of them.
 */
export const MAX_BODY_BYTES = 6 * 1024 * 1024;

/**
 * What one attached image may weigh, after base64.
 *
 * Separate from the body cap because the failure is different: an oversized
 * body is a client that ignored the downscale, and an oversized image is one
 * this process holds in memory and uploads for nothing.
 *
 * NOT FOR TOKENS, whatever this comment used to say. A 32x32 probe cost 1306
 * prompt tokens, and the reading was that bigger pictures cost more. Measured
 * 2026-09-27 (`npm run verify:vision`): the same photo at 768, 1024 and 1536
 * px cost 1962-1967 prompt tokens every time, prompt included. Groq scales an
 * image to a fixed budget before the model sees it, so past a small size the
 * pixels are free and only the bytes cost anything.
 */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** `data:image/png;base64,…` — the formats Groq's vision models accept. */
const IMAGE_DATA_URL = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

/**
 * The app's name for one chat conversation — a UUID it makes when the chat
 * screen mounts. Only a HINT that two messages belong together: the sid this
 * server files them under is its own (see `ChatThreads`), so a client cannot
 * name its way into somebody else's conversation.
 */
const THREAD_ID = /^[A-Za-z0-9-]{8,64}$/;

/** A uid is an opaque id, not a document. */
const MAX_UID_CHARS = 128;

/**
 * ⚠ REQUIRED, NOT A PREFERENCE — see the header of groq-llm.ts.
 *
 * The free tier rations output tokens per minute (1000, measured) and checks
 * its own ESTIMATE of a request before running it. A vision request sent with
 * no cap was estimated at 1886 and refused with a 429. 800 leaves headroom
 * under that ceiling and is far more than a chat reply needs; a reply that
 * genuinely wants more is a reply nobody asked for.
 *
 * FOR A PHOTO, THE CEILING IS TOTAL TOKENS, AND IT IS LOW. The vision model
 * on this key reports `x-ratelimit-limit-tokens: 8000` a minute, and a photo
 * request is ~1,965 prompt tokens before this cap is added to the estimate —
 * so the third or fourth photo in a minute meets a 429, which is what
 * `npm run verify:vision` hit on nearly every call at four-second spacing
 * (2026-09-27). Replies to photos measured 100-370 tokens, so this cap is
 * mostly estimate: lowering it for image requests buys headroom, at the cost
 * of truncating a long reading.
 */
export const MAX_REPLY_TOKENS = 800;

/**
 * The photo extraction's ceiling. Total tokens is what the vision key rations
 * (8,000 a minute, ~1,965 of them the photo itself), and a record of a label is
 * a few hundred tokens: 450 is the room for a full label with its words, and it
 * is 350 under the old single reply's cap, which is headroom for the next photo.
 * Measured 2026-12-01 (`npm run verify:photo`, two cartons, one sample each):
 * neither record was cut off. Two samples; rerun with --repeat before trusting it.
 */
export const EXTRACT_MAX_TOKENS = 450;

/**
 * How the extraction is asked to be JSON, strictest first. Which of these the
 * vision model on a given key takes is not something to assume (a model that
 * rejects `json_schema` answers 400), so the handler walks down on a 400 that
 * names the parameter and remembers where it landed for the life of the
 * process. The last rung is the prompt alone, which `parseExtraction` is
 * written to survive.
 */
export type ExtractFormat = GroqStreamOptions["responseFormat"];
export const EXTRACT_FORMATS: ExtractFormat[] = [
  { type: "json_schema", json_schema: PHOTO_EXTRACTION_JSON_SCHEMA },
  { type: "json_object" },
  undefined,
];

/**
 * The vitals rule, which does not stop at the server (CLAUDE.md, "Nothing
 * tells anybody their reading looked wrong"). A photo of a blood-pressure
 * monitor is the likeliest thing anybody sends this endpoint, and — with
 * shared memory — whatever is said about it here is next in the voice model's
 * context as something it said itself.
 */
const READINGS_RULE =
  "If they share a health reading, or a photo of one, you may tell them the number and " +
  "unit, but never say whether it is high, low, normal, better or worse, or what it " +
  "might mean.";

/**
 * Medicines and symptoms: the one place a warm companion can do harm by being
 * helpful. Seen on the demo site 2026-12-15: somebody who typed (in Hindi)
 * that they felt dizzy and had missed their tablet was told not to forget to
 * take it. Taking a missed dose late, or doubling it, is a pharmacist's call,
 * and dizziness may be the reason to wait. So the model never says to take a
 * dose; it sends them to the person who knows their prescription, offers the
 * family, and sends anything urgent to emergency help. The typed chat has no
 * tool that reaches the family, so it suggests telling them rather than
 * promising to.
 */
export const MEDICINE_RULE =
  "If they mention a missed, late or extra dose of a medicine, or a symptom such as " +
  "dizziness, never tell them to take, skip or double a dose: say kindly that it is best " +
  "to check with their doctor or pharmacist first, and suggest letting a family member " +
  "know. If they describe chest pain, trouble breathing, fainting, a fall, or feeling very " +
  "unwell, tell them to call 108 or ask someone nearby for help right now. Keep it warm " +
  "and short.";

/**
 * The language of a typed turn: the language of what they just typed, in the
 * script they typed it in, whatever the earlier messages were in.
 *
 * Seen on the demo site 2026-12-15: a message typed in Hindi got an English
 * answer, after a greeting in English. The prompt said nothing about language,
 * and the history pulled the model back to English. This names no language,
 * for the reason in CLAUDE.md ("A stored language is a seed ... never a prompt
 * instruction"): it mirrors the person. Where their message is in an Indian
 * script, the script is named, because "the same script" alone lets a model
 * answer Devanagari in romanised Hindi. The script, not the language: that is
 * what the text shows (Devanagari is Hindi and Marathi). Photos keep their
 * own rule (`languageRule` in chat-photo.ts).
 */
const SCRIPT_NAME: Partial<Record<string, string>> = {
  "hi-IN": "Devanagari",
  "mr-IN": "Devanagari",
  "bn-IN": "Bengali",
  "pa-IN": "Gurmukhi",
  "gu-IN": "Gujarati",
  "or-IN": "Odia",
  "ta-IN": "Tamil",
  "te-IN": "Telugu",
  "kn-IN": "Kannada",
  "ml-IN": "Malayalam",
};

export function textLanguageRule(text: string): string {
  const script = SCRIPT_NAME[languageOfScript(text)];
  return (
    "\n\nReply in the language of their latest message, in the same script, even if " +
    "earlier messages were in another language: Hindi typed in English letters gets " +
    "Hindi in English letters, and English gets English." +
    (script === undefined
      ? ""
      : ` Their latest message is written in ${script} script, so write your whole reply ` +
        `in that language, in ${script} script.`)
  );
}

/**
 * Plain text, because the app shows a reply exactly as written — and, under
 * shared memory, the voice model reads it next.
 *
 * This used to say "a brief list is fine when it actually helps", and 13 of 27
 * vision replies came back in markdown (`npm run verify:vision`, 2026-09-27/28)
 * that the app rendered as literal asterisks. Lists are still allowed; the
 * symbols are not. `plainText` strips what gets through anyway.
 */
const PLAIN_TEXT_RULE =
  "Write plain text only: no markdown, no asterisks, no # headings. If a list " +
  "genuinely helps, put each item on its own line.";

/**
 * Short and screen-appropriate rather than spoken — the opposite trade from
 * `SYSTEM_PROMPT` in ai/src/orchestrator/session-deps.ts, which explicitly
 * bans lists and markdown because it is read aloud. This is read, not heard.
 *
 * For a chat with no memory behind it: nobody identified, CHAT_SHARED_MEMORY
 * off, or an identity that was not admitted. It says so, because a model with
 * no memory and no instruction invents one.
 */
export const SYSTEM_PROMPT =
  "You are Shravaan, a warm and attentive companion, chatting over text with " +
  "someone using the mobile app. Keep replies genuine and to the point — a " +
  "short paragraph is usually enough. This is a different conversation from " +
  "the voice line: it carries no memory of past calls and no personal facts " +
  "about the person unless they just typed them. " +
  PLAIN_TEXT_RULE +
  " " +
  READINGS_RULE +
  " " +
  MEDICINE_RULE;

/**
 * For a chat that shares the voice line's memory. "One companion" is the
 * instruction that matters: without it the model treats the voice exchanges
 * below as somebody else's conversation and hedges about them.
 */
const SHARED_SYSTEM_PROMPT =
  "You are Shravaan, a warm and attentive companion, chatting over text with " +
  "someone using the mobile app. They also talk to you out loud, on a voice " +
  "call; it is one companion and one memory, so what you know about them may " +
  "come from either. Keep replies genuine and to the point — a short paragraph " +
  "is usually enough. " +
  PLAIN_TEXT_RULE +
  " " +
  READINGS_RULE +
  " " +
  MEDICINE_RULE;

/** What `GroqLlm` offers and this handler uses. Tests pass a fake. */
export type ChatLlm = {
  stream(messages: GroqMessage[], opts?: GroqStreamOptions): AsyncGenerator<StreamChunk>;
};

export type ChatDeps = {
  /** The socket's admission, reused — see the module comment. */
  deviceAuth: DeviceAuth;
  store: SessionStore;
  memStream: MemWriteStream;
  recent: RecentExchanges;
  /** The safety service's context, when the vitals capability configured it. */
  fetchContext?: ((uid: string) => Promise<JsonContext | null>) | undefined;
  /** Defaults to Groq. Tests pass a fake and open no socket. */
  llm?: ChatLlm | undefined;
  now?: () => Date;
  /** Defaults to the voice session's idle window. Tests shorten it. */
  idleMs?: number;
  /** Defaults to `REPLY_DEADLINE_MS`. Tests shorten it. */
  deadlineMs?: number;
  /** The voice that reads a photo's reply aloud. Defaults to Bulbul. */
  makeTts?: TtsFactory | undefined;
  /** Defaults to chat-speech.ts's own deadline. Tests shorten it. */
  speakDeadlineMs?: number;
};

/**
 * How long a reply may take, start to last word, before the person is told
 * so rather than left looking at "…".
 *
 * There was no limit at all: `GroqLlm` is handed a signal only if somebody
 * passes one, and nobody did. `npm run verify:vision` (2026-09-27/28) saw the
 * first word of a reply in 0.7-2.6 s usually, 7-14 s after a rate-limit wait,
 * and 33.7 s once — and one request never connected. 45 s is past the slowest
 * reply that did arrive, and short of the point where somebody holding up
 * their tablets gives up on the app.
 */
const REPLY_DEADLINE_MS = 45_000;

/**
 * What one chat request produces, on any transport.
 *
 * `delta` is the model's text as it arrives, emitted only when the caller
 * asked to stream. A photo's deltas start once its reading is done, so they
 * arrive after a pause rather than not at all. `done`
 * is the final, cleaned reply, carrying exactly what a 200 over HTTP carries.
 * `error` is every refusal and failure, as a code a transport maps to its own
 * vocabulary: a status over HTTP, an `error` frame over the socket.
 */
export type ChatEvent =
  | { type: "delta"; text: string }
  | ({ type: "done" } & ChatTextResponse)
  | { type: "error"; code: Exclude<ChatErrorCode, "busy">; message: string };

export type ReplyOptions = {
  /** Emit `delta`s. HTTP answers once, so it does not ask. */
  stream?: boolean;
  /**
   * Who the caller says it is. Defaults to what the body carries
   * (`chatCredentials`); the POST adds an `Authorization` header on top.
   */
  credentials?: Credentials;
  /**
   * The caller went away: the model call is abandoned, nothing more is
   * emitted, and nothing is remembered. A reply nobody saw is not something
   * the voice line should believe was said.
   */
  signal?: AbortSignal;
};

/**
 * The typed chat without a transport: one body in, events out. The HTTP route
 * below and the chat WebSocket (transport/ws-chat.ts) are both adapters over
 * this, so neither can drift from the other about validation, identity, the
 * prompt or memory (docs/09 step 4.1).
 */
export type ChatService = {
  /** False when GROQ_ENABLED is not true: every request is `chat_disabled`. */
  readonly enabled: boolean;
  reply(body: Record<string, unknown>, opts?: ReplyOptions): AsyncGenerator<ChatEvent>;
};

export type ChatHandler = {
  service: ChatService;
  /**
   * `POST /api/chat/text` and `POST /api/chat/speak`, for the server's router
   * to mount (transport/http.ts). Chat used to be the router as well: it set
   * CORS, answered OPTIONS and returned the 404s for every path on the port.
   */
  routes: HttpRoute[];
  /**
   * Close every open chat conversation, so each becomes an episode. Called at
   * shutdown, before the stream is closed.
   */
  close(): void;
};

/** What the endpoint knows about the person on the other end, if anything. */
type Memory = {
  uid: string;
  context: JsonContext | null;
  profile: Profile | null;
  /** `memory_enabled` is not false. Unknown reads as on, as it does for voice. */
  remembering: boolean;
};

/**
 * Built once at boot. `cfg.groq.enabled` decides whether it can actually
 * answer — unconfigured means every request gets a 503 naming the reason,
 * never a silently unregistered route, so a deployment that forgot
 * GROQ_API_KEY finds out from the first tap rather than a support ticket.
 */
export function buildChatHandler(cfg: Config, log: Log, deps: ChatDeps): ChatHandler {
  const llm: ChatLlm | null = cfg.groq.enabled ? (deps.llm ?? new GroqLlm(cfg)) : null;
  const sharing = cfg.groq.enabled && cfg.groq.sharedMemory;
  const now = deps.now ?? (() => new Date());
  const threads = new ChatThreads(
    deps.memStream,
    log,
    now,
    deps.idleMs ?? TTL.SESSION_SECONDS * 1000,
  );
  // What each conversation's latest photo showed, for its follow-ups. Same idle
  // window as the conversation itself. See chat-photo.ts.
  const photoNotes = new PhotoNotes(deps.idleMs ?? TTL.SESSION_SECONDS * 1000);
  // Where the extraction's format ladder has got to. See EXTRACT_FORMATS.
  let extractRung = 0;
  // What lets a photo's reply be read aloud later, and only a reply this
  // process wrote. See chat-speech.ts.
  const speech = new SpeechTokens(SPEAK_TOKEN_TTL_MS);

  /**
   * The uid, if this request may use somebody's memory. Every "no" is a
   * memoryless answer rather than an error: chat worked before it could
   * remember, and a person whose phone was never paired should still get one.
   */
  async function identify(credentials: Credentials): Promise<string | null> {
    if (!sharing) return null;

    // Under DEV_TRUSTED_UID an absent uid would come back as "anonymous" — one
    // person whose memory every unidentified phone would read and write.
    const present =
      deps.deviceAuth.mode === "trusted"
        ? credentials.claimedUid !== undefined
        : credentials.deviceToken !== undefined;
    if (!present) return null;

    const who = await deps.deviceAuth.admit(credentials);
    if (!who.ok) {
      log("warn", "chat identity not admitted; answering without memory", {
        reason: who.reason,
        detail: who.detail,
      });
      return null;
    }
    return who.uid;
  }

  /**
   * What the voice line would open with, read the way `Session.#restore` reads
   * it: cached context first and the safety service on a miss, then the
   * profile the memory worker keeps warm. A store that fails costs this reply
   * its memory, never the reply.
   */
  async function recall(uid: string): Promise<Memory> {
    let context: JsonContext | null = null;
    let profile: Profile | null = null;
    try {
      context = await deps.store.loadContext(uid);
      if (!context && deps.fetchContext) {
        context = await deps.fetchContext(uid);
        if (context) await deps.store.saveContext(context);
      }
      profile = await deps.store.loadProfile(uid);
    } catch (err) {
      log("warn", "chat memory unavailable; answering without it", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      uid,
      context,
      profile,
      remembering: context?.preferences?.memory_enabled !== false,
    };
  }

  /**
   * What both routes do first: refuse when chat is off, then read the body.
   * Null means the response has been sent. CORS, OPTIONS and the 404s are the
   * router's now (transport/http.ts); this used to set them itself, wide open,
   * the same trust posture the device WebSocket assumes under DEV_TRUSTED_UID.
   */
  async function admitRequest(
    req: IncomingMessage,
    res: ServerResponse,
    maxBytes: number,
  ): Promise<Record<string, unknown> | null> {
    // Before the body is read, as it always was: a disabled chat answers 503
    // even to a body it could not have parsed.
    if (!llm) {
      respond(res, HTTP_STATUS.chat_disabled, errorBody("chat_disabled", CHAT_DISABLED));
      return null;
    }
    try {
      return await readJsonObject(req, maxBytes);
    } catch (err) {
      const message = err instanceof Error ? err.message : "invalid request body";
      respond(res, HTTP_STATUS.invalid_request, errorBody("invalid_request", message));
      return null;
    }
  }

  async function handleSpeak(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await admitRequest(req, res, MAX_SPEAK_BODY_BYTES);
    if (!body) return;
    await speakReply(
      cfg,
      log,
      { tokens: speech, makeTts: deps.makeTts, now, deadlineMs: deps.speakDeadlineMs },
      body,
      res,
    );
  }

  /** `POST /api/chat/text`: the service, answered once. */
  async function handleText(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await admitRequest(req, res, MAX_BODY_BYTES);
    if (!body) return;
    // A device token in the standard header counts over one in the body, so
    // an integration can authenticate the way it would anywhere else.
    const bearer = bearerToken(req);
    const credentials = {
      ...chatCredentials(body),
      ...(bearer === null ? {} : { deviceToken: bearer }),
    };
    for await (const event of reply(body, { credentials })) {
      if (event.type === "done") {
        const { type: _done, ...answer } = event;
        respond(res, 200, answer);
      } else if (event.type === "error") {
        respond(res, HTTP_STATUS[event.code], errorBody(event.code, event.message));
      }
    }
  }

  /** A failed model call, as the person is told of it. Logged here, once. */
  function failure(
    err: unknown,
    deadline: AbortSignal,
    what: string,
    extra: Record<string, unknown> = {},
  ): { code: "timeout" | "rate_limited" | "upstream_error"; message: string } {
    // Read off the signal rather than the error: an abort surfaces as a
    // DOMException from fetch, or as an error from the body stream, depending
    // on where the request was when time ran out.
    const timedOut = deadline.aborted;
    const rateLimited = err instanceof RateLimitError;
    log(timedOut ? "warn" : "error", `groq ${what} failed`, {
      err: err instanceof Error ? err.message : String(err),
      ...(timedOut ? { timed_out: true } : {}),
      ...extra,
    });
    return {
      code: timedOut ? "timeout" : rateLimited ? "rate_limited" : "upstream_error",
      message: timedOut
        ? "That took too long to answer. Please try again."
        : rateLimited
          ? "The chat model is busy — try again in a moment."
          : "Could not reach the chat model. Try again in a moment.",
    };
  }

  /**
   * Hop one of a photo: the vision model reads it into the record.
   *
   * The request is the same bytes for every photo (the extractor prompt, a
   * constant sentence, the image) and NEVER carries the caption: a caption can
   * only steer the reading, and the person's question belongs to the reply.
   * Temperature 0, because there is one right transcription.
   *
   * Two things are retried and nothing else. A 400 that names `response_format`
   * steps down the format ladder (EXTRACT_FORMATS), once and for good. A reply
   * that is not the record at all is asked for once more. A record that never
   * comes is an `upstream_error`, deliberately NOT "send a closer photo": a
   * formatting failure is the server's to own, not the person's.
   */
  async function extract(
    model: ChatLlm,
    image: string,
    gone: AbortSignal | undefined,
  ): Promise<
    | { type: "ok"; extraction: PhotoExtraction }
    | { type: "gone" }
    | { type: "error"; code: "timeout" | "rate_limited" | "upstream_error"; message: string }
  > {
    const deadline = AbortSignal.timeout(deps.deadlineMs ?? REPLY_DEADLINE_MS);
    const signal = gone ? AbortSignal.any([deadline, gone]) : deadline;
    const messages: GroqMessage[] = [
      { role: "system", content: VISION_EXTRACTOR_SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: EXTRACTION_USER_TEXT },
          { type: "image_url", image_url: { url: image } },
        ],
      },
    ];

    let unparseable = 0;
    // Bounded: two parse attempts, plus at most two steps down the ladder.
    for (let tries = 0; tries < 5; tries++) {
      const format = EXTRACT_FORMATS[extractRung];
      let text = "";
      try {
        for await (const chunk of model.stream(messages, {
          model: cfg.groq.visionModel,
          maxTokens: EXTRACT_MAX_TOKENS,
          temperature: 0,
          signal,
          ...(format === undefined ? {} : { responseFormat: format }),
        })) {
          if (chunk.type === "text") text += chunk.text;
        }
      } catch (err) {
        if (gone?.aborted && !deadline.aborted) return { type: "gone" };
        if (
          err instanceof GroqRequestError &&
          err.status === 400 &&
          /response_format|json_schema|json_object|structured/i.test(err.message) &&
          extractRung < EXTRACT_FORMATS.length - 1
        ) {
          extractRung++;
          log("warn", "photo extraction format not accepted; stepping down", { rung: extractRung });
          continue;
        }
        return { type: "error", ...failure(err, deadline, "photo read") };
      }
      if (gone?.aborted) return { type: "gone" };

      const extraction = parseExtraction(text);
      if (extraction !== null) return { type: "ok", extraction };
      unparseable++;
      log("warn", "photo extraction was not the record", {
        chars: text.length,
        attempt: unparseable,
      });
      if (unparseable >= 2) break;
    }
    return {
      type: "error",
      code: "upstream_error",
      message: "I could not read that photo. Please try again in a moment.",
    };
  }

  async function* reply(
    body: Record<string, unknown>,
    opts: ReplyOptions = {},
  ): AsyncGenerator<ChatEvent> {
    if (!llm) {
      yield { type: "error", code: "chat_disabled", message: CHAT_DISABLED };
      return;
    }
    const image = body["image"] === undefined || body["image"] === null ? null : body["image"];
    if (image !== null && typeof image !== "string") {
      yield invalid("image must be a data: URL string");
      return;
    }
    if (image !== null) {
      if (!IMAGE_DATA_URL.test(image)) {
        yield invalid("image must be a base64 data: URL — png, jpeg, webp or gif");
        return;
      }
      if (Buffer.byteLength(image, "utf8") > MAX_IMAGE_BYTES) {
        yield {
          type: "error",
          code: "image_too_large",
          message: "That picture is too large. Try a smaller one.",
        };
        return;
      }
    }

    // An image on its own is a complete request — "what is this?" is implied,
    // and making someone type a caption to use the camera button would be a
    // worse app. The text is what becomes optional, not the picture.
    const text = typeof body["message"] === "string" ? body["message"].trim() : "";
    if (text === "" && image === null) {
      yield invalid("message is required");
      return;
    }

    const uid = await identify(opts.credentials ?? chatCredentials(body));
    const memory = uid === null ? null : await recall(uid);
    const hint = threadHint(body["thread"]);
    const ownSids = memory === null ? [] : threads.sidsOf(memory.uid, hint);

    // The notes of this conversation's last photo — only with a thread to
    // key them by, and never for somebody who switched memory off: the
    // server holding what was on their photo is keeping something, however
    // briefly. See PhotoNotes.
    const keepsNotes = hint !== null && memory?.remembering !== false;
    const notesKey = keepsNotes ? `${memory?.uid ?? ""}|${hint}` : null;
    const earlier = image === null && notesKey !== null ? photoNotes.get(notesKey, now()) : null;

    let system = systemPrompt(memory, ownSids, now(), cfg, deps.recent);
    let userTurn = text;
    let read: PhotoExtraction | null = null;

    if (image !== null) {
      // One line per image, and none for ordinary text. A photo from inside
      // somebody's home leaving the country is the largest thing this
      // endpoint does; the boot log states the posture, and this says when it
      // was acted on. The bytes themselves are never logged.
      log("info", "chat image sent to groq", {
        bytes: Buffer.byteLength(image, "utf8"),
        model: cfg.groq.visionModel,
        captioned: text !== "",
        shared_memory: memory !== null,
      });

      const got = await extract(llm, image, opts.signal);
      if (got.type === "gone") return;
      if (got.type === "error") {
        yield { type: "error", code: got.code, message: got.message };
        return;
      }
      read = got.extraction;
      // A private photo clears the last one's notes rather than leaving them
      // to be asked about; see PhotoNotes#put.
      const kept = notesKey !== null && photoNotes.put(notesKey, read, now());
      // What the record is, never what it says: the words on somebody's
      // medicine or letter are not a log line.
      log("info", "chat photo read", {
        category: read.category,
        flags: read.safety_flags,
        needs_closer_photo: read.needs_closer_photo,
        printed_chars: read.printed_text.length,
        notes_kept: kept,
      });

      const prompt = photoReplyPrompt(read, text);
      system += prompt.addendum;
      userTurn = prompt.user;
    } else {
      if (earlier !== null) system += followUpBlock(earlier);
      // Last, so it is the nearest instruction to the turn it is about.
      system += textLanguageRule(text);
    }

    const messages: GroqMessage[] = [
      { role: "system", content: system },
      ...sanitizeHistory(body["history"]),
      { role: "user", content: userTurn },
    ];

    let raw = "";
    // Covers the connect, the wait for a first word and the stream, as one
    // budget: the person is waiting for all three. A photo's reading had its
    // own, above.
    const deadline = AbortSignal.timeout(deps.deadlineMs ?? REPLY_DEADLINE_MS);
    const gone = opts.signal;
    try {
      // The text model writes every reply, a photo's included: it reads the
      // record, it does not need to see.
      for await (const chunk of llm.stream(messages, {
        maxTokens: MAX_REPLY_TOKENS,
        signal: gone ? AbortSignal.any([deadline, gone]) : deadline,
      })) {
        if (chunk.type !== "text") continue;
        raw += chunk.text;
        if (opts.stream && chunk.text !== "") {
          yield { type: "delta", text: chunk.text };
        }
      }
    } catch (err) {
      // The caller hung up. Not a failure of the model, and nobody to tell.
      if (gone?.aborted && !deadline.aborted) return;
      yield { type: "error", ...failure(err, deadline, "chat", { image: image !== null }) };
      return;
    }
    // Finished, but the caller went away first: it was never seen.
    if (gone?.aborted) return;

    const reply = plainText(raw);
    // Only for a reply that exists: an exchange that failed is not something
    // the voice line should know was said. And not for a photo of somebody's
    // papers, whose reply says what kind of document it was. Written just
    // before the reply is handed over rather than just after, so a consumer
    // that stops reading at `done` cannot skip it. Nothing here awaits, so the
    // reply is no later.
    const shared =
      memory?.remembering === true && reply !== "" && (read === null || !isPrivate(read));
    if (memory && shared) {
      const sid = threads.record(memory.uid, hint, {
        user: text,
        agent: reply,
        image: image !== null,
      });
      deps.recent.append(memory.uid, {
        sid,
        channel: "chat",
        at: now().toISOString(),
        user: text,
        agent: reply,
        ...(image === null ? {} : { image: true as const }),
      });
    }

    yield {
      type: "done",
      reply,
      // A photo's reply is the one somebody may not be able to read: small
      // print they photographed for exactly that reason. See chat-speech.ts.
      ...(image !== null && reply !== "" ? { speak: speech.issue(reply, now()) } : {}),
      ...(shared ? { shared: true as const } : {}),
    };
  }

  return {
    service: { enabled: llm !== null, reply },
    routes: [
      { method: "POST", path: CHAT_PATH, handler: handleText },
      { method: "POST", path: SPEAK_PATH, handler: handleSpeak },
    ],

    close() {
      threads.closeAll();
    },
  };
}

/**
 * The system message, and the only place the two prompts are chosen between.
 * Durability order, as in `buildMessages`: what they chose, what was learned,
 * what was said this last hour.
 */
function systemPrompt(
  memory: Memory | null,
  ownSids: readonly string[],
  now: Date,
  cfg: Config,
  recent: RecentExchanges,
): string {
  if (memory === null) return SYSTEM_PROMPT;

  const timezone = memory.context?.identity.timezone ?? cfg.defaultTimezone;
  return (
    SHARED_SYSTEM_PROMPT +
    preferencesBlock(memory.context?.preferences) +
    (memory.remembering ? profileBlock(memory.profile) : "") +
    (memory.remembering
      ? recentExchangesBlock(recent.list(memory.uid, { excludeSids: ownSids, now }), timezone)
      : "")
  );
}

const CHAT_DISABLED = "Text chat is not configured on this server (GROQ_ENABLED is not true).";

/** Each code as the HTTP status the endpoint has always answered with. */
const HTTP_STATUS: Record<Exclude<ChatErrorCode, "busy">, number> = {
  invalid_request: 400,
  image_too_large: 413,
  chat_disabled: 503,
  rate_limited: 429,
  upstream_error: 502,
  timeout: 504,
};

/**
 * The body of a refusal over HTTP, in the shape the endpoint has always used:
 * a 400 says its sentence in `error`; everything else names a code there and
 * says the sentence in `message`.
 */
function errorBody(code: Exclude<ChatErrorCode, "busy">, message: string): ChatErrorBody {
  return code === "invalid_request" ? { error: message } : { error: code, message };
}

function invalid(message: string): ChatEvent {
  return { type: "error", code: "invalid_request", message };
}

/**
 * What a chat body presents, in DeviceAuth's terms: the same two fields a
 * hello carries, checked. Both transports read a body through this, so a
 * uid that is too long or blank is no uid on either.
 */
export function chatCredentials(body: Record<string, unknown>): Credentials {
  const rawUid = body["uid"];
  const uid =
    typeof rawUid === "string" && rawUid.trim() !== "" && rawUid.length <= MAX_UID_CHARS
      ? rawUid.trim()
      : null;
  const token =
    typeof body["device_token"] === "string" && body["device_token"] !== ""
      ? body["device_token"]
      : null;
  return {
    ...(token === null ? {} : { deviceToken: token }),
    ...(uid === null ? {} : { claimedUid: uid }),
  };
}

function threadHint(raw: unknown): string | null {
  return typeof raw === "string" && THREAD_ID.test(raw) ? raw : null;
}

/**
 * One person's chat conversation, as the app names it. Kept after its close —
 * `sid` null — so the same screen typing again after the idle window is known
 * to be the same conversation, whose earlier turns are still in its history.
 */
type Conversation = {
  uid: string;
  hint: string | null;
  /** The sid now open, or null between an idle close and the next message. */
  sid: string | null;
  /** Every sid this conversation has been filed under, newest last. */
  sids: string[];
  turns: number;
  timer: ReturnType<typeof setTimeout> | null;
};

/**
 * Past sids one conversation remembers. Only the ones still inside the
 * recent-exchange window matter — an hour, against a thirty-minute idle close
 * — so a few is already more than can be live.
 */
const SIDS_PER_CONVERSATION = 4;

/**
 * The chat's conversations, as the memory worker needs to see them: a sid per
 * conversation, a `turn_completed` per exchange, and a `session_closed` at the
 * end so it becomes an episode.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE END IS AN IDLE WINDOW, because HTTP has no hang-up. The same thirty
 * minutes a voice session's keys live for (`TTL.SESSION_SECONDS`), as a
 * per-conversation debounce — reset by every message, unreferenced so it never
 * holds the process open. Not a fourth background loop: it does nothing until
 * somebody types, and nothing after they stop but the one close. A screen left
 * open that is typed into again afterwards carries on under a new sid, and a
 * new episode, the way a voice call placed again would.
 *
 * ONE CONVERSATION PER PERSON. The app makes a new thread id when the chat
 * screen mounts, so a different hint from the same person is the old
 * conversation over — it is closed there and then rather than left to time out
 * alongside the new one.
 *
 * THE SID IS MINTED HERE, `chat:<uuid>`. The worker groups events by sid and
 * takes the uid from the first, so a client-chosen sid would let one person's
 * phone file its words under somebody else's conversation. The client's hint
 * only decides whether this message continues the last one.
 *
 * In-process, so a restart loses the close of any conversation open at the
 * time; its turns are already distilled, and only its episode is thin.
 * ─────────────────────────────────────────────────────────────────────────────
 */
class ChatThreads {
  readonly #byUid = new Map<string, Conversation>();
  readonly #stream: MemWriteStream;
  readonly #log: Log;
  readonly #now: () => Date;
  readonly #idleMs: number;

  constructor(stream: MemWriteStream, log: Log, now: () => Date, idleMs: number) {
    this.#stream = stream;
    this.#log = log;
    this.#now = now;
    this.#idleMs = idleMs;
  }

  /**
   * Every sid this message's conversation has been filed under — the ones
   * whose turns the app is already sending back as history.
   */
  sidsOf(uid: string, hint: string | null): readonly string[] {
    const c = this.#byUid.get(uid);
    return c && c.hint === hint ? c.sids : [];
  }

  /** File one exchange. Returns the sid it went under. */
  record(
    uid: string,
    hint: string | null,
    exchange: { user: string; agent: string; image: boolean },
  ): string {
    let c = this.#byUid.get(uid);
    if (c && c.hint !== hint) {
      this.#close(c);
      c = undefined;
    }
    if (!c) {
      c = { uid, hint, sid: null, sids: [], turns: 0, timer: null };
      this.#byUid.set(uid, c);
    }
    if (c.sid === null) {
      c.sid = `chat:${randomUUID()}`;
      c.sids = [...c.sids, c.sid].slice(-SIDS_PER_CONVERSATION);
      c.turns = 0;
    }
    this.#arm(c);

    c.turns++;
    this.#emit(c, c.sid, {
      kind: "turn_completed",
      tid: c.turns,
      // The marker is what tells the distiller a picture was involved at all;
      // the reply is what says what was in it.
      user_text: exchange.image ? `(sent a photo) ${exchange.user}`.trim() : exchange.user,
      agent_text: exchange.agent,
      // No `language`: nothing here detects one, and a guess would become the
      // seed the voice line opens in. See MemoryWorker#refreshProfile.
    });
    return c.sid;
  }

  closeAll(): void {
    for (const c of this.#byUid.values()) this.#close(c);
  }

  #arm(c: Conversation): void {
    if (c.timer) clearTimeout(c.timer);
    c.timer = setTimeout(() => this.#close(c), this.#idleMs);
    c.timer.unref?.();
  }

  #close(c: Conversation): void {
    if (c.timer) clearTimeout(c.timer);
    c.timer = null;
    if (c.sid === null) return;
    this.#emit(c, c.sid, { kind: "session_closed", tid: c.turns, turn_count: c.turns });
    c.sid = null;
  }

  #emit(
    c: Conversation,
    sid: string,
    event: Omit<MemWriteEvent, "event_id" | "sid" | "uid" | "at">,
  ): void {
    const full: MemWriteEvent = {
      event_id: randomUUID(),
      sid,
      uid: c.uid,
      at: this.#now().toISOString(),
      ...event,
    };
    // Fire and forget, as the voice line's writes are: a failure here costs
    // tomorrow's memory, never today's reply, which has already been sent.
    void this.#stream.append(full).catch((err: unknown) => {
      this.#log("warn", "chat memory write failed", {
        kind: event.kind,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

/**
 * Only `user`/`assistant` turns with string content survive — the handler
 * supplies its own `system` message, and anything else is a malformed client.
 *
 * TEXT ONLY, SO AN IMAGE IS NOT REPLAYED. A photo informs the turn it was
 * attached to and is gone by the next one: the app sends history as strings,
 * and nothing here would accept parts if it did. That keeps a conversation
 * from re-uploading the same picture on every subsequent message (and from
 * silently pinning it to the vision model forever). A follow-up about the
 * picture is answered from the printed words the vision model kept instead —
 * see PhotoNotes in chat-photo.ts. What is still lost is anything not printed:
 * "and what about the left one?" has nothing to look at.
 */
function sanitizeHistory(raw: unknown): GroqMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: GroqMessage[] = [];
  for (const entry of raw.slice(-MAX_HISTORY_TURNS)) {
    if (entry === null || typeof entry !== "object") continue;
    const { role, content } = entry as Record<string, unknown>;
    if ((role === "user" || role === "assistant") && typeof content === "string") {
      out.push({ role, content });
    }
  }
  return out;
}
