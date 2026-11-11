/**
 * The safety service, from this side.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY A CLIENT AND NOT A SECOND DATABASE. `elderguard-backend/` already owns
 * telemetry: it ingests from the band over MQTT, from a CSV a caregiver
 * uploads, and from the device's own stream, and it evaluates every reading
 * against the anomaly bands. A companion keeping its own vitals store would
 * mean two records of the same person's health that disagree, and the family
 * reading whichever one their dashboard happened to be pointed at.
 *
 * So this package stores nothing about a reading. It sends what the person
 * said, asks what is on file, and picks up alerts somebody else raised.
 *
 * THE INTERFACES ARE NARROW ON PURPOSE. A capability takes a `VitalsSink` or an
 * `AlertFeed`, not this class — the tools that write a reading cannot settle an
 * alert, and the watcher that settles alerts cannot write a reading. One
 * concrete client implements both because there is one service behind them;
 * that is an implementation fact and not something the callers should share.
 *
 * A NON-2XX IS NOT AUTOMATICALLY INFRASTRUCTURE HERE, which is the one place
 * this file departs from `getJson`'s rule. A 409 means the person has no paired
 * device and a 404 means the service does not know them: both are things the
 * companion should SAY, in reviewed copy, rather than throw and have narrated
 * as an upstream error. A 5xx, a timeout or unparseable JSON still throws.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { HttpFetch } from "@sp-i/shared/providers/http.ts";
import type {
  AgentPreferences,
  AgentPreferencesPatch,
  JsonContext,
} from "@sp-i/shared/domain/types.ts";
import type { HealthSnapshot, Reading, StoredVital } from "../domain/vitals.ts";
import { parseSnapshot, toWirePayload } from "../domain/vitals.ts";

/** What the safety service calls an alert. Mirrors its `CompanionAlert`. */
export type RemoteAlert = {
  id: string;
  device_id: string;
  alert_type: "sos" | "fall" | "anomaly";
  status: "open" | "acknowledged" | "resolved";
  source: string;
  details: Record<string, unknown>;
  created_at: string;
};

export type RecordOutcome =
  | { ok: true; alerted: boolean }
  /**
   * `not_paired` — nobody has paired a device for this person, so there is
   * nothing to attach the reading to. `unknown_user` — this deployment's uid
   * does not name anybody over there, which is the seam's weakest joint and is
   * documented at `get_elder` on the other side. `rejected` — the service
   * refused the values themselves, which should be unreachable because
   * `parseReading` holds the same bounds, and is caught rather than trusted.
   */
  | { ok: false; reason: "not_paired" | "unknown_user" | "rejected" };

/** Writing a reading somebody said out loud. */
export interface VitalsSink {
  record(uid: string, reading: Reading): Promise<RecordOutcome>;
  recent(uid: string, limit: number): Promise<StoredVital[]>;
}

/** An alert plus the person it belongs to. What the service-wide feed returns. */
export type OwnedAlert = RemoteAlert & { uid: string };

export type SaveOutcome =
  | { saved: true; preferences: AgentPreferences }
  /**
   * `unknown_user` — this deployment's uid does not name anybody over there.
   * `rejected` — the service refused the value, which the tool layer should
   * have caught first and which is therefore caught rather than trusted.
   * `not_configured` — no safety service in this deployment, so the setting
   * applies to this conversation and is not written down. `unavailable` — it
   * is configured and did not answer.
   *
   * The last two are the same sentence to the user ("for now") and different
   * lines in a log, which is why they are not collapsed.
   */
  | {
      saved: false;
      reason: "unknown_user" | "rejected" | "not_configured" | "unavailable";
    };

/**
 * Writing down a choice somebody made.
 *
 * ⚠ ONLY EVER REACHED FROM A TOOL THE USER TRIGGERED. Language detection, the
 * distiller and every other inference in this package stop at our own memory.
 * The service on the other end cannot tell a choice from a guess, so the rule
 * is kept here — the interface is narrow so that the only callers are the ones
 * that can honestly claim somebody asked.
 */
export interface PreferencesSink {
  savePreferences(uid: string, patch: AgentPreferencesPatch): Promise<SaveOutcome>;
}

