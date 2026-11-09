/**
 * Whose voice woke the device, and what that is allowed to change.
 *
 * The server half of ADR 0015's W-3, built before any verification model
 * exists — the way W-1 was built before any wake word. The device's verdict on
 * the wake phrase arrives on `wake`; these pin what the server makes of it.
 *
 * Three properties carry the weight, and each fails silently:
 *
 *   - A NON-MATCH WITHHOLDS WRITES AND NOTHING ELSE. The person with a cold is
 *     the one it will misjudge, so help, conversation and every read must be
 *     untouched — and the family must never hear an alarm went unraised
 *     because a voice was hoarse.
 *   - NO VERDICT WITHHOLDS NOTHING. Every device today sends none, and so does
 *     every answer to a reminder. If `unknown` were treated as a non-match,
 *     every dose would escalate to the family.
 *   - A VISITOR'S WORDS NEVER REACH LONG-TERM MEMORY — not as a fact, not in
 *     the episode, not as a mood. That write has no tool call to refuse; it is
 *     the session's own, and it is checked where the session writes.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MemWriteEvent } from "@sp-i/shared/domain/types.ts";
import { attributionOf, parseVoiceVerdict, type VoiceVerdict } from "../src/domain/attribution.ts";
import { openEscalation } from "../src/escalation/ladder.ts";
import { MemoryEscalationStore } from "../src/escalation/memory-escalation-store.ts";
import { emailChannel } from "../src/notify/email.ts";
import type { MailMessage } from "../src/providers/smtp.ts";
import { MemoryScheduleStore } from "../src/scheduler/memory-schedule-store.ts";
import { BUILTIN_TOOLS, forgetThis, recall, rememberThis } from "../src/tools/builtin.ts";
import { EmergencyAlerter } from "../src/tools/emergency.ts";
import { createConfirmMedication } from "../src/tools/medication.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { InMemoryRecentExchanges } from "../src/store/recent-exchanges.ts";
import type { Attribution } from "../src/domain/attribution.ts";
import { createLogVital } from "../src/tools/vitals.ts";
import {
  callsTool,
  fakeHost,
  invocation,
  makeSession,
  says,
  settle,
  testConfig,
  waitFor,
} from "./helpers.ts";

const MATCH: VoiceVerdict = { match: true, score: 0.91, model: "test-model" };
const NOMATCH: VoiceVerdict = { match: false, score: 0.12, model: "test-model" };

/** A long quiet time unless a test asks, so nothing races a sleep. */
function wakeConfig(idleMs = 60_000) {
  return testConfig({
    echoGuard: {
      suppressionWindowMs: 0,
      requireTranscript: true,
      selfEchoThreshold: 0.6,
      halfDuplex: false,
    },
    listening: { idleMs },
  });
}

type Over = Parameters<typeof makeSession>[0];

async function onWake(over: Over = {}) {
  const h = makeSession({ listen: "on_wake", cfg: wakeConfig(), ...over });
  await h.session.start();
  return h;
}

/** Woken with `voice`, the ASR open, ready for an utterance. */
async function wokenBy(voice: VoiceVerdict | null, over: Over = {}) {
  const h = await onWake(over);
  h.session.wake("wake_word", voice);
  h.asr().open();
  return h;
}

function builtins() {
  const tools = new ToolRegistry();
  for (const t of BUILTIN_TOOLS) tools.register(t);
  return tools;
}

/** What the model was handed back for its call to `name`. */
function toolResult(h: ReturnType<typeof makeSession>, name: string): Record<string, unknown> {
  for (const call of h.llm.calls) {
    for (const m of call.messages) {
      if (m.role === "tool" && m.tool_call_id === `call-${name}`) {
        return JSON.parse(m.content) as Record<string, unknown>;
      }
    }
  }
  throw new Error(`no result for ${name}`);
}

/** A mem:writes stream that keeps what it is given. */
function recordingStream() {
  const written: MemWriteEvent[] = [];
  return {
    written,
    stream: {
      append: async (e: MemWriteEvent) => void written.push(e),
      read: async () => [],
      ack: async () => {},
      pendingCount: async () => 0,
      close: async () => {},
    },
  };
}

/** A preference writer that records what reached it. */
function recordingPreferences() {
  const saved: Array<Record<string, unknown>> = [];
  return {
    saved,
    savePreferences: async (_uid: string, patch: Record<string, unknown>) => {
      saved.push(patch);
      return { saved: true as const, preferences: {} };
    },
  };
}

const speakerIs = (speaker: Attribution) => fakeHost({ speaker: () => speaker });

