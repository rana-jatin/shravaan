/**
 * The typed chat over the backend's chat WebSocket (`/chat`), so a reply shows
 * while it is still being written.
 *
 * OPT-IN: `VITE_CHAT_TRANSPORT=ws`. Without it the app POSTs to
 * /api/chat/text, exactly as it always has (chatApi.ts). Both reach one
 * service on the server (backend/src/composition/chat.ts), with the same
 * request body (`chatRequestFields`), so what comes back and what is
 * remembered do not depend on the transport. The frames are typed by
 * `@sp-i/protocol/chat.ts`.
 *
 * DELTAS ARE PROVISIONAL. They are the model's raw text as it arrives. The
 * reply this resolves with is `done.reply`, cleaned of markdown on the server,
 * and is what the conversation keeps. A photo's reply sends no deltas.
 *
 * ONE SOCKET, opened on first use and again after it drops. Nothing is resent
 * on a reconnect: a message whose socket died is an error the person can
 * retry, the same as a POST that never came back.
 */

import { parseChatServerMessage, type ChatErrorCode, type ChatSend } from "@sp-i/protocol/chat.ts";
import {
  ChatApiError,
  chatRequestFields,
  REQUEST_TIMEOUT_MS,
  TOO_SLOW,
  type ChatReply,
  type ChatTurn,
} from "./chatApi";

const WS_BASE: string =
  (import.meta.env["VITE_BACKEND_WS_BASE"] as string | undefined) ?? "ws://localhost:8080";

/** True when this build talks to the chat over its WebSocket. */
export const CHAT_OVER_SOCKET: boolean = import.meta.env["VITE_CHAT_TRANSPORT"] === "ws";

/**
 * Each code as the HTTP status a POST would have failed with, so
 * `ChatApiError.retryable` means the same thing on both transports. `busy`
 * (only a socket can be busy) is "try again in a moment", like a 429.
 */
const STATUS: Record<ChatErrorCode, number> = {
  invalid_request: 400,
  image_too_large: 413,
  chat_disabled: 503,
  rate_limited: 429,
  upstream_error: 502,
  timeout: 504,
  busy: 429,
};

type Waiting = {
  text: string;
  onDelta: ((soFar: string) => void) | undefined;
  resolve: (reply: ChatReply) => void;
  reject: (err: ChatApiError) => void;
  timer: ReturnType<typeof setTimeout>;
};

let socket: WebSocket | null = null;
let opening: Promise<WebSocket> | null = null;
const waiting = new Map<string, Waiting>();

function settle(id: string): Waiting | undefined {
  const w = waiting.get(id);
  if (!w) return undefined;
  clearTimeout(w.timer);
  waiting.delete(id);
  return w;
}

function onFrame(data: unknown): void {
  if (typeof data !== "string") return;
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return;
  }
  const msg = parseChatServerMessage(raw);
  // An error with no id answers a frame this file never sends malformed.
  if (!msg || msg.id === null) return;

  if (msg.type === "delta") {
    const w = waiting.get(msg.id);
    if (!w) return;
    w.text += msg.text;
    w.onDelta?.(w.text);
    return;
  }
  const w = settle(msg.id);
  if (!w) return;
  if (msg.type === "done") {
    w.resolve({ reply: msg.reply, speak: msg.speak ?? null, shared: msg.shared === true });
  } else {
    w.reject(new ChatApiError(STATUS[msg.code], msg.message));
  }
}

function connect(): Promise<WebSocket> {
  if (socket?.readyState === WebSocket.OPEN) return Promise.resolve(socket);
  if (opening) return opening;
  opening = new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/chat`);
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
      socket = ws;
      opening = null;
      resolve(ws);
    });
    ws.addEventListener("message", (e: MessageEvent<unknown>) => onFrame(e.data));
    ws.addEventListener("close", () => {
      if (socket === ws) socket = null;
      opening = null;
      if (!opened) {
        reject(new ChatApiError(0, `Could not reach ${WS_BASE} — is the backend running?`));
        return;
      }
      for (const id of [...waiting.keys()]) {
        settle(id)?.reject(new ChatApiError(0, "The connection dropped. Please try again."));
      }
    });
  });
  return opening;
}

/**
 * The socket's `sendChatMessage`: the same arguments and the same answer,
 * plus `onDelta`, called with the whole text so far each time more arrives.
 */
export async function sendChatOverSocket(
  message: string,
  history: ChatTurn[],
  thread: string,
  image?: string,
  onDelta?: (soFar: string) => void,
): Promise<ChatReply> {
  const ws = await connect();
  const id = crypto.randomUUID();
  const frame: ChatSend = {
    type: "chat",
    id,
    ...chatRequestFields(message, history, thread, image),
  };
  return new Promise<ChatReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      // Longer than the server's own deadline, as for the POST: its worded
      // answer normally arrives first, and this is for when nothing does.
      settle(id);
      reject(new ChatApiError(0, TOO_SLOW));
    }, REQUEST_TIMEOUT_MS);
    waiting.set(id, { text: "", onDelta, resolve, reject, timer });
    ws.send(JSON.stringify(frame));
  });
}
