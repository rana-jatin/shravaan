/**
 * TTS failover availability: which languages keep a voice when Bulbul goes.
 *
 * The sibling of ./asr-failover.ts, and the module ADR 0005 said could not
 * exist: when it was written Deepgram's Flux TTS spoke English only. Its voice
 * catalogue now lists Hindi, and Bengali, Tamil, Telugu, Gujarati, Kannada and
 * Marathi in Early Access (https://developers.deepgram.com/docs/flux-tts/voices,
 * read 2026-12-01). With English that is EIGHT of our eleven. Malayalam, Punjabi
 * and Odia have no second voice at all, and this returns an honest
 * `no_coverage` for them, so a Malayalam session still apologises and closes.
 *
 * COVERAGE IS NOT THE SAME AS ENABLED. A deployment names the languages it is
 * willing to fail over (TTS_FAILOVER_LANGUAGES, Hindi and English by default),
 * because Deepgram documents that the six Early Access voices have no number
 * normalisation: "8:30" and "120/80" have to arrive as words, and a model's
 * reply hands them digits. Whether that is acceptable is for somebody who
 * speaks the language to decide by listening (`npm run verify:tts -- --render`),
 * not for this module to assume.
 *
 * GENDER. Every line in src/copy/ is written for a masculine speaker (Shubh;
 * see the header of src/copy/refusals.ts), and Hindi, Marathi and Gujarati verbs
 * agree with the speaker. So every default below is male, and a female voice
 * named in DEEPGRAM_TTS_VOICES is a boot warning: it would say "मैं बोल पाता हूँ"
 * in a woman's voice. The defaults are the first male voice Deepgram lists for
 * each language and are PROVISIONAL until the listening review picks one.
 *
 * Spec: docs/adr/0019-deepgram-tts-standby.md
 */

import type { LanguageCode } from "@sp-i/shared/domain/types.ts";
import { normalizeLanguage } from "./languages.ts";

export type TtsProviderName = "sarvam" | "deepgram";

type FluxVoice = { name: string; gender: "m" | "f" };
type FluxLanguage = { earlyAccess: boolean; voices: readonly FluxVoice[]; defaultVoice: string };

const m = (name: string): FluxVoice => ({ name, gender: "m" });
const f = (name: string): FluxVoice => ({ name, gender: "f" });

/**
 * Deepgram's catalogue, for our languages only. English lists just the three
 * voices Deepgram marks with an Indian accent. A wrong name here is a 400 at
 * connect, which `npm run verify:tts -- --render` would show for every voice.
 */
export const FLUX_TTS_CATALOGUE: Readonly<Record<string, FluxLanguage>> = {
  "hi-IN": {
    earlyAccess: false,
    defaultVoice: "ajay",
    voices: [
      m("ajay"),
      m("arjun"),
      m("nikhil"),
      m("rahul"),
      m("rajesh"),
      m("vikram"),
      f("anjali"),
      f("divya"),
      f("jyoti"),
      f("pallavi"),
      f("prachi"),
      f("ritu"),
      f("shreya"),
      f("sunita"),
    ],
  },
  "en-IN": {
    earlyAccess: false,
    defaultVoice: "naveen",
    voices: [m("naveen"), f("meena"), f("priya")],
  },
  "bn-IN": {
    earlyAccess: true,
    defaultVoice: "mamun",
    voices: [m("mamun"), m("sabbir"), m("shuvo"), f("afsana"), f("ishrat"), f("sumaiya")],
  },
  "ta-IN": {
    earlyAccess: true,
    defaultVoice: "gokul",
    voices: [m("gokul"), m("vinoth"), f("kavya"), f("sowmya")],
  },
  "te-IN": {
    earlyAccess: true,
    defaultVoice: "pavan",
    voices: [m("pavan"), m("ravi"), f("sravani")],
  },
  "gu-IN": {
    earlyAccess: true,
    defaultVoice: "jignesh",
    voices: [m("jignesh"), f("bhavna"), f("hetal")],
  },
  "kn-IN": { earlyAccess: true, defaultVoice: "manjunath", voices: [m("manjunath")] },
  "mr-IN": {
    earlyAccess: true,
    defaultVoice: "pratik",
    voices: [m("pratik"), f("pooja"), f("sneha")],
  },
};

/** Every language Deepgram has a voice for. Eight entries; asserted in tests. */
export const FLUX_TTS_COVERAGE: readonly LanguageCode[] = Object.keys(FLUX_TTS_CATALOGUE);

/** Which languages may fail over, and in which voice. Built once from config. */
export type TtsFailoverPlan = ReadonlyMap<LanguageCode, string>;

/**
 * Turn TTS_FAILOVER_LANGUAGES and DEEPGRAM_TTS_VOICES into a plan.
 *
 * `problems` refuse the boot: a language with no Deepgram voice, a voice that
 * does not exist, a voice for a language that is not enabled. Each is a
 * deployment that believes it has a standby it does not have, which is found
 * out during the one outage it was for. `warnings` boot and say so.
 */
