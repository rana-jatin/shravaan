/**
 * ASR_PRIMARY / TTS_PRIMARY: Deepgram serves first, Sarvam is the standby.
 *
 * The mirror of the failover tests in session.test.ts, and what they pin that
 * these must not break: with the default config nothing here applies, and the
 * session opens on Sarvam exactly as it always did. The three things that are
 * new are WHICH languages Deepgram takes first (only the ones the deployment
 * listed), what happens when it drops (Sarvam, needing no flag), and that a
 * language Deepgram cannot serve moves the session to Sarvam without an
 * incident.
 *
 * No network: every socket is a fake.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { asrFirstProvider, planAsrFailover } from "../src/domain/asr-failover.ts";
import { planTtsFailover, ttsFirstProvider } from "../src/domain/tts-failover.ts";
import { makeSession, manualClock, says, settle, testConfig, waitFor } from "./helpers.ts";

async function opened(over: Parameters<typeof makeSession>[0] = {}) {
  const h = makeSession(over);
  await h.session.start();
  return h;
}

const echo = {
  suppressionWindowMs: 0,
  requireTranscript: true,
  selfEchoThreshold: 0.6,
  halfDuplex: false,
};

/** Deepgram first for both ears, Hindi and English only (the defaults). */
function deepgramFirst(over: { asrLanguages?: string[]; ttsLanguages?: string[] } = {}) {
  return testConfig({
    asrFailover: {
      primary: "deepgram",
      ...(over.asrLanguages && { languages: over.asrLanguages }),
    },
    ttsFailover: {
      primary: "deepgram",
      ...(over.ttsLanguages && { languages: over.ttsLanguages }),
    },
    deepgram: { apiKey: "dg-test-key" },
    echoGuard: echo,
  });
}

describe("provider choice — pure", () => {
  const asrPlan = planAsrFailover({ languages: ["hi-IN", "en-IN"] }).plan;
  const ttsPlan = planTtsFailover({ languages: ["hi-IN", "en-IN"], voices: "" }).plan;

  it("is Sarvam unless the deployment said Deepgram", () => {
    assert.equal(
      asrFirstProvider("hi-IN", { primary: "sarvam", hasKey: true, plan: asrPlan }),
      "sarvam",
    );
    assert.equal(
      ttsFirstProvider("hi-IN", { primary: "sarvam", hasKey: true, plan: ttsPlan }),
      "sarvam",
    );
  });

  it("is Deepgram only for the languages the deployment listed", () => {
    const opts = { primary: "deepgram", hasKey: true } as const;
    assert.equal(asrFirstProvider("hi-IN", { ...opts, plan: asrPlan }), "deepgram");
    assert.equal(asrFirstProvider("ta-IN", { ...opts, plan: asrPlan }), "sarvam");
    assert.equal(ttsFirstProvider("en-IN", { ...opts, plan: ttsPlan }), "deepgram");
    assert.equal(ttsFirstProvider("ta-IN", { ...opts, plan: ttsPlan }), "sarvam");
  });

  it("is Sarvam without a key, whatever was asked", () => {
    const opts = { primary: "deepgram", hasKey: false } as const;
    assert.equal(asrFirstProvider("hi-IN", { ...opts, plan: asrPlan }), "sarvam");
    assert.equal(ttsFirstProvider("hi-IN", { ...opts, plan: ttsPlan }), "sarvam");
  });

  it("never gives Deepgram a language with no voice, even when listed", () => {
    // Malayalam has no Deepgram voice at all; the plan cannot hold it.
    const plan = planTtsFailover({ languages: ["hi-IN"], voices: "" }).plan;
    assert.equal(ttsFirstProvider("ml-IN", { primary: "deepgram", hasKey: true, plan }), "sarvam");
  });
});

