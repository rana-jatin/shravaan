/**
 * Stand-ins for what a browser provides, so the clients run under node:test.
 */

import type { AudioIn, AudioOut } from "../src/audio.ts";
import type { MediaOut } from "../src/media.ts";
import type { SocketLike } from "../src/socket.ts";

/** A WebSocket the test drives: `open`, `receive`, `drop`. */
export class FakeSocket implements SocketLike {
  binaryType: BinaryType = "blob";
  readyState = 0;
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onclose: ((ev: CloseEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  readonly sent: Array<string | ArrayBuffer> = [];
  closedWith: number | null = null;

  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  /** The client closing it. A real socket reports the close later, if ever. */
  close(code = 1005): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  receive(data: string | ArrayBuffer): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  receiveJson(msg: unknown): void {
    this.receive(JSON.stringify(msg));
  }

  /** The server or the network ending it. */
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }

  fail(): void {
    this.onerror?.({} as Event);
  }

  /** Every text frame sent, parsed. */
  json(): unknown[] {
    return this.sent.filter((d) => typeof d === "string").map((d) => JSON.parse(d) as unknown);
  }
}

/** Records every socket opened, newest last. */
export function sockets(): {
  open: (url: string) => FakeSocket;
  all: FakeSocket[];
  last: () => FakeSocket;
} {
  const all: FakeSocket[] = [];
  return {
    all,
    open: (url) => {
      const s = new FakeSocket(url);
      all.push(s);
      return s;
    },
    last: () => {
      const s = all.at(-1);
      if (!s) throw new Error("no socket was opened");
      return s;
    },
  };
}

export class FakePlayer implements AudioOut {
  readonly written: ArrayBuffer[] = [];
  flushes = 0;
  closed = false;
  sampleRate = 24000;
  /** What `remainingMs` answers: set by a test to stand for queued audio. */
  remaining = 0;
  remainingMs(): number {
    return this.remaining;
  }
  write(pcm: ArrayBuffer): void {
    this.written.push(pcm);
  }
  flush(): void {
    this.flushes++;
  }
  close(): void {
    this.closed = true;
  }
}

export class FakeMic implements AudioIn {
  onFrame: ((frame: ArrayBuffer) => void) | null = null;
  stopped = false;
  #allow: () => void = () => {};
  #deny: (err: Error) => void = () => {};
  /** Resolves or rejects when the test says, as a permission prompt would. */
  readonly answered: Promise<void>;

  constructor(autoAllow = true) {
    this.answered = new Promise<void>((resolve, reject) => {
      this.#allow = resolve;
      this.#deny = reject;
    });
    if (autoAllow) this.#allow();
  }

  start(onFrame: (frame: ArrayBuffer) => void): Promise<void> {
    this.onFrame = onFrame;
    return this.answered;
  }
  allow(): void {
    this.#allow();
  }
  deny(message: string): void {
    this.#deny(new Error(message));
  }
  stop(): void {
    this.stopped = true;
  }
}

/** Lets pending promise callbacks run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
}

export class FakeMedia implements MediaOut {
  played: { urls: string[]; volume: number }[] = [];
  stops = 0;
  volumes: number[] = [];
  closed = false;
  #onEnded: (() => void) | null = null;
  play(urls: string[], volume: number, onEnded: () => void): boolean {
    if (urls.length === 0) return false;
    this.played.push({ urls, volume });
    this.#onEnded = onEnded;
    return true;
  }
  youtube: { id: string; volume: number }[] = [];
  playYoutube(id: string, volume: number, onEnded: () => void): boolean {
    this.youtube.push({ id, volume });
    this.#onEnded = onEnded;
    return true;
  }
  /** The station ran out, or every one failed. */
  end(): void {
    this.#onEnded?.();
  }
  stop(): void {
    this.stops++;
  }
  setVolume(volume: number): void {
    this.volumes.push(volume);
  }
  unlock(): void {}
  close(): void {
    this.closed = true;
  }
}
