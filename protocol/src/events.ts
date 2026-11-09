/**
 * The ops event stream: what the system did, for an operator's screen.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THESE USED TO BE LOG LINES AND NOTHING ELSE. A session opening, a provider
 * failing over, a reminder going unanswered: each is written to stdout and a
 * dashboard could only learn about it by tailing the log (docs/09 F12). Each
 * one below is emitted next to the log line that already says it, so the two
 * cannot tell different stories.
 *
 * HERE, IN THE PROTOCOL, rather than beside the bus in ai/src/events/, because
 * it is a wire format: the dashboard reads it, and a browser package may
 * import this package and no other.
 *
 * ⚠ NO EVENT CARRIES WHAT ANYBODY SAID OR A READING'S VALUE (docs/09 rule 4).
 * Not a transcript, not a reply, not a reminder's label, not a blood pressure.
 * An operator needs to know that a session degraded, not what was being said
 * when it did, and a stream that carried words would be a second, unaudited
 * copy of every conversation. test/events.test.ts holds every field of every
 * event to an allowlist, and the type below refuses the obvious names at
 * compile time.
 * ─────────────────────────────────────────────────────────────────────────────
 */

/** A device's session began, fresh or resumed within its idle window. */
export type SessionOpenedEvent = {
  type: "session_opened";
  sid: string;
  uid: string;
  resumed: boolean;
  /** The language it opened in: a code such as "hi-IN". */
  language: string;
};

export type SessionClosedEvent = {
  type: "session_closed";
  sid: string;
  /** Mechanical: "device_disconnected", "end_conversation", "llm_unavailable", … */
  reason: string;
  /** How many times the person spoke. */
  turns: number;
};

/**
 * The session lost something, and is carrying on without it (`shallow`) or
 * cannot hold a conversation any more (`mute`). Once per transition: a
 * flapping dependency is not an event every turn.
 */
export type DegradedEvent = {
  type: "degraded";
  sid: string;
  /** "asr_failover_active", "store_unavailable", … (ai/src/domain/degradation.ts). */
  key: string;
  severity: "shallow" | "mute";
};

export type RecoveredEvent = {
  type: "recovered";
  sid: string;
  key: string;
};

/** Something nobody asked for was said: a reminder, a check-in. */
export type ProactiveSpokenEvent = {
  type: "proactive_spoken";
  sid: string;
  /** Mechanical: "medication_reminded", "checkin". Never the sentence. */
  purpose: string;
  language: string;
};

/** It was not, and why: the person was mid-sentence, the radio was on, … */
export type ProactiveRefusedEvent = {
  type: "proactive_refused";
  sid: string;
  purpose: string;
  /** "busy", "media", "closed", "no_voice" or "no_copy". */
  refusal: string;
};

/**
 * A reminder nobody answered moved up its ladder, or settled.
 *
 * Only on a change of rung: at one sweep every thirty seconds, every withheld
 * attempt would bury the four moves that matter.
 */
export type EscalationStepEvent = {
  type: "escalation_step";
  /** `{scheduleId}@{dueAt}`: one per occurrence. */
  id: string;
  uid: string;
  capability: string;
  from: string;
  /** "reminded", "nudged", "escalated", or the terminal "acknowledged" / "abandoned". */
  to: string;
  attempts: number;
  /** On settling only: "answered", "gave_up", or the refusal that never cleared. */
  reason?: string;
};

export type OpsEvent =
  | SessionOpenedEvent
  | SessionClosedEvent
  | DegradedEvent
  | RecoveredEvent
  | ProactiveSpokenEvent
  | ProactiveRefusedEvent
  | EscalationStepEvent;

export type OpsEventType = OpsEvent["type"];

export const OPS_EVENT_TYPES: readonly OpsEventType[] = [
  "session_opened",
  "session_closed",
  "degraded",
  "recovered",
  "proactive_spoken",
  "proactive_refused",
  "escalation_step",
];

/**
 * Names no event field may have, checked by the compiler as well as by the
 * allowlist test. Not the rule itself, which is the allowlist: a field called
 * `said` would pass this and fail that.
 */
export type ForbiddenEventField =
  | "text"
  | "transcript"
  | "utterance"
  | "message"
  | "reply"
  | "label"
  | "value"
  | "reading"
  | "payload";

type FieldOf<E> = E extends unknown ? keyof E : never;

/**
 * Fails to compile the moment any event gains a forbidden field: `true` is
 * only assignable while the intersection is empty.
 */
export const NO_FORBIDDEN_EVENT_FIELDS: [Extract<FieldOf<OpsEvent>, ForbiddenEventField>] extends [
  never,
]
  ? true
  : never = true;

// ── The /events socket ──────────────────────────────────────────────────────
//
// One way in, one way out. A client sends `subscribe` with the operator token
// as its first frame; the server answers with a `snapshot` of what is true
// now, then an `event` frame for everything that happens after. A wrong or
// missing token is closed with 1008, and a client that stops reading is
// closed with 1013 rather than buffered for.