// ── the wire ─────────────────────────────────────────────────────────────────

describe("attribution — the verdict on the wire", () => {
  it("reads a verdict the device sent", () => {
    assert.deepEqual(parseVoiceVerdict({ match: false, score: 0.2, model: " wespeaker-v1 " }), {
      match: false,
      score: 0.2,
      model: "wespeaker-v1",
    });
  });

  it("takes anything malformed as no verdict, never as a non-match", () => {
    // Garbage from a buggy device says nothing about who is speaking. Read as
    // "not them", it would withhold the person's own confirmation.
    for (const raw of [
      undefined,
      null,
      "nomatch",
      { score: 0.1, model: "m" },
      { match: "false", score: 0.1, model: "m" },
      { match: false, score: Number.NaN, model: "m" },
      { match: false, score: Number.POSITIVE_INFINITY, model: "m" },
      { match: false, score: "0.1", model: "m" },
      { match: false, score: 0.1, model: "   " },
      { match: false, score: 0.1 },
    ]) {
      assert.equal(parseVoiceVerdict(raw), null, JSON.stringify(raw));
      assert.equal(attributionOf(parseVoiceVerdict(raw)), "unknown");
    }
  });

  it("keeps a device's model name short, because it is logged", () => {
    assert.equal(
      parseVoiceVerdict({ match: true, score: 1, model: "x".repeat(500) })!.model.length,
      64,
    );
  });
});

// ── the session ──────────────────────────────────────────────────────────────

describe("attribution — a stretch of listening", () => {
  it("is unknown on a device that streams all day, whatever it sends", async () => {
    // Only a woken device has a wake clip to verify.
    const h = makeSession({ cfg: wakeConfig() });
    await h.session.start();
    h.session.wake("wake_word", NOMATCH);
    assert.equal(h.session.speaker, "unknown");
  });

  it("belongs to whoever the device said woke it", async () => {
    assert.equal((await wokenBy(MATCH)).session.speaker, "person");
    assert.equal((await wokenBy(NOMATCH)).session.speaker, "someone_else");
    assert.equal((await wokenBy(null)).session.speaker, "unknown");
  });

  it("changes hands with every wake — the phrase said again is the new speaker's", async () => {
    const h = await wokenBy(MATCH);
    h.session.wake("wake_word", NOMATCH);
    assert.equal(h.session.speaker, "someone_else");
    // A wake with no verdict is a claim too: that nobody could tell.
    h.session.wake("push_to_talk");
    assert.equal(h.session.speaker, "unknown");
  });

  it("keeps the verdict of a wake that arrived before the session opened", async () => {
    const h = makeSession({ listen: "on_wake", cfg: wakeConfig() });
    h.session.wake("wake_word", NOMATCH);
    await h.session.start();
    assert.equal(h.asrs.length, 1, "the deferred wake still opened the ear");
    assert.equal(h.session.speaker, "someone_else");
  });

  it("ends when the ASR sleeps", async () => {
    const h = await onWake({ cfg: wakeConfig(20) });
    h.session.wake("wake_word", NOMATCH);
    h.asr().open();
    await waitFor(() => h.device.control.some((m) => m["type"] === "sleep"), "the sleep");
    assert.equal(h.session.speaker, "unknown");
  });

  it("is not changed by a reminder — speaking one says nothing about who answers", async () => {
    const reminder = { reason: "test_reminder", text: () => "Dawa ka samay ho gaya." };
    const h = await wokenBy(NOMATCH);
    assert.equal((await h.session.speakProactively(reminder)).spoken, true);
    assert.equal(h.session.speaker, "someone_else");
  });

  it("is unknown for the answer to a reminder that woke a sleeping device", async () => {
    // No wake phrase, so no clip, so no verdict — and so nothing withheld,
    // which is what lets "haan, le li" confirm a dose.
    const reminder = { reason: "test_reminder", text: () => "Dawa ka samay ho gaya." };
    const h = await onWake({ cfg: wakeConfig(20) });
    h.session.wake("wake_word", NOMATCH);
    h.asr().open();
    await waitFor(() => h.device.control.some((m) => m["type"] === "sleep"), "the sleep");

    await h.session.speakProactively(reminder);
    assert.equal(h.asrs.length, 2, "the reminder opened the ear");
    assert.equal(h.session.speaker, "unknown");
  });

  it("logs the verdict for calibration, and only when there is one", async () => {
    const h = await wokenBy(NOMATCH);
    const { sid: _sid, ...extra } = h.logs.find((l) => l.msg === "voice attribution")?.extra ?? {};
    assert.deepEqual(extra, {
      trigger: "wake_word",
      attribution: "someone_else",
      model: "test-model",
      score: 0.12,
    });
    assert.equal(
      (await wokenBy(null)).logs.some((l) => l.msg === "voice attribution"),
      false,
    );
  });
});

