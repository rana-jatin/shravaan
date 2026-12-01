/**
 * How a session gets its provider clients.
 *
 * This module exists to be the ONLY place outside `src/server.ts` that names a
 * concrete provider class. `Session` used to build all three itself — an ASR in
 * `#openAsr`, a TTS in `#openTts`, an LLM in the constructor — which meant
 * constructing a `Session` opened live WebSockets to Sarvam, which meant the turn
 * loop, barge-in, the filler policy and the echo-guard lifecycle had no tests at
 * all (docs/07-defect-register.md §9).
 *
 * These are the defaults. `SessionDeps.makeAsr` / `makeTts` / `makeLlm` override
 * them, and nothing but a test should.
 *
 * NOTE the shape of `AsrSpec`: a discriminated union rather than a bare options
 * object. Two reasons, both load-bearing. The default factory narrows on
 * `provider` without a cast, since the two clients take genuinely different
 * options. And a fake is TOLD which provider it is standing in for — which is
 * what a test of the failover ladder has to assert on, since the whole point of
 * D4 is that the standby needs telling about a language switch and the default
 * provider must not be.
 *
 * The TTS factory reaches the same end differently: a third argument, defaulting
 * to Bulbul. Both TTS clients take the same `TtsOptions` (for Deepgram `speaker`
 * is the voice name), so a union would only rename the fields, and every caller
 * that has only ever meant Bulbul — the session's first voice, the chat's
 * read-aloud — keeps its call unchanged.
 */

import type { Config } from "@sp-i/shared/config/env.ts";
import type { AsrClient } from "./asr-client.ts";
import { DeepgramAsr, type DeepgramAsrOptions } from "./deepgram-asr.ts";
import { DeepgramNovaAsr, type DeepgramNovaOptions } from "./deepgram-nova-asr.ts";
import { SarvamAsr, type AsrOptions } from "./sarvam-asr.ts";
import type { LlmClient } from "./llm-client.ts";
import { DeepgramLlm } from "./deepgram-llm.ts";
import { OpenAiCompatLlm } from "./openai-compat-llm.ts";
import { SarvamLlm } from "./sarvam-llm.ts";
import type { TtsClient, TtsOptions } from "./tts-client.ts";
import { SarvamTts } from "./sarvam-tts.ts";
import { DeepgramTts } from "./deepgram-tts.ts";
import type { TtsProviderName } from "../domain/tts-failover.ts";

/**
 * The standby has two ears (src/domain/asr-failover.ts): Flux for Hindi and
 * English, Nova-3 for the other nine. Both are `provider: "deepgram"`, because
 * that is what session state records and what "already failed over" means;
 * `model` says which. Absent means Flux, which is every spec written before
 * Nova existed.
 */
export type AsrSpec =
  | { provider: "sarvam"; opts: AsrOptions }
  | { provider: "deepgram"; model?: "flux"; opts: DeepgramAsrOptions }
  | { provider: "deepgram"; model: "nova-3"; opts: DeepgramNovaOptions };

export type AsrFactory = (cfg: Config, spec: AsrSpec) => AsrClient;
export type TtsFactory = (cfg: Config, opts: TtsOptions, provider?: TtsProviderName) => TtsClient;
export type LlmFactory = (cfg: Config) => LlmClient;

export const createAsr: AsrFactory = (cfg, spec) => {
  if (spec.provider === "sarvam") return new SarvamAsr(cfg, spec.opts);
  return spec.model === "nova-3"
    ? new DeepgramNovaAsr(cfg, spec.opts)
    : new DeepgramAsr(cfg, spec.opts);
};

export const createTts: TtsFactory = (cfg, opts, provider = "sarvam") =>
  provider === "deepgram" ? new DeepgramTts(cfg, opts) : new SarvamTts(cfg, opts);

export const createLlm: LlmFactory = (cfg) =>
  cfg.llm.primary === "deepgram"
    ? new DeepgramLlm(cfg)
    : cfg.llm.primary === "openai"
      ? new OpenAiCompatLlm(cfg)
      : new SarvamLlm(cfg);
