/**
 * The typed chat over HTTP: `POST /api/chat/text` on the voice server
 * (backend/src/composition/chat.ts), and the pieces both chat transports share.
 *
 * Deliberately not the device socket: typed text has no ASR/TTS turn to run,
 * so this is a plain request/response instead of a `hello` handshake. The two
 * do not share a connection or a transcript, but they do share a MEMORY on the
 * server when it runs with CHAT_SHARED_MEMORY: both send the same uid, and
 * what is said in one is known in the other. `thread` tells the server which
 * messages are one conversation, so it can close it into an episode like a
 * finished call.
 *
 * NO BUILD CONFIGURATION IN HERE. Where the server is and who this browser
 * says it is belong to the app (`ChatConfig`); mobile's src/backend.ts binds
 * them from its environment.
 */

import type { ChatRequestFields } from "@sp-i/protocol/chat.ts";
import type { OpenSocket } from "./socket.ts";

/** What an app tells the chat clients. */
export type ChatConfig = {
  /** `http://localhost:8080`. */
  httpBase: string;
  /** `ws://localhost:8080`. The chat socket is `${wsBase}/chat`. */
  wsBase: string;
  /** Who this browser says it is. Believed by the server only under DEV_TRUSTED_UID. */
  uid: () => string;
  /** Defaults to the global. A test hands in its own. */
  fetch?: typeof fetch;
  /** Defaults to a browser WebSocket. A test hands in its own. */
  openSocket?: OpenSocket;
};

export type ChatRole = "user" | "assistant";

/**
 * `image` is a local data URL kept ONLY so the bubble can show what was sent.
 * It is deliberately not part of what goes back up as history — see
 * `sanitizeHistory` in backend/src/composition/chat.ts for why an image
 * informs one turn and is not replayed on the next.
 *
 * `speak` is the server's signature on a photo's reply, which is what lets
 * that reply be read aloud (speech.ts). It stays on this device too.
 */
export type ChatTurn = { role: ChatRole; content: string; image?: string; speak?: string };

/**
 * What the server answered with. `speak` is set on a photo's reply only;
 * `shared` says the voice line will know this exchange, which is true only
 * when the server runs with CHAT_SHARED_MEMORY and remembers this person.
 */
export type ChatReply = { reply: string; speak: string | null; shared: boolean };

/**
 * Longer than the server's own deadline (REPLY_DEADLINE_MS, 45 s, in
 * backend/src/composition/chat.ts), so its worded answer normally arrives
 * first. This is for when nothing does — a phone that lost its connection
 * part way through, which would otherwise leave "…" on screen indefinitely.
 */
export const REQUEST_TIMEOUT_MS = 60_000;

/** What a person is told when either deadline runs out. */
export const TOO_SLOW = "That took too long to answer. Please try again.";

export class ChatApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "ChatApiError";
  }

  /**
   * Worth sending the SAME message again: unreachable, busy, slow, or an
   * upstream failure. Not a refused picture (400, 413) — that needs a
   * different one — and not chat switched off (503), which no retry fixes.
   */
  get retryable(): boolean {
    return [0, 429, 502, 504].includes(this.status);
  }
}

/**
 * What one message sends, on either transport: the POST below, or the chat
 * socket (chat-socket.ts). Built in one place so the two cannot drift.
 */
export function chatRequestFields(
  uid: string,
  message: string,
  history: ChatTurn[],
  thread: string,
  image?: string,
): ChatRequestFields {
  return {
    message,
    uid,
    thread,
    // Strings only. A past turn's picture stays on this device.
    history: history.map((t) => ({ role: t.role, content: t.content })),
    ...(image ? { image } : {}),
  };
}

export async function sendChatMessage(
  config: ChatConfig,
  message: string,
  history: ChatTurn[],
  thread: string,
  image?: string,
): Promise<ChatReply> {
  const base = config.httpBase;
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await (config.fetch ?? fetch)(`${base}/api/chat/text`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chatRequestFields(config.uid(), message, history, thread, image)),
    });
  } catch {
    if (signal.aborted) throw new ChatApiError(0, TOO_SLOW);
    // A CORS refusal and a backend that is down look the same from here.
    throw new ChatApiError(0, `Could not reach ${base} — is the backend running?`);
  }

  let text: string;
  try {
    text = await res.text();
  } catch {
    throw new ChatApiError(
      0,
      signal.aborted ? TOO_SLOW : "The answer was cut off. Please try again.",
    );
  }
  let body: {
    reply?: unknown;
    speak?: unknown;
    shared?: unknown;
    message?: unknown;
    error?: unknown;
  } = {};
  try {
    body = text === "" ? {} : (JSON.parse(text) as typeof body);
  } catch {
    // Falls through with an empty body; the status check below still fires.
  }

  if (!res.ok) {
    const detail = body.message ?? body.error;
    throw new ChatApiError(res.status, typeof detail === "string" ? detail : `HTTP ${res.status}`);
  }
  if (typeof body.reply !== "string") {
    throw new ChatApiError(res.status, "Chat response had no reply text");
  }
  return {
    reply: body.reply,
    speak: typeof body.speak === "string" ? body.speak : null,
    shared: body.shared === true,
  };
}