/** Alerts raised by readings this process never saw. */
export interface AlertFeed {
  /**
   * Every open alert the service holds, whoever it belongs to.
   *
   * THE ONE THE WATCHER POLLS, and it is service-wide rather than per-user for
   * a reason worth stating: this process has no list of users. It learns a uid
   * when a device says hello, so a per-uid feed could only ever surface alerts
   * for somebody already in a conversation — and the band that raised the alert
   * does not need the companion device switched on. The person nobody can reach
   * is exactly the one whose family should hear about it.
   */
  allOpen(): Promise<OwnedAlert[]>;
  open(uid: string): Promise<RemoteAlert[]>;
  settle(uid: string, alertId: string, status: "acknowledged" | "resolved"): Promise<void>;
}

/**
 * A ring when the safety service may have raised an alert. It carries nothing.
 *
 * NOT A SECOND FEED. Whoever hears a ring reads `AlertFeed.allOpen()`, the
 * same as on a timer, so the feed stays the one place an alert is read from
 * and the decision whether it is new stays in one place (the watcher). A ring
 * that never comes costs one poll interval, which is what everything cost
 * before there was a ring. See ./alert-stream.ts.
 */
export interface AlertDoorbell {
  /** `ring` is called on each ring until the returned function is called. */
  listen(ring: () => void): () => void;
}

export type DeviceOwner =
  | { found: true; uid: string }
  /**
   * Unknown, revoked, not yet paired or with no owner — the service answers
   * all four with one 404, and `detail` is its own words for which, kept for
   * the log line and never spoken.
   */
  | { found: false; detail: string };

/**
 * Who a device speaks for, as of now.
 *
 * The other half of checking a device token (`domain/device-token.ts`): the
 * signature proves we issued it, and only this says whose it still is. THROWS
 * when the service cannot answer — the caller refuses the connection either
 * way, but "try again shortly" and "you are not a device we know" are
 * different things to tell a device.
 */
export interface DeviceDirectory {
  resolveDevice(deviceId: string): Promise<DeviceOwner>;
}

