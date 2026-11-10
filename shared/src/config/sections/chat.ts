/**
 * The typed chat on the mobile app, answered by Groq, and whether it shares
 * the voice line's memory.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { opt } from "../read.ts";

export function chatSection() {
  return {
    /**
     * Groq — the LLM behind the mobile app's TEXT chat mode, and ONLY that
     * mode. `ai/src/orchestrator/session.ts` (the voice turn loop) never reads
     * this block and `createLlm` (ai/src/providers/factories.ts) never
     * returns a `GroqLlm`: ADR 0003 chose Sarvam-105B for every hop of a
     * spoken conversation specifically so it stays in India, and that has not
     * changed. See ai/src/providers/groq-llm.ts and
     * backend/src/composition/chat.ts, which is the only thing that
     * constructs one.
     *
     * OFF BY DEFAULT, same reasoning as asrFailover just above: enabling it
     * sends whatever the person TYPED — never their voice, and now an image
     * they CHOSE to attach — to Groq Cloud, which publishes no India region. A
     * smaller exposure than the voice path, still the same class of decision,
     * and a photo from inside somebody's home is the largest thing this block
     * has sent yet. See docs/05-open-questions.md Q14.
     */
    groq: {
      enabled: opt("GROQ_ENABLED", "false") === "true",
      apiKey: process.env["GROQ_API_KEY"]?.trim() || null,
      apiBase: opt("GROQ_API_BASE", "https://api.groq.com/openai/v1"),
      // `llama-3.3-70b-versatile` — Groq's previous default — has since been
      // retired from at least some account tiers (measured: a live key got
      // `model_not_found` for it, 2026-09-19). `openai/gpt-oss-20b` is
      // confirmed live on that same key. It reasons; see the header of
      // ai/src/providers/groq-llm.ts for why that is safe to ignore here.
      model: opt("GROQ_MODEL", "openai/gpt-oss-20b"),
      /**
       * The model a message WITH AN IMAGE goes to instead, because the text
       * one cannot see.
       *
       * `qwen/qwen3.8-27b` is the ONLY image-capable chat model on that key's
       * lineup — measured, 2026-09-19, by reading `input_modalities` from
       * `GET /v1/models`: every other chat model reports `["text"]` and this
       * one reports `["text","image"]`. A text-only model handed an
       * `image_url` part rejects the request, so this is a routing decision
       * rather than a preference. Re-check that field against your own key
       * before changing it; Groq's lineup moves.
       */
      visionModel: opt("GROQ_VISION_MODEL", "qwen/qwen3.8-27b"),
      /**
       * Typed chat shares the voice line's memory: it reads the same profile,
       * preferences and recent voice exchanges, and what is typed (and what a
       * photo was described as) is written back for the voice line to know.
       * See backend/src/composition/chat.ts.
       *
       * OFF BY DEFAULT, AND SEPARATE FROM `enabled` ON PURPOSE. `GROQ_ENABLED`
       * decided that what somebody TYPES may leave India. This one decides that
       * what they SAID, on a line whose every hop was chosen to stay in India
       * (ADR 0003), may leave too — distilled facts, conversation summaries and
       * the last hour's voice exchanges, sent to Groq with every typed message.
       * A wider exposure than typing, and not something turning chat on should
       * decide quietly. See docs/05-open-questions.md Q14.
       *
       * Ignored unless `enabled`: with chat off nothing reaches Groq at all.
       */
      sharedMemory: opt("CHAT_SHARED_MEMORY", "false") === "true",
    },
  };
}
