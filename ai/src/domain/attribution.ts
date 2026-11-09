/**
 * Whose voice woke the device — attribution, not authentication.
 *
 * ADR 0015 §8. The device compares the wake phrase against a voiceprint it
 * keeps and never sends, and puts the verdict on `wake`. This file decides what
 * the server makes of it, and the answer is deliberately small: a NON-MATCH
 * withholds the writes §8 names — a medication confirmation, a reading, a
 * setting, a memory — and nothing else. Help, stop, music, conversation, every
 * read: unaffected. An eighty-year-old's voice moves with a cold, the time of
 * day, dentures out, and a device that refused on a non-match would refuse the
 * person it exists for on exactly their worst days.
 *
 * THREE ANSWERS, NOT TWO, and the third is the common one. `unknown` is every
 * device that does not verify — every device today — and every stretch of
 * listening nobody woke with the phrase: the answer to a reminder opens the
 * microphone without a wake clip to check. `unknown` withholds nothing. It is
 * what the product did before verification existed, and it must stay that.
 */

import type { VoiceVerdict } from "@sp-i/protocol/device.ts";

// The wire half of this file (the verdict, the hello's `voice_id`, the
// enrolment report, and the parsers that check them) moved to the protocol
// package with the rest of what a device sends. Re-exported so every caller
// keeps importing them from where it always has.
export {
  parseEnrolmentReport,
  parseVoiceIdHello,
  parseVoiceVerdict,
  type EnrolmentReport,
  type VoiceVerdict,
} from "@sp-i/protocol/device.ts";

export type Attribution = "person" | "someone_else" | "unknown";

export function attributionOf(verdict: VoiceVerdict | null): Attribution {
  if (verdict === null) return "unknown";
  return verdict.match ? "person" : "someone_else";
}
