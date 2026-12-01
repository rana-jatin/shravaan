/**
 * Environment configuration, validated once at boot.
 *
 * Audio rates are NOT free choices. Sarvam's realtime STT socket accepts only
 * 8000 or 16000 and closes with code 4000 otherwise; Bulbul streaming is capped
 * at 24 kHz. Those constraints are enforced here rather than discovered at
 * runtime as a dropped connection.
 *
 * ONE FILE PER CONCERN (docs/09 step 8.1). This was one 1,100-line function,
 * so adding a capability meant editing the middle of it. Now each concern is a
 * section in ./sections/, and this file does two things only: the checks that
 * span sections, which run first, and putting the sections together in a fixed
 * order. `Config` is still `ReturnType<typeof loadConfig>`, so its shape is
 * what it was. The order matters twice over: it is the order of the keys, and
 * the order a bad environment's errors are reported in.
 */

import { opt, num, parsePairs } from "./read.ts";
import { sessionSection } from "./sections/session.ts";
import { serverSection } from "./sections/server.ts";
import { voiceSection } from "./sections/voice.ts";
import { chatSection } from "./sections/chat.ts";
import { careSignalsSection } from "./sections/care-signals.ts";
import { toolsSection } from "./sections/tools.ts";
import { remindersSection } from "./sections/reminders.ts";
import { vitalsSection } from "./sections/vitals.ts";
import { alertsSection } from "./sections/alerts.ts";
import { sensorsSection } from "./sections/sensors.ts";
import { deviceAlertsSection } from "./sections/device-alerts.ts";