describe("session — Deepgram first, ASR", () => {
  it("opens Flux, not Sarvam, for Hindi", async () => {
    const h = await opened({ cfg: deepgramFirst() });
    const spec = h.asr().spec;

    assert.ok(spec.provider === "deepgram" && spec.model !== "nova-3");
    assert.equal(spec.opts.languageHint, "hi");
    assert.equal(h.session.state.asr_provider, "deepgram");
    assert.equal(h.session.degraded.includes("asr_failover_active"), false, "not an incident");
  });

  it("opens Sarvam for a language the deployment did not list", async () => {
    const h = await opened({ cfg: deepgramFirst(), localeHint: "ta-IN" });
    assert.equal(h.asr().provider, "sarvam");
    assert.equal(h.session.state.asr_provider, "sarvam");
  });

  it("opens Nova-3 for a language it was told to take", async () => {
    const h = await opened({
      cfg: deepgramFirst({ asrLanguages: ["hi-IN", "en-IN", "ta-IN"] }),
      localeHint: "ta-IN",
    });
    const spec = h.asr().spec;
    assert.ok(spec.provider === "deepgram" && spec.model === "nova-3");
  });

  it("falls back to Sarvam, needing no failover flag, once Deepgram will not stay up", async () => {
    const h = await opened({ cfg: deepgramFirst(), clock: manualClock(() => 0) });
    assert.equal(h.session.state.asr_provider, "deepgram");

    h.asr().dropSocket(1011);
    await waitFor(() => h.asrs.length === 2, "the reopen");
    assert.equal(h.asr().provider, "deepgram", "one reconnect before it gives up on them");

    h.asr().dropSocket(1011);
    await waitFor(() => h.asrs.length === 3, "the fallback");

    assert.equal(h.asr().provider, "sarvam");
    assert.equal(h.session.state.asr_provider, "sarvam");
    assert.ok(h.session.degraded.includes("asr_failover_active"));
  });

  it("does not bounce back to Deepgram when Sarvam drops in turn", async () => {
    const h = await opened({ cfg: deepgramFirst(), clock: manualClock(() => 0) });
    h.asr().dropSocket(1011);
    await waitFor(() => h.asrs.length === 2, "the reopen");
    h.asr().dropSocket(1011);
    await waitFor(() => h.asrs.length === 3, "the fallback");

    for (let i = 0; i < 12 && !h.session.degraded.includes("asr_unavailable"); i++) {
      const n = h.asrs.length;
      h.asr().dropSocket(1011);
      await waitFor(
        () => h.asrs.length > n || h.session.degraded.includes("asr_unavailable"),
        "the next step",
      );
    }
    assert.ok(h.session.degraded.includes("asr_unavailable"), "there is no third ear");
    assert.ok(
      h.asrs.slice(2).every((a) => a.provider === "sarvam"),
      "every socket after the fallback is Sarvam's",
    );
  });

  it("moves the ear to Sarvam when the person changes to a language Deepgram was not given", async () => {
    const h = await opened({ cfg: deepgramFirst() });
    h.llm.script.push(says("Theek hai."));
    const flux = h.asr();
    assert.equal(flux.provider, "deepgram");

    flux.final("நேரம் என்ன?", "ta-IN", 0.99);
    await waitFor(() => h.session.state.language === "ta-IN", "the language switch");
    await waitFor(() => h.asrs.length === 2, "the new ear");

    assert.equal(flux.closes, 1);
    assert.equal(h.asr().provider, "sarvam");
    assert.equal(h.session.state.asr_provider, "sarvam");
    assert.equal(h.session.degraded.includes("asr_failover_active"), false, "not an incident");
  });

  it("does nothing different when Deepgram is not first", async () => {
    const h = await opened({
      cfg: testConfig({ deepgram: { apiKey: "dg-test-key" }, echoGuard: echo }),
    });
    assert.equal(h.asr().provider, "sarvam");
  });
});

