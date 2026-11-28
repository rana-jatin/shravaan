/**
 * What a capability is.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE PROBLEM THIS SOLVES. Adding a capability used to mean editing a shared
 * file. `registerTools` in backend/composition/tools.ts held ninety lines of
 * `if (cfg.x.enabled) { ... }` for six unrelated features, plus a refresh timer
 * belonging to one of them; calendars and alerting had escaped into modules of
 * their own but with three different function shapes between them. Nothing was
 * wrong with any single branch. The shape was the problem: six features in one
 * function, and a seventh means a seventh edit to it.
 *
 * Medication reminders, daily check-ins and vitals are three more. So a
 * capability is now a DIRECTORY, and `CAPABILITIES` in ./index.ts is a list.
 * Adding one is adding a file and a line; it is not touching anyone else's.
 *
 * WHY THESE LIVE IN `ai/` AND NOT `backend/composition/`. A capability builds
 * its own providers — a radio catalogue, a Google client, a mail sender — and
 * those all live in `ai/`. `backend/composition/` keeps the job it actually
 * has: choosing WHICH capabilities this deployment runs and handing them the
 * seams (the logger today; a clock and an HttpFetch when they are needed).
 * `orchestrator/` still depends on interfaces and never on a concrete provider,
 * which is the part of the layering rule that carries weight.
 *
 * WHAT HAS NOT CHANGED, AND MUST NOT. Unconfigured means unregistered means
 * never described to the user. `isConfigured` is that rule with a name — an
 * agent that offers the weather and then cannot fetch it is worse than one that
 * never mentioned it. See tools/registry.ts `offerableTo`.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Motion, Telemetry } from "@sp-i/protocol/device.ts";
import type { Config } from "@sp-i/shared/config/env.ts";
import type { Log } from "@sp-i/shared/domain/log.ts";
import type { HttpFetch, StreamFetch } from "@sp-i/shared/providers/http.ts";
import type { AgentPreferencesPatch, JsonContext } from "@sp-i/shared/domain/types.ts";
import type { HealthSnapshot } from "../domain/vitals.ts";
import type { SaveOutcome } from "../providers/elderguard.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { EmergencyAlerter } from "../tools/emergency.ts";
import type { ScheduleStore } from "../scheduler/types.ts";
import type { OccurrenceHandler } from "../scheduler/ticker.ts";
import type { EscalationStore } from "../escalation/types.ts";
import type { EscalationHandler } from "../escalation/runner.ts";
import type { SessionRegistry } from "../orchestrator/session-registry.ts";
import type { OpsEventSink } from "../events/bus.ts";
import type { DeviceAlerts } from "../vitals/device-alerts.ts";

/** The logger `backend/server.ts` builds and hands down. See shared/src/domain/log.ts. */
export type CapabilityLog = Log;

