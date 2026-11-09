/**
 * Ops events: the bus, and the session and escalation sweep that feed it
 * (docs/09 step 6.2). Which fields an event may carry is tested on the union
 * itself, in protocol/test/events.test.ts; this file holds the producers to
 * emitting the right event at the right moment, once.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OpsEvent } from "@sp-i/protocol/events.ts";
import { createOpsEventBus, type StampedOpsEvent } from "../src/events/bus.ts";
import { openEscalation } from "../src/escalation/ladder.ts";
import { MemoryEscalationStore } from "../src/escalation/memory-escalation-store.ts";
import { EscalationRunner } from "../src/escalation/runner.ts";
import { DEFAULT_LADDER } from "../src/escalation/types.ts";
import { RateLimitError } from "../src/providers/llm-client.ts";
import { makeSession, says, waitFor } from "./helpers.ts";

describe("the ops event bus", () => {
  const opened: OpsEvent = {
    type: "session_opened",
    sid: "s-1",
    uid: "u-1",
    resumed: false,
    language: "hi-IN",
  };

  it("hands every subscriber the event, stamped with the bus's clock", () => {
    const bus = createOpsEventBus({ now: () => Date.parse("2026-11-09T10:00:00.000Z") });
    const a: StampedOpsEvent[] = [];
    const b: StampedOpsEvent[] = [];
    bus.subscribe((e) => a.push(e));
    bus.subscribe((e) => b.push(e));

    bus.emit(opened);

    const expected = [{ at: "2026-11-09T10:00:00.000Z", event: opened }];
    assert.deepEqual(a, expected);
    assert.deepEqual(b, expected);
    assert.equal(bus.subscribers, 2);
  });

  it("stops delivering once a subscriber leaves", () => {
    const bus = createOpsEventBus();
    const got: StampedOpsEvent[] = [];
    const leave = bus.subscribe((e) => got.push(e));
    leave();
    bus.emit(opened);
    assert.deepEqual(got, []);
    assert.equal(bus.subscribers, 0);
  });

  it("logs a listener that throws, and still delivers to the rest", () => {
    const logged: string[] = [];
    const bus = createOpsEventBus({ log: (_level, msg) => void logged.push(msg) });
    const got: StampedOpsEvent[] = [];
    bus.subscribe(() => {
      throw new Error("screen went away");
    });
    bus.subscribe((e) => got.push(e));

    // The producer is a turn loop or a reminder: it must not see this.
    assert.doesNotThrow(() => bus.emit(opened));
    assert.equal(got.length, 1);
    assert.deepEqual(logged, ["ops event listener failed"]);
  });

  it("can be passed around as a bare function", () => {
    const bus = createOpsEventBus();
    const got: StampedOpsEvent[] = [];
    bus.subscribe((e) => got.push(e));
    const { emit } = bus;
    emit(opened);
    assert.equal(got.length, 1);
  });
});

describe("what a session reports", () => {
  function watched(over: Parameters<typeof makeSession>[0] = {}) {
    const events: OpsEvent[] = [];
    const h = makeSession({ events: (e) => void events.push(e), ...over });
    return { ...h, events };
  }

  it("opens, speaks a reminder, is refused one, and closes", async () => {
    const h = watched();
    await h.session.start();
    await h.session.speakProactively({ reason: "medication_reminded", text: () => "Dawa." });
    h.tts().emitDone();
    h.asr().speechStart();
    await h.session.speakProactively({ reason: "medication_nudged", text: () => "Dawa?" });
    h.session.close("device_disconnected");

    const sid = h.session.sid;
    assert.deepEqual(h.events, [
      { type: "session_opened", sid, uid: "u1", resumed: false, language: "hi-IN" },
      { type: "proactive_spoken", sid, purpose: "medication_reminded", language: "hi-IN" },
      { type: "proactive_refused", sid, purpose: "medication_nudged", refusal: "busy" },
      { type: "session_closed", sid, reason: "device_disconnected", turns: 0 },
    ]);
  });

  it("reports a degradation once, and its recovery once", async () => {
    const h = watched();
    await h.session.start();
    h.llm.script.push(new RateLimitError("429"), new RateLimitError("429"), says("Theek hai."));
    h.asr().final("Kya haal hai?");
    await waitFor(() => h.events.some((e) => e.type === "recovered"), "the retry to clear");

    const sid = h.session.sid;
    assert.deepEqual(
      h.events.filter((e) => e.type === "degraded" || e.type === "recovered"),
      [
        { type: "degraded", sid, key: "llm_retrying", severity: "shallow" },
        { type: "recovered", sid, key: "llm_retrying" },
      ],
    );
  });

  it("says nothing of a session that closed before it opened", async () => {
    // A device that hangs up while its session is still reading the store.
    // A screen told it opened would show it live forever.
    const h = watched();
    const starting = h.session.start();
    h.session.close("device_disconnected");
    await starting;
    assert.deepEqual(h.events, []);
  });

  it("never carries what was said", async () => {
    const h = watched();
    await h.session.start();
    await h.session.speakProactively({
      reason: "medication_reminded",
      text: () => "Neeli goli ka samay",
    });
    h.session.close("device_disconnected");
    assert.doesNotMatch(JSON.stringify(h.events), /Neeli|goli/);
  });
});

describe("what the escalation sweep reports", () => {
  const DUE = new Date("2026-09-06T02:30:00.000Z");
  const occurrence = {
    uid: "u-anand",
    capability: "medication",
    scheduleId: "sched-blue",
    dueAt: DUE,
    payload: { label: "the blue tablet" },
  };

  function runner() {
    const store = new MemoryEscalationStore();
    const events: OpsEvent[] = [];
    let now = DUE.getTime() + 30_000;
    const r = new EscalationRunner({
      store,
      now: () => now,
      events: (e) => void events.push(e),
      handlers: new Map([
        [
          "medication",
          {
            ladder: DEFAULT_LADDER,
            speak: async () => ({ spoken: true }),
            notify: async () => ({ delivered: true }),
          },
        ],
      ]),
    });
    return { r, store, events, at: (minutes: number) => (now = DUE.getTime() + minutes * 60_000) };
  }

  it("reports a change of rung, and not a sweep that moved nothing", async () => {
    const { r, store, events, at } = runner();
    await store.put(openEscalation(occurrence, DUE));

    await r.sweep();
    at(5);
    await r.sweep(); // too soon to nudge

    const id = `sched-blue@${DUE.getTime()}`;
    assert.deepEqual(events, [
      {
        type: "escalation_step",
        id,
        uid: "u-anand",
        capability: "medication",
        from: "pending",
        to: "reminded",
        attempts: 1,
      },
    ]);
  });

  it("reports settling, from whichever rung it was on", async () => {
    const { r, store, events } = runner();
    await store.put(openEscalation(occurrence, DUE));
    await r.sweep();
    events.length = 0;

    await r.acknowledge("u-anand");

    assert.equal(events.length, 1);
    const step = events[0]!;
    assert.equal(step.type, "escalation_step");
    assert.equal(step.type === "escalation_step" && step.from, "reminded");
    assert.equal(step.type === "escalation_step" && step.to, "acknowledged");
    assert.equal(step.type === "escalation_step" && step.reason, "answered");
  });

  it("reports giving up, which is the one an operator most needs to see", async () => {
    const { r, store, events, at } = runner();
    await store.put(openEscalation(occurrence, DUE));
    await r.sweep();
    at(DEFAULT_LADDER.abandonAfterMinutes + 1);
    events.length = 0;

    await r.sweep();

    const last = events.at(-1)!;
    assert.equal(last.type === "escalation_step" && last.to, "abandoned");
    assert.doesNotMatch(JSON.stringify(events), /blue tablet/);
  });
});
