/**
 * The orchestrator, driven end to end against fakes.
 *
 * THE FIRST TESTS `Session` HAS EVER HAD. Until the provider seam landed
 * (`makeAsr` / `makeTts` / `makeLlm` on SessionDeps), constructing one opened
 * live WebSockets to Sarvam, so the turn loop, barge-in, the filler policy and
 * the echo-guard lifecycle were exercised only by hand — which is why four of
 * the eight entries in docs/07-defect-register.md live in this one file.
 *
 * ⚠ SOME ASSERTIONS HERE PIN BEHAVIOUR THAT IS KNOWN TO BE WRONG.
 *
 * They are marked `D2` / `D3` / `D4` after the defect register, and each one
 * states what SHOULD happen next to it. That is deliberate: characterising the
 * bug first means the fix arrives as a diff where the assertion flips, rather
 * than as a change nobody can see. Do not "fix" one of these assertions to match
 * new behaviour without also deleting the note and closing the defect.
 *
 * No network, no credentials, no real clocks on the retry path.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveCopy } from "../src/copy/refusals.ts";
import { resolveFiller } from "../src/copy/fillers.ts";
import { resolveRespondIn } from "../src/domain/languages.ts";
import type { HealthSnapshot } from "../src/domain/vitals.ts";
import { SYSTEM_PROMPT } from "../src/orchestrator/session.ts";
import { RateLimitError } from "../src/providers/llm-client.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import {
  callsTool,
  makeSession,
  manualClock,
  says,
  settle,
  testConfig,
  waitFor,
} from "./helpers.ts";

/** Open a session and let `start()` finish. */
async function opened(over: Parameters<typeof makeSession>[0] = {}) {
  const h = makeSession(over);
  await h.session.start();
  return h;
}

describe("session — opening", () => {
  it("opens a voice and an ear", async () => {
    const h = await opened();

    assert.equal(h.ttss.length, 1);
    assert.equal(h.asrs.length, 1);
    assert.equal(h.tts().connects, 1);
    assert.equal(h.asr().connects, 1);
  });

  it("asks the default ASR to auto-detect rather than pinning the seed", async () => {
    const h = await opened();
    const spec = h.asr().spec;

    // The whole product is built on free per-turn language switching, which only
    // works while the socket is not pinned to one language.
    assert.ok(spec.provider === "sarvam");
    assert.equal(spec.opts.languageCode, "auto");
    assert.equal(spec.opts.mode, "codemix");
  });

  it("seeds the language from the locale hint over the configured default", async () => {
    const h = await opened({ localeHint: "ta-IN" });

    assert.equal(h.session.state.language, "ta-IN");
    assert.equal(h.session.state.language_source, "context");
    assert.equal(h.tts().opts.languageCode, "ta-IN");
  });

  it("prefers a remembered language over the locale hint", async () => {
    const h = await opened({
      localeHint: "ta-IN",
      profile: {
        uid: "u1",
        distilled_at: new Date().toISOString(),
        facts: [],
        open_threads: [],
        recent_episodes: [],
        preferred_language: "bn-IN",
      },
    });

    assert.equal(h.session.state.language, "bn-IN");
    assert.equal(h.session.state.language_source, "profile");
  });

  it("falls back to the configured seed when nothing is known", async () => {
    const h = await opened();

    assert.equal(h.session.state.language, "hi-IN");
    assert.equal(h.session.state.language_source, "default");
    assert.equal(h.session.resumed, false);
  });

  it("says nothing to the device until there is something to say", async () => {
    const h = await opened();

    assert.deepEqual(h.device.audio, []);
    assert.deepEqual(h.device.control, []);
  });
});

describe("session — gate 1", () => {
  it("refuses an unspeakable seed before any ear is opened", async () => {
    const h = await opened({ localeHint: "fr-FR" });

    // The point of gate 1: refusing here costs nothing and saves a socket
    // against a 20-connection ceiling.
    assert.equal(h.asrs.length, 0, "no ASR socket should be opened for a refusal");
    assert.equal(h.ttss.length, 1, "a voice is opened purely to apologise");
  });

  it("speaks the refusal rather than closing in silence", async () => {
    const h = await opened({ localeHint: "fr-FR" });

    // Nothing is known about this user, so the refusal is spoken in the head of
    // the configured ladder — which is guaranteed speakable at load.
    const spokenIn = resolveRespondIn({});
    assert.equal(h.tts().opts.languageCode, spokenIn);
    assert.deepEqual(h.tts().spoken, [resolveCopy("gate.unsupported_language", spokenIn).text]);
    assert.equal(h.tts().flushes, 1, "a refusal that is never flushed is silence");
  });
});

