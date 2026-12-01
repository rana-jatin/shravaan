/**
 * ASR failover availability — slice 8, widened by ADR 0020.
 *
 * Which of Deepgram's two ears hears a session when Sarvam's has gone, and
 * whether this deployment said it may.
 *
 *   Flux (`flux-general-multi`)  hi-IN, en-IN. Its own turn-taking, verified
 *                                live (`npm run verify:asr`). Unchanged.
 *   Nova-3                        the other NINE. Until 2026 this module said
 *                                "nine of our eleven languages have no second
 *                                ASR at any point, and no amount of code changes
 *                                that". Deepgram's catalogue changed it: Nova-3
 *                                lists all eleven
 *                                (https://developers.deepgram.com/docs/models-languages-overview,
 *                                read 2026-12-01).
 *
 * Nova-3 comes in two shapes, and which one a language gets is not a choice:
 *
 *   `language=multi`  bn, gu, kn, mr, ta, te (and hi, en-IN, which stay on
 *                     Flux). Code-switches, and labels every word with its
 *                     language, so a switch mid-session is still HEARD.
 *   pinned            ml, pa, or. Not in Nova's multilingual group. The socket
 *                     hears that one language and transcribes anything else
 *                     into its script (a Tamil clip on `language=ml`, live,
 *                     came back as Malayalam letters). A switch away from it
 *                     on the standby is not detected.
 *
 * COVERAGE IS NOT THE SAME AS ENABLED. ASR_FAILOVER_LANGUAGES names which may
 * fail over, Hindi and English by default, because Nova's end of turn is
 * Deepgram's UtteranceEnd and nobody has tuned it against a person talking.
 * The reasons stay separate (`no_coverage`, `not_enabled`, `not_configured`)
 * because they send an operator to different places during an incident.
 *
 * Spec: docs/adr/0006, docs/adr/0008, docs/adr/0020-nova-3-asr-standby.md
 */

import type { LanguageCode } from "@sp-i/shared/domain/types.ts";
import { normalizeLanguage } from "./languages.ts";

export type AsrProviderName = "sarvam" | "deepgram";

/** Flux Multilingual ∩ our speakable set. Flux's other eight languages have no user here. */
export const FLUX_MULTI_COVERAGE: readonly LanguageCode[] = ["hi-IN", "en-IN"];

/** Nova-3's multilingual group, less the two Flux keeps. Heard with `language=multi`. */
export const NOVA3_MULTI_COVERAGE: readonly LanguageCode[] = [
  "bn-IN",
  "gu-IN",
  "kn-IN",
  "mr-IN",
  "ta-IN",
  "te-IN",
];

/** Nova-3, one language per socket. The bare subtag is what Nova takes. */
export const NOVA3_PINNED_COVERAGE: readonly LanguageCode[] = ["ml-IN", "pa-IN", "or-IN"];

/** Every language some Deepgram ear can hear. All eleven; asserted in tests. */
export const ASR_STANDBY_COVERAGE: readonly LanguageCode[] = [
  ...FLUX_MULTI_COVERAGE,
  ...NOVA3_MULTI_COVERAGE,
  ...NOVA3_PINNED_COVERAGE,
];

/** Which languages this deployment lets fail over. Built once from config. */
export type AsrFailoverPlan = ReadonlySet<LanguageCode>;

/** What a Deepgram socket is opened with. */
export type StandbyEar =
  { model: "flux"; languageHint: string } | { model: "nova-3"; language: string };

export type StandbyDecision =
  | ({ available: true; provider: "deepgram" } & StandbyEar)
  | {
      available: false;
      reason: "no_coverage" | "not_enabled" | "not_configured" | "already_failed_over";
      detail: string;
    };

/**
 * Turn ASR_FAILOVER_LANGUAGES into a plan. `problems` refuse the boot; a Nova
 * language is a warning, because its end of turn is untuned.
 */
