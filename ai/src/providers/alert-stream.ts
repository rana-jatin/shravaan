/**
 * The safety service's alert stream, held open so the watcher polls on time.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT IT BUYS. The watcher polls every `VITALS_POLL_SECONDS` (thirty by
 * default), so an alert raised over there waited up to that long before the
 * device in the room asked whether the person was all right. For a reading
 * outside its band that was fine. For a fall it was half a minute nobody
 * could explain to the person on the floor. The stream rings when an alert is
 * raised and the watcher polls straight away, so the wait is about a second.
 *
 * THE ARROW STILL POINTS ONE WAY, which is the rule the header of
 * ../vitals/alert-watcher.ts gives for polling. This process opens the
 * connection, outbound, with the same key as the poll; the service writes
 * down it. Nothing calls in, so there is still no inbound authentication, no
 * webhook to retry, and no delivery that can fail where nobody sees it.
 *
 * A DOORBELL, NOT A FEED (`AlertDoorbell` in ./elderguard.ts). A ring carries
 * an id this file does not even read. The poll is still how an alert arrives,
 * so a lost ring, a dropped connection or a stream that never opens costs one
 * poll interval: exactly what it cost before this file existed. That is why
 * the stream's failures are a warning and the poll's are an error.
 *
 * Reconnects are this file's job. The service ends each stream after five
 * minutes on purpose (its shutdown waits for open responses), which is a
 * reconnect at once. A failure waits 1 s, then 2, 4, up to a minute, with the
 * failure logged once per outage, like the watcher's. Three missed heartbeats
 * (the service sends one every 15 s) and the connection is taken for dead.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Log } from "@sp-i/shared/domain/log.ts";
import type { StreamFetch } from "@sp-i/shared/providers/http.ts";
import type { AlertDoorbell } from "./elderguard.ts";

export type AlertStreamOptions = {
  /** `http://safety:8000/api/v1`, as for `ElderguardClient`. */
  apiBase: string;
  /** Matches COMPANION_API_KEY on the service. */
  apiKey: string;
  fetch: StreamFetch;
  log?: Log;
  /** Nothing at all for this long, heartbeat included, and the connection is dead. */
  idleMs?: number;
  /** After a failure: the first wait, doubled each time, up to the second. */
  retryMs?: { first: number; max: number };
  /** After the service ended a stream cleanly, which it does every five minutes. */
  reconnectMs?: number;
};

/** Three of the service's fifteen-second heartbeats. */
const IDLE_MS = 45_000;
const RETRY_MS = { first: 1_000, max: 60_000 };
const RECONNECT_MS = 100;
/** No event of ours is near this. A body that never ends a block is not an event stream. */
const MAX_EVENT_CHARS = 64 * 1024;

const PATH = "/companion/alerts/stream";

/** Why one connection ended. `ready` says whether it ever got as far as working. */
type Ended = { ready: boolean; error: string | null };

export class ElderguardAlertStream implements AlertDoorbell {
  readonly #url: string;
  readonly #key: string;
  readonly #fetch: StreamFetch;
  readonly #log: Log;
  readonly #idleMs: number;
  readonly #retryMs: { first: number; max: number };
  readonly #reconnectMs: number;

  readonly #rings = new Set<() => void>();
  /** Set while connecting or connected; aborting it stops everything. */
  #running: AbortController | null = null;
  #everOpen = false;
  /** An outage has been logged and nothing has come back since. */
  #down = false;

  constructor(opts: AlertStreamOptions) {
    this.#url = `${opts.apiBase.replace(/\/+$/, "")}${PATH}`;
    this.#key = opts.apiKey;
    this.#fetch = opts.fetch;
    this.#log = opts.log ?? (() => {});
    this.#idleMs = opts.idleMs ?? IDLE_MS;
    this.#retryMs = opts.retryMs ?? RETRY_MS;
    this.#reconnectMs = opts.reconnectMs ?? RECONNECT_MS;
  }

  /**
   * The first listener opens the connection and the last one to leave closes
   * it, so a stream nobody is listening to never holds a socket open.
   */
  listen(ring: () => void): () => void {
    this.#rings.add(ring);
    if (!this.#running) {
      const running = new AbortController();
      this.#running = running;
      void this.#run(running.signal);
    }
    return () => {
      this.#rings.delete(ring);
      if (this.#rings.size === 0 && this.#running) {
        this.#running.abort();
        this.#running = null;
      }
    };
  }