export type ElderguardOptions = {
  /** `http://safety:8000/api/v1`, without a trailing slash. */
  apiBase: string;
  /** Matches COMPANION_API_KEY on the service. */
  apiKey: string;
  fetch: HttpFetch;
  /**
   * One round trip on a local network. Short, because a tool call is inside a
   * turn and a person is waiting in real time — and because the answer to "the
   * safety service is not responding" is to say so, not to wait for it.
   */
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 4000;

export class ElderguardClient implements VitalsSink, AlertFeed, PreferencesSink, DeviceDirectory {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: HttpFetch;
  readonly #timeoutMs: number;

  constructor(opts: ElderguardOptions) {
    this.#base = opts.apiBase.replace(/\/+$/, "");
    this.#key = opts.apiKey;
    this.#fetch = opts.fetch;
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async record(uid: string, reading: Reading): Promise<RecordOutcome> {
    const res = await this.#send(`/companion/vitals/${encodeURIComponent(uid)}`, {
      method: "POST",
      body: JSON.stringify(toWirePayload(reading)),
    });

    if (res.status === 409) return { ok: false, reason: "not_paired" };
    if (res.status === 404) return { ok: false, reason: "unknown_user" };
    if (res.status === 422) return { ok: false, reason: "rejected" };
    const body = await parse<{ stored: boolean; alerted: boolean }>(res, "safety service");
    return { ok: true, alerted: body.alerted === true };
  }

  async recent(uid: string, limit: number): Promise<StoredVital[]> {
    const res = await this.#send(
      `/companion/vitals/${encodeURIComponent(uid)}?limit=${Math.max(1, Math.min(100, limit))}`,
    );
    // Not an error and not an empty answer dressed up as one: a person this
    // service has never heard of has no readings, which is what the tool says.
    if (res.status === 404) return [];
    return parse<StoredVital[]>(res, "safety service");
  }

  /**
   * The newest reading of each kind and the newest fall, within the window.
   *
   * THROWS ON A FAILURE rather than returning null like `context`, because the
   * caller's answer to a miss is different: the session keeps the snapshot it
   * already has and says so in a log line, where `context` has nothing to keep.
   * A 404 is not a failure — a person the service has never heard of has no
   * readings — and is an empty snapshot.
   *
   * Everything past the status goes through `parseSnapshot`, which is the
   * allow-list for what may reach a prompt. Nothing here reads a field itself.
   */
  async snapshot(uid: string, maxAgeHours: number): Promise<HealthSnapshot> {
    const res = await this.#send(
      `/companion/snapshot/${encodeURIComponent(uid)}?max_age_hours=${maxAgeHours}`,
    );
    if (res.status === 404) return { readings: [], lastFall: null };
    const snapshot = parseSnapshot(await parse<unknown>(res, "safety service"));
    if (!snapshot) throw new Error("safety service returned something that is not a snapshot");
    return snapshot;
  }

  async allOpen(): Promise<OwnedAlert[]> {
    const res = await this.#send("/companion/alerts");
    return parse<OwnedAlert[]>(res, "safety service");
  }

  async open(uid: string): Promise<RemoteAlert[]> {
    const res = await this.#send(`/companion/alerts/${encodeURIComponent(uid)}`);
    if (res.status === 404) return [];
    return parse<RemoteAlert[]>(res, "safety service");
  }

  async settle(uid: string, alertId: string, status: "acknowledged" | "resolved"): Promise<void> {
    const res = await this.#send(
      `/companion/alerts/${encodeURIComponent(uid)}/${encodeURIComponent(alertId)}/ack`,
      { method: "POST", body: JSON.stringify({ status }) },
    );
    // A 404 here means somebody else already dealt with it, or the row is
    // gone. Neither is worth failing a sweep over — the ladder's own record is
    // what decides whether we keep asking.
    if (res.status === 404) return;
    await parse<unknown>(res, "safety service");
  }

  /**
   * `SessionDeps.fetchContext`, bound to this client.
   *
   * RETURNS NULL RATHER THAN THROWING on every failure, and that is the
   * contract the session already expects: context is an enrichment, and a
   * person whose safety service is unreachable should still be able to have a
   * conversation. `Session` logs the miss and carries on with no context, which
   * withholds entitlement-gated tools and nothing else.
   */
  async context(uid: string): Promise<JsonContext | null> {
    try {
      const res = await this.#send(`/companion/context/${encodeURIComponent(uid)}`);
      if (!res.ok) return null;
      const body = await parse<{
        uid: string;
        fetched_at: string;
        identity: {
          display_name: string;
          preferred_name?: string | null;
          pronouns?: string | null;
          locale_hint?: string | null;
          timezone?: string | null;
        };
        entitlements: JsonContext["entitlements"];
        preferences?: WirePreferences | null;
      }>(res, "safety service");

      const preferences = parsePreferences(body.preferences);
      return {
        uid: body.uid,
        fetched_at: body.fetched_at,
        identity: {
          display_name: body.identity.display_name,
          ...(body.identity.preferred_name ? { preferred_name: body.identity.preferred_name } : {}),
          ...(body.identity.pronouns ? { pronouns: body.identity.pronouns } : {}),
          ...(body.identity.locale_hint ? { locale_hint: body.identity.locale_hint } : {}),
          ...(usableTimezone(body.identity.timezone)
            ? { timezone: body.identity.timezone!.trim() }
            : {}),
        },
        entitlements: body.entitlements ?? [],
        ...(preferences ? { preferences } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Write one or more settings, and take back what is now stored.
   *
   * NOT RETRIED, and that is `shared/providers/http.ts` doing its job rather
   * than an oversight: the method is the gate there, and a PUT is never
   * replayed. The cost of a dropped write is that the person says "slower"
   * twice; the cost of a replayed one is a setting quietly reappearing after
   * somebody changed it back.
   */
  async savePreferences(uid: string, patch: AgentPreferencesPatch): Promise<SaveOutcome> {
    const res = await this.#send(`/companion/preferences/${encodeURIComponent(uid)}`, {
      method: "PUT",
      body: JSON.stringify(patch),
    });

    if (res.status === 404) return { saved: false, reason: "unknown_user" };
    if (res.status === 422) return { saved: false, reason: "rejected" };
    const body = await parse<WirePreferences>(res, "safety service");
    return { saved: true, preferences: parsePreferences(body) ?? {} };
  }

  async resolveDevice(deviceId: string): Promise<DeviceOwner> {
    const res = await this.#send(`/companion/devices/${encodeURIComponent(deviceId)}`);
    if (res.status === 404) {
      let detail = "not found";
      try {
        const body = JSON.parse(await res.text()) as { detail?: unknown };
        if (typeof body.detail === "string") detail = body.detail.slice(0, 80);
      } catch {
        // A 404 from something that is not the service — a proxy, a wrong
        // base path. Still a refusal; the log just says less.
      }
      return { found: false, detail };
    }
    const body = await parse<{ device_id?: unknown; uid?: unknown }>(res, "safety service");
    // THE ONE FIELD THIS WHOLE CHECK EXISTS TO LEARN, so it is not cast. A 200
    // without a usable uid is the service misbehaving, and it must not become
    // a session for "undefined".
    if (typeof body?.uid !== "string" || body.uid.trim() === "") {
      throw new Error("safety service resolved a device to no uid");
    }
    return { found: true, uid: body.uid };
  }

  #send(path: string, init: { method?: string; body?: string } = {}): ReturnType<HttpFetch> {
    return this.#fetch(`${this.#base}${path}`, {
      ...init,
      signal: AbortSignal.timeout(this.#timeoutMs),
      headers: {
        "x-companion-key": this.#key,
        accept: "application/json",
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
    });
  }
}