const ASR_ALLOWED_RATES = [8000, 16000] as const;
const TTS_MAX_STREAMING_RATE = 24000;

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig() {
  const asrSampleRate = num("ASR_SAMPLE_RATE", 16000);
  const ttsSampleRate = num("TTS_SAMPLE_RATE", 24000);

  if (!ASR_ALLOWED_RATES.includes(asrSampleRate as 8000 | 16000)) {
    throw new Error(
      `ASR_SAMPLE_RATE must be 8000 or 16000 (Sarvam closes the socket with code 4000 ` +
        `otherwise). Got ${asrSampleRate}.`,
    );
  }
  if (ttsSampleRate > TTS_MAX_STREAMING_RATE) {
    throw new Error(
      `TTS_SAMPLE_RATE must be <= ${TTS_MAX_STREAMING_RATE} — Bulbul streaming is capped ` +
        `at 24 kHz. Got ${ttsSampleRate}.`,
    );
  }

  // Fail at boot, not at the end of the first English session. The alternative
  // is a deployment that believes it is recording wellbeing signals and silently
  // writes none for a week — a broken feature nobody is watching is worse than a
  // process that will not start.
  if (opt("CARE_SIGNALS_ENABLED", "false") === "true" && !process.env["DEEPGRAM_API_KEY"]?.trim()) {
    throw new Error(
      "CARE_SIGNALS_ENABLED=true requires DEEPGRAM_API_KEY — the analysis runs on " +
        "Deepgram's /v1/read. See docs/adr/0009-audio-intelligence.md.",
    );
  }

  // Who serves first. A typo here must not quietly mean Sarvam, and Deepgram
  // first with no key would fail every session's first word.
  for (const name of ["ASR_PRIMARY", "TTS_PRIMARY"]) {
    const raw = opt(name, "sarvam").trim().toLowerCase();
    if (raw !== "sarvam" && raw !== "deepgram") {
      throw new Error(`${name} must be "sarvam" or "deepgram". Got "${raw}".`);
    }
    if (raw === "deepgram" && !process.env["DEEPGRAM_API_KEY"]?.trim()) {
      throw new Error(
        `${name}=deepgram requires DEEPGRAM_API_KEY — Deepgram would serve every session first.`,
      );
    }
  }

  // Who thinks. Same rules as the ASR and TTS primaries above: a typo must not
  // quietly mean Sarvam, and a provider with no key would fail every first turn.
  {
    const raw = opt("LLM_PRIMARY", "sarvam").trim().toLowerCase();
    if (raw !== "sarvam" && raw !== "deepgram" && raw !== "openai") {
      throw new Error(`LLM_PRIMARY must be "sarvam", "deepgram" or "openai". Got "${raw}".`);
    }
    if (raw === "openai") {
      for (const name of ["OPENAI_COMPAT_BASE", "OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_MODEL"]) {
        if (!process.env[name]?.trim()) {
          throw new Error(`LLM_PRIMARY=openai requires ${name}.`);
        }
      }
      const auth = opt("OPENAI_COMPAT_AUTH", "bearer").trim().toLowerCase();
      if (auth !== "bearer" && auth !== "api-key") {
        throw new Error(`OPENAI_COMPAT_AUTH must be "bearer" or "api-key". Got "${auth}".`);
      }
    }
    if (raw === "deepgram" && !process.env["DEEPGRAM_API_KEY"]?.trim()) {
      throw new Error("LLM_PRIMARY=deepgram requires DEEPGRAM_API_KEY.");
    }
  }

  // The same rule, for the TTS standby: switched on with no key, the first
  // Bulbul outage would find no second voice and close every session anyway,
  // which is the one moment the flag exists for.
  if (opt("TTS_FAILOVER_ENABLED", "false") === "true" && !process.env["DEEPGRAM_API_KEY"]?.trim()) {
    throw new Error(
      "TTS_FAILOVER_ENABLED=true requires DEEPGRAM_API_KEY — the standby voice is " +
        "Deepgram's. See docs/adr/0019-deepgram-tts-standby.md.",
    );
  }

  // The same rule, for the health snapshot: switched on with nowhere to fetch
  // it from would boot a deployment that believes the model can see readings
  // and renders nothing, turn after turn, with no line saying why.
  const snapshotEnabled = opt("VITALS_SNAPSHOT_IN_PROMPT", "false") === "true";
  if (
    snapshotEnabled &&
    (!process.env["VITALS_API_BASE"]?.trim() || !process.env["VITALS_API_KEY"]?.trim())
  ) {
    throw new Error(
      "VITALS_SNAPSHOT_IN_PROMPT=true requires VITALS_API_BASE and VITALS_API_KEY — the " +
        "snapshot comes from the safety service. See docs/adr/0014-health-snapshot-in-prompt.md.",
    );
  }
  const snapshotMaxAgeHours = num("VITALS_SNAPSHOT_MAX_AGE_HOURS", 24);
  // The service caps its window at 72 and answers 422 above it — which would
  // be a snapshot that fails on every turn and is logged as a warning nobody
  // reads. Refused here instead, where the operator is looking.
  if (
    !Number.isInteger(snapshotMaxAgeHours) ||
    snapshotMaxAgeHours < 1 ||
    snapshotMaxAgeHours > 72
  ) {
    throw new Error(
      `VITALS_SNAPSHOT_MAX_AGE_HOURS must be a whole number from 1 to 72. Got ${snapshotMaxAgeHours}.`,
    );
  }
  const snapshotRefreshSeconds = num("VITALS_SNAPSHOT_REFRESH_SECONDS", 30);
  if (snapshotRefreshSeconds < 5) {
    throw new Error(
      `VITALS_SNAPSHOT_REFRESH_SECONDS must be at least 5 — it is fetched per session, and ` +
        `every live conversation polling the safety service faster than that buys nothing a ` +
        `person could notice. Got ${snapshotRefreshSeconds}.`,
    );
  }

  // Same rule as CARE_SIGNALS_ENABLED above: fail at boot rather than on the
  // mobile app's first typed message. Groq is the mobile app's TEXT-chat model
  // ONLY — see ai/src/providers/groq-llm.ts — but a build that believes it can
  // answer typed chat and cannot is the same class of silent gap.
  if (opt("GROQ_ENABLED", "false") === "true" && !process.env["GROQ_API_KEY"]?.trim()) {
    throw new Error(
      "GROQ_ENABLED=true requires GROQ_API_KEY — the mobile app's text-chat mode calls Groq " +
        "directly for a reply. See ai/src/providers/groq-llm.ts.",
    );
  }

  // Parsed ONCE each. Every one of these was previously parsed twice — once for
  // the pairs and again for the orphans — which is two chances for the two
  // halves to disagree about what a value contained.
  const news = parsePairs(process.env["NEWS_FEEDS"]);
  const calendars = parsePairs(process.env["CALENDAR_FEEDS"]);
  const googleCalendars = parsePairs(process.env["GOOGLE_CALENDAR_IDS"]);

  return {
    ...sessionSection(),
    ...serverSection(),
    ...voiceSection({ asrSampleRate, ttsSampleRate }),
    ...chatSection(),
    ...careSignalsSection(),
    ...toolsSection({ news, calendars, googleCalendars }),
    ...remindersSection(),
    ...vitalsSection({ snapshotEnabled, snapshotMaxAgeHours, snapshotRefreshSeconds }),
    ...alertsSection(),
    ...sensorsSection(),
    ...deviceAlertsSection(),
  };
}
