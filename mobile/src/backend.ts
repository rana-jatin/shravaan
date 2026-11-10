/**
 * This app's binding of the shared web client (`@sp-i/web-client`): where the
 * voice server is, from the build's environment, and who this phone says it
 * is, from identity.ts. Everything that speaks a protocol is in the shared
 * package; this file only says which server and which person.
 *
 * The typed chat goes over its WebSocket when `VITE_CHAT_TRANSPORT=ws`, and
 * otherwise POSTs, as it always has. Both reach one service on the server
 * with one request body, so the answer does not depend on the transport.
 */

import { ChatSocket } from "@sp-i/web-client/chat-socket.ts";
import {
  sendChatMessage as post,
  type ChatConfig,
  type ChatReply,
  type ChatTurn,
} from "@sp-i/web-client/chat.ts";
import { readAloud as read, type SpeechOut } from "@sp-i/web-client/speech.ts";
import { userId } from "./identity";

export { ChatApiError, type ChatReply, type ChatTurn } from "@sp-i/web-client/chat.ts";

export const BASE: string =
  (import.meta.env["VITE_BACKEND_HTTP_BASE"] as string | undefined) ?? "http://localhost:8080";

export const WS_BASE: string =
  (import.meta.env["VITE_BACKEND_WS_BASE"] as string | undefined) ?? "ws://localhost:8080";

/** True when this build talks to the chat over its WebSocket. */
export const CHAT_OVER_SOCKET: boolean = import.meta.env["VITE_CHAT_TRANSPORT"] === "ws";

const config: ChatConfig = { httpBase: BASE, wsBase: WS_BASE, uid: userId };

/** Opened on first use, and again after it drops. */
const chatSocket = new ChatSocket(config);

export function sendChatMessage(
  message: string,
  history: ChatTurn[],
  thread: string,
  image?: string,
): Promise<ChatReply> {
  return post(config, message, history, thread, image);
}

export function sendChatOverSocket(
  message: string,
  history: ChatTurn[],
  thread: string,
  image?: string,
  onDelta?: (soFar: string) => void,
): Promise<ChatReply> {
  return chatSocket.send(message, history, thread, image, onDelta);
}

export function readAloud(
  text: string,
  token: string,
  player: SpeechOut,
  signal: AbortSignal,
  onAudio?: () => void,
): Promise<void> {
  return read(config, text, token, player, signal, onAudio);
}