export type CapabilityContext = {
  cfg: Config;
  log: CapabilityLog;
  /**
   * Where a capability writes the reminders it wants back later.
   *
   * A SEAM, NOT A DEPENDENCY ON REDIS: composition decides whether this is the
   * in-process store or the durable one, and a capability that schedules a
   * medication is written the same way either side of that choice.
   */
  schedules: ScheduleStore;
  /**
   * Where a reminder waits while nobody has answered it.
   *
   * A capability needs this to CLOSE a ladder — `acknowledgeOpen` takes the
   * store, not the runner, precisely so a tool can say "they confirmed it"
   * without the capability and the runner holding each other.
   */
  escalations: EscalationStore;
  /**
   * Live conversations, for a capability that needs to say something nobody
   * asked for.
   *
   * THE NARROWEST THING THAT WORKS is what comes back from it: a `LiveSession`
   * can be spoken one prepared sentence and nothing else. A capability holding
   * the registry cannot run a turn, reach the model, or read a transcript — see
   * orchestrator/session-registry.ts for why that limit is the point.
   */
  sessions: SessionRegistry;
  /**
   * The clock, because a capability that acts between turns has one.
   *
   * Every module underneath this takes its instants as arguments — the
   * scheduler domain, the ladder, both loops — and a capability reading
   * `Date.now()` inline is the one place that discipline can leak back out. It
   * did: the first end-to-end test of medication reminders escalated to the
   * family without ever speaking, because the record's clock was wall time and
   * everything around it was the test's.
   */
  now: () => number;
  /**
   * Outbound HTTP, for every client a capability builds.
   *
   * The seam the header of this file promised ("an HttpFetch when they are
   * needed"). Each tool factory already took an optional `fetch` and fell back
   * to the global one by itself, so a test or an integration that wanted to
   * stand between a capability and the network had to reach into each
   * factory. Composition hands one in here instead; the default is the global
   * `fetch`, exactly what every factory used before.
   *
   * Google Calendar and the mail API take the wider `typeof fetch` and still
   * default on their own. Narrowing them to `HttpFetch` is a change to their
   * request code, not to wiring.
   */
  fetch: HttpFetch;
  /**
   * Outbound HTTP read as it arrives, for a stream a capability holds open:
   * the safety service's alert stream, so far.
   *
   * NULL MEANS NO STREAM, unlike `fetch`, which defaults to the global one. A
   * stream connects the moment it is built, so a default here would put the
   * network into every test that configures the safety service. Composition
   * (backend/src/server.ts) hands in the real one.
   */
  streamFetch: StreamFetch | null;
  /**
   * Ops events, for a capability that changes something an operator watches:
   * medication settles a reminder when the person confirms it, between
   * sweeps. Never what anybody said (protocol/src/events.ts).
   */
  events: OpsEventSink;
  /**
   * Where a device's readings and falls are judged and alerted on, under
   * DEVICE_ALERTS_ENABLED (docs/adr/0018). ONE instance per wiring, shared:
   * the sensors capability feeds it readings, the fall capability feeds it
   * falls, and the device_alerts capability climbs the ladders it opens.
   * Absent or null when the feature is off, and then the first two behave
   * exactly as they did before it existed.
   */
  deviceAlerts?: DeviceAlerts | null;
};

/**
 * What a capability gives every Session, beyond its tools.
 *
 * Typed and explicit rather than a bag of unknowns. Emergency supplies the
 * alerter, because `Session` runs the LOCAL phrase matcher before any tool
 * round — "help help" must not wait on the model. Vitals supplies
 * `fetchContext`, because it is the capability that holds a client for the
 * service that knows who anybody is.
 *
 * Medication and check-ins contribute nothing here: they reach a conversation
 * through the session registry instead, which is narrower. Adding a field is
 * the whole cost of a capability needing more.
 */
export type SessionContributions = {
  alerter?: EmergencyAlerter;
  /**
   * Who the person is, fetched at the top of a session.
   *
   * `SessionDeps.fetchContext` carried a `// wire your backend here` comment
   * from the first commit until something was actually on the other end of it.
   * A capability supplies it for the same reason it supplies the alerter: the
   * client, the URL and the credential all belong to whichever capability
   * configured them, and composition's job is to hand it on rather than to
   * build a second one.
   *
   * ⚠ WHAT COMES BACK IS READ STRAIGHT INTO THE MODEL'S PROMPT, so it is the
   * one payload in this system the device may bring up unprompted. Identity
   * and entitlements belong in it; a health record does not, however
   * convenient the same client makes it. The service refuses to put one there
   * and there is a test on that side asserting the absence. Readings reach a
   * prompt only by `fetchHealthSnapshot`. The device's separate sensor buffer
   * reaches the model only when it asks, through the `device_readings` tool
   * (tools/device-sensors.ts).
   */
  fetchContext?: (uid: string) => Promise<JsonContext | null>;
  /**
   * The newest reading of each kind and the newest fall, rendered into the
   * prompt every turn as reference.
   *
   * ⚠ PRESENT ONLY WHERE A DEPLOYMENT SWITCHED IT ON (`VITALS_SNAPSHOT_IN_PROMPT`)
   * — it reverses the rule that a reading reaches the model only when the
   * person asks. A separate contribution from `fetchContext`, rather than a
   * field on it, so that context stays health-free for every caller and this
   * is one switch rather than a promise each of them keeps. See
   * docs/adr/0014-health-snapshot-in-prompt.md.
   *
   * Throws on a failure; the session keeps what it had.
   */
  fetchHealthSnapshot?: (uid: string) => Promise<HealthSnapshot>;
  /**
   * Writing a setting back, and the only write in this whole payload.
   *
   * Supplied by the same capability as `fetchContext` and for the same reason:
   * the client, the URL and the credential belong to whoever configured them.
   * Without it a session still honours "speak slower" for as long as it lasts
   * and simply cannot write it down — which the tool reports rather than
   * hides.
   */
  savePreferences?: (uid: string, patch: AgentPreferencesPatch) => Promise<SaveOutcome>;
};

