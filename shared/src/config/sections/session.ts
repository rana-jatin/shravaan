/**
 * How a conversation starts before anything is known about the person: the
 * seed language, the fallback timezone, and the echo guard.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { opt, num } from "../read.ts";

export function sessionSection() {
  return {
    defaultSeedLanguage: opt("DEFAULT_SEED_LANGUAGE", "hi-IN"),
    /**
     * Fallback for `get_time` when JSON context carries no `identity.timezone`.
     * The model has no clock, so a wrong zone here is a confidently wrong answer
     * rather than a missing one — set it per deployment region.
     */
    defaultTimezone: opt("DEFAULT_TIMEZONE", "Asia/Kolkata"),
    /**
     * Echo guard. NOT a substitute for device-side AEC — the second layer that
     * catches what leaks through. See docs/adr/0007-audio-front-end.md
     *
     * Defaults are deliberately conservative: a bot that occasionally misses an
     * interruption is tolerable, one that interrupts itself is unusable. Tune
     * toward sensitivity only once AEC is measured on real hardware.
     */
    echoGuard: {
      suppressionWindowMs: num("ECHO_SUPPRESSION_MS", 400),
      requireTranscript: opt("ECHO_REQUIRE_TRANSCRIPT", "true") !== "false",
      selfEchoThreshold: num("ECHO_SELF_THRESHOLD", 0.6),
      /** Emergency fallback from ADR 0007: mutes barge-in entirely. */
      halfDuplex: opt("HALF_DUPLEX", "false") === "true",
    },
  };
}
