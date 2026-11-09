/**
 * The ops event stream on a WebSocket: `/events`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT AN OPERATOR SEES: every live session, every degradation as it happens,
 * every proactive line said or refused, and every reminder's move up its
 * ladder (docs/09 step 6.3). Before this they were log lines only (F12).
 *
 * A WEBSOCKET, NOT SERVER-SENT EVENTS, so the stack carries one streaming
 * technology: chat already streams on one (docs/09 §6, decision 3).
 *
 * THE TOKEN GOES IN THE FIRST FRAME, not the URL or a header. A browser cannot
 * set headers on a WebSocket, and a token in a query string ends up in every
 * access log between here and the screen. So the connection opens with
 * nothing, and the client's first frame is `{ type: "subscribe", token }`.
 * Until then nothing is sent, and a client that never sends it is closed after
 * ten seconds rather than held open.
 *
 * A SLOW CLIENT IS CLOSED, NOT BUFFERED FOR. The bus delivers synchronously and
 * the producers are a turn loop and a reminder sweep; the only safe answer to a
 * screen that stopped reading is 1013, after which it can reconnect and take a
 * fresh snapshot.
 *
 * The frames, and what no event may carry, are protocol/src/events.ts.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { WebSocket } from "ws";
import {
  parseEventsSubscribe,
  type CapabilityInfo,
  type EventsServerMessage,
  type EventsSnapshot,
  type LiveSessionInfo,
} from "@sp-i/protocol/events.ts";
import type { Log } from "@sp-i/shared/domain/log.ts";
import type { CapabilityReport } from "@sp-i/ai/capabilities/types.ts";
import type { OpsEventBus } from "@sp-i/ai/events/bus.ts";
import type { LiveSession } from "@sp-i/ai/orchestrator/session-registry.ts";
import type { OperatorAuth } from "../composition/operator-auth.ts";
import { CAPABILITY_ROUTE_PREFIX } from "./capability-routes.ts";

/** Long enough for a person pasting a token into a page that is already open. */
export const SUBSCRIBE_WITHIN_MS = 10_000;

/**
 * About a thousand events. A screen that far behind is not going to catch up,
 * and every byte past this is the server's memory, not the client's.
 */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

export type EventsSocketDeps = {
  log: Log;
  operator: OperatorAuth;
  bus: Pick<OpsEventBus, "subscribe">;
  /** What is true now. Called once per subscriber, in the tick it subscribes. */
  snapshot: () => EventsSnapshot;
  subscribeWithinMs?: number;
  maxBufferedBytes?: number;
};

/** The registry and the capabilities as the snapshot shows them: no words. */
export function opsSnapshot(
  sessions: readonly LiveSession[],
  reports: readonly CapabilityReport[],
): EventsSnapshot {
  return {
    type: "snapshot",
    sessions: sessions.map((s): LiveSessionInfo => ({
      sid: s.sid,
      uid: s.uid,
      language: s.state.language,
      degraded: [...s.state.degraded],
      since: s.state.started_at,
    })),
    capabilities: reports
      .filter((r) => r.registered)
      .map((r): CapabilityInfo => ({
        name: r.name,
        tools: [...r.tools],
        routes: (r.routes ?? []).map(
          (route) => `${route.method} ${CAPABILITY_ROUTE_PREFIX}/${r.name}/${route.path}`,
        ),
      })),
  };
}

export function attachWebSocketEvents(ws: WebSocket, deps: EventsSocketDeps): void {
  const { log } = deps;
  const maxBuffered = deps.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  /** Set once subscribed; called on close. */
  let leave: (() => void) | null = null;

  const send = (msg: EventsServerMessage): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  const deadline = setTimeout(() => {
    log("warn", "events subscriber refused", { reason: "no subscribe frame in time" });
    ws.close(1008, "unauthorized");
  }, deps.subscribeWithinMs ?? SUBSCRIBE_WITHIN_MS);
  deadline.unref?.();

  ws.on("message", (data: Buffer, isBinary: boolean) => {
    // Subscribed: the client has nothing more to say, and is not listened to.
    if (leave) return;
    clearTimeout(deadline);

    let raw: unknown = null;
    if (!isBinary) {
      try {
        raw = JSON.parse(data.toString());
      } catch {
        // Falls through as not a subscribe.
      }
    }
    const subscribe = parseEventsSubscribe(raw);
    if (!subscribe || !deps.operator.verify(subscribe.token)) {
      log("warn", "events subscriber refused", {
        reason: subscribe ? "wrong token" : "first frame was not a subscribe",
      });
      ws.close(1008, "unauthorized");
      return;
    }

    // The snapshot and the subscription in one tick, so no event falls
    // between them and none is in both.
    send(deps.snapshot());
    const unsubscribe = deps.bus.subscribe((stamped) => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > maxBuffered) {
        unsubscribe();
        log("warn", "events subscriber too slow, closed", { buffered: ws.bufferedAmount });
        ws.close(1013, "too_slow");
        return;
      }
      send({ type: "event", at: stamped.at, event: stamped.event });
    });
    leave = unsubscribe;
    log("info", "events subscriber joined");
  });

  ws.on("close", () => {
    clearTimeout(deadline);
    if (leave) {
      leave();
      log("info", "events subscriber left");
    }
  });
  ws.on("error", (err) => log("error", "events socket", { err: err.message }));
}
