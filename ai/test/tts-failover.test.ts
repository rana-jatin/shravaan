/**
 * Which languages keep a voice when Bulbul goes, and what refuses to boot.
 * docs/adr/0019-deepgram-tts-standby.md
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { SPEAKABLE } from "../src/domain/languages.ts";
import {
  FLUX_TTS_CATALOGUE,
  FLUX_TTS_COVERAGE,
  planTtsFailover,
  standbyVoiceFor,
  ttsRedundancyProfile,
  ttsStandbyFor,
} from "../src/domain/tts-failover.ts";

const DEFAULTS = { languages: ["hi-IN", "en-IN"], voices: "" };

describe("tts failover: coverage", () => {
  it("covers eight of our eleven, and Malayalam, Punjabi and Odia are not among them", () => {
    const speakable = SPEAKABLE.map((l) => l.code);
    assert.equal(FLUX_TTS_COVERAGE.length, 8);
    assert.ok(
      FLUX_TTS_COVERAGE.every((c) => speakable.includes(c)),
      "nothing we cannot already speak",
    );
    for (const missing of ["ml-IN", "pa-IN", "or-IN"]) {
      assert.ok(!FLUX_TTS_COVERAGE.includes(missing), missing);
    }
  });

  it("defaults every language to a male voice, because the copy is masculine", () => {
    for (const [code, lang] of Object.entries(FLUX_TTS_CATALOGUE)) {
      const voice = lang.voices.find((v) => v.name === lang.defaultVoice);
      assert.equal(voice?.gender, "m", code);
    }
  });

  it("enables Hindi and English by default, the two with number normalisation", () => {
    const loaded = loadWith({ SARVAM_API_KEY: "k" });
    const { plan, problems } = planTtsFailover(loaded.ttsFailover);
    assert.deepEqual(problems, []);
    assert.deepEqual([...plan.keys()].sort(), ["en-IN", "hi-IN"]);
    const profile = ttsRedundancyProfile(
      SPEAKABLE.map((l) => l.code),
      plan,
    );
    assert.equal(profile.singleVendor.length, SPEAKABLE.length - 2);
  });
});

describe("tts failover: the plan", () => {
  it("accepts any casing and a bare subtag", () => {
    const { plan, problems } = planTtsFailover({ languages: ["HI", "en-in"], voices: "" });
    assert.deepEqual(problems, []);
    assert.deepEqual([...plan.entries()].sort(), [
      ["en-IN", "naveen"],
      ["hi-IN", "ajay"],
    ]);
  });

  it("refuses a language Deepgram has no voice for", () => {
    const { problems } = planTtsFailover({ languages: ["hi-IN", "ml-IN"], voices: "" });
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /no voice for "ml-IN"/);
  });

  it("warns, and does not refuse, for an Early Access language", () => {
    const { plan, problems, warnings } = planTtsFailover({ languages: ["ta-IN"], voices: "" });
    assert.deepEqual(problems, []);
    assert.equal(plan.get("ta-IN"), "gokul");
    assert.match(warnings[0]!, /Early Access/);
  });

  it("takes a voice override, and warns when it is a woman's voice", () => {
    const { plan, problems, warnings } = planTtsFailover({
      ...DEFAULTS,
      voices: "hi-IN=rahul, en-IN=meena",
    });
    assert.deepEqual(problems, []);
    assert.equal(plan.get("hi-IN"), "rahul");
    assert.equal(plan.get("en-IN"), "meena");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /female/);
  });

  it("refuses a voice that does not exist, or for a language left out", () => {
    const { problems } = planTtsFailover({
      ...DEFAULTS,
      voices: "hi-IN=shubh,ta-IN=gokul,nonsense",
    });
    assert.equal(problems.length, 3);
    assert.match(problems[0]!, /no hi-IN voice "shubh"/);
    assert.match(problems[1]!, /does not enable/);
    assert.match(problems[2]!, /cannot read/);
  });
});

describe("tts failover: the decision", () => {
  const plan = planTtsFailover(DEFAULTS).plan;

  it("offers the standby voice for Hindi", () => {
    const d = ttsStandbyFor("hi-IN", { configured: true, current: "sarvam", plan });
    assert.deepEqual(d, { available: true, provider: "deepgram", voice: "ajay" });
  });

  it("separates the four reasons it cannot, because they send an operator to four places", () => {
    const reason = (lang: string, configured: boolean, current: "sarvam" | "deepgram") => {
      const d = ttsStandbyFor(lang, { configured, current, plan });
      return d.available ? "available" : d.reason;
    };
    assert.equal(reason("ml-IN", true, "sarvam"), "no_coverage");
    assert.equal(reason("ta-IN", true, "sarvam"), "not_enabled");
    assert.equal(reason("hi-IN", false, "sarvam"), "not_configured");
    assert.equal(reason("hi-IN", true, "deepgram"), "already_failed_over");
  });

  it("finds the voice for a language switch on the standby, or says there is none", () => {
    assert.equal(standbyVoiceFor("en-IN", plan), "naveen");
    assert.equal(standbyVoiceFor("ta-IN", plan), null);
  });
});

describe("tts failover: boot", () => {
  it("refuses to boot with the flag on and no key", () => {
    assert.throws(
      () => loadWith({ SARVAM_API_KEY: "k", TTS_FAILOVER_ENABLED: "true" }),
      /TTS_FAILOVER_ENABLED=true requires DEEPGRAM_API_KEY/,
    );
  });

  it("defaults the standby's host to India", () => {
    assert.equal(loadWith({ SARVAM_API_KEY: "k" }).deepgram.ttsBase, "wss://api.in.deepgram.com");
  });
});

function loadWith(env: Record<string, string>): ReturnType<typeof loadConfig> {
  const saved = process.env;
  try {
    process.env = env;
    return loadConfig();
  } finally {
    process.env = saved;
  }
}