describe("session — a turn", () => {
  it("runs a transcript through the model and speaks the answer", async () => {
    const h = await opened();
    h.llm.script.push(says("Main theek hoon."));

    h.asr().final("Aap kaise ho?");
    await waitFor(() => h.tts().spoken.length > 0, "a reply");

    assert.deepEqual(h.tts().spoken, ["Main theek hoon."]);
    assert.equal(h.tts().flushes, 1);
  });

  it("opens the window with the shipped system prompt", async () => {
    const h = await opened();
    h.asr().final("Namaste");
    await waitFor(() => h.llm.rounds > 0, "an LLM call");

    const first = h.llm.calls[0]!.messages[0]!;
    assert.equal(first.role, "system");
    assert.ok(
      first.content.startsWith(SYSTEM_PROMPT),
      "the system message must lead with the prompt byte-identically, or Sarvam's cached-input tier never applies",
    );
  });

  it("records both halves of the exchange", async () => {
    const h = await opened();
    h.llm.script.push(says("Bahut achha."));

    h.asr().final("Sab theek hai.");
    await waitFor(() => h.session.turns.length >= 2, "both turns recorded");

    // Newest first, as stored.
    assert.equal(h.session.turns[0]!.role, "agent");
    assert.equal(h.session.turns[0]!.text, "Bahut achha.");
    assert.equal(h.session.turns[1]!.role, "user");
    assert.equal(h.session.turns[1]!.text, "Sab theek hai.");
    assert.equal(h.session.state.turn_no, 1);
  });

  it("ignores an empty final rather than spending a request on it", async () => {
    const h = await opened();

    h.asr().final("   ");
    await settle();

    assert.equal(h.llm.rounds, 0);
    assert.equal(h.session.state.turn_no, 0);
  });

  it("forwards device audio to the ear", async () => {
    const h = await opened();
    h.session.pushAudio(Buffer.alloc(320, 7));

    assert.equal(h.asr().sent.length, 1);
    assert.equal(h.asr().sent[0]!.length, 320);
  });
});

describe("session — the echo guard lifecycle", () => {
  it("arms suppression when sound leaves for the device, not when the model finishes", async () => {
    const h = await opened();
    h.llm.script.push(says("Ek minute."));

    h.asr().utterance("Suno");
    await waitFor(() => h.tts().spoken.length > 0, "a reply");

    // Text has been handed to Bulbul, but nothing has been heard yet.
    assert.deepEqual(h.device.audio, []);
    assert.equal(h.session.state.agent_speaking, true);

    h.tts().emitAudio();
    assert.equal(h.device.audio.length, 1, "audio must reach the device");
  });

  it("disarms when synthesis is complete and there is nothing left to play", async () => {
    const h = await opened();
    h.llm.script.push(says("Theek hai."));

    h.asr().utterance("Suno");
    await waitFor(() => h.tts().spoken.length > 0, "a reply");
    h.tts().emitAudio();
    h.tts().emitDone();

    assert.equal(h.session.state.agent_speaking, false);
    // Back to listening, not idle: the session is still very much open.
    assert.equal(h.session.phase, "listening");
  });
});

/**
 * Bulbul's `done` means it has finished SYNTHESISING. Measured live on
 * 2026-09-19: 4.7 s of reply, all of it sent within 0.9 s. The reply is over
 * when the device has PLAYED it, and until then the echo guard has echo to
 * guard against and the person has not heard the question yet.
 */
describe("session — a reply is over when the device has played it", () => {
  /** `ms` of TTS audio at the configured rate. */
  const audio = (ms: number) => Buffer.alloc((testConfig().audio.ttsSampleRate * 2 * ms) / 1000);
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("stays speaking after `done` until the audio sent has had time to play", async () => {
    const h = await opened();
    h.llm.script.push(says("Theek hai."));
    h.asr().utterance("Suno");
    await waitFor(() => h.tts().spoken.length > 0, "a reply");

    h.tts().emit("audio", audio(200));
    h.tts().emitDone();
    await pause(100);

    assert.equal(h.session.phase, "speaking", "called over with half the reply unplayed");
    assert.equal(h.session.state.agent_speaking, true);
    await waitFor(() => h.session.phase === "listening", "the end of playback");
  });

  /** A turn whose tool waits for `finish`, so the filler is spoken first. */
  async function fillerThenReply() {
    let finish = (): void => undefined;
    const tools = new ToolRegistry().register({
      name: "look_up",
      description: "Look something up",
      parameters: { type: "object", properties: {} },
      filler_threshold_ms: 0,
      handler: () => new Promise((r) => (finish = () => r({ found: true }))),
    });
    const h = await opened({ tools });
    h.llm.script.push(callsTool("look_up"), says("Mil gaya."));
    h.asr().utterance("Dekho zara");
    await waitFor(() => h.tts().spoken.length === 1, "the filler");
    const reply = async () => {
      finish();
      await waitFor(() => h.tts().spoken.includes("Mil gaya."), "the reply");
      assert.equal(h.session.phase, "speaking");
    };
    return { h, reply };
  }

  it("does not let a filler's end cut short the reply that follows it", async () => {
    // The filler's `done` sets a drain for when the FILLER has played. By then
    // the reply can be `speaking` with none of its audio back yet.
    const { h, reply } = await fillerThenReply();
    h.tts().emit("audio", audio(100));
    h.tts().emitDone();
    await reply();

    await pause(200);
    assert.equal(h.session.phase, "speaking", "the reply was called over before it was heard");

    h.tts().emit("audio", audio(50));
    h.tts().emitDone();
    await waitFor(() => h.session.phase === "listening", "the end of the reply");
  });

  it("nor when the reply's text reached Bulbul before the filler's `done` came back", async () => {
    // Bulbul works through its input in order, so the reply can be queued
    // behind the filler: its text goes out first, its audio after the `done`.
    const { h, reply } = await fillerThenReply();
    h.tts().emit("audio", audio(100));
    await reply();
    h.tts().emitDone();
    h.tts().emit("audio", audio(400));

    await pause(200);
    assert.equal(h.session.phase, "speaking", "the reply was called over while it played");

    h.tts().emitDone();
    await waitFor(() => h.session.phase === "listening", "the end of the reply");
  });

  it("starts the next reply's clock afresh after a barge-in", async () => {
    // The device dropped the rest of the first reply. Counting it would leave
    // the second one `speaking` for as long as the first would have played.
    const h = await opened();
    h.llm.script.push(says("Pehli baat yeh hai."), says("Haan, boliye."));
    h.asr().utterance("Batao");
    await waitFor(() => h.tts().spoken.length > 0, "a reply");

    h.tts().emit("audio", audio(600));
    h.asr().speechStart();
    h.asr().partial("ruko ek minute");
    await waitFor(() => h.device.control.some((m) => m["type"] === "clear_audio"), "the barge-in");
    h.asr().final("ruko ek minute");
    await waitFor(() => h.tts().spoken.includes("Haan, boliye."), "the second reply");

    h.tts().emit("audio", audio(50));
    h.tts().emitDone();
    await pause(250);
    assert.equal(h.session.phase, "listening", "still waiting out a reply the device threw away");
  });
});

