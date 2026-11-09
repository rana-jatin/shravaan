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
 * `image` is a base64 `data:` URL the phone attached, and it changes which
 * model answers — `cfg.groq.visionModel` rather than `cfg.groq.model`, because
 * only one model on Groq's current lineup can see. The path is otherwise the
 * same one a typed message takes, plus what chat-photo.ts adds: the photo
 * rules, and the printed words kept for a follow-up.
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
 * A PHOTO IS REMEMBERED AS WHAT THE VISION MODEL SAID ABOUT IT. The picture
 * itself goes nowhere but Groq, as before; what is kept is the caption, a
 * "(sent a photo)" marker and the reply. That is the only form of an image
 * the voice model — which cannot see — can use.
 *
 * MEMORY OFF MEANS OFF HERE TOO. `memory_enabled: false` renders no profile and
 * no bridge, writes nothing and tracks no thread — the same switch the voice
 * line honours, in both directions.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHO IS ASKING IS DECIDED BY THE SAME `DeviceAuth` THE SOCKET USES, and that is
 * the whole of the security story. Under DEV_TRUSTED_UID the body's `uid` is
 * believed, as a hello's is. With DEVICE_TOKEN_SECRET a bare `uid` admits
 * nobody: the body must carry the device's token, the same one a hello would.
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
import type { Config } from "@sp-i/shared/config/env.ts";
import type { JsonContext, Profile } from "@sp-i/shared/domain/types.ts";
import { TTL } from "@sp-i/shared/domain/redis-keys.ts";
import { GroqLlm, type GroqMessage, type GroqStreamOptions } from "@sp-i/ai/providers/groq-llm.ts";
import { RateLimitError, type StreamChunk } from "@sp-i/ai/providers/llm-client.ts";
import { plainText } from "@sp-i/ai/domain/plain-text.ts";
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
  IMAGE_ONLY_PROMPT,
  IMAGE_RULES,
  PhotoNotes,
  photoNotesBlock,
  splitPrinted,
} from "./chat-photo.ts";
import {
  MAX_SPEAK_BODY_BYTES,
  SPEAK_PATH,
  SPEAK_TOKEN_TTL_MS,
  SpeechTokens,
  speakReply,
} from "./chat-speech.ts";
import type { DeviceAuth } from "./device-auth.ts";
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
const MAX_BODY_BYTES = 6 * 1024 * 1024;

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
  READINGS_RULE;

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
  READINGS_RULE;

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