/** Preferences as the service sends them: every field nullable, none required. */
type WirePreferences = {
  preferred_name?: string | null;
  pronouns?: string | null;
  preferred_language?: string | null;
  timezone?: string | null;
  speech_pace?: number | null;
  response_length?: string | null;
  memory_enabled?: boolean | null;
  updated_at?: string | null;
};

/**
 * Null and absent both mean "not set", and both become absent on this side.
 *
 * WHY NOT JUST CAST THE BODY. Everything here ends up either in the system
 * prompt or in a TTS parameter, and the two failure modes are ugly in
 * different ways: a null `preferred_name` reaching the prompt renders the word
 * "null" as somebody's name, and a `speech_pace` of 0 makes the voice stop.
 * The service validates all of this, so none of it should be reachable — which
 * is exactly the argument that was made about every parser that later turned
 * out to be load-bearing.
 *
 * Returns null when nothing survived, so the caller can leave the field off
 * `JsonContext` entirely rather than attaching an empty object.
 */
function parsePreferences(body: WirePreferences | null | undefined): AgentPreferences | null {
  if (!body || typeof body !== "object") return null;

  const out: AgentPreferences = {};
  if (typeof body.preferred_name === "string" && body.preferred_name.trim() !== "") {
    out.preferred_name = body.preferred_name.trim();
  }
  if (typeof body.pronouns === "string" && body.pronouns.trim() !== "") {
    out.pronouns = body.pronouns.trim();
  }
  // Not checked for speakability here. That is gate 1's decision and it is made
  // once, at session open, on reviewed copy — silently dropping the language
  // would turn a refusal the user can hear into a preference that never applied.
  if (typeof body.preferred_language === "string" && body.preferred_language.trim() !== "") {
    out.preferred_language = body.preferred_language.trim();
  }
  if (usableTimezone(body.timezone)) out.timezone = body.timezone!.trim();
  if (typeof body.speech_pace === "number" && Number.isFinite(body.speech_pace)) {
    out.speech_pace = body.speech_pace;
  }
  if (body.response_length === "brief" || body.response_length === "normal") {
    out.response_length = body.response_length;
  }
  if (typeof body.memory_enabled === "boolean") out.memory_enabled = body.memory_enabled;
  if (typeof body.updated_at === "string" && body.updated_at !== "") {
    out.updated_at = body.updated_at;
  }

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * A timezone we can actually format a date in.
 *
 * `get_time` passes this straight to `Intl.DateTimeFormat`, which THROWS on an
 * unrecognised zone — so an unusable value here does not degrade the answer,
 * it turns "what time is it" into a tool error and a spoken apology. The
 * service checks the shape; only this side can check that the runtime's own
 * tz database has heard of it.
 */
function usableTimezone(tz: string | null | undefined): boolean {
  if (typeof tz !== "string" || tz.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

/**
 * The 2xx path, and the one place a status becomes an exception.
 *
 * Everything the caller wanted to handle as data has already returned above, so
 * anything reaching here is genuinely the service misbehaving — and it fails
 * the way every other provider in this package fails, naming who did it.
 */
async function parse<T>(res: Awaited<ReturnType<HttpFetch>>, what: string): Promise<T> {
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} returned HTTP ${res.status}`);
  if (text.trim() === "") return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${what} returned unparseable JSON`);
  }
}