describe("session — barge-in", () => {
  /** Drive a reply to the point where the user cuts in between two clauses. */
  async function speaking() {
    const h = await opened();
    h.llm.script.push([
      { type: "text", text: "Pehli baat yeh hai. " },
      { type: "text", text: "Doosri baat yeh hai." },
    ]);

    h.llm.beforeChunk = (i) => {
      if (i !== 1) return;
      // Audio is already flowing by the time the interruption lands, which is
      // what arms the guard — a bare VAD trigger while silent is not a barge-in.
      h.tts().emitAudio();
      h.asr().partial("nahi nahi ruko");
    };

    h.asr().utterance("Batao");
    await waitFor(() => h.device.control.length > 0, "a barge-in");
    return h;
  }

  it("tells the device to drop what it is holding", async () => {
    const h = await speaking();

    assert.deepEqual(h.device.control, [{ type: "clear_audio" }]);
  });

  it("abandons the rest of the reply", async () => {
    const h = await speaking();
    await settle();

    assert.deepEqual(
      h.tts().spoken,
      ["Pehli baat yeh hai."],
      "the second clause was interrupted and must never be synthesised",
    );
  });

  it("records what the user actually heard, marked interrupted", async () => {
    const h = await speaking();
    await waitFor(() => h.session.turns.length >= 2, "the interrupted turn");

    const agent = h.session.turns[0]!;
    assert.equal(agent.role, "agent");
    assert.equal(agent.interrupted, true);
  });

  it("D2: audio from the abandoned turn still reaches the device", async () => {
    const h = await speaking();
    const before = h.device.audio.length;

    // Bulbul keeps synthesising text it was already handed, and there is no
    // documented cancel on that socket. Today every frame is forwarded
    // unconditionally, so the device clears its buffer and then receives the
    // tail of the sentence the user just interrupted.
    h.tts().emitAudio();

    assert.equal(
      h.device.audio.length,
      before + 1,
      "D2 is live: this assertion is the defect, not the intent",
    );
    assert.equal(h.tts().cleared, 0, "clearQueue() is still called from nowhere");

    // The stray frame also RE-ARMS the echo guard, which is the half that
    // actually costs the user something. The guard is private, so prove it from
    // the outside: with suppression re-armed against a now-EMPTY correlation
    // buffer, the next thing the user says is re-evaluated as a possible
    // interruption and commits a second barge-in.
    h.asr().partial("main keh raha tha");
    assert.equal(
      h.device.control.length,
      2,
      "a second clear_audio proves the abandoned tail put the guard back on",
    );

    // WHEN D2 IS FIXED: a turn epoch captured when the turn starts speaking and
    // compared on every frame. The frame is dropped, so the device count stays
    // put, the guard stays disarmed (one clear_audio, not two), and
    // #commitBargeIn calls clearQueue(). See docs/07-defect-register.md D2.
  });

  it("does not interrupt itself when its own voice comes back", async () => {
    const h = await opened();
    h.llm.script.push([
      { type: "text", text: "Aapki dawai saade aath baje hai. " },
      { type: "text", text: "Yaad rakhiyega." },
    ]);

    h.llm.beforeChunk = (i) => {
      if (i !== 1) return;
      h.tts().emitAudio();
      // Our own words, leaking back through an open-air mic. This is the signal
      // no energy-based method has access to.
      h.asr().partial("aapki dawai saade aath baje hai");
    };

    h.asr().utterance("Dawai kab hai?");
    await waitFor(() => h.tts().flushes > 0, "the full reply");

    assert.deepEqual(h.device.control, [], "self-echo must never clear playback");
    assert.equal(h.tts().spoken.length, 2, "the reply must run to completion");
  });
});