// ── what a non-match withholds ───────────────────────────────────────────────

describe("attribution — a non-match withholds a dose confirmation", () => {
  async function waitingDose() {
    const escalations = new MemoryEscalationStore();
    await escalations.put(
      openEscalation(
        {
          uid: "u1",
          capability: "medication",
          scheduleId: "s1",
          dueAt: new Date(),
          payload: { label: "blue tablet" },
        },
        new Date(),
      ),
    );
    const tool = createConfirmMedication({
      schedules: new MemoryScheduleStore(),
      escalations,
      maxPerUser: 12,
    });
    return { escalations, tool };
  }

  it("leaves the reminder open, so the ladder carries on", async () => {
    // A false confirmation switches the safety net off; a missing one costs
    // the family a message. ADR 0011's asymmetry.
    const { escalations, tool } = await waitingDose();
    const out = await tool.handler({}, invocation({ host: speakerIs("someone_else") }));
    assert.deepEqual(out, { confirmed: 0, reason: "voice_not_matched" });
    assert.equal(escalations.size, 1);
  });

  it("confirms for the person, and for a voice nobody could check", async () => {
    for (const speaker of ["person", "unknown"] as const) {
      const { escalations, tool } = await waitingDose();
      const out = await tool.handler({}, invocation({ host: speakerIs(speaker) }));
      assert.equal(out["confirmed"], 1, speaker);
      assert.equal(escalations.size, 0, speaker);
    }
  });
});

describe("attribution — a non-match withholds a reading", () => {
  function sink() {
    const recorded: unknown[] = [];
    const tool = createLogVital({
      sink: {
        record: async (_uid, reading) => {
          recorded.push(reading);
          return { ok: true, alerted: false };
        },
        recent: async () => [],
      },
    });
    return { recorded, tool };
  }

  it("stores nothing, and says why", async () => {
    const { recorded, tool } = sink();
    const out = await tool.handler(
      { kind: "heart_rate", value: 72 },
      invocation({ host: speakerIs("someone_else") }),
    );
    assert.deepEqual(out, { logged: false, reason: "voice_not_matched", kind: "heart_rate" });
    assert.deepEqual(recorded, []);
  });

  it("stores it for the person", async () => {
    const { recorded, tool } = sink();
    await tool.handler(
      { kind: "heart_rate", value: 72 },
      invocation({ host: speakerIs("person") }),
    );
    assert.equal(recorded.length, 1);
  });
});

