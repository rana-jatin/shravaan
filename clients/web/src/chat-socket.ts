/**
 * The typed chat over the voice server's chat WebSocket (`/chat`), so a reply
 * shows while it is still being written.
 *
 * Both transports reach one service on the server
 * (backend/src/composition/chat.ts), with the same request body
 * (`chatRequestFields`), so what comes back and what is remembered do not
 * depend on the transport. The frames are typed by `@sp-i/protocol/chat.ts`.
 *
 * DELTAS ARE PROVISIONAL. They are the model's raw text as it arrives. The
 * reply this resolves with is `done.reply`, cleaned of markdown on the server,
 * and is what the conversation keeps. A photo's deltas begin only after the server
 * has read it, so they come after a pause, and never include the reading.
 *
 * ONE SOCKET PER INSTANCE, opened on first use and again after it drops.
 * Nothing is resent on a reconnect: a message whose socket died is an error
 * the person can retry, the same as a POST that never came back.
 */

import { parseChatServerMessage, type ChatErrorCode, type ChatSend } from "@sp-i/protocol/chat.ts";
import {
  ChatApiError,
  chatRequestFields,
  REQUEST_TIMEOUT_MS,
  TOO_SLOW,
  type ChatConfig,
  type ChatReply,
  type ChatTurn,
} from "./chat.ts";
import { browserSocket, SOCKET_OPEN, type SocketLike } from "./socket.ts";

/**
 * Each code as the HTTP status a POST would have failed with, so
 * `ChatApiError.retryable` means the same thing on both transports. `busy`
 * (only a socket can be busy) is "try again in a moment", like a 429.
 */
export const CHAT_ERROR_STATUS: Record<ChatErrorCode, number> = {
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

export class ChatSocket {
  readonly #config: ChatConfig;
  #socket: SocketLike | null = null;
  #opening: Promise<SocketLike> | null = null;
  readonly #waiting = new Map<string, Waiting>();

  constructor(config: ChatConfig) {
    this.#config = config;
  }

  /**
   * `sendChatMessage`, over the socket: the same arguments and the same
   * answer, plus `onDelta`, called with the whole text so far each time more
   * arrives.
   */
  async send(
    message: string,
    history: ChatTurn[],
    thread: string,
    image?: string,
    onDelta?: (soFar: string) => void,
  ): Promise<ChatReply> {
    const ws = await this.#connect();
    const id = crypto.randomUUID();
    const frame: ChatSend = {
      type: "chat",
      id,
      ...chatRequestFields(this.#config.uid(), message, history, thread, image),
    };
    return new Promise<ChatReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        // Longer than the server's own deadline, as for the POST: its worded
        // answer normally arrives first, and this is for when nothing does.
        this.#settle(id);
        reject(new ChatApiError(0, TOO_SLOW));
      }, REQUEST_TIMEOUT_MS);
      this.#waiting.set(id, { text: "", onDelta, resolve, reject, timer });
      ws.send(JSON.stringify(frame));
    });
  }

  close(): void {
    this.#socket?.close(1000);
  }

  #settle(id: string): Waiting | undefined {
    const w = this.#waiting.get(id);
    if (!w) return undefined;
    clearTimeout(w.timer);
    this.#waiting.delete(id);
    return w;
  }

  #onFrame(data: unknown): void {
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
      const w = this.#waiting.get(msg.id);
      if (!w) return;
      w.text += msg.text;
      w.onDelta?.(w.text);
      return;
    }
    const w = this.#settle(msg.id);
    if (!w) return;
    if (msg.type === "done") {
      w.resolve({ reply: msg.reply, speak: msg.speak ?? null, shared: msg.shared === true });
    } else {
      w.reject(new ChatApiError(CHAT_ERROR_STATUS[msg.code], msg.message));
    }
  }

  #connect(): Promise<SocketLike> {
    if (this.#socket?.readyState === SOCKET_OPEN) return Promise.resolve(this.#socket);
    if (this.#opening) return this.#opening;
    const base = this.#config.wsBase;
    this.#opening = new Promise<SocketLike>((resolve, reject) => {
      const ws = (this.#config.openSocket ?? browserSocket)(`${base}/chat`);
      let opened = false;
      ws.onopen = () => {
        opened = true;
        this.#socket = ws;
        this.#opening = null;
        resolve(ws);
      };
      ws.onmessage = (e) => this.#onFrame(e.data);
      ws.onclose = () => {
        if (this.#socket === ws) this.#socket = null;
        this.#opening = null;
        if (!opened) {
          reject(new ChatApiError(0, `Could not reach ${base} — is the backend running?`));
          return;
        }
        for (const id of [...this.#waiting.keys()]) {
          this.#settle(id)?.reject(
            new ChatApiError(0, "The connection dropped. Please try again."),
          );
        }
      };
    });
    return this.#opening;
  }
}
