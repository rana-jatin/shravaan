/**
 * "Learn my voice" and "forget my voice": the server half of W-3b.
 *
 * The voiceprint is made on the device and never crosses the socket, so what
 * is pinned here is the choreography around it, and each part fails silently:
 *
 *   - OFFERED ONLY TO A DEVICE THAT CAN DO IT. A companion that offers to learn
 *     a voice on a device that cannot is making a promise with nothing behind
 *     it.
 *   - THE DEVICE STARTS LISTENING ONLY AFTER THE INSTRUCTIONS HAVE PLAYED, and
 *     the ASR sleeps first. Otherwise it learns the companion reading "say Hey
 *     Shravaan three times", and the takes (the wake phrase) go to Sarvam.
 *   - A VISITOR CANNOT ENROL, and anybody can forget. A visitor's voiceprint
 *     would make the person the stranger on their own device.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseEnrolmentReport,
  parseVoiceIdHello,
  type VoiceVerdict,
} from "../src/domain/attribution.ts";
import { VOICE_COPY } from "../src/copy/voice.ts";
import { t } from "../src/i18n/resolve.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { VOICE_TOOLS } from "../src/tools/voice.ts";
import { voiceCapability } from "../src/capabilities/voice.ts";
import { callsTool, makeSession, says, settle, testConfig, waitFor } from "./helpers.ts";

const MATCH: VoiceVerdict = { match: true, score: 0.8, model: "campplus" };
const NOMATCH: VoiceVerdict = { match: false, score: 0.1, model: "campplus" };
const VERIFIES = { enrolled: false, phrase: "Hey Shravaan" };

function voiceTools() {
  const tools = new ToolRegistry();
  for (const spec of VOICE_TOOLS) tools.register(spec);
  return tools;
}

function wakeConfig() {
  return testConfig({
    echoGuard: {
      suppressionWindowMs: 0,
      requireTranscript: true,
      selfEchoThreshold: 0.6,
      halfDuplex: false,
    },
    listening: { idleMs: 60_000 },
  });
}

type Over = Parameters<typeof makeSession>[0];

async function woken(voice: VoiceVerdict | null, over: Over = {}) {
  const h = makeSession({
    listen: "on_wake",
    voiceId: VERIFIES,
    tools: voiceTools(),
    cfg: wakeConfig(),
    ...over,
  });
  await h.session.start();
  h.session.wake("wake_word", voice);
  h.asr().open();
  return h;
}

function offered(h: ReturnType<typeof makeSession>): string[] {
  return (h.llm.calls[0]?.opts.tools ?? []).map((s) => s.function.name);
}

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

const controls = (h: ReturnType<typeof makeSession>) => h.device.control.map((m) => m["type"]);

/** Ask for enrolment, and let the reply giving the instructions finish playing. */
async function asksToEnrol(voice: VoiceVerdict | null = MATCH, over: Over = {}) {
  const h = await woken(voice, over);
  h.llm.script.push(callsTool("enrol_my_voice"), says("Boliye Hey Shravaan, teen baar."));
  h.asr().utterance("meri awaaz pehchaan lo");
  await waitFor(() => h.llm.rounds === 2, "the reply with the instructions");
  await settle();
  return h;
}

// ── the wire ─────────────────────────────────────────────────────────────────

describe("voice id — what the device says", () => {
  it("reads hello.voice_id, and takes anything malformed as a device that does not verify", () => {
    assert.deepEqual(parseVoiceIdHello({ enrolled: true, phrase: " Hey Shravaan " }), {
      enrolled: true,
      phrase: "Hey Shravaan",
    });
    assert.deepEqual(parseVoiceIdHello({ enrolled: false }), { enrolled: false, phrase: null });
    for (const bad of [undefined, null, true, "yes", {}, { enrolled: "true" }]) {
      assert.equal(parseVoiceIdHello(bad), null, JSON.stringify(bad));
    }
  });

  it("reads the device's enrolment reports", () => {
    assert.deepEqual(parseEnrolmentReport({ status: "take", n: 1, of: 3 }), {
      status: "take",
      n: 1,
      of: 3,
    });
    assert.deepEqual(parseEnrolmentReport({ status: "done", takes: 3, weakest_take: 0.7 }), {
      status: "done",
      takes: 3,
    });
    assert.deepEqual(parseEnrolmentReport({ status: "failed", reason: "timeout", takes: 1 }), {
      status: "failed",
      reason: "timeout",
      takes: 1,
    });
    assert.equal(parseEnrolmentReport({ status: "maybe" }), null);
  });
});

