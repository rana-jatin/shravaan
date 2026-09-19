/**
 * Speaker verification's two spoken controls: "learn my voice", "forget my
 * voice" (ADR 0015 §8, W-3b).
 *
 * Configured by one switch, VOICE_ENROLMENT_ENABLED, and off by default:
 * enrolling a voice is collecting biometric data, and who may consent to that
 * for somebody with dementia is ADR 0015 open question 3. Off, nothing here is
 * registered and nobody can enrol, but a device's verdicts still count, because
 * the attribution itself is W-3a and needs no tool.
 *
 * On, the tools are still offered only to a device whose hello said it can
 * verify (`requires_device: "voice_id"`), so a deployment can turn this on
 * before its devices can do it without the companion offering a promise.
 */

import { pendingVoiceReview } from "../copy/voice.ts";
import { VOICE_TOOLS } from "../tools/voice.ts";
import type { Capability, CapabilityReport } from "./types.ts";

export const voiceCapability: Capability = {
  name: "voice_id",
  isConfigured: (cfg) => cfg.voiceId.enrolment,
  register(registry): CapabilityReport {
    for (const spec of VOICE_TOOLS) registry.register(spec);
    return {
      name: "voice_id",
      registered: true,
      tools: VOICE_TOOLS.map((t) => t.name),
      detail: {
        offered_to: "devices that say they can verify (hello.voice_id)",
        voiceprint: "on the device only",
        unreviewed_languages: [...new Set(pendingVoiceReview().map((e) => e.language))],
      },
    };
  },
};
