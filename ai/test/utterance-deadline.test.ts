/**
 * D14 — the conversation could get stuck with somebody "still speaking".
 *
 * Two ways in, both reproduced against the default, always-streaming device
 * before they were fixed, and both ending the same way: every reminder refused
 * as `busy` until the person next said something real.
 *
 *   - An utterance that ends with no model turn — a cough that transcribes as
 *     nothing, Deepgram's empty EndOfTurn with no final at all, "help",
 *     "band karo" — never moved the phase out of `user_speaking`.
 *   - A barge-in lands in `interrupted`, and the interrupter's final had no
 *     edge out of it. Their reply ran and drained there, never reaching
 *     `listening`.
 *
 * For a device that waits to be woken it was worse: `listening` is where the
 * ASR goes back to sleep, so the socket stayed open for good.
 *
 * The deadline is a real timer, so these drive it with mock timers rather
 * than waiting eight seconds of wall clock.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { transition } from "../src/domain/turn-state.ts";
import { UTTERANCE_TIMEOUT_MS } from "../src/orchestrator/session-deps.ts";
import { emailChannel } from "../src/notify/email.ts";
import type { MailMessage } from "../src/providers/smtp.ts";
import { EmergencyAlerter } from "../src/tools/emergency.ts";
import { makeSession, says, settle, testConfig } from "./helpers.ts";

const REMINDER = { reason: "test_reminder", text: () => "Dawa ka samay ho gaya." };

type Over = Parameters<typeof makeSession>[0];

async function opened(over: Over = {}) {
  const h = makeSession(over);
  await h.session.start();
  return h;
}

describe("D14 — the machine", () => {
  it("returns to listening from either phase where somebody is talking", () => {
    assert.equal(transition("user_speaking", { type: "turn_skipped" }).phase, "listening");
    assert.equal(transition("interrupted", { type: "turn_skipped" }).phase, "listening");
  });

  it("moves an interrupter's finished sentence on to a turn", () => {
    assert.equal(transition("interrupted", { type: "speech_end", text: "ruko" }).phase, "thinking");
  });

  it("cannot be used to cut across a reply, or to leave a gap", () => {
    for (const phase of ["listening", "thinking", "tool_wait", "speaking", "idle"] as const) {
      assert.equal(transition(phase, { type: "turn_skipped" }).changed, false, phase);
    }
  });
});

describe("D14 — an interruption no longer strands the conversation", () => {
  it("answers the interrupter, then reaches a gap where a reminder can be said", async () => {
    const h = await opened();
    h.llm.script.push(says("Aaj mausam bahut accha hai, dhoop nikli hai."), says("Haan, boliye."));
    h.asr().utterance("mausam kaisa hai");
    await settle();
    h.tts().emitAudio();

    h.asr().partial("ruko ruko");
    assert.equal(h.session.phase, "interrupted");

    h.asr().final("ruko ek baat suno");
    await settle();
    assert.equal(h.llm.rounds, 2, "the interrupter was answered");
    assert.equal(h.session.phase, "speaking");

    h.tts().emitAudio();
    h.tts().emitDone();
    assert.equal(h.session.phase, "listening");

    const r = await h.session.speakProactively(REMINDER);
    assert.equal(r.spoken, true, `refused: ${JSON.stringify(r)}`);
  });
});

describe("D14 — an utterance with nothing to answer", () => {
  it("a cough on Sarvam — an empty final — gives the gap back after the deadline", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await opened();
    h.asr().speechStart();
    h.asr().final("");
    await settle();

    // Not straight away: whether Saaras can send a real final after an empty
    // one is unmeasured (D7), and a skip before it would strand that turn.
    assert.equal(h.session.phase, "user_speaking");
    assert.equal((await h.session.speakProactively(REMINDER)).spoken, false);

    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS);
    assert.equal(h.session.phase, "listening");
    assert.equal((await h.session.speakProactively(REMINDER)).spoken, true);
    assert.ok(
      h.logs.some((l) => l.msg.startsWith("turn skipped") && l.extra["from"] === "user_speaking"),
    );
  });

  it("a cough on Deepgram — speech_end and no final at all — does the same", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await opened();
    h.asr().speechStart();
    h.asr().emit("speech_end");

    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS);
    assert.equal(h.session.phase, "listening");
  });

  it("a barge-in by a sound that transcribes as nothing gives the gap back too", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await opened();
    h.llm.script.push(says("Aaj mausam bahut accha hai."));
    h.asr().utterance("mausam kaisa hai");
    await settle();
    h.tts().emitAudio();
    h.asr().partial("hmm");
    assert.equal(h.session.phase, "interrupted");

    h.asr().final("");
    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS);
    assert.equal(h.session.phase, "listening");
  });

  it("is pushed back by every event — a person still talking never reaches it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await opened();
    h.asr().speechStart();

    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS - 1000);
    h.asr().partial("main soch rahi thi ki");
    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS - 1000);
    h.asr().emit("speech_end");
    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS - 1000);
    h.asr().final("");
    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS - 1000);
    assert.equal(h.session.phase, "user_speaking", "gave up on somebody the ASR still heard");

    t.mock.timers.tick(1000);
    assert.equal(h.session.phase, "listening");
  });

  it("is cleared by a real turn, and never fires into one", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = await opened();
    h.llm.script.push(says("Namaste."));
    h.asr().utterance("namaste");
    await settle();
    assert.equal(h.session.phase, "speaking");

    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS * 3);
    assert.equal(h.session.phase, "speaking");
    assert.equal(
      h.logs.some((l) => l.msg.startsWith("turn skipped")),
      false,
    );
  });

  it("waits out the alarm's own acknowledgement rather than leaving a gap under it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const mail: MailMessage[] = [];
    const alerter = new EmergencyAlerter({
      channels: [emailChannel(async (m) => void mail.push(m))],
      contacts: [{ name: "Asha", email: "asha@example.invalid" }],
    });
    const h = await opened({ alerter });

    h.asr().utterance("bachao");
    for (let i = 0; i < 10 && mail.length === 0; i++) await settle();
    assert.equal(mail.length, 1);
    h.tts().emitAudio(); // "help is on the way", playing

    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS * 2);
    assert.equal(h.session.phase, "user_speaking", "a reminder could have cut across it");

    h.tts().emitDone();
    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS);
    assert.equal(h.session.phase, "listening");
  });
});

describe("D14 — a device that waits to be woken", () => {
  it("goes back to sleep after a cough, instead of staying open for good", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const idleMs = 10_000;
    const h = await opened({ listen: "on_wake", cfg: testConfig({ listening: { idleMs } }) });
    h.session.wake("push_to_talk");
    h.asr().open();

    h.asr().speechStart();
    h.asr().final("");
    t.mock.timers.tick(UTTERANCE_TIMEOUT_MS);
    assert.equal(h.session.phase, "listening");

    t.mock.timers.tick(idleMs);
    assert.ok(h.device.control.some((m) => m["type"] === "sleep"));
    assert.equal(h.asr().closes, 1);
  });
});
