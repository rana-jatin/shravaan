/**
 * The typed chat on a WebSocket: `/chat`.
 *
 * Every frame from the client is one chat request, `{ type: "chat", id, ... }`
 * with the same fields a POST to /api/chat/text carries, and each is answered
 * with `delta`s and then one `done` or `error`, tagged with its `id`
 * (protocol/src/chat.ts). Everything a request means, from validation and
 * identity to the prompt and what is remembered, is the chat service's
 * (composition/chat.ts). This file only moves frames, as ws-device.ts does for
 * devices.
 *
 * ONE REQUEST AT A TIME PER SOCKET. A second request sent before the first is
 * answered gets `busy`. The app sends one message and waits for its reply,
 * and the model's rate limit is per key, not per socket, so parallel requests
 * from one phone would only spend that budget faster.
 *
 * HANGING UP CANCELS. The model call in flight is abandoned and nothing is
 * remembered, because a reply nobody saw was not said.
 */

import type { WebSocket } from "ws";
import {
  CHAT_REQUEST_ID,
  type ChatErrorCode,
  type ChatServerMessage,
} from "@sp-i/protocol/chat.ts";
import type { Log } from "@sp-i/shared/domain/log.ts";
import type { ChatService } from "../composition/chat.ts";

export function attachWebSocketChat(ws: WebSocket, chat: ChatService, log: Log): void {
  let inFlight: { id: string; abort: AbortController } | null = null;

  const send = (msg: ChatServerMessage): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const refuse = (id: string | null, code: ChatErrorCode, message: string): void =>
    send({ type: "error", id, code, message });

  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      refuse(null, "invalid_request", "Chat frames are JSON text, not binary.");
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(data.toString());
    } catch {
      refuse(null, "invalid_request", "That frame was not JSON.");
      return;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      refuse(null, "invalid_request", 'Expected { "type": "chat", "id": ..., "message": ... }.');
      return;
    }
    const { type, id, ...body } = raw as Record<string, unknown>;
    if (type !== "chat") {
      refuse(null, "invalid_request", 'The only frame this socket takes is { "type": "chat" }.');
      return;
    }
    if (typeof id !== "string" || !CHAT_REQUEST_ID.test(id)) {
      refuse(null, "invalid_request", "id is required: 1 to 64 letters, digits, - or _");
      return;
    }
    if (inFlight) {
      refuse(id, "busy", "One message at a time: wait for the reply to the last one.");
      return;
    }

    const abort = new AbortController();
    inFlight = { id, abort };
    void (async () => {
      try {
        for await (const event of chat.reply(body, { stream: true, signal: abort.signal })) {
          if (event.type === "delta") send({ type: "delta", id, text: event.text });
          else if (event.type === "error") refuse(id, event.code, event.message);
          else {
            const { type: _done, ...answer } = event;
            send({ type: "done", id, ...answer });
          }
        }
      } catch (err) {
        // The service answers every failure it knows about as an event; this
        // is one it did not, and the person still deserves an answer.
        log("error", "chat socket request failed", {
          err: err instanceof Error ? err.message : String(err),
        });
        refuse(id, "upstream_error", "Something went wrong. Please try again.");
      } finally {
        if (inFlight?.id === id) inFlight = null;
      }
    })();
  });

  ws.on("close", () => {
    inFlight?.abort.abort();
    inFlight = null;
  });
  ws.on("error", (err) => log("error", "chat socket", { err: err.message }));
}
