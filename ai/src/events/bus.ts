/**
 * Where ops events go: one in-process fan-out, from the session and the
 * escalation sweep to whoever is watching.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A PRODUCER HOLDS A SINK, A FUNCTION, AND NOTHING ELSE. The session cannot
 * see who is subscribed, how many, or whether anybody is. That keeps the turn
 * loop's dependency the size of `log`, which is the thing it sits beside.
 *
 * EMITTING NEVER THROWS AND NEVER WAITS. A listener that throws is logged and
 * skipped: an operator's screen failing is not a reason for a reminder to go
 * unsaid. A listener that is slow is its transport's problem, which is why
 * the WebSocket adapter drops a client that stops reading rather than this
 * buffering for it.
 *
 * IN-PROCESS, like the session registry it reports on. With a second replica
 * each would have its own stream (docs/09 F15, 8.2).
 *
 * The events themselves, and the rule that none carries what anybody said, are
 * in protocol/src/events.ts.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { OpsEvent } from "@sp-i/protocol/events.ts";
import type { Log } from "@sp-i/shared/domain/log.ts";

/** What a producer is handed. Returns nothing, throws nothing. */
export type OpsEventSink = (event: OpsEvent) => void;

/** An event and when it happened, as a subscriber receives it. */
export type StampedOpsEvent = { at: string; event: OpsEvent };

export type OpsEventListener = (stamped: StampedOpsEvent) => void;

export type OpsEventBus = {
  /** Hand this to producers. Bound, so it can be passed around on its own. */
  readonly emit: OpsEventSink;
  /** Returns the unsubscribe. */
  subscribe(listener: OpsEventListener): () => void;
  readonly subscribers: number;
};

/** For a producer nobody wired: tests, scripts, the laptop device client. */
export const noOpsEvents: OpsEventSink = () => {};

export function createOpsEventBus(opts: { now?: () => number; log?: Log } = {}): OpsEventBus {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const listeners = new Set<OpsEventListener>();

  return {
    emit(event) {
      if (listeners.size === 0) return;
      const stamped: StampedOpsEvent = { at: new Date(now()).toISOString(), event };
      // A copy, so a listener that unsubscribes itself mid-delivery does not
      // make the next one miss this event.
      for (const listener of [...listeners]) {
        try {
          listener(stamped);
        } catch (err) {
          log("warn", "ops event listener failed", {
            event: event.type,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    get subscribers() {
      return listeners.size;
    },
  };
}
