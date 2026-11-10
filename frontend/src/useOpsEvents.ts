import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  parseEventsServerMessage,
  type EventsServerMessage,
  type EventsSubscribe,
} from "@sp-i/protocol/events.ts";
import { applyOpsFrame, EMPTY_OPS, type OpsState } from "@sp-i/web-client/ops.ts";

/**
 * The ops event stream, `/events` on the voice server (protocol/src/events.ts).
 *
 * The operator token goes in the first frame, never the URL, and lives in the
 * caller's React state and nowhere else: the same rule as the safety service
 * token in safetyApi.ts. A refresh asks for it again.
 */

export type OpsStatus = "idle" | "connecting" | "live" | "closed";

export type OpsEventsState = {
  status: OpsStatus;
  ops: OpsState;
  error: string | null;
  connect: (url: string, token: string) => void;
  disconnect: () => void;
};

/** What a close code means to the person looking at the panel. */
function whyClosed(code: number, opened: boolean): string | null {
  if (code === 1000 || code === 1005) return null;
  if (code === 1008) return "The server refused that token.";
  if (code === 1013) return "This page fell too far behind. Connect again for a fresh view.";
  if (!opened) {
    return "Could not open the stream. The server serves /events only when OPERATOR_TOKEN is set.";
  }
  return `The stream closed (${code}).`;
}

export function useOpsEvents(): OpsEventsState {
  const [status, setStatus] = useState<OpsStatus>("idle");
  const [ops, dispatch] = useReducer(
    (state: OpsState, msg: EventsServerMessage | null) =>
      msg === null ? EMPTY_OPS : applyOpsFrame(state, msg),
    EMPTY_OPS,
  );
  const [error, setError] = useState<string | null>(null);
  const socketRef = useRef<WebSocket | null>(null);

  const disconnect = useCallback(() => {
    socketRef.current?.close(1000);
    socketRef.current = null;
    setStatus("closed");
  }, []);

  const connect = useCallback((url: string, token: string) => {
    socketRef.current?.close(1000);
    dispatch(null);
    setError(null);
    setStatus("connecting");

    const ws = new WebSocket(url);
    socketRef.current = ws;
    let opened = false;

    ws.onopen = () => {
      opened = true;
      const subscribe: EventsSubscribe = { type: "subscribe", token };
      ws.send(JSON.stringify(subscribe));
    };
    ws.onmessage = (e: MessageEvent<unknown>) => {
      if (typeof e.data !== "string") return;
      let raw: unknown;
      try {
        raw = JSON.parse(e.data);
      } catch {
        return;
      }
      // An event type this page does not know is null and skipped, so an
      // older dashboard keeps working against a newer server.
      const msg = parseEventsServerMessage(raw);
      if (!msg) return;
      if (msg.type === "snapshot") setStatus("live");
      dispatch(msg);
    };
    ws.onclose = (e) => {
      if (socketRef.current !== ws) return;
      socketRef.current = null;
      setStatus("closed");
      setError(whyClosed(e.code, opened));
    };
  }, []);

  useEffect(() => () => socketRef.current?.close(1000), []);

  return { status, ops, error, connect, disconnect };
}