export function planAsrFailover(raw: { languages: readonly string[] }): {
  plan: AsrFailoverPlan;
  problems: string[];
  warnings: string[];
} {
  const plan = new Set<LanguageCode>();
  const problems: string[] = [];
  const warnings: string[] = [];
  for (const entry of raw.languages) {
    const code = normalizeLanguage(entry);
    if (code === null || !ASR_STANDBY_COVERAGE.includes(code)) {
      problems.push(
        `ASR_FAILOVER_LANGUAGES: Deepgram cannot hear "${entry}" for us. ` +
          `It can: ${ASR_STANDBY_COVERAGE.join(", ")}.`,
      );
      continue;
    }
    plan.add(code);
    if (!FLUX_MULTI_COVERAGE.includes(code)) {
      warnings.push(
        `${code} fails over to Nova-3, whose end of turn (UtteranceEnd) is untuned: ` +
          `enabled on purpose, after trying it?`,
      );
    }
  }
  return { plan, problems, warnings };
}

/** The ear for a language, whether or not it is enabled. Null: Deepgram cannot hear it. */
export function standbyEarFor(language: LanguageCode): StandbyEar | null {
  const code = normalizeLanguage(language);
  if (code === null) return null;
  // Flux takes a bare primary subtag as its hint, not a BCP-47 region tag.
  // Passing "hi-IN" is a silent no-op that leaves the model guessing.
  if (FLUX_MULTI_COVERAGE.includes(code))
    return { model: "flux", languageHint: code.split("-")[0]! };
  if (NOVA3_MULTI_COVERAGE.includes(code)) return { model: "nova-3", language: "multi" };
  if (NOVA3_PINNED_COVERAGE.includes(code))
    return { model: "nova-3", language: code.split("-")[0]! };
  return null;
}

/**
 * Which ear a session opens on. Sarvam, unless the deployment said Deepgram
 * first (ASR_PRIMARY) AND this language is one it listed in
 * ASR_FAILOVER_LANGUAGES AND some Deepgram ear can hear it. A language that
 * fails any of the three stays on Sarvam: "Deepgram first" is a promise about
 * the languages somebody chose, not about the ones Nova-3 merely lists.
 */
export function asrFirstProvider(
  language: LanguageCode,
  opts: { primary: AsrProviderName; hasKey: boolean; plan: AsrFailoverPlan },
): AsrProviderName {
  if (opts.primary !== "deepgram" || !opts.hasKey) return "sarvam";
  const code = normalizeLanguage(language);
  if (code === null || !opts.plan.has(code) || standbyEarFor(code) === null) return "sarvam";
  return "deepgram";
}

export function standbyFor(
  language: LanguageCode,
  opts: { configured: boolean; current: AsrProviderName; plan: AsrFailoverPlan },
): StandbyDecision {
  if (opts.current === "deepgram") {
    return {
      available: false,
      reason: "already_failed_over",
      detail: "already on the standby; there is no third provider",
    };
  }

  const ear = standbyEarFor(language);
  if (ear === null) {
    return {
      available: false,
      reason: "no_coverage",
      detail: `Deepgram cannot hear ${language} — this session degrades instead.`,
    };
  }

  if (!opts.configured) {
    return {
      available: false,
      reason: "not_configured",
      // Two separate conditions gate this — ASR_FAILOVER_ENABLED and the key —
      // and the caller collapses them into one boolean. Naming only the key sent
      // an operator hunting for a missing credential during an incident where
      // the key was present and the flag was off, which is the likelier case
      // since the flag is the one that defaults to disabled. The boot log prints
      // both separately; say so rather than guessing which one.
      // No "no standby:" prefix here — session.ts already wraps this detail in
      // that phrase, and saying it twice reads as a stutter in the one log line
      // someone reads during an outage.
      detail:
        "ASR_FAILOVER_ENABLED is off or DEEPGRAM_API_KEY is unset — " +
        "the boot log reports which",
    };
  }

  const code = normalizeLanguage(language);
  if (code === null || !opts.plan.has(code)) {
    return {
      available: false,
      reason: "not_enabled",
      detail: `${language} is not in ASR_FAILOVER_LANGUAGES`,
    };
  }

  return { available: true, provider: "deepgram", ...ear };
}

/** How many of the speakable set have a second ASR in this deployment. Asserted in tests. */
export function redundancyProfile(
  speakable: readonly LanguageCode[],
  plan: AsrFailoverPlan,
): {
  redundant: LanguageCode[];
  singleVendor: LanguageCode[];
} {
  return {
    redundant: speakable.filter((c) => plan.has(c)),
    singleVendor: speakable.filter((c) => !plan.has(c)),
  };
}
