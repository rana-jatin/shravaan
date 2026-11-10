/**
 * The operations view's state, from the /events frames
 * (protocol/src/events.ts). Pure, so no socket is needed.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEventsServerMessage, type OpsEvent } from "@sp-i/protocol/events.ts";
import { applyOpsFrame, describeEvent, EMPTY_OPS } from "../src/ops.ts";

const at = "2026-11-10T04:00:00.000Z";
const event = (e: OpsEvent) => ({ type: "event" as const, at, event: e });

describe("the operations view", () => {
  it("starts from the snapshot and forgets what came before it", () => {
    const before = applyOpsFrame(
      EMPTY_OPS,
      event({ type: "recovered", sid: "s-old", key: "llm_retrying" }),
    );
    const after = applyOpsFrame(before, {
      type: "snapshot",
      sessions: [{ sid: "s-1", uid: "u-1", language: "hi-IN", degraded: [], since: at }],
      capabilities: [],
    });
    assert.deepEqual(after.recent, []);
    assert.deepEqual(
      after.sessions.map((s) => s.sid),
      ["s-1"],
    );
  });

  it("follows a session from opening, through a degradation and back, to closing", () => {
    let ops = applyOpsFrame(
      EMPTY_OPS,
      event({ type: "session_opened", sid: "s-1", uid: "u-1", resumed: false, language: "ta-IN" }),
    );
    ops = applyOpsFrame(
      ops,
      event({ type: "degraded", sid: "s-1", key: "asr_failover_active", severity: "shallow" }),
    );
    ops = applyOpsFrame(
      ops,
      event({ type: "degraded", sid: "s-1", key: "asr_failover_active", severity: "shallow" }),
    );
    assert.deepEqual(ops.sessions[0]!.degraded, ["asr_failover_active"], "once, not twice");

    ops = applyOpsFrame(ops, event({ type: "recovered", sid: "s-1", key: "asr_failover_active" }));
    assert.deepEqual(ops.sessions[0]!.degraded, []);

    ops = applyOpsFrame(
      ops,
      event({ type: "session_closed", sid: "s-1", reason: "idle", turns: 2 }),
    );
    assert.deepEqual(ops.sessions, []);
    assert.equal(ops.recent.length, 5);
    assert.equal(ops.recent[0]!.event.type, "session_closed", "newest first");
  });

  it("keeps the last fifty events and no more", () => {
    let ops = EMPTY_OPS;
    for (let turns = 0; turns < 60; turns++) {
      ops = applyOpsFrame(ops, event({ type: "session_closed", sid: "s", reason: "r", turns }));
    }
    assert.equal(ops.recent.length, 50);
    const newest = ops.recent[0]!.event;
    assert.equal(newest.type === "session_closed" && newest.turns, 59);
  });

  it("can describe every event in the protocol's fixtures", () => {
    const dir = join(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "protocol",
      "fixtures",
      "events",
      "server-to-client",
    );
    for (const f of readdirSync(dir).filter((n) => n.startsWith("event."))) {
      const frame = parseEventsServerMessage(JSON.parse(readFileSync(join(dir, f), "utf8")));
      assert.ok(frame?.type === "event", f);
      assert.ok(describeEvent(frame.event).length > 0, f);
    }
  });
});