describe("session — tools", () => {
  /** A registry with one deliberately slow tool. */
  function slowRegistry(calls: string[] = []) {
    return new ToolRegistry().register({
      name: "look_up",
      description: "Look something up",
      parameters: { type: "object", properties: {} },
      filler_threshold_ms: 0,
      handler: async () => {
        calls.push("look_up");
        await new Promise((r) => setTimeout(r, 5));
        return { found: true };
      },
    });
  }

  it("runs the call, feeds the result back, and speaks the answer", async () => {
    const called: string[] = [];
    const h = await opened({ tools: slowRegistry(called) });
    h.llm.script.push(callsTool("look_up"), says("Mil gaya."));

    h.asr().final("Dekho zara");
    await waitFor(() => h.tts().spoken.includes("Mil gaya."), "the answer");

    assert.deepEqual(called, ["look_up"]);
    assert.equal(h.llm.rounds, 2, "one round to call, one to answer");

    // The result must come back as a tool message or the model answers blind.
    const toolMsg = h.llm.calls[1]!.messages.at(-1)!;
    assert.equal(toolMsg.role, "tool");
    assert.equal(toolMsg.content, JSON.stringify({ found: true }));
  });

  it("offers the tool schemas to the model", async () => {
    const h = await opened({ tools: slowRegistry() });
    h.llm.script.push(says("Haan ji."));

    h.asr().final("Suno");
    await waitFor(() => h.llm.rounds > 0, "an LLM call");

    const opts = h.llm.calls[0]!.opts;
    assert.equal(opts.tools?.length, 1);
    assert.equal(opts.tools?.[0]!.function.name, "look_up");
    assert.equal(opts.toolChoice, "auto");
  });

  it("fills the silence when the model makes us wait", async () => {
    const h = await opened();
    // Two failures, then an answer. Under manualClock the retry schedule is the
    // deterministic worst case — 250 ms, then 500 ms — and the filler is spoken
    // on the second, the first time cumulative silence crosses 600 ms.
    h.llm.script.push(
      new RateLimitError("429"),
      new RateLimitError("429"),
      says("Maaf kijiye, ab bataata hoon."),
    );

    h.asr().final("Kya haal hai?");
    await waitFor(() => h.tts().spoken.length >= 2, "filler then answer");

    assert.equal(h.tts().spoken[0], resolveFiller("hi-IN", 0));
    assert.equal(h.tts().spoken[1], "Maaf kijiye, ab bataata hoon.");
    assert.equal(h.clock.elapsed(), 750, "no wall-clock time was spent waiting");

    // Two retries went through the ledger, and the turn that worked cleared it —
    // recovery is as reportable as failure, or the ledger only ever grows.
    assert.equal(h.logs.filter((l) => l.msg === "llm retry").length, 2);
    assert.ok(h.logs.some((l) => l.msg === "recovered" && l.extra["key"] === "llm_retrying"));
    assert.deepEqual(h.session.degraded, []);
  });

  it("D3: a retry filler and a tool filler still stack", async () => {
    const h = await opened({ tools: slowRegistry() });
    h.llm.script.push(
      new RateLimitError("429"),
      new RateLimitError("429"),
      callsTool("look_up"),
      says("Ho gaya."),
    );

    h.asr().final("Dekho zara");
    await waitFor(() => h.tts().spoken.includes("Ho gaya."), "the answer");

    // The retry filler does not set #roundSpoke, and #roundSpoke is then
    // overwritten from the round's own text before tools run — so the tool
    // filler fires as though nothing had been said. The user hears "One
    // moment." followed by "Let me check.", which reads as a stutter rather
    // than as patience.
    assert.deepEqual(h.tts().spoken.slice(0, 2), [
      resolveFiller("hi-IN", 0),
      resolveFiller("hi-IN", 1),
    ]);
    assert.equal(h.tts().spoken.length, 3, "two fillers and the answer");

    // WHEN D3 IS FIXED: track "anything already spoken this turn" as its own
    // flag that the retry filler also sets, and OR it in rather than assigning.
    // This becomes one filler followed by "Ho gaya."
  });
});

