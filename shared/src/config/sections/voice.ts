/**
 * The voice line: Sarvam, the audio rates, listening on a wake word, the
 * voice check, and Deepgram as the ASR and TTS standby.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { req, opt, num, positive } from "../read.ts";

/** Which vendor serves first. Anything but `deepgram` is `sarvam`; env.ts refuses the typo. */
export type VoiceProvider = "sarvam" | "deepgram";

/**
 * Who thinks. No `groq`: it was tried on the voice path and a free key's 8,000
 * tokens a minute throttles it after two requests (docs/adr/0021).
 */
export type LlmProvider = "sarvam" | "deepgram" | "openai";

function llmPrimary(): LlmProvider {
  const raw = opt("LLM_PRIMARY", "sarvam").trim().toLowerCase();
  return raw === "deepgram" || raw === "openai" ? raw : "sarvam";
}

function primaryProvider(name: string): VoiceProvider {
  return opt(name, "sarvam").trim().toLowerCase() === "deepgram" ? "deepgram" : "sarvam";
}

export function voiceSection({
  asrSampleRate,
  ttsSampleRate,
}: {
  asrSampleRate: number;
  ttsSampleRate: number;
}) {
  return {
    /** Sarvam: ASR, LLM and TTS. Every hop on the default path. */
    sarvam: {
      apiKey: req("SARVAM_API_KEY"),
      // NOTE: these bases come from Sarvam's guide pages. The API-reference pages
      // that would confirm exact hostnames returned 404 during research
      // (docs/05-open-questions.md Q12). Verify before first run.
      apiBase: opt("SARVAM_API_BASE", "https://api.sarvam.ai"),
      wsBase: opt("SARVAM_WS_BASE", "wss://api.sarvam.ai"),
      asrModel: opt("SARVAM_ASR_MODEL", "saaras:v3-realtime"),
      ttsModel: opt("SARVAM_TTS_MODEL", "bulbul:v3"),
      /**
       * `sarvam-105b-conversations`, NOT `sarvam-105b`. Both are live on
       * `/v1/models`; only one of them can hold a conversation.
       *
       * sarvam-105b is a REASONING model. It streams thousands of characters of
       * `reasoning_content` before the first `content` token, and nothing about
       * that is visible in the response shape until you look for the field.
       * Measured over 12 identical calls, 2026-08-30:
       *
       *                        sarvam-105b    sarvam-105b-conversations
       *   first content token   12,777 ms     313 ms      (median)
       *   reasoning_content     4.9k-7.8k     0            chars/turn
       *   empty completions     3/12          0/12
       *   dropped connections   2/12          0/12
       *
       * The latency alone disqualifies it: the clause chunker exists to start
       * synthesis at the first clause boundary, and it cannot start before a
       * clause exists. Twelve seconds of silence is not a companion.
       *
       * The empty completions were the same cause, not a separate fault — the
       * reasoning burn is what exhausted capacity. Sarvam sheds load as a 200 with
       * zero content deltas, or a dropped socket. Never a 429.
       *
       * Two things carry over to the conversations model, so do not delete them:
       * the `{}{}` argument retransmission (`accumulateArgs`), which still occurs;
       * and `max_tokens` counting reasoning tokens, which is only harmless while
       * the reasoning model is unused.
       *
       * KNOWN, and off the product path: `tool_choice: "required"` degenerates on
       * this model — it emits the call, then loops whitespace to the token cap
       * (87 s, finish_reason "length"). The orchestrator only ever sends "auto"
       * and "none" (src/orchestrator/session.ts). Keep it that way.
       */
      llmModel: opt("SARVAM_LLM_MODEL", "sarvam-105b-conversations"),
      /**
       * ANSWERED against a live key, 2026-08-29: the token is `auto`.
       *
       * Sarvam's docs gave three answers — "auto" (realtime page), "unknown"
       * (Saaras page and the agent product), and explicit-required (streaming
       * guide) — and this defaulted to "unknown", which the socket rejects:
       *
       *   4000 Unsupported language_code 'unknown'. Supported values: auto,
       *   hi-IN, bn-IN, kn-IN, ml-IN, mr-IN, or-IN, pa-IN, ta-IN, te-IN, …
       *
       * That is every session with no profile and no locale hint, so the default
       * mattered. docs/05-open-questions.md Q1
       */
      asrAutodetectToken: opt("ASR_AUTODETECT_TOKEN", "auto"),
    },

    /** Wire format. Not free choices - see the rate checks above. */
    audio: {
      asrSampleRate,
      ttsSampleRate,
      ttsSpeaker: opt("TTS_SPEAKER", "shubh"),
      ttsPace: num("TTS_PACE", 1.0),
    },

    /**
     * For a device that holds its microphone until woken (`hello.listen:
     * "on_wake"`). A device that does not ask for this streams all day and
     * none of it applies.
     */
    listening: {
      /**
       * How long the ASR stays open after the conversation goes quiet — the
       * window for a follow-up, or for answering a reminder, without saying the
       * wake word again. Measured from the end of our own reply, not from the
       * wake: a long answer must not eat the time the person has to respond.
       *
       * A GUESS until W-0 measures it. Shorter spends less Sarvam time and
       * hears less of a television; longer is kinder to somebody who answers
       * slowly. A reminder answered after the window has closed is not lost —
       * it is an unconfirmed dose, and the ladder already handles that.
       */
      idleMs: positive("LISTEN_IDLE_MS", 10000),
      /**
       * Let the phone wake the person's device: a tap on the Voice tab calls
       * `POST /api/cap/talk/wake` (ai/src/capabilities/talk.ts), for a device
       * with no wake word of its own, like the ESP32 in esp32/.
       *
       * OFF BY DEFAULT, because it lets an HTTP caller open a microphone in
       * somebody's home. The caller is admitted the way the device socket
       * admits a device, and learns only whether the ear opened, never what
       * it heard.
       */
      tapToTalk: opt("TAP_TO_TALK_ENABLED", "false") === "true",
    },

    /**
     * Speaker verification's server half (ADR 0015 §8, W-3b). The voiceprint is
     * made and kept on the device; what this turns on is the two tools that ask
     * the device to make one or delete one — "remember my voice", "forget my
     * voice" — offered only to a device that says it can.
     *
     * OFF BY DEFAULT, BECAUSE IT COLLECTS BIOMETRIC DATA and who may consent to
     * that for somebody with dementia is open (ADR 0015 open question 3). A
     * deployment turns it on after deciding that, not before. Off, a device's
     * verdicts still count, but nobody can enrol.
     */
    voiceId: {
      enrolment: opt("VOICE_ENROLMENT_ENABLED", "false") === "true",
    },

    /**
     * WHO THINKS. `sarvam` (sarvam-105b-conversations, India-resident) unless a
     * deployment says otherwise. `deepgram` is Deepgram's hosted think-fast over
     * POST /v1/think (Early Access, global endpoint only; see
     * ai/src/providers/deepgram-llm.ts). One setting for everything that uses
     * `createLlm`: the voice turn loop AND the memory distiller, so what is said
     * goes wherever this points.
     */
    llm: {
      primary: llmPrimary(),
    },

    /**
     * `LLM_PRIMARY=openai`: any OpenAI-compatible chat endpoint (Azure OpenAI,
     * Amazon Bedrock's OpenAI endpoint). See ai/src/providers/openai-compat-llm.ts.
     * UNMEASURED until `npm run verify:llm -- --provider openai` has run.
     */
    openaiCompat: {
      /** Everything before `/chat/completions`. Azure classic: .../openai/deployments/NAME */
      base: opt("OPENAI_COMPAT_BASE", ""),
      apiKey: process.env["OPENAI_COMPAT_API_KEY"]?.trim() || null,
      /** The model id, or on Azure's v1 surface the deployment name. */
      model: opt("OPENAI_COMPAT_MODEL", ""),
      /** `api-key` header (Azure classic) or `bearer` (Bedrock, Azure v1). */
      auth:
        opt("OPENAI_COMPAT_AUTH", "bearer").trim().toLowerCase() === "api-key"
          ? ("api-key" as const)
          : ("bearer" as const),
      /** Appended to every call, e.g. `api-version=2024-10-21` for Azure classic. */
      query: opt("OPENAI_COMPAT_QUERY", ""),
      /**
       * Sent as `reasoning_effort` when set (none, minimal, low, medium, high).
       * For a reasoning model such as gpt-5-nano, the default effort took ~6 s to
       * the first spoken word on the repo's scenarios (ADR 0021). Empty sends nothing.
       */
      reasoningEffort: opt("OPENAI_COMPAT_REASONING_EFFORT", "").trim(),
    },

    /** Deepgram. Several features share one credential, which is why the key
     * lives here rather than inside any of them. */
    deepgram: {
      apiKey: process.env["DEEPGRAM_API_KEY"]?.trim() || null,
      wsBase: opt("DEEPGRAM_WS_BASE", "wss://api.deepgram.com"),
      /** Flux Multilingual: the only Deepgram streaming model that reaches Hindi. */
      asrModel: opt("DEEPGRAM_ASR_MODEL", "flux-general-multi"),
      /** Same host as the ASR standby, different scheme — this half is REST. */
      readBase: opt("DEEPGRAM_READ_BASE", "https://api.deepgram.com"),
      /**
       * The TTS standby's host. INDIA BY DEFAULT, unlike the two above: Deepgram
       * lists api.in.deepgram.com for its non-English voices, and against a live
       * key on 2026-12-01 it served Hindi, Tamil and English with first audio in
       * ~150 ms, against ~430 ms from the global host (`npm run verify:tts`).
       * Whether it also keeps the text in India is Deepgram's contract to state,
       * not something a socket shows: docs/05-open-questions.md Q14.
       */
      ttsBase: opt("DEEPGRAM_TTS_BASE", "wss://api.in.deepgram.com"),
      /**
       * The LLM's host. GLOBAL ONLY: Deepgram's docs say Early Access "requests
       * run on the global endpoint only", and there is no India host for it.
       */
      llmBase: opt("DEEPGRAM_LLM_BASE", "https://agent.deepgram.com"),
      /** `think-fast` needs the Model Improvement Program: Deepgram KEEPS every
       * request for training. `phonellm-mini-alpha-2-fp8` can opt out (with a
       * paid add-on) but measured badly in Indic languages. See ADR 0021. */
      llmModel: opt("DEEPGRAM_LLM_MODEL", "think-fast"),
      /** Sent as `mip_opt_out`. Only phoneLLM mini accepts it; think-fast 400s. */
      llmMipOptOut: opt("DEEPGRAM_LLM_MIP_OPT_OUT", "false") === "true",
    },

    /**
     * The TTS standby (docs/adr/0019-deepgram-tts-standby.md). Off by default.
     *
     * When Bulbul is gone for good, a session that has a Deepgram voice for its
     * language keeps talking in that voice instead of apologising and closing.
     * It is a DIFFERENT VOICE: the companion audibly becomes somebody else for
     * the rest of the session, which ADR 0005 counted as a cost and still is.
     * The trade is that versus silence and a closed session.
     */
    ttsFailover: {
      /**
       * WHO SPEAKS FIRST. `sarvam` (Bulbul, India-resident) unless a deployment
       * says `deepgram`, which then speaks every language listed in
       * TTS_FAILOVER_LANGUAGES and leaves the rest to Bulbul; Bulbul is then
       * the standby, and never the other way round in the same session. Needs
       * no TTS_FAILOVER_ENABLED: that flag is for Bulbul being the primary.
       * Residency is the cost: every reply's text goes to Deepgram, always.
       */
      primary: primaryProvider("TTS_PRIMARY"),
      enabled: opt("TTS_FAILOVER_ENABLED", "false") === "true",
      /**
       * Which languages may fail over. Hindi and English by default, because they
       * are the two with Deepgram's number normalisation: the six Early Access
       * voices (bn, ta, te, gu, kn, mr) are documented to need digits written as
       * words, and a reply about a reading or a time hands them digits. Add one
       * after a native speaker has listened to `npm run verify:tts -- --render`.
       * A language Deepgram has no voice for refuses to boot.
       */
      languages: (process.env["TTS_FAILOVER_LANGUAGES"] ?? "hi-IN,en-IN")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== ""),
      /**
       * `hi-IN=rahul,ta-IN=vinoth`: a voice per language, in place of the default
       * (ai/src/domain/tts-failover.ts). The copy is written for a masculine
       * speaker (src/copy/refusals.ts), so a female voice is a boot warning.
       */
      voices: process.env["DEEPGRAM_TTS_VOICES"] ?? "",
    },

    /** The ASR standby (ADR 0006). Off by default: enabling it relocates
     * audio out of India. */
    asrFailover: {
      /**
       * WHO HEARS FIRST. `sarvam` unless a deployment says `deepgram`, which
       * then hears every language listed in ASR_FAILOVER_LANGUAGES (Flux for
       * Hindi and English, Nova-3 for the rest) and leaves the others to
       * Sarvam. Sarvam is then the standby for a session that Deepgram drops.
       * Needs no ASR_FAILOVER_ENABLED. Residency is the cost: every word the
       * person says leaves India, always, not only in an incident (docs/05 Q14).
       */
      primary: primaryProvider("ASR_PRIMARY"),
      // --- Degradation (slice 8) ------------------------------------------------

      /**
       * ASR failover to Deepgram: Flux for `hi-IN` and `en-IN`, Nova-3 for the
       * other nine (ADR 0020), each language opt-in below.
       *
       * OFF BY DEFAULT, AND NOT BECAUSE OF COVERAGE.
       *
       * Sarvam's pitch includes "Data residency in India"
       * (https://docs.sarvam.ai/conversations/overview.md). Deepgram publishes EU
       * and AU endpoints and **no India region**
       * (https://deepgram.com/learn/deepgram-eu-endpoint-now-generally-available).
       * So an automatic failover quietly relocates a user's voice out of the
       * country, mid-conversation, as an incident-response side effect. That is a
       * decision for whoever owns the data-protection posture, not a default.
       * See docs/05-open-questions.md Q14.
       */
      enabled: opt("ASR_FAILOVER_ENABLED", "false") === "true",
      /**
       * Which languages may fail over. Hindi and English by default: the two on
       * Flux, whose turn-taking was verified live (`npm run verify:asr`). The
       * other nine are heard by Nova-3 (docs/adr/0020-nova-3-asr-standby.md),
       * whose end of turn is Deepgram's UtteranceEnd and has never been tuned
       * against a person talking; add one after it has been tried in that
       * language. A language Deepgram cannot hear refuses to boot.
       */
      languages: (process.env["ASR_FAILOVER_LANGUAGES"] ?? "hi-IN,en-IN")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== ""),
    },

    /** Nova-3, the standby's ear for the nine languages Flux cannot hear. */
    nova: {
      model: opt("DEEPGRAM_NOVA_MODEL", "nova-3"),
      /**
       * How long without a word ends a turn. Deepgram's minimum is 1000. NOT
       * Nova's `speech_final`: on a live Hindi capture (2026-12-01) that fired at
       * the comma in "मुझे आज थोड़ा सरदर्द है, लेकिन मैंने दवा ले ली है", and the
       * session would have answered half a sentence. The cost is ~1.4 s more
       * before a reply than Flux's own end-of-turn.
       */
      utteranceEndMs: Math.max(1000, num("DEEPGRAM_NOVA_UTTERANCE_END_MS", 1000)),
    },
  };
}