// ── offering ─────────────────────────────────────────────────────────────────

describe("voice id — offered only to a device that can verify", () => {
  it("offers both tools to a device that said voice_id", async () => {
    const h = await woken(MATCH);
    h.llm.script.push(says("Haan?"));
    h.asr().utterance("suno");
    await waitFor(() => h.llm.rounds === 1, "a turn");
    assert.deepEqual(offered(h).sort(), ["enrol_my_voice", "forget_my_voice"]);
  });

  it("offers neither to a device that did not, or that streams all day", async () => {
    for (const over of [{ voiceId: null }, { listen: "always" as const }]) {
      const h = makeSession({ voiceId: VERIFIES, tools: voiceTools(), cfg: wakeConfig(), ...over });
      await h.session.start();
      if (over.voiceId === null) h.session.wake("wake_word", null);
      h.asr().open();
      h.llm.script.push(says("Haan?"));
      h.asr().utterance("suno");
      await waitFor(() => h.llm.rounds === 1, "a turn");
      assert.deepEqual(offered(h), [], JSON.stringify(over));
    }
  });

  it("is registered only where a deployment turned enrolment on", () => {
    // Consent for somebody with dementia is ADR 0015 open question 3.
    assert.equal(voiceCapability.isConfigured(testConfig()), false);
    assert.equal(voiceCapability.isConfigured(testConfig({ voiceId: { enrolment: true } })), true);
  });
});

// ── enrolment ────────────────────────────────────────────────────────────────

describe("voice id — enrolment waits for the instructions to be heard", () => {
  it("tells the model the phrase and the count, and asks the device for nothing yet", async () => {
    const h = await asksToEnrol();
    assert.deepEqual(toolResult(h, "enrol_my_voice"), {
      started: true,
      phrase: "Hey Shravaan",
      takes: 3,
      replacing: false,
    });
    assert.ok(!controls(h).includes("enrol_voice"), "asked before the instructions played");
  });

  it("puts the ASR to sleep and then starts the device, once the reply has played", async () => {
    const h = await asksToEnrol();
    const asr = h.asr();
    h.tts().emitDone();
    await waitFor(() => controls(h).includes("enrol_voice"), "enrol_voice");
    const tail = controls(h).slice(-2);
    assert.deepEqual(tail, ["sleep", "enrol_voice"], "the takes would have gone to Sarvam");
    assert.equal(asr.closes, 1, "the ASR was left open for the takes");
    assert.equal(h.device.control.at(-1)?.["takes"], 3);
  });

  it("says it is done, and opens the microphone for whatever comes next", async () => {
    const h = await asksToEnrol();
    h.tts().emitDone();
    await waitFor(() => controls(h).includes("enrol_voice"), "enrol_voice");
    h.session.voiceEnrolment({ status: "take", n: 1, of: 3 });
    h.session.voiceEnrolment({ status: "done", takes: 3 });
    await waitFor(() => controls(h).at(-1) === "listen", "the microphone reopening");
    const said = h.tts().said();
    assert.ok(said.includes(t(VOICE_COPY, "enrolled", h.session.state.language)), said);
  });

  it("apologises for a failure it caused, and not for one the person did", async () => {
    for (const [reason, apologises] of [
      ["timeout", true],
      ["help", false],
      ["interrupted", false],
    ] as const) {
      const h = await asksToEnrol();
      h.tts().emitDone();
      await waitFor(() => controls(h).includes("enrol_voice"), "enrol_voice");
      h.session.voiceEnrolment({ status: "failed", reason, takes: 1 });
      await settle();
      const line = t(VOICE_COPY, "enrol_failed", h.session.state.language);
      assert.equal(h.tts().said().includes(line), apologises, reason);
    }
  });

  it("knows it is replacing a voice once one is enrolled", async () => {
    const h = await asksToEnrol();
    h.tts().emitDone();
    await waitFor(() => controls(h).includes("enrol_voice"), "enrol_voice");
    h.session.voiceEnrolment({ status: "done", takes: 3 });
    await waitFor(() => controls(h).at(-1) === "listen", "listen");
    h.asr().open();
    h.llm.script.push(callsTool("enrol_my_voice", {}, "call-again"), says("Phir se boliye."));
    h.asr().utterance("phir se seekho");
    await waitFor(() => h.llm.rounds === 4, "the second request");
    await settle();
    const again = h.llm.calls
      .flatMap((c) => c.messages)
      .find((m) => m.role === "tool" && m.tool_call_id === "call-again");
    assert.equal((JSON.parse(again!.content) as Record<string, unknown>)["replacing"], true);
  });

  it("will not start a second enrolment while one is waiting", async () => {
    const h = await asksToEnrol();
    h.asr().utterance("aur ek baar");
    h.llm.script.push(callsTool("enrol_my_voice", {}, "call-second"), says("Ek minute."));
    await waitFor(() => h.llm.rounds === 4, "the second request");
    await settle();
    const second = h.llm.calls
      .flatMap((c) => c.messages)
      .find((m) => m.role === "tool" && m.tool_call_id === "call-second");
    assert.deepEqual(JSON.parse(second!.content), {
      started: false,
      reason: "already_enrolling",
    });
  });
});

