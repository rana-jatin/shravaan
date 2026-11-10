/**
 * The part of a browser WebSocket this package uses, so a test can hand in a
 * fake and no client here ever needs a real one to be exercised. The same
 * rule as the server: every I/O boundary is injectable.
 *
 * Handler properties rather than addEventListener, because a fake of four
 * properties is smaller than a fake of an event target. A real `WebSocket`
 * satisfies this as it is.
 */

export type SocketLike = {
  binaryType: BinaryType;
  readonly readyState: number;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
};

export type OpenSocket = (url: string) => SocketLike;

/** `WebSocket.OPEN`, without needing the global to read it. */
export const SOCKET_OPEN = 1;

export const browserSocket: OpenSocket = (url) => new WebSocket(url);