export type ChatHandler = {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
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
  // The printed words of each conversation's latest photo, for its follow-ups.
  // Same idle window as the conversation itself. See chat-photo.ts.
  const photoNotes = new PhotoNotes(deps.idleMs ?? TTL.SESSION_SECONDS * 1000);
  // What lets a photo's reply be read aloud later, and only a reply this
  // process wrote. See chat-speech.ts.
  const speech = new SpeechTokens(SPEAK_TOKEN_TTL_MS);

  /**
   * The uid, if this request may use somebody's memory. Every "no" is a
   * memoryless answer rather than an error: chat worked before it could
   * remember, and a person whose phone was never paired should still get one.
   */
  async function identify(body: Record<string, unknown>): Promise<string | null> {
    if (!sharing) return null;
    const rawUid = body["uid"];
    const uid =
      typeof rawUid === "string" && rawUid.trim() !== "" && rawUid.length <= MAX_UID_CHARS
        ? rawUid.trim()
        : null;
    const token =
      typeof body["device_token"] === "string" && body["device_token"] !== ""
        ? body["device_token"]
        : null;

    // Under DEV_TRUSTED_UID an absent uid would come back as "anonymous" — one
    // person whose memory every unidentified phone would read and write.
    if (deps.deviceAuth.mode === "trusted" ? uid === null : token === null) return null;

    const who = await deps.deviceAuth.admit({
      ...(uid === null ? {} : { uid }),
      ...(token === null ? {} : { device_token: token }),
    });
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

  return {
    async handle(req, res) {
      // Wide open, same trust posture the device WebSocket assumes under
      // DEV_TRUSTED_UID — see the module comment above.
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const speaking = req.url === SPEAK_PATH && req.method === "POST";
      if (!speaking && (req.url !== CHAT_PATH || req.method !== "POST")) {
        respond(res, 404, { error: "not_found" });
        return;
      }

      if (!llm) {
        respond(res, 503, {
          error: "chat_disabled",
          message: "Text chat is not configured on this server (GROQ_ENABLED is not true).",
        });
        return;
      }

      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(
          await readBody(req, speaking ? MAX_SPEAK_BODY_BYTES : MAX_BODY_BYTES),
        );
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("request body must be a JSON object");
        }
        body = parsed as Record<string, unknown>;
      } catch (err) {
        respond(res, 400, { error: err instanceof Error ? err.message : "invalid request body" });
        return;
      }

      if (speaking) {
        await speakReply(
          cfg,
          log,
          { tokens: speech, makeTts: deps.makeTts, now, deadlineMs: deps.speakDeadlineMs },
          body,
          res,
        );
        return;
      }

      const image = body["image"] === undefined || body["image"] === null ? null : body["image"];
      if (image !== null && typeof image !== "string") {
        respond(res, 400, { error: "image must be a data: URL string" });
        return;
      }
      if (image !== null) {
        if (!IMAGE_DATA_URL.test(image)) {
          respond(res, 400, {
            error: "image must be a base64 data: URL — png, jpeg, webp or gif",
          });
          return;
        }
        if (Buffer.byteLength(image, "utf8") > MAX_IMAGE_BYTES) {
          respond(res, 413, {
            error: "image_too_large",
            message: "That picture is too large. Try a smaller one.",
          });
          return;
        }
      }

      // An image on its own is a complete request — "what is this?" is implied,
      // and making someone type a caption to use the camera button would be a
      // worse app. The text is what becomes optional, not the picture.
      const text = typeof body["message"] === "string" ? body["message"].trim() : "";
      if (text === "" && image === null) {
        respond(res, 400, { error: "message is required" });
        return;
      }

      const uid = await identify(body);
      const memory = uid === null ? null : await recall(uid);
      const hint = threadHint(body["thread"]);
      const ownSids = memory === null ? [] : threads.sidsOf(memory.uid, hint);

      // The notes of this conversation's last photo — only with a thread to
      // key them by, and never for somebody who switched memory off: the
      // server holding words off their photo is keeping something, however
      // briefly. See PhotoNotes.
      const keepsNotes = hint !== null && memory?.remembering !== false;
      const notesKey = keepsNotes ? `${memory?.uid ?? ""}|${hint}` : null;
      const notes = image === null && notesKey !== null ? photoNotes.get(notesKey, now()) : null;

      const messages: GroqMessage[] = [
        {
          role: "system",
          content:
            systemPrompt(memory, ownSids, now(), cfg, deps.recent) +
            (image === null ? (notes === null ? "" : photoNotesBlock(notes)) : IMAGE_RULES),
        },
        ...sanitizeHistory(body["history"]),
        image === null
          ? { role: "user", content: text }
          : {
              role: "user",
              content: [
                {
                  type: "text",
                  text: text === "" ? IMAGE_ONLY_PROMPT : text,
                },
                { type: "image_url", image_url: { url: image } },
              ],
            },
      ];

      // One line per image, and none for ordinary text. A photo from inside
      // somebody's home leaving the country is the largest thing this endpoint
      // does; the boot log states the posture, and this says when it was acted
      // on. The bytes themselves are never logged.
      if (image !== null) {
        log("info", "chat image sent to groq", {
          bytes: Buffer.byteLength(image, "utf8"),
          model: cfg.groq.visionModel,
          captioned: text !== "",
          shared_memory: memory !== null,
        });
      }

      let raw = "";
      // Covers the connect, the wait for a first word and the stream, as one
      // budget: the person is waiting for all three.
      const deadline = AbortSignal.timeout(deps.deadlineMs ?? REPLY_DEADLINE_MS);
      try {
        // The text model cannot see, so an image reroutes the whole request to
        // the vision one. See cfg.groq.visionModel for why there are two.
        for await (const chunk of llm.stream(messages, {
          maxTokens: MAX_REPLY_TOKENS,
          signal: deadline,
          ...(image === null ? {} : { model: cfg.groq.visionModel }),
        })) {
          if (chunk.type === "text") raw += chunk.text;
        }
      } catch (err) {
        // Read off the signal rather than the error: an abort surfaces as a
        // DOMException from fetch, or as an error from the body stream,
        // depending on where the request was when time ran out.
        const timedOut = deadline.aborted;
        const rateLimited = err instanceof RateLimitError;
        log(timedOut ? "warn" : "error", "groq chat failed", {
          err: err instanceof Error ? err.message : String(err),
          ...(timedOut ? { timed_out: true } : {}),
          image: image !== null,
        });
        const status = timedOut ? 504 : rateLimited ? 429 : 502;
        respond(res, status, {
          error: timedOut ? "timeout" : rateLimited ? "rate_limited" : "upstream_error",
          message: timedOut
            ? "That took too long to answer. Please try again."
            : rateLimited
              ? "The chat model is busy — try again in a moment."
              : "Could not reach the chat model. Try again in a moment.",
        });
        return;
      }

      // A photo reply carries the printed words after a marker, for later;
      // the person sees what comes before it. What is shown and what is
      // remembered are the same text, cleaned once.
      const parted = image === null ? { reply: raw, printed: null } : splitPrinted(raw);
      const reply = plainText(parted.reply);
      if (parted.printed !== null && notesKey !== null) {
        photoNotes.put(notesKey, plainText(parted.printed), now());
      }
      // After the reply is on its way, and only for a reply that exists: an
      // exchange that failed is not something the voice line should know was
      // said.
      const shared = memory?.remembering === true && reply !== "";
      respond(res, 200, {
        reply,
        // A photo's reply is the one somebody may not be able to read: small
        // print they photographed for exactly that reason. See chat-speech.ts.
        ...(image !== null && reply !== "" ? { speak: speech.issue(reply, now()) } : {}),
        ...(shared ? { shared: true } : {}),
      });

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
    },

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

function respond(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
