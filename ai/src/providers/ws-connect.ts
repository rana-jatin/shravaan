/**
 * How a provider opens an outbound WebSocket, and the slice of one it uses.
 *
 * The socket half of what `HttpFetch` (shared/src/providers/http.ts) is for
 * HTTP. Sarvam's ASR and TTS and Deepgram's ASR each called `new WebSocket`
 * themselves, so nothing could stand between them and the network. Their
 * framing (binary audio not base64, `event` not `type`, the 4000 close) could
 * only be checked against a live key, and an integration that wanted a proxy
 * or another transport had to edit three providers. Each one now takes a
 * `WsConnect`, defaulting to the real `ws` client.
 *
 * NARROW ON PURPOSE. These four events, `readyState`, `send`, `ping` and
 * `close` are everything the four providers touch. A fake implements exactly this, and
 * `ws`'s own `WebSocket` satisfies it structurally, so the default needs no
 * adapter.
 *
 * Only `ai` opens sockets, which is why this lives here and not beside
 * `HttpFetch` in `shared`: three packages reach for HTTP, one for this.
 */

import WebSocket from "ws";

/** What a `message` event carries: `ws`'s `RawData`. */
export type WsData = Buffer | ArrayBuffer | Buffer[];

export interface WsSocket {
  readonly readyState: number;
  on(event: "open", listener: () => void): unknown;
  /**
   * `isBinary` is what `ws` passes as its second argument. Deepgram's TTS sends
   * audio and JSON on one socket, and a PCM frame can begin with `{`, so it is
   * the only reliable way to tell them apart. Optional because a fake need not
   * pass it, and the three older providers never read it.
   */
  on(event: "message", listener: (data: WsData, isBinary?: boolean) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  /** A text frame: JSON control messages. */
  send(data: string): void;
  /** A binary frame: audio. */
  send(data: Buffer, opts: { binary: true }): void;
  /**
   * A WebSocket-level ping. Deepgram's TTS closes a socket after 60 s with no
   * inbound message and names a ping as the keepalive; its protocol has no
   * JSON one, unlike Bulbul's. Optional: a fake need not implement it.
   */
  ping?(): void;
  close(): void;
}

/** The `readyState` of a socket that can send. The same value in `ws` and in browsers. */
export const WS_OPEN = 1;

export type WsConnect = (url: string | URL, opts: { headers: Record<string, string> }) => WsSocket;

export const nodeWsConnect: WsConnect = (url, opts) => new WebSocket(url, opts);
