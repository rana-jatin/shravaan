/**
 * The typed chat's wire protocol: the same conversation over HTTP or a
 * WebSocket.
 *
 *   POST /api/chat/text   one request, one JSON answer (ChatTextResponse)
 *   WS   /chat            any number of requests, each answered as it is
 *                         written: `delta`s, then one `done` or `error`
 *
 * Both reach one service (backend/src/composition/chat.ts), so the two cannot
 * disagree about what a message means, who is asking, or what gets remembered.
 * The WebSocket exists for one thing HTTP cannot do here: show a reply while it
 * is still being written (docs/09 step 4.3, decided 2026-11-09).
 *
 * `POST /api/chat/speak` (read a photo's reply aloud) stays HTTP-only. It
 * streams PCM in a response body, which is already what it needs.
 *
 * IMPORTS NOTHING, like the device protocol beside it.
 */

// ── what a chat request carries, on either transport ─────────────────────────

/** One earlier turn, as text. A photo is never replayed. */
export type ChatHistoryTurn = { role: "user" | "assistant"; content: string };

export type ChatRequestFields = {
  /** Optional only when `image` is present. */
  message?: string;
  history?: ChatHistoryTurn[];
  /** A base64 `data:` URL: png, jpeg, webp or gif. */
  image?: string;
  /** The app's id for this conversation, made when the chat screen mounts. */
  thread?: string;
  /** Believed only under DEV_TRUSTED_UID, and only with CHAT_SHARED_MEMORY. */
  uid?: string;
  device_token?: string;
};

/**
 * Why a request got no reply.
 *
 * Over HTTP each is a status (400, 413, 503, 429, 502, 504 in this order).
 * Over the WebSocket they arrive as `error.code`, and `busy` is the one only a
 * socket can hit: a second request sent before the first was answered.
 */
export type ChatErrorCode =
  | "invalid_request"
  | "image_too_large"
  | "chat_disabled"
  | "rate_limited"
  | "upstream_error"
  | "timeout"
  | "busy";

// ── HTTP ─────────────────────────────────────────────────────────────────────

export type ChatTextRequest = ChatRequestFields;

/**
 * `speak` is set on a photo's reply only: the signature `/api/chat/speak`
 * needs. `shared` says the voice line will know this exchange.
 */
export type ChatTextResponse = { reply: string; speak?: string; shared?: true };

/**
 * A refusal over HTTP. `invalid_request` puts its sentence in `error`, as the
 * endpoint always has; every other code puts the code in `error` and the
 * sentence in `message`.
 */
export type ChatErrorBody = { error: string; message?: string };

// ── WebSocket ────────────────────────────────────────────────────────────────

/** Ties every answer to the request it answers. The client chooses it. */
export type ChatRequestId = string;

export type ChatSend = { type: "chat"; id: ChatRequestId } & ChatRequestFields;

export type ChatClientMessage = ChatSend;

/**
 * Text as the model writes it, for showing progress. PROVISIONAL: the reply
 * is cleaned once it is complete (markdown out), so a client replaces what it
 * showed with `done.reply`. A photo's reply streams too, but only once the
 * server has finished reading the photo, so its first delta comes after a
 * longer pause than a typed message's does.
 */
export type ChatDelta = { type: "delta"; id: ChatRequestId; text: string };

/** The reply, final. The same fields a 200 over HTTP carries. */
export type ChatDone = { type: "done"; id: ChatRequestId } & ChatTextResponse;

/** `id` is null only when the request had no usable id to answer to. */
export type ChatError = {
  type: "error";
  id: ChatRequestId | null;
  code: ChatErrorCode;
  message: string;
};

export type ChatServerMessage = ChatDelta | ChatDone | ChatError;

/** What a request id may look like: short, and safe to log. */
export const CHAT_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

const CHAT_ERROR_CODES: Record<ChatErrorCode, true> = {
  invalid_request: true,
  image_too_large: true,
  chat_disabled: true,
  rate_limited: true,
  upstream_error: true,
  timeout: true,
  busy: true,
};

export function isChatErrorCode(v: unknown): v is ChatErrorCode {
  return typeof v === "string" && Object.hasOwn(CHAT_ERROR_CODES, v);
}

/**
 * One frame from the chat socket, already `JSON.parse`d, for a client.
 * Strict, as `parseServerMessage` is for devices: one writer, so a missing
 * field is a disagreement about the protocol.
 */
export function parseChatServerMessage(raw: unknown): ChatServerMessage | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = r["id"];
  switch (r["type"]) {
    case "delta":
      return typeof id === "string" && typeof r["text"] === "string"
        ? { type: "delta", id, text: r["text"] }
        : null;
    case "done": {
      if (typeof id !== "string" || typeof r["reply"] !== "string") return null;
      const done: ChatDone = { type: "done", id, reply: r["reply"] };
      if (typeof r["speak"] === "string") done.speak = r["speak"];
      if (r["shared"] === true) done.shared = true;
      return done;
    }
    case "error":
      return (typeof id === "string" || id === null) &&
        isChatErrorCode(r["code"]) &&
        typeof r["message"] === "string"
        ? { type: "error", id, code: r["code"], message: r["message"] }
        : null;
    default:
      return null;
  }
}