/** The first frame a client sends, and the only one it needs to. */
export type EventsSubscribe = { type: "subscribe"; token: string };

/** A live session, as the snapshot shows it. The same rule as an event: no words. */
export type LiveSessionInfo = {
  sid: string;
  uid: string;
  language: string;
  /** Degradation keys in force now. */
  degraded: string[];
  /** When it started: ISO 8601. */
  since: string;
};

/** A capability this deployment runs, with what it offers. */
export type CapabilityInfo = {
  name: string;
  tools: string[];
  /** "GET /api/cap/medication/schedules". */
  routes: string[];
};

/**
 * What is true now, sent once after a subscribe is accepted, so a screen
 * that connects mid-afternoon need not wait for a session to open to show
 * one. Nothing is missed or repeated between it and the first event: both
 * happen in the same tick on the server.
 */
export type EventsSnapshot = {
  type: "snapshot";
  sessions: LiveSessionInfo[];
  capabilities: CapabilityInfo[];
};

export type EventsFrame = { type: "event"; at: string; event: OpsEvent };

export type EventsServerMessage = EventsSnapshot | EventsFrame;

type Primitive = "string" | "number" | "boolean";

/**
 * Every field of every event and what it holds; `?` marks the optional ones.
 * The mapped type means an event cannot gain a field without one here.
 */
const EVENT_FIELDS: {
  [K in OpsEventType]: {
    [F in Exclude<keyof Extract<OpsEvent, { type: K }>, "type">]-?: Primitive | `${Primitive}?`;
  };
} = {
  session_opened: { sid: "string", uid: "string", resumed: "boolean", language: "string" },
  session_closed: { sid: "string", reason: "string", turns: "number" },
  degraded: { sid: "string", key: "string", severity: "string" },
  recovered: { sid: "string", key: "string" },
  proactive_spoken: { sid: "string", purpose: "string", language: "string" },
  proactive_refused: { sid: "string", purpose: "string", refusal: "string" },
  escalation_step: {
    id: "string",
    uid: "string",
    capability: "string",
    from: "string",
    to: "string",
    attempts: "number",
    reason: "string?",
  },
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStrings(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === "string");
}

/**
 * One event, with exactly its own fields. A type this client does not know is
 * null, so an older screen ignores a newer server's events rather than
 * breaking on them. Fields it does not know are dropped, not passed through.
 */
export function parseOpsEvent(raw: unknown): OpsEvent | null {
  if (!isRecord(raw)) return null;
  const type = raw["type"];
  if (typeof type !== "string" || !(OPS_EVENT_TYPES as readonly string[]).includes(type)) {
    return null;
  }
  const spec = EVENT_FIELDS[type as OpsEventType] as Record<string, string>;
  const out: Record<string, unknown> = { type };
  for (const [field, kind] of Object.entries(spec)) {
    const value = raw[field];
    const optional = kind.endsWith("?");
    if (value === undefined && optional) continue;
    if (typeof value !== kind.replace("?", "")) return null;
    out[field] = value;
  }
  if (type === "degraded" && out["severity"] !== "shallow" && out["severity"] !== "mute") {
    return null;
  }
  return out as OpsEvent;
}

function parseLiveSession(raw: unknown): LiveSessionInfo | null {
  if (!isRecord(raw)) return null;
  const { sid, uid, language, degraded, since } = raw;
  return typeof sid === "string" &&
    typeof uid === "string" &&
    typeof language === "string" &&
    isStrings(degraded) &&
    typeof since === "string"
    ? { sid, uid, language, degraded, since }
    : null;
}

function parseCapability(raw: unknown): CapabilityInfo | null {
  if (!isRecord(raw)) return null;
  const { name, tools, routes } = raw;
  return typeof name === "string" && isStrings(tools) && isStrings(routes)
    ? { name, tools, routes }
    : null;
}

/** What a dashboard reads off the socket, or null for a frame it should ignore. */
export function parseEventsServerMessage(raw: unknown): EventsServerMessage | null {
  if (!isRecord(raw)) return null;
  switch (raw["type"]) {
    case "snapshot": {
      const { sessions, capabilities } = raw;
      if (!Array.isArray(sessions) || !Array.isArray(capabilities)) return null;
      const s = sessions.map(parseLiveSession);
      const c = capabilities.map(parseCapability);
      if (s.includes(null) || c.includes(null)) return null;
      return {
        type: "snapshot",
        sessions: s as LiveSessionInfo[],
        capabilities: c as CapabilityInfo[],
      };
    }
    case "event": {
      const event = parseOpsEvent(raw["event"]);
      return typeof raw["at"] === "string" && event
        ? { type: "event", at: raw["at"], event }
        : null;
    }
    default:
      return null;
  }
}

/** The server's side: a subscribe frame, or null for anything else. */
export function parseEventsSubscribe(raw: unknown): EventsSubscribe | null {
  return isRecord(raw) && raw["type"] === "subscribe" && typeof raw["token"] === "string"
    ? { type: "subscribe", token: raw["token"] }
    : null;
}