export function planTtsFailover(raw: { languages: readonly string[]; voices: string }): {
  plan: TtsFailoverPlan;
  problems: string[];
  warnings: string[];
} {
  const plan = new Map<LanguageCode, string>();
  const problems: string[] = [];
  const warnings: string[] = [];

  for (const entry of raw.languages) {
    const code = canonical(entry);
    const lang = code ? FLUX_TTS_CATALOGUE[code] : undefined;
    if (!code || !lang) {
      problems.push(
        `TTS_FAILOVER_LANGUAGES: Deepgram has no voice for "${entry}". ` +
          `It has: ${FLUX_TTS_COVERAGE.join(", ")}.`,
      );
      continue;
    }
    plan.set(code, lang.defaultVoice);
    if (lang.earlyAccess) {
      warnings.push(
        `${code} is Early Access on Deepgram: no number normalisation, so digits in a reply ` +
          `may be misread. Enabled on purpose, after listening?`,
      );
    }
  }

  for (const pair of raw.voices.split(",")) {
    if (pair.trim() === "") continue;
    const eq = pair.indexOf("=");
    const code = eq > 0 ? canonical(pair.slice(0, eq)) : null;
    const name =
      eq > 0
        ? pair
            .slice(eq + 1)
            .trim()
            .toLowerCase()
        : "";
    if (!code || name === "") {
      problems.push(`DEEPGRAM_TTS_VOICES: cannot read "${pair.trim()}" (want hi-IN=rahul).`);
      continue;
    }
    if (!plan.has(code)) {
      problems.push(
        `DEEPGRAM_TTS_VOICES names a voice for ${code}, which TTS_FAILOVER_LANGUAGES does not enable.`,
      );
      continue;
    }
    const voice = FLUX_TTS_CATALOGUE[code]?.voices.find((v) => v.name === name);
    if (!voice) {
      problems.push(
        `DEEPGRAM_TTS_VOICES: Deepgram has no ${code} voice "${name}". ` +
          `It has: ${FLUX_TTS_CATALOGUE[code]?.voices.map((v) => v.name).join(", ")}.`,
      );
      continue;
    }
    if (voice.gender === "f") {
      warnings.push(
        `DEEPGRAM_TTS_VOICES: ${code}=${name} is a female voice, and the copy in src/copy/ is ` +
          `written for a masculine speaker. Verbs that agree with the speaker will be wrong.`,
      );
    }
    plan.set(code, name);
  }

  return { plan, problems, warnings };
}

export type TtsStandbyDecision =
  | { available: true; provider: "deepgram"; voice: string }
  | {
      available: false;
      reason: "no_coverage" | "not_enabled" | "not_configured" | "already_failed_over";
      detail: string;
    };

export function ttsStandbyFor(
  language: LanguageCode,
  opts: { configured: boolean; current: TtsProviderName; plan: TtsFailoverPlan },
): TtsStandbyDecision {
  if (opts.current === "deepgram") {
    return {
      available: false,
      reason: "already_failed_over",
      detail: "already on the standby voice; there is no third provider",
    };
  }

  const code = normalizeLanguage(language);
  if (code === null || !FLUX_TTS_COVERAGE.includes(code)) {
    return {
      available: false,
      reason: "no_coverage",
      detail: `Deepgram has no voice for ${language}. Malayalam, Punjabi and Odia have no second voice.`,
    };
  }

  // Checked before `configured` for the same reason asr-failover.ts splits its
  // reasons: during an incident, "the flag is off" and "this language was left
  // out on purpose" send an operator to two different places.
  if (!opts.configured) {
    return {
      available: false,
      reason: "not_configured",
      detail:
        "TTS_FAILOVER_ENABLED is off or DEEPGRAM_API_KEY is unset — the boot log reports which",
    };
  }

  const voice = opts.plan.get(code);
  if (voice === undefined) {
    return {
      available: false,
      reason: "not_enabled",
      detail: `${code} is not in TTS_FAILOVER_LANGUAGES`,
    };
  }

  return { available: true, provider: "deepgram", voice };
}

/**
 * Which voice a session opens with. Bulbul, unless the deployment said Deepgram
 * first (TTS_PRIMARY) and this language has a voice in TTS_FAILOVER_LANGUAGES.
 * Malayalam, Punjabi and Odia have none, so they stay on Bulbul whatever is set.
 */
export function ttsFirstProvider(
  language: LanguageCode,
  opts: { primary: TtsProviderName; hasKey: boolean; plan: TtsFailoverPlan },
): TtsProviderName {
  if (opts.primary !== "deepgram" || !opts.hasKey) return "sarvam";
  return standbyVoiceFor(language, opts.plan) === null ? "sarvam" : "deepgram";
}

/**
 * The voice to switch to when the language changes on a session already on the
 * standby. `null` means the new language has no voice there, and the session
 * has nothing left to speak it with.
 */
export function standbyVoiceFor(language: LanguageCode, plan: TtsFailoverPlan): string | null {
  const code = normalizeLanguage(language);
  return code === null ? null : (plan.get(code) ?? null);
}

/** How many of the speakable set keep a voice through a Bulbul outage. */
export function ttsRedundancyProfile(
  speakable: readonly LanguageCode[],
  plan: TtsFailoverPlan,
): { redundant: LanguageCode[]; singleVendor: LanguageCode[] } {
  return {
    redundant: speakable.filter((c) => plan.has(c)),
    singleVendor: speakable.filter((c) => !plan.has(c)),
  };
}

/** "hi", "hi-in", "HI-IN" → "hi-IN"; anything else → null. */
function canonical(entry: string): LanguageCode | null {
  const t = entry.trim();
  if (t === "") return null;
  return normalizeLanguage(t);
}