/**
 * What a capability did, for the boot log.
 *
 * `detail` is merged into the log's `external` block verbatim, so a capability
 * decides what an operator is told about it rather than server.ts guessing from
 * six config flags. Empty for the ones with nothing to report.
 */
export type CapabilityReport = {
  name: string;
  /** True where tools were actually registered, not merely where they could be. */
  registered: boolean;
  tools: string[];
  detail: Record<string, unknown>;

  /**
   * Timers and clients to release on shutdown.
   *
   * RETURNED FROM `register`, NOT A METHOD ON THE CAPABILITY, and that is not a
   * style choice. A `Capability` is a module-level singleton in `CAPABILITIES`,
   * so anything it held as its own field would be shared by every registration
   * in the process — and `backend/test/server.test.ts` starts a server, which
   * means two of them can exist at once. Keeping the state in the closure
   * `register` creates means each wiring disposes of its own.
   */
  dispose?: () => void;

  /**
   * Called when one of this capability's schedules comes due.
   *
   * Matched to `Schedule.capability` by name, which is why a schedule stores a
   * name and not a function: it outlives the process that created it. A build
   * that no longer runs the capability simply has no handler, and the ticker
   * says so once rather than dispatching into nothing.
   *
   * ON THE REPORT rather than on the Capability for the same reason `dispose`
   * is: a Capability is a module-level singleton, and a handler closing over
   * one registration's state must not be shared with another registration in
   * the same process.
   */
  onOccurrence?: OccurrenceHandler;

  /**
   * How this capability speaks and escalates a reminder nobody answered.
   *
   * SEPARATE FROM `onOccurrence` because they answer different questions.
   * `onOccurrence` is "a schedule came due, do something about it" and runs
   * once. This is "it is still unanswered, what now" and runs on every sweep
   * until the ladder ends. A capability may want either without the other: a
   * hydration prompt is worth saying and not worth escalating.
   */
  escalation?: EscalationHandler;

  /**
   * HTTP endpoints, mounted under `/api/cap/<name>/`.
   *
   * ON THE REPORT, so a capability that is not configured has none: the path
   * answers 404, the same rule that keeps an unconfigured tool from being
   * described to the user. And for the same reason as `dispose` and
   * `onOccurrence`: a handler closes over one registration's stores.
   *
   * A route is not a tool reached from outside. A tool runs inside a
   * conversation, under its language, its entitlements and the speakability
   * gates; a route serves a screen. See docs/09 §7.
   */
  routes?: CapabilityRoute[];

  /**
   * What a device's own sensors reported (`telemetry` on the device socket),
   * for the person that device was admitted as.
   *
   * ON THE REPORT for the reason `routes` is: a capability that is not
   * configured has no handler, and the gateway drops the message, as it drops
   * any message nobody uses. Synchronous, and must not throw: it runs inside
   * the socket's message handler, every couple of seconds per device.
   */
  onTelemetry?: TelemetryHandler;

  /**
   * A device's raw motion stream (`motion` on the device socket), a batch every
   * quarter second per device. Same rules as `onTelemetry`: absent when
   * unconfigured, synchronous, must not throw. Anything slow (a network hop)
   * is the handler's to queue.
   */
  onMotion?: MotionHandler;
};