describe("session — ASR failover", () => {
  /** Failover configured, and a language the standby actually covers. */
  function failoverConfig() {
    return testConfig({
      asrFailover: { enabled: true },
      deepgram: { apiKey: "dg-test-key" },
      echoGuard: {
        suppressionWindowMs: 0,
        requireTranscript: true,
        selfEchoThreshold: 0.6,
        halfDuplex: false,
      },
    });
  }

  /**
   * The reopen between two drops is a real timer, so its jitter is real waiting.
   * `rand: 0` collapses full jitter to zero delay — the ladder's ORDER is what
   * these tests are about, and how long it waits is pinned in asr-reopen.test.ts.
   */
  function failoverSession(over: Parameters<typeof makeSession>[0] = {}) {
    return opened({ cfg: failoverConfig(), clock: manualClock(() => 0), ...over });
  }

  it("reconnects once before relocating a user's audio out of the country", async () => {
    const h = await failoverSession();

    h.asr().dropSocket(4000);
    await waitFor(() => h.asrs.length === 2, "the reopen");

    // One transient close is a network blip, not a compliance decision: a
    // failover moves a user's voice out of India, because Deepgram publishes no
    // India region. We try Sarvam again first.
    assert.equal(h.asr().provider, "sarvam");
    assert.equal(h.session.state.asr_provider, "sarvam");
    assert.equal(h.session.degraded.includes("asr_failover_active"), false);
  });

  it("moves to the standby once Sarvam will not come back", async () => {
    const h = await failoverSession();

    h.asr().dropSocket(4000);
    await waitFor(() => h.asrs.length === 2, "the reopen");
    h.asr().dropSocket(4000);
    await waitFor(() => h.asrs.length === 3, "the failover");

    const spec = h.asr().spec;
    assert.ok(spec.provider === "deepgram" && spec.model !== "nova-3", "Hindi stays on Flux");
    assert.equal(spec.opts.languageHint, "hi", "Flux wants a bare primary subtag");
    assert.equal(h.session.state.asr_provider, "deepgram");
    assert.ok(h.session.degraded.includes("asr_failover_active"));
  });

  it("D4: a language switch never reaches the standby", async () => {
    const h = await failoverSession();
    h.llm.script.push(says("Sure."));

    h.asr().dropSocket(4000);
    await waitFor(() => h.asrs.length === 2, "the reopen");
    h.asr().dropSocket(4000);
    await waitFor(() => h.asrs.length === 3, "the failover");

    const standby = h.asr();
    assert.equal(standby.provider, "deepgram");

    // The user switches Hindi -> English. Both are speakable, so the session
    // follows them — and these two are the ONLY languages the standby covers,
    // so this is exactly the scenario it exists for.
    standby.final("What time is it?", "en-IN", 0.99);
    await waitFor(() => h.session.state.language === "en-IN", "the language switch");

    // The voice is told.
    assert.deepEqual(h.tts().reconfigures.at(-1), { languageCode: "en-IN" });

    // The ear is not, so Flux stays pinned to `hi` for the rest of the session.
    assert.deepEqual(standby.languageUpdates, [], "D4 is live: this is the defect");

    // WHEN D4 IS FIXED: #setLanguage calls updateLanguage("en") on the standby
    // ONLY — see the test below for the half that must not change.
  });

  /** ADR 0020: Nova-3 hears the nine Flux cannot, once a deployment names them. */
  function novaSession(localeHint: string, languages: string[]) {
    return opened({
      cfg: testConfig({
        asrFailover: { enabled: true, languages },
        deepgram: { apiKey: "dg-test-key" },
        echoGuard: {
          suppressionWindowMs: 0,
          requireTranscript: true,
          selfEchoThreshold: 0.6,
          halfDuplex: false,
        },
      }),
      clock: manualClock(() => 0),
      localeHint,
    });
  }

  async function failOver(h: Awaited<ReturnType<typeof opened>>): Promise<void> {
    h.asr().dropSocket(4000);
    await waitFor(() => h.asrs.length === 2, "the reopen");
    h.asr().dropSocket(4000);
  }

  it("fails a Tamil session over to Nova-3, multilingual, when Tamil is enabled", async () => {
    const h = await novaSession("ta-IN", ["hi-IN", "en-IN", "ta-IN"]);
    await failOver(h);
    await waitFor(() => h.asrs.length === 3, "the failover");

    const spec = h.asr().spec;
    assert.ok(spec.provider === "deepgram" && spec.model === "nova-3");
    assert.equal(spec.opts.language, "multi", "so a switch away from Tamil is still heard");
    assert.ok(h.session.degraded.includes("asr_failover_active"));
  });

  it("pins Nova-3 to Malayalam, which its multilingual mode does not include", async () => {
    const h = await novaSession("ml-IN", ["ml-IN"]);
    await failOver(h);
    await waitFor(() => h.asrs.length === 3, "the failover");

    const spec = h.asr().spec;
    assert.ok(spec.provider === "deepgram" && spec.model === "nova-3");
    assert.equal(spec.opts.language, "ml");
  });

  it("reopens the standby with the same ear when Nova-3 drops", async () => {
    const h = await novaSession("ta-IN", ["ta-IN"]);
    await failOver(h);
    await waitFor(() => h.asrs.length === 3, "the failover");
    h.asr().dropSocket(1011);
    await waitFor(() => h.asrs.length === 4, "the standby's reopen");

    const spec = h.asr().spec;
    assert.ok(spec.provider === "deepgram" && spec.model === "nova-3", "not back to Sarvam");
  });

  it("goes deaf rather than fail over a language the deployment left out", async () => {
    // Nova-3 can hear Tamil; the default plan is Hindi and English only.
    const h = await novaSession("ta-IN", ["hi-IN", "en-IN"]);
    // With no standby the ladder reopens Sarvam until it gives up.
    for (let i = 0; i < 12 && !h.session.degraded.includes("asr_unavailable"); i++) {
      const before = h.asrs.length;
      h.asr().dropSocket(4000);
      await waitFor(
        () => h.asrs.length > before || h.session.degraded.includes("asr_unavailable"),
        "a reopen or giving up",
      );
    }
    assert.ok(h.session.degraded.includes("asr_unavailable"), "lost hearing");
    assert.ok(h.asrs.every((a) => a.provider === "sarvam"));
  });

  it("leaves the Sarvam socket on auto when the language changes", async () => {
    const h = await opened();
    h.llm.script.push(says("Sure."));

    h.asr().final("What time is it?", "en-IN", 0.99);
    await waitFor(() => h.session.state.language === "en-IN", "the language switch");

    assert.deepEqual(
      h.asr().languageUpdates,
      [],
      "pinning the default provider would disable the per-turn switching the product is built on",
    );
  });
});

