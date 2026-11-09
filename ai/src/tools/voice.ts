/**
 * "Learn my voice" and "forget my voice" (ADR 0015 §8, W-3b).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * NEITHER TOOL TOUCHES A VOICEPRINT. The print is made, kept and deleted on the
 * device, and never crosses the socket; these ask the device to do it, through
 * the session. What comes back is a verdict on each later wake, and nothing
 * else.
 *
 * OFFERED ONLY TO A DEVICE THAT SAID IT CAN VERIFY (`requires_device`), and
 * registered only where a deployment turned enrolment on (see
 * capabilities/voice.ts). Offering "shall I learn your voice?" on a device that
 * cannot would be a promise with nothing behind it.
 *
 * ENROLMENT IS A WRITE ABOUT THE PERSON, and follows CONTRIBUTING.md's rule: a
 * visitor's voice (`someone_else`) is refused, because a visitor enrolling
 * themselves would make the person the stranger on their own device. `unknown`
 * is allowed, since that is every stretch nobody woke with the phrase.
 * FORGETTING IS NOT GATED: deleting biometric data is the direction consent
 * runs, and the device falls back to "no verdict", where every device began.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { ToolSpec } from "./registry.ts";
import { INSTANT_MS } from "./types.ts";

/** Takes of the wake phrase the voiceprint is made from. */
export const ENROL_TAKES = 3;

/** How long the device has to confirm a deletion before it counts as failing. */
export const FORGET_MS = 5000;

export const enrolMyVoice: ToolSpec = {
  name: "enrol_my_voice",
  description:
    "Learn the user's voice on this device, so it can tell when it is them who " +
    "wakes it. Call ONLY when the user themselves clearly asks you to learn, " +
    "remember or recognise THEIR voice — never on your own suggestion, and " +
    "never for somebody else. The voiceprint stays on this device and is never " +
    "sent anywhere. On `started: true`, tell them, in one short sentence, to say " +
    "the wake phrase (`phrase`) `takes` times after you finish speaking, with a " +
    "pause between each; you will tell them when it is done. If `replacing` is " +
    "true, the voice it knew is replaced. On `started: false`, explain briefly: " +
    "`voice_not_matched` means you cannot change this for them right now; " +
    "`media_playing` means stop the music first; `try_later` means it has " +
    "not worked twice in the last few minutes, so suggest trying again later, " +
    "and do not ask them to say the phrase now.",
  parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
  deadline_ms: INSTANT_MS,
  requires_device: "voice_id",
  handler: async (_args, ctx) => {
    const r = ctx.host.enrolVoice(ENROL_TAKES);
    return r.started
      ? { started: true, phrase: r.phrase, takes: r.takes, replacing: r.replacing }
      : { started: false, reason: r.reason };
  },
};

export const forgetMyVoice: ToolSpec = {
  name: "forget_my_voice",
  description:
    "Delete the voiceprint stored on this device, when the user asks you to " +
    "forget or stop recognising their voice. It is deleted from the device " +
    "itself. Afterwards the device does not recognise anybody's voice until " +
    "someone asks it to learn theirs again.",
  parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
  deadline_ms: FORGET_MS + 500,
  requires_device: "voice_id",
  handler: async (_args, ctx) => {
    const { existed } = await ctx.host.forgetVoice();
    return { forgotten: true, had_voiceprint: existed };
  },
};

export const VOICE_TOOLS: readonly ToolSpec[] = [enrolMyVoice, forgetMyVoice];