  async #run(stop: AbortSignal): Promise<void> {
    let failures = 0;
    while (!stop.aborted) {
      const ended = await this.#connect(stop);
      if (stop.aborted) return;
      if (ended.error === null) {
        failures = 0;
        await pause(this.#reconnectMs, stop);
        continue;
      }
      // A connection that worked and then broke starts the backoff again: the
      // service was there a moment ago and is likely back in a second.
      failures = ended.ready ? 1 : failures + 1;
      if (!this.#down) {
        this.#down = true;
        this.#log("warn", "cannot hold the safety service's alert stream", {
          err: ended.error,
          effect: "an alert raised there is picked up on the next poll instead of at once",
        });
      }
      const wait = Math.min(this.#retryMs.max, this.#retryMs.first * 2 ** (failures - 1));
      await pause(wait, stop);
    }
  }

  /** One connection, from the request to whatever ended it. Never throws. */
  async #connect(stop: AbortSignal): Promise<Ended> {
    const connection = new AbortController();
    const hangUp = () => connection.abort();
    stop.addEventListener("abort", hangUp, { once: true });

    let idle: ReturnType<typeof setTimeout> | undefined;
    let idled = false;
    // Armed before the request and again before every read, so one timer
    // covers a service that never answers and a stream that went quiet.
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        idled = true;
        connection.abort();
      }, this.#idleMs);
      idle.unref?.();
    };

    let ready = false;
    try {
      arm();
      const res = await this.#fetch(this.#url, {
        signal: connection.signal,
        headers: { "x-companion-key": this.#key, accept: "text/event-stream" },
      });
      if (!res.ok || !res.body) {
        await res.body
          ?.getReader()
          .cancel()
          .catch(() => {});
        // A 404 is a safety service from before the stream existed. Said, so
        // that it is not mistaken for a wrong URL: the poll works regardless.
        const why = res.status === 404 ? " (a safety service without the stream?)" : "";
        return { ready, error: res.ok ? "no body" : `HTTP ${res.status}${why}` };
      }

      const reader = res.body.getReader();
      const events = new SseEvents();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          arm();
          const { done, value } = await reader.read();
          if (done) break;
          for (const name of events.push(decoder.decode(value, { stream: true }))) {
            if (name === "ready") {
              ready = true;
              this.#opened();
              // Anything raised while this process was not connected rang
              // nobody, so the first thing to do on a new stream is look.
              this.#ring();
            } else if (name === "alert") {
              this.#ring();
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return { ready, error: ready ? null : "the stream ended before it said ready" };
    } catch (err) {
      if (stop.aborted) return { ready, error: null };
      return { ready, error: idled ? `nothing for ${this.#idleMs} ms` : describe(err) };
    } finally {
      clearTimeout(idle);
      stop.removeEventListener("abort", hangUp);
    }
  }

  #opened(): void {
    if (this.#down) {
      this.#down = false;
      this.#log("info", "the safety service's alert stream is back");
    } else if (!this.#everOpen) {
      this.#log("info", "holding the safety service's alert stream", {
        effect: "an alert raised there is picked up in about a second",
      });
    }
    this.#everOpen = true;
  }

  #ring(): void {
    for (const ring of [...this.#rings]) {
      try {
        ring();
      } catch {
        // A listener's failure is its own. The stream keeps ringing the rest.
      }
    }
  }
}

/**
 * Server-sent events, as far as this stream uses them: the name of each event.
 *
 * Comment lines (the heartbeat) name nothing, and `data` is not read, because
 * a ring carries nothing the watcher uses. Line ends are `\n` or `\r\n`; a
 * bare `\r`, which the format also allows, is not supported, and the service
 * never writes one.
 */
export class SseEvents {
  #buffer = "";

  /** The events this chunk completed, in order. */
  push(chunk: string): string[] {
    this.#buffer += chunk.replaceAll("\r", "");
    const names: string[] = [];
    let end: number;
    while ((end = this.#buffer.indexOf("\n\n")) !== -1) {
      const block = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 2);
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) names.push(line.slice("event:".length).trim());
      }
    }
    if (this.#buffer.length > MAX_EVENT_CHARS) {
      throw new Error(`an event longer than ${MAX_EVENT_CHARS} characters`);
    }
    return names;
  }
}

/**
 * Node's fetch says only "fetch failed" and keeps the reason (a refused
 * connection, a name that did not resolve) in `cause`, which is the half an
 * operator needs.
 */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? err.cause.message : null;
  return cause ? `${err.message} (${cause})` : err.message;
}

/** Waits `ms`, or less if `stop` fires first. Never keeps the process alive. */
function pause(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (stop.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    stop.addEventListener("abort", done, { once: true });
  });
}