describe("session — losing a dependency", () => {
  it("announces the outage once, however many times it is reported", async () => {
    const h = await opened();

    h.tts().emitUnavailable(new Error("bulbul unreachable after 5 attempts"));
    await settle();
    assert.ok(h.session.degraded.includes("tts_unavailable"));

    // A Bulbul outage takes the TTS socket down, which drops the reply path,
    // which looks like a second failure. A naive implementation apologises
    // three times on the way out.
    const after = h.device.control.length;
    h.tts().emitUnavailable(new Error("again"));
    await settle();

    assert.equal(h.device.control.length, after, "the closing message is said once");
  });

  it("stops answering once it is on its way out", async () => {
    const h = await opened();
    h.tts().emitUnavailable();
    await settle();

    h.asr().final("Are you still there?");
    await settle();

    assert.equal(h.llm.rounds, 0, "answering here would talk over our own goodbye");
  });
});

/** docs/adr/0019-deepgram-tts-standby.md */
describe("session — TTS failover", () => {
  function standbyConfig() {
    return testConfig({
      ttsFailover: { enabled: true },
      deepgram: { apiKey: "dg-test-key" },
      echoGuard: {
        suppressionWindowMs: 0,
        requireTranscript: true,
        selfEchoThreshold: 0.6,
        halfDuplex: false,
      },
    });
  }

  it("keeps talking in a Deepgram voice when Bulbul is gone for good", async () => {
    const h = await opened({ cfg: standbyConfig() });
    const bulbul = h.tts();

    bulbul.emitUnavailable(new Error("bulbul unreachable after 5 attempts"));
    await settle();

    assert.equal(h.ttss.length, 2);
    const standby = h.tts();
    assert.equal(standby.provider, "deepgram");
    assert.equal(standby.opts.languageCode, "hi-IN");
    assert.equal(standby.opts.speaker, "ajay", "a Deepgram voice name, not Bulbul's speaker");
    assert.equal(standby.connects, 1);
    assert.equal(bulbul.closes, 1);
    assert.ok(h.session.degraded.includes("tts_failover_active"));
    assert.ok(!h.session.degraded.includes("tts_unavailable"), "no goodbye: the session goes on");

    h.llm.script.push(says("Main yahin hoon."));
    h.asr().utterance("Suno");
    await waitFor(() => standby.spoken.length > 0, "a reply in the standby voice");
    assert.deepEqual(bulbul.spoken, []);
  });

  it("does not leave a reply Bulbul never finished stuck in `speaking`", async () => {
    const h = await opened({ cfg: standbyConfig() });
    h.llm.script.push(says("Theek hai."));
    h.asr().utterance("Suno");
    await waitFor(() => h.session.phase === "speaking", "a reply under way");

    // No `done` will ever come for it: Bulbul dropped the text and died.
    h.tts().emitUnavailable();
    await waitFor(() => h.session.phase === "listening", "the phase put back");
  });

  it("closes the session when the standby fails too", async () => {
    const h = await opened({ cfg: standbyConfig() });
    h.tts().emitUnavailable(new Error("bulbul"));
    await settle();
    h.tts().emitUnavailable(new Error("deepgram"));
    await settle();

    assert.equal(h.ttss.length, 2, "there is no third voice");
    assert.ok(h.session.degraded.includes("tts_unavailable"));
  });

  it("closes the session for a language the deployment did not enable", async () => {
    // Tamil has a Deepgram voice, but Early Access, and the default plan is
    // Hindi and English only.
    const h = await opened({ cfg: standbyConfig(), localeHint: "ta-IN" });
    h.tts().emitUnavailable();
    await settle();

    assert.equal(h.ttss.length, 1);
    assert.ok(h.session.degraded.includes("tts_unavailable"));
  });

  it("is off unless the deployment turns it on", async () => {
    const h = await opened();
    h.tts().emitUnavailable();
    await settle();

    assert.equal(h.ttss.length, 1);
    assert.ok(h.session.degraded.includes("tts_unavailable"));
  });

  it("follows a language switch with the standby's voice for that language", async () => {
    const h = await opened({ cfg: standbyConfig() });
    h.tts().emitUnavailable();
    await settle();
    const standby = h.tts();

    h.llm.script.push(says("Sure."));
    h.asr().final("What time is it?", "en-IN", 0.99);
    await waitFor(() => h.session.state.language === "en-IN", "the language switch");

    assert.deepEqual(standby.reconfigures.at(-1), { languageCode: "en-IN", speaker: "naveen" });
    assert.ok(!h.session.degraded.includes("tts_unavailable"));
  });

  it("closes the session on a switch to a language the standby cannot speak", async () => {
    const h = await opened({ cfg: standbyConfig() });
    h.tts().emitUnavailable();
    await settle();

    h.llm.script.push(says("சரி."));
    h.asr().final("இப்போது என்ன நேரம்?", "ta-IN", 0.99);
    await waitFor(() => h.session.degraded.includes("tts_unavailable"), "the goodbye");
    assert.equal(h.ttss.length, 2);
  });
});

