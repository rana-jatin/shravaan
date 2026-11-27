/**
 * The voice line: Sarvam, the audio rates, listening on a wake word, the
 * voice check, and Deepgram as the ASR standby.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { req, opt, num, positive } from "../read.ts";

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

    /** Deepgram. Two features share one credential, which is why the key
     * lives here rather than inside either of them. */
    deepgram: {
      apiKey: process.env["DEEPGRAM_API_KEY"]?.trim() || null,
      wsBase: opt("DEEPGRAM_WS_BASE", "wss://api.deepgram.com"),
      /** Flux Multilingual: the only Deepgram streaming model that reaches Hindi. */
      asrModel: opt("DEEPGRAM_ASR_MODEL", "flux-general-multi"),
      /** Same host as the ASR standby, different scheme — this half is REST. */
      readBase: opt("DEEPGRAM_READ_BASE", "https://api.deepgram.com"),
    },

    /** The ASR standby (ADR 0006). Off by default: enabling it relocates
     * audio out of India. */
    asrFailover: {
      // --- Degradation (slice 8) ------------------------------------------------

      /**
       * ASR failover to Deepgram Flux. Covers `hi-IN` and `en-IN` ONLY; nine of our
       * eleven languages have no second ASR at all.
       *
       * OFF BY DEFAULT, AND NOT BECAUSE OF THE COVERAGE GAP.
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
    },
  };
}