describe("attribution — a non-match withholds a memory", () => {
  it("does not remember a visitor's claim", async () => {
    const kept: string[] = [];
    const host = fakeHost({
      speaker: () => "someone_else",
      rememberFact: (text) => void kept.push(text),
    });
    const out = await rememberThis.handler(
      { text: "Her sister is Meera", kind: "relationship" },
      invocation({ host }),
    );
    assert.deepEqual(out, { remembered: false, reason: "voice_not_matched" });
    assert.deepEqual(kept, []);
  });

  it("does not let a visitor delete what the person said", async () => {
    let asked = 0;
    const host = fakeHost({
      speaker: () => "someone_else",
      forgetFacts: async () => {
        asked += 1;
        return { forgotten: 1, texts: ["x"] };
      },
    });
    const out = await forgetThis.handler({ subject: "my sister" }, invocation({ host }));
    assert.deepEqual(out, { forgotten: 0, reason: "voice_not_matched" });
    assert.equal(asked, 0);
  });

  it("still answers a question from memory — reading is not a write", async () => {
    // ADR 0015 open question 4: gating reads is a privacy protection with a
    // real cost, and it has not been decided. Until it is, nothing changes.
    const host = fakeHost({
      speaker: () => "someone_else",
      recallFacts: async () => [{ text: "Her sister is Meera", score: 0.9 }],
    });
    const out = await recall.handler({ query: "sister" }, invocation({ host }));
    assert.match(JSON.stringify(out), /Meera/);
  });

  it("keeps a visitor's turns out of long-term memory, and still closes the episode", async () => {
    const { written, stream } = recordingStream();
    const h = await wokenBy(NOMATCH, { memStream: stream });
    h.llm.script.push(says("Achha."));
    h.asr().utterance("Meri behen ka naam Meera hai");
    await waitFor(() => h.llm.rounds === 1, "the turn");
    await settle();

    h.session.close("done");
    await settle();
    assert.deepEqual(
      written.map((e) => e.kind),
      ["session_closed"],
      "a visitor's words reached the distiller",
    );
  });

  it("keeps a visitor's turns out of the person's typed chat too", async () => {
    // The bridge is read by the person's phone. A visitor's words reaching it
    // would be the same leak as reaching the distiller, one hop later.
    const kept = async (voice: VoiceVerdict) => {
      const recent = new InMemoryRecentExchanges();
      const h = await wokenBy(voice, { recent });
      h.llm.script.push(says("Achha."));
      h.asr().utterance("Meri behen ka naam Meera hai");
      await waitFor(() => h.llm.rounds === 1, "the turn");
      await settle();
      // The session's own clock, which the harness stops at zero.
      return recent.list("u1", { excludeSids: [], now: new Date(h.clock.now()) }).length;
    };

    assert.equal(await kept(NOMATCH), 0, "a visitor's turn reached the person's chat");
    assert.equal(await kept(MATCH), 1, "the person's own turn should still be kept");
  });

  it("does not let remember_this through the session either", async () => {
    const { written, stream } = recordingStream();
    const h = await wokenBy(NOMATCH, { memStream: stream, tools: builtins() });
    h.llm.script.push(
      callsTool("remember_this", { text: "Her sister is Meera", kind: "relationship" }),
      says("Theek hai."),
    );
    h.asr().utterance("Yaad rakhna, meri behen Meera hai");
    await waitFor(() => h.llm.rounds === 2, "the answer");
    await settle();

    assert.equal(toolResult(h, "remember_this")["remembered"], false);
    assert.deepEqual(written, []);
  });

  it("writes the person's turns as it always has", async () => {
    for (const voice of [MATCH, null]) {
      const { written, stream } = recordingStream();
      const h = await wokenBy(voice, { memStream: stream });
      h.llm.script.push(says("Achha."));
      h.asr().utterance("Meri behen ka naam Meera hai");
      await waitFor(
        () => written.some((e) => e.kind === "turn_completed"),
        `a turn for ${voice?.match}`,
      );
    }
  });
});

describe("attribution — a non-match changes the voice for now, not for good", () => {
  async function asks(voice: VoiceVerdict | null, name: string, args: Record<string, unknown>) {
    const prefs = recordingPreferences();
    const h = await wokenBy(voice, { tools: builtins(), savePreferences: prefs.savePreferences });
    h.llm.script.push(callsTool(name, args), says("Theek hai."));
    h.asr().utterance("suno");
    await waitFor(() => h.llm.rounds === 2, "the answer");
    await settle();
    return { h, saved: prefs.saved, result: toolResult(h, name) };
  }

  it("switches the language for this conversation and does not write it down", async () => {
    const { h, saved, result } = await asks(NOMATCH, "set_language", { language: "en-IN" });
    assert.equal(result["switched"], true);
    assert.equal(result["remembered"], false);
    assert.equal(h.session.state.language, "en-IN", "the live effect still happens");
    assert.deepEqual(saved, []);
  });

  it("slows down for this conversation and does not write it down", async () => {
    const { saved, result } = await asks(NOMATCH, "set_speaking_pace", { change: "slower" });
    assert.ok((result["pace"] as number) < 1);
    assert.equal(result["remembered"], false);
    assert.deepEqual(saved, []);
  });

  it("does not store a name a visitor asked for", async () => {
    const { saved, result } = await asks(NOMATCH, "set_preference", {
      setting: "name",
      value: "Amma",
    });
    assert.deepEqual(result, { updated: false, setting: "name", reason: "voice_not_matched" });
    assert.deepEqual(saved, []);
  });

  it("writes all three down for the person, and for a voice nobody checked", async () => {
    for (const voice of [MATCH, null]) {
      const { saved, result } = await asks(voice, "set_speaking_pace", { change: "slower" });
      assert.equal(result["remembered"], true);
      await waitFor(() => saved.length === 1, "the write");
    }
  });
});

describe("attribution — a non-match never withholds help", () => {
  it("raises the alarm for anybody who calls for it", async () => {
    const mail: MailMessage[] = [];
    const alerter = new EmergencyAlerter({
      channels: [emailChannel(async (m) => void mail.push(m))],
      contacts: [{ name: "Asha", email: "asha@example.invalid" }],
    });
    const h = await wokenBy(NOMATCH, { alerter });
    h.asr().utterance("bachao");
    await waitFor(() => mail.length === 1, "the alert");
  });
});