describe("session — closing", () => {
  it("hangs up both sockets and tells the device why", async () => {
    const h = await opened();
    h.session.close("device_disconnected");

    assert.equal(h.asr().closes, 1);
    assert.equal(h.tts().closes, 1);
    assert.deepEqual(h.device.control.at(-1), {
      type: "session_closed",
      reason: "device_disconnected",
    });
    assert.equal(h.device.closed, "device_disconnected");
  });

  it("is idempotent", async () => {
    const h = await opened();
    h.session.close("first");
    h.session.close("second");

    assert.equal(h.tts().closes, 1);
    assert.equal(h.device.closed, "first");
  });

  it("writes the episode the memory worker summarises from", async () => {
    const written: Array<Record<string, unknown>> = [];
    const h = await opened({
      memStream: {
        append: async (e) => void written.push(e),
        read: async () => [],
        ack: async () => {},
        pendingCount: async () => 0,
        close: async () => {},
      },
    });

    h.session.close("done");
    await settle();

    const closed = written.find((e) => e["kind"] === "session_closed");
    assert.ok(closed, "a session is only summarisable once it has ended");
    assert.equal(closed["language"], "hi-IN");
  });
});

describe("session — the seam itself", () => {
  it("never touches the network", async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new Error("a test reached the network");
    };

    try {
      const h = await opened();
      h.llm.script.push(says("Theek hai."));
      h.asr().final("Namaste");
      await waitFor(() => h.tts().spoken.length > 0, "a reply");
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(calls, 0, "a fake that reaches the network is not a fake");
  });
});

describe("session — turn timing", () => {
  /**
   * The instrumentation is only useful if it fires on a real turn, and it fires
   * from the TTS `audio` handler — which FakeTts does not emit on its own,
   * because making it do so would start the echo-suppression window in every
   * other test in this file. So the audio is emitted here explicitly, which is
   * exactly what a real Bulbul socket does once speech has been sent.
   */
  async function turnWithAudio() {
    const h = await opened();
    h.llm.script.push(says("Main theek hoon."));

    h.asr().final("Aap kaise ho?");
    await waitFor(() => h.tts().spoken.length > 0, "a reply");
    h.tts().emit("audio", Buffer.alloc(320));
    await waitFor(() => h.logs.some((l) => l.msg === "turn timing"), "a timing line");

    return h.logs.find((l) => l.msg === "turn timing")!;
  }

  it("reports one line per answered turn, split into the four server stages", async () => {
    const line = await turnWithAudio();

    for (const stage of ["prepare_ms", "llm_ttft_ms", "clause_ms", "tts_ttfa_ms", "gap_ms"]) {
      assert.equal(typeof line.extra[stage], "number", `${stage} must be reported`);
    }
    const ms = (k: string) => {
      const v = line.extra[k];
      assert.equal(typeof v, "number", `${k} must be a number`);
      return v as number;
    };
    assert.equal(
      ms("prepare_ms") + ms("llm_ttft_ms") + ms("clause_ms") + ms("tts_ttfa_ms"),
      ms("gap_ms"),
      "the stages must account for the whole gap",
    );
  });

  it("says the number is server-side only, so nobody reads it as end-to-end", async () => {
    // Device capture and both network hops are ~400ms of the 945ms estimate and
    // are invisible from here. A timing line that did not say so would be read
    // as the user's experience.
    const line = await turnWithAudio();
    assert.match(String(line.extra["note"]), /server-side only/);
  });

  it("stays at info while every stage is inside its allowance", async () => {
    const line = await turnWithAudio();
    assert.equal(line.level, "info");
    assert.equal(line.extra["over_budget"], undefined);
  });

  it("emits nothing for a turn that never reached audio", async () => {
    // A gate refusal is not a slow reply, and reporting one as a turn timing
    // would put a number on silence the user never sat through.
    const h = await opened();
    h.asr().final("   ");
    await waitFor(() => true, "a tick");

    assert.equal(
      h.logs.filter((l) => l.msg === "turn timing").length,
      0,
      "an unanswered turn has no gap to report",
    );
  });

  it("does not report the same turn twice, however much audio arrives", async () => {
    const h = await opened();
    h.llm.script.push(says("Main theek hoon."));
    h.asr().final("Aap kaise ho?");
    await waitFor(() => h.tts().spoken.length > 0, "a reply");

    for (let i = 0; i < 5; i++) h.tts().emit("audio", Buffer.alloc(320));
    await waitFor(() => h.logs.some((l) => l.msg === "turn timing"), "a timing line");

    assert.equal(h.logs.filter((l) => l.msg === "turn timing").length, 1);
  });
});

