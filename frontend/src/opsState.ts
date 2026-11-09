/**
 * What the operations panel shows, kept up to date from the /events stream.
 *
 * Pure, so it can be tested without a socket or React. The snapshot replaces
 * everything; each event after it updates the live sessions and joins the
 * recent list. The frames are protocol/src/events.ts.
 *
 * One gap: a session that RESUMES carries its old degradations, and its
 * `session_opened` does not repeat them, so it shows clean until the next
 * snapshot. Reconnecting the panel shows the truth.
 */

import type {
  CapabilityInfo,
  EventsServerMessage,
  LiveSessionInfo,
  OpsEvent,
} from "@sp-i/protocol/events.ts";

export type OpsLine = { at: string; event: OpsEvent };

export type OpsState = {
  sessions: LiveSessionInfo[];
  capabilities: CapabilityInfo[];
  /** Newest first. */
  recent: OpsLine[];
};

export const EMPTY_OPS: OpsState = { sessions: [], capabilities: [], recent: [] };

/** Enough to see what just happened, not a log viewer. */
const KEEP = 50;

export function applyOpsFrame(state: OpsState, msg: EventsServerMessage): OpsState {
  if (msg.type === "snapshot") {
    return { sessions: msg.sessions, capabilities: msg.capabilities, recent: [] };
  }
  return {
    ...state,
    sessions: applyToSessions(state.sessions, msg.at, msg.event),
    recent: [{ at: msg.at, event: msg.event }, ...state.recent].slice(0, KEEP),
  };
}

function applyToSessions(sessions: LiveSessionInfo[], at: string, e: OpsEvent): LiveSessionInfo[] {
  switch (e.type) {
    case "session_opened":
      return [
        ...sessions.filter((s) => s.sid !== e.sid),
        { sid: e.sid, uid: e.uid, language: e.language, degraded: [], since: at },
      ];
    case "session_closed":
      return sessions.filter((s) => s.sid !== e.sid);
    case "degraded":
      return sessions.map((s) =>
        s.sid === e.sid && !s.degraded.includes(e.key)
          ? { ...s, degraded: [...s.degraded, e.key] }
          : s,
      );
    case "recovered":
      return sessions.map((s) =>
        s.sid === e.sid ? { ...s, degraded: s.degraded.filter((k) => k !== e.key) } : s,
      );
    default:
      return sessions;
  }
}

/** One line for the recent list: identifiers and codes, as the event has. */
export function describeEvent(e: OpsEvent): string {
  switch (e.type) {
    case "session_opened":
      return `${short(e.sid)} opened for ${e.uid} in ${e.language}${e.resumed ? " (resumed)" : ""}`;
    case "session_closed":
      return `${short(e.sid)} closed: ${e.reason}, ${e.turns} turns`;
    case "degraded":
      return `${short(e.sid)} degraded: ${e.key} (${e.severity})`;
    case "recovered":
      return `${short(e.sid)} recovered: ${e.key}`;
    case "proactive_spoken":
      return `${short(e.sid)} said ${e.purpose} in ${e.language}`;
    case "proactive_refused":
      return `${short(e.sid)} could not say ${e.purpose}: ${e.refusal}`;
    case "escalation_step":
      return `${e.capability} reminder for ${e.uid}: ${e.from} → ${e.to}, ${e.attempts} attempts${
        e.reason ? ` (${e.reason})` : ""
      }`;
  }
}

/** A session id is a uuid; eight characters tell two apart on one screen. */
export function short(sid: string): string {
  return sid.slice(0, 8);
}
