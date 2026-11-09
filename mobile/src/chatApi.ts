/**
 * The mobile app's TEXT chat mode, talking to `backend`'s Groq-backed
 * endpoint (`backend/src/composition/chat.ts`).
 *
 * Deliberately not the device WebSocket useDeviceSocket.ts speaks: typed text
 * has no ASR/TTS turn to run, so this is a plain request/response instead of
 * a `hello` handshake. The two modes do not share a connection or a
 * transcript — but they do share a MEMORY on the server, when it runs with
 * CHAT_SHARED_MEMORY: both send `userId()`, and what is said in one is known
 * in the other. `thread` tells the server which messages are one
 * conversation, so it can close it into an episode like a finished call.
 */

import type { ChatRequestFields } from "@sp-i/protocol/chat.ts";
import { userId } from "./identity";

export type ChatRole = "user" | "assistant";

/**
 * `image` is a local data URL kept ONLY so the bubble can show what was sent.
 * It is deliberately not part of what goes back up as history — see
 * `sanitizeHistory` in backend/src/composition/chat.ts for why an image
 * informs one turn and is not replayed on the next.
 *
 * `speak` is the server's signature on a photo's reply, which is what lets
 * that reply be read aloud (speechApi.ts). It stays on this device too.
 */
export type ChatTurn = { role: ChatRole; content: string; image?: string; speak?: string };

/**
 * What the server answered with. `speak` is set on a photo's reply only;
 * `shared` says the voice line will know this exchange, which is true only
 * when the server runs with CHAT_SHARED_MEMORY and remembers this person.
 */
export type ChatReply = { reply: string; speak: string | null; shared: boolean };

export const BASE: string =
  (import.meta.env["VITE_BACKEND_HTTP_BASE"] as string | undefined) ?? "http://localhost:8080";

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
 * socket (chatSocket.ts). Built in one place so the two cannot drift.
 */
export function chatRequestFields(
  message: string,
  history: ChatTurn[],
  thread: string,
  image?: string,
): ChatRequestFields {
  return {
    message,
    uid: userId(),
    thread,
    // Strings only. A past turn's picture stays on this device.
    history: history.map((t) => ({ role: t.role, content: t.content })),
    ...(image ? { image } : {}),
  };
}

export async function sendChatMessage(
  message: string,
  history: ChatTurn[],
  thread: string,
  image?: string,
): Promise<ChatReply> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${BASE}/api/chat/text`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chatRequestFields(message, history, thread, image)),
    });
  } catch {
    if (signal.aborted) throw new ChatApiError(0, TOO_SLOW);
    // A CORS refusal and a backend that is down look the same from here.
    throw new ChatApiError(0, `Could not reach ${BASE} — is the backend running?`);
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