describe("session — the health snapshot (ADR 0014)", () => {
  const T0 = Date.parse("2026-09-18T05:00:00Z");
  const OXYGEN: HealthSnapshot = {
    readings: [
      { kind: "spo2", value: 96, unit: "%", at: "2026-09-18T04:48:00Z", source: "device" },
    ],
    lastFall: null,
  };

  /** A clock the test moves by hand; the refresh interval is read against it. */
  function movableClock() {
    let t = T0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
      rand: () => 1,
      advance: (ms: number) => {
        t += ms;
      },
    };
  }

  function system(h: { llm: { calls: Array<{ messages: Array<{ content: string }> }> } }, i = -1) {
    return h.llm.calls.at(i)!.messages[0]!.content;
  }

  async function turn(h: Awaited<ReturnType<typeof opened>>, text: string): Promise<void> {
    const before = h.llm.rounds;
    h.llm.script.push(says("Haan ji."));
    h.asr().final(text);
    await waitFor(() => h.llm.rounds > before, "an LLM call");
    await waitFor(() => h.session.turns.length >= 2 * (before + 1), "the turn recorded");
  }

  it("renders the newest readings last in the system message once they have arrived", async () => {
    const h = await opened({ clock: movableClock(), fetchHealthSnapshot: async () => OXYGEN });
    await settle();

    await turn(h, "Namaste");

    const content = system(h);
    assert.ok(content.startsWith(SYSTEM_PROMPT), "the cached prefix must survive the snapshot");
    const block = content.slice(content.indexOf("Health readings on record"));
    assert.ok(block.length < content.length, "the snapshot block is present");
    assert.match(block, /"kind":"spo2","value":96/);
    assert.match(block, /"minutes_ago":12/, "age is computed against the session's clock");
  });

  it("never holds a turn for a fetch that has not come back", async () => {
    // THE LATENCY PROPERTY. The service hanging must cost the model the
    // readings, never the person their reply.
    const h = await opened({
      clock: movableClock(),
      fetchHealthSnapshot: () => new Promise(() => {}),
    });
    h.llm.script.push(says("Main theek hoon."));
    h.asr().final("Aap kaise ho?");
    await waitFor(() => h.tts().spoken.length > 0, "a reply");

    assert.ok(!system(h).includes("Health readings"), "nothing arrived, so nothing renders");
  });

  it("asks at most once per interval, however many turns there are", async () => {
    const clock = movableClock();
    let fetches = 0;
    const h = await opened({
      clock,
      fetchHealthSnapshot: async () => {
        fetches += 1;
        return OXYGEN;
      },
    });
    await settle();
    assert.equal(fetches, 1, "fetched once when the session opened");

    await turn(h, "Ek");
    await turn(h, "Do");
    assert.equal(fetches, 1, "two turns inside the interval ask nothing");

    clock.advance(31_000);
    await turn(h, "Teen");
    assert.equal(fetches, 2, "a turn after the interval starts one fetch");
  });

  it("keeps what it had when a refresh fails, and logs no value", async () => {
    const clock = movableClock();
    let calls = 0;
    const h = await opened({
      clock,
      fetchHealthSnapshot: async () => {
        calls += 1;
        if (calls === 1) return OXYGEN;
        throw new Error("safety service returned HTTP 503");
      },
    });
    await settle();

    clock.advance(31_000);
    await turn(h, "Ek"); // starts the failing refresh
    await settle();
    await turn(h, "Do");

    // The service being down does not make the reading from twenty minutes
    // ago less true; it keeps ageing visibly instead.
    assert.match(system(h), /"kind":"spo2","value":96/);
    const failure = h.logs.find((l) => l.msg === "health snapshot fetch failed");
    assert.ok(failure, "the miss is logged");
    assert.equal(failure.extra["kept_previous"], true);
    // The exact field set, rather than searching the line for "96": the sid is
    // a random UUID and contains digits. Pinning the fields is stricter anyway —
    // a reading added to this line later fails here whatever its value.
    assert.deepEqual(Object.keys(failure.extra).sort(), ["err", "kept_previous", "sid"]);
  });

  it("renders nothing when the deployment did not opt in", async () => {
    const h = await opened({ clock: movableClock() });
    await turn(h, "Namaste");
    assert.ok(!system(h).includes("Health readings"));
    assert.ok(!system(h).includes("Fresh companion-device sensor readings"));
  });
});