/** `uid` is who the device was admitted as, never anything the message says. */
export type TelemetryHandler = (uid: string, reading: Telemetry) => void;

/**
 * Where a batch came from. `connection` is new for every connection, so one
 * device's stream is never continued by another's, nor by its own after a
 * reconnect, when its frames no longer follow on.
 */
export type MotionSource = { uid: string; connection: string };

export type MotionHandler = (from: MotionSource, batch: Motion) => void;

/**
 * Who is calling a capability route. Always somebody.
 *
 * The transport admits the caller with the device socket's own `DeviceAuth`
 * before any handler runs, and a refused caller never reaches one. So a
 * handler never checks identity and never sees a credential; it is handed the
 * person whose data it may read (docs/09 §4, rule 3).
 */
export type Principal = {
  uid: string;
  /** The paired device that presented the token, or null under DEV_TRUSTED_UID. */
  deviceId: string | null;
};

/**
 * What a route answers. A domain outcome is data here as everywhere else:
 * "you have no reminders" is `ok: true` with an empty list. `ok: false` is
 * for a request the handler cannot make sense of, which the transport sends
 * as a 400. Infrastructure failing is a throw, which it sends as a 500.
 */
export type CapabilityRouteReply =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: "invalid_request"; message: string };

export type CapabilityRoute = {
  method: "GET" | "POST";
  /**
   * Relative to `/api/cap/<capability name>/`: `"schedules"`, not
   * `"/schedules"`. Lowercase words, digits, `-`, `_` and `/`. Anything else
   * refuses to boot, since a path is a programming decision, not config.
   */
  path: string;
  /** `body` is `{}` for a GET, and the request's JSON object for a POST. */
  handler(principal: Principal, body: Record<string, unknown>): Promise<CapabilityRouteReply>;
};

/**
 * Jobs a capability wants run on a clock.
 *
 * DECLARED NOW, RUN BY NOBODY YET. The scheduler is the next phase of this
 * refactor, and medication reminders, daily check-ins and hydration prompts are
 * all the same machine wearing different copy. Naming the seam here means those
 * capabilities can be written against a contract that already exists instead of
 * inventing three of them.
 *
 * `music` is the closest thing to a live example: it refreshes its catalogue on
 * an interval today, with its own `setInterval` — see the note in its dispose().
 */
export type ScheduledJob = {
  name: string;
  /** Minutes between runs. A cron expression is not needed by anything yet. */
  everyMinutes: number;
  run(): Promise<void>;
};

export type Capability = {
  name: string;

  /**
   * Can this deployment actually serve it?
   *
   * Pure, and takes only config, so the boot log can say what is off and why
   * without anything having been constructed.
   */
  isConfigured(cfg: Config): boolean;

  /**
   * Register tools and build whatever they need.
   *
   * Called ONLY when `isConfigured` returned true. A capability may still find
   * its config unusable at this point — a feed URL that is not http, a
   * credential that will not parse — and report `registered: false` after
   * saying so in the log.
   */
  register(
    registry: ToolRegistry,
    ctx: CapabilityContext,
    contributions: SessionContributions,
  ): CapabilityReport;

  /**
   * What the operator is told when this capability is NOT configured.
   *
   * Most capabilities say nothing — an absent weather tool is not news.
   * Emergency alerting is the exception and is the reason this exists: silence
   * there means nobody learns that a call for help will be treated as an
   * ordinary turn.
   *
   * A capability owns what is said about it when it is off, for the same reason
   * it owns what is said when it is on. Returning null is the default.
   */
  unconfiguredNotice?(cfg: Config): CapabilityNotice | null;
};

export type CapabilityNotice = {
  level: "info" | "warn" | "error";
  msg: string;
  extra?: Record<string, unknown>;
};

/** For a capability that registers nothing when unconfigured. */
export function notRegistered(
  name: string,
  detail: Record<string, unknown> = {},
): CapabilityReport {
  return { name, registered: false, tools: [], detail };
}