describe("session — Deepgram first, TTS", () => {
  it("speaks in the Deepgram voice from the first word", async () => {
    const h = await opened({ cfg: deepgramFirst() });
    const voice = h.tts();

    assert.equal(voice.provider, "deepgram");
    assert.equal(voice.opts.speaker, "ajay");
    assert.equal(h.session.degraded.includes("tts_failover_active"), false, "not an incident");
  });

  it("speaks a language with no Deepgram voice in Bulbul's", async () => {
    const h = await opened({ cfg: deepgramFirst(), localeHint: "ml-IN" });
    assert.equal(h.tts().provider, "sarvam");
  });

  it("falls back to Bulbul, needing no failover flag, when Deepgram's voice is gone", async () => {
    const h = await opened({ cfg: deepgramFirst() });
    const first = h.tts();

    first.emitUnavailable(new Error("deepgram unreachable"));
    await settle();

    assert.equal(h.ttss.length, 2);
    assert.equal(h.tts().provider, "sarvam");
    assert.equal(h.tts().opts.speaker, testConfig().audio.ttsSpeaker);
    assert.equal(first.closes, 1);
    assert.ok(h.session.degraded.includes("tts_failover_active"));
    assert.ok(!h.session.degraded.includes("tts_unavailable"), "the session goes on");
  });

  it("closes the session when Bulbul fails too, with no third voice", async () => {
    const h = await opened({ cfg: deepgramFirst() });
    h.tts().emitUnavailable(new Error("deepgram"));
    await settle();
    h.tts().emitUnavailable(new Error("bulbul"));
    await settle();

    assert.equal(h.ttss.length, 2);
    assert.ok(h.session.degraded.includes("tts_unavailable"));
  });

  it("moves to Bulbul, without an incident, when the language has no Deepgram voice", async () => {
    const h = await opened({ cfg: deepgramFirst() });
    h.llm.script.push(says("Theek hai."));
    const dg = h.tts();
    assert.equal(dg.provider, "deepgram");

    h.asr().final("நேரம் என்ன?", "ta-IN", 0.99);
    await waitFor(() => h.session.state.language === "ta-IN", "the language switch");
    await settle();

    assert.equal(dg.closes, 1);
    assert.equal(h.tts().provider, "sarvam");
    assert.equal(h.tts().opts.languageCode, "ta-IN");
    assert.ok(!h.session.degraded.includes("tts_unavailable"));
    assert.ok(!h.session.degraded.includes("tts_failover_active"));
  });
});

describe("provider choice — boot", () => {
  function loadWith(env: Record<string, string>): ReturnType<typeof loadConfig> {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "k", ...env };
      return loadConfig();
    } finally {
      process.env = saved;
    }
  }

  it("is Sarvam for both when nothing is set", () => {
    const cfg = loadWith({});
    assert.equal(cfg.asrFailover.primary, "sarvam");
    assert.equal(cfg.ttsFailover.primary, "sarvam");
  });

  it("reads each from its own variable, in any case", () => {
    const cfg = loadWith({
      ASR_PRIMARY: " Deepgram ",
      TTS_PRIMARY: "sarvam",
      DEEPGRAM_API_KEY: "dg",
    });
    assert.equal(cfg.asrFailover.primary, "deepgram");
    assert.equal(cfg.ttsFailover.primary, "sarvam");
  });

  it("refuses a value that is neither, rather than quietly meaning Sarvam", () => {
    assert.throws(() => loadWith({ ASR_PRIMARY: "deepgramm" }), /ASR_PRIMARY must be/);
    assert.throws(() => loadWith({ TTS_PRIMARY: "bulbul" }), /TTS_PRIMARY must be/);
  });

  it("refuses Deepgram first with no key", () => {
    assert.throws(
      () => loadWith({ ASR_PRIMARY: "deepgram" }),
      /ASR_PRIMARY=deepgram requires DEEPGRAM_API_KEY/,
    );
    assert.throws(
      () => loadWith({ TTS_PRIMARY: "deepgram" }),
      /TTS_PRIMARY=deepgram requires DEEPGRAM_API_KEY/,
    );
  });
});