describe("voice id — a failed enrolment cannot go round and round", () => {
  it("refuses a third try after two enrolments that ended with no voiceprint", async () => {
    // Live, 2026-09-19: each enrolment that ended reopened the microphone on
    // the person saying the phrase, and the model, hearing it, started another.
    const h = await asksToEnrol();
    const ids = ["call-2", "call-3"];
    for (const id of ids) {
      h.tts().emitDone();
      await waitFor(() => controls(h).at(-1) === "enrol_voice", "enrol_voice");
      h.session.voiceEnrolment({ status: "failed", reason: "help", takes: 0 });
      h.session.wake("help_phrase", null);
      h.asr().open();
      const rounds = h.llm.rounds;
      h.llm.script.push(callsTool("enrol_my_voice", {}, id), says("Boliye Hey Shravaan."));
      h.asr().utterance("Hey Shravaan");
      await waitFor(() => h.llm.rounds === rounds + 2, "the model starting again");
      await settle();
    }
    const [second, third] = ids.map((id) => {
      const m = h.llm.calls
        .flatMap((c) => c.messages)
        .find((m) => m.role === "tool" && m.tool_call_id === id);
      return JSON.parse(m!.content) as Record<string, unknown>;
    });
    assert.equal(second!["started"], true);
    assert.deepEqual(third, { started: false, reason: "try_later" });
  });
});

describe("voice id — a visitor cannot enrol, anybody can forget", () => {
  it("refuses enrolment in a voice that is not the person's, and never asks the device", async () => {
    const h = await asksToEnrol(NOMATCH);
    assert.deepEqual(toolResult(h, "enrol_my_voice"), {
      started: false,
      reason: "voice_not_matched",
    });
    h.tts().emitDone();
    await settle();
    assert.ok(!controls(h).includes("enrol_voice"));
  });

  it("enrols when nobody could tell whose voice it was", async () => {
    // `unknown` is every stretch nobody woke with the phrase, and every device
    // before this one had a voiceprint: refusing it would make enrolment
    // impossible to begin.
    const h = await asksToEnrol(null);
    assert.equal(toolResult(h, "enrol_my_voice")["started"], true);
  });

  it("deletes the voiceprint for anyone, and says whether there was one", async () => {
    const h = await woken(NOMATCH);
    h.llm.script.push(callsTool("forget_my_voice"), says("Mita diya."));
    h.asr().utterance("meri awaaz bhool jao");
    await waitFor(() => controls(h).includes("forget_voice"), "forget_voice");
    h.session.voiceForgotten(true);
    await waitFor(() => h.llm.rounds === 2, "the reply");
    assert.deepEqual(toolResult(h, "forget_my_voice"), { forgotten: true, had_voiceprint: true });
  });

  it("knows there is nothing to replace once the voice is forgotten", async () => {
    const h = await woken(MATCH, { voiceId: { enrolled: true, phrase: "Hey Shravaan" } });
    h.llm.script.push(callsTool("forget_my_voice"), says("Mita diya."));
    h.asr().utterance("meri awaaz bhool jao");
    await waitFor(() => controls(h).includes("forget_voice"), "forget_voice");
    h.session.voiceForgotten(true);
    await waitFor(() => h.llm.rounds === 2, "the reply");
    h.llm.script.push(callsTool("enrol_my_voice"), says("Boliye."));
    h.asr().utterance("ab phir se seekho");
    await waitFor(() => h.llm.rounds === 4, "the enrolment request");
    await settle();
    assert.equal(toolResult(h, "enrol_my_voice")["replacing"], false);
  });
});
