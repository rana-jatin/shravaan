/**
 * The ops event union against docs/09 rule 4: no event carries what anybody
 * said or a reading's value.
 *
 * THE RULE IS AN ALLOWLIST, NOT A BLOCKLIST. Every field of every event must
 * be one of the names below, so a new field is a line here that somebody has
 * to write and a reviewer has to read. A blocklist would pass a field called
 * `said`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NO_FORBIDDEN_EVENT_FIELDS,
  OPS_EVENT_TYPES,
  parseEventsServerMessage,
  parseEventsSubscribe,
  parseOpsEvent,
  type OpsEvent,
  type OpsEventType,
} from "../src/events.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "events");

/** `event.degraded.json` is an `event` frame carrying a `degraded` event. */
function fixtures(dir: string): { name: string; parts: string[]; raw: Record<string, unknown> }[] {
  return readdirSync(join(FIXTURES, dir))
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({
      name: f,
      parts: f.replace(/\.json$/, "").split("."),
      raw: JSON.parse(readFileSync(join(FIXTURES, dir, f), "utf8")) as Record<string, unknown>,
    }));
}

/**
 * Every event type, with every field filled in. `Required` means an optional
 * field cannot be left out to slip past the allowlist, and the mapped type
 * means a new event type does not compile until it has a sample here.
 */
const SAMPLES: { [K in OpsEventType]: Required<Extract<OpsEvent, { type: K }>> } = {
  session_opened: {
    type: "session_opened",
    sid: "s-1",
    uid: "u-1",
    resumed: false,
    language: "hi-IN",
  },
  session_closed: { type: "session_closed", sid: "s-1", reason: "device_disconnected", turns: 4 },
  degraded: { type: "degraded", sid: "s-1", key: "asr_failover_active", severity: "shallow" },
  recovered: { type: "recovered", sid: "s-1", key: "asr_failover_active" },
  proactive_spoken: {
    type: "proactive_spoken",
    sid: "s-1",
    purpose: "medication_reminded",
    language: "hi-IN",
  },
  proactive_refused: {
    type: "proactive_refused",
    sid: "s-1",
    purpose: "medication_nudged",
    refusal: "media",
  },
  escalation_step: {
    type: "escalation_step",
    id: "sched-1@2026-11-09T02:30:00.000Z",
    uid: "u-1",
    capability: "medication",
    from: "nudged",
    to: "abandoned",
    attempts: 3,
    reason: "gave_up",
  },
};

/**
 * Identifiers, mechanical codes, counts and flags. Nothing a person said and
 * nothing a sensor measured. Adding to this list is adding to what every
 * operator's screen can see about every person: say why in the event's
 * comment in src/events.ts.
 */
const ALLOWED_FIELDS = new Set([
  "type",
  "sid",
  "uid",
  "id",
  "resumed",
  "language",
  "reason",
  "turns",
  "key",
  "severity",
  "purpose",
  "refusal",
  "capability",
  "from",
  "to",
  "attempts",
]);

test("every field of every event is on the allowlist", () => {
  for (const sample of Object.values(SAMPLES)) {
    for (const field of Object.keys(sample)) {
      assert.ok(ALLOWED_FIELDS.has(field), `${sample.type}.${field} is not on the allowlist`);
    }
  }
});

test("every event type has a sample, and the list of types is the union", () => {
  assert.deepEqual(Object.keys(SAMPLES).sort(), [...OPS_EVENT_TYPES].sort());
});

test("no value in a sample is longer than an identifier needs", () => {
  // A cheap second net: a field that started carrying a sentence would show
  // up here as a long string before anybody read the code.
  for (const sample of Object.values(SAMPLES)) {
    for (const [field, value] of Object.entries(sample)) {
      if (typeof value === "string") assert.ok(value.length <= 64, `${sample.type}.${field}`);
    }
  }
});

test("the compile-time check is wired in", () => {
  // Its value is the type, which tsc checks; this only keeps the import live.
  assert.equal(NO_FORBIDDEN_EVENT_FIELDS, true);
});

test("every server frame parses unchanged, as the type its filename names", () => {
  for (const f of fixtures("server-to-client")) {
    const parsed = parseEventsServerMessage(f.raw);
    assert.ok(parsed, f.name);
    assert.equal(parsed.type, f.parts[0], f.name);
    if (parsed.type === "event") assert.equal(parsed.event.type, f.parts[1], f.name);
    assert.deepEqual(parsed, f.raw, f.name);
  }
});

test("every event type has a fixture", () => {
  const covered = new Set(
    fixtures("server-to-client")
      .filter((f) => f.parts[0] === "event")
      .map((f) => f.parts[1]),
  );
  assert.deepEqual([...covered].sort(), [...OPS_EVENT_TYPES].sort());
});

test("the fixtures obey the allowlist too, snapshot included", () => {
  // A live session adds two of its own: which keys are degraded and since when.
  const sessionFields = new Set([...ALLOWED_FIELDS, "degraded", "since"]);
  for (const f of fixtures("server-to-client")) {
    const parsed = parseEventsServerMessage(f.raw)!;
    if (parsed.type === "event") {
      for (const field of Object.keys(parsed.event)) assert.ok(ALLOWED_FIELDS.has(field), f.name);
    } else {
      for (const s of parsed.sessions) {
        for (const field of Object.keys(s)) assert.ok(sessionFields.has(field), field);
      }
    }
  }
});

test("a client frame parses as a subscribe", () => {
  for (const f of fixtures("client-to-server")) {
    assert.deepEqual(parseEventsSubscribe(f.raw), f.raw, f.name);
  }
  for (const bad of [null, [], { type: "subscribe" }, { type: "subscribe", token: 7 }, "x"]) {
    assert.equal(parseEventsSubscribe(bad), null, JSON.stringify(bad));
  }
});

test("an event from a newer server is ignored, and a field nobody declared is dropped", () => {
  assert.equal(parseOpsEvent({ type: "rebooted", sid: "s-1" }), null);
  assert.deepEqual(parseOpsEvent({ type: "recovered", sid: "s-1", key: "k", text: "hello" }), {
    type: "recovered",
    sid: "s-1",
    key: "k",
  });
});

test("an event missing a field, or with the wrong kind of one, is not an event", () => {
  assert.equal(parseOpsEvent({ type: "recovered", sid: "s-1" }), null);
  assert.equal(parseOpsEvent({ type: "session_closed", sid: "s", reason: "r", turns: "4" }), null);
  assert.equal(parseOpsEvent({ type: "degraded", sid: "s", key: "k", severity: "awful" }), null);
  // The one optional field may be absent, but not the wrong kind.
  const step = { type: "escalation_step", id: "i", uid: "u", capability: "c", from: "a", to: "b" };
  assert.ok(parseOpsEvent({ ...step, attempts: 1 }));
  assert.equal(parseOpsEvent({ ...step, attempts: 1, reason: 3 }), null);
});
