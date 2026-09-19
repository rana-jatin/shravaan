/**
 * Device-facing WebSocket server.
 *
 * Protocol (device <-> server):
 *   device -> server   binary  : linear16 PCM @ ASR_SAMPLE_RATE, mono
 *   device -> server   json    : { type: "hello", uid, sid?, locale_hint?, listen?, voice_id? }
 *                                { type: "wake", trigger, phrase?, voice? } -- woken; streaming now
 *                                { type: "media_ended" }     -- playback finished
 *                                { type: "voice_enrolment", status, n?, of?, takes?, reason? }
 *                                { type: "voice_forgotten", existed }
 *   server -> device   binary  : linear16 PCM @ TTS_SAMPLE_RATE, mono
 *   server -> device   json    : { type: "clear_audio" }        -- flush playback NOW
 *                                { type: "ready", sid }
 *                                { type: "notice", key, language } -- nothing left to say it with
 *                                { type: "session_closed", reason }
 *                                { type: "play_media", source, ... } -- start music
 *                                { type: "stop_media" }              -- stop it
 *                                { type: "set_media_volume", volume }
 *                                { type: "listen" }  -- stream the microphone
 *                                { type: "sleep" }   -- stop streaming it
 *                                { type: "enrol_voice", takes } -- learn the voice from the wake phrase
 *                                { type: "forget_voice" }       -- delete the voiceprint
 *
 * WAITING FOR A WAKE IS OPT-IN. A device that sends `listen: "on_wake"` in its
 * hello holds its microphone until somebody wakes it, and nothing leaves the
 * house before then. The session still opens at hello — a reminder can only be
 * spoken into a live one — and what waits for the wake is the ASR socket. The
 * server says `listen` whenever it opens one, including after a reminder, which
 * nobody answers with a wake word; and `sleep` once the conversation has been
 * quiet for LISTEN_IDLE_MS. Whatever it said last is what the device does.
 * Without the field, a device streams all day and hears neither. See
 * Session.wake.
 *
 * A WAKE MAY SAY WHOSE VOICE IT WAS. `voice` is `{ match, score, model }`: the
 * device's own verdict on the wake phrase against a voiceprint it keeps and
 * never sends (ADR 0015 §8). A non-match withholds the writes §8 names and
 * nothing else — help is heard from anyone. Absent or malformed, it is no
 * verdict, and nothing is withheld. See ai/src/domain/attribution.ts.
 *
 * `trigger` is "wake_word" or "help_phrase" from a device running the detector
 * (pi/pi_client/wake), "push_to_talk" from the laptop's key, and
 * "detector_down" from a device whose detector died and is now streaming
 * everything so that help is still heard (ADR 0015 §5). The server treats them
 * alike; the log keeps them apart.
 *
 * A DEVICE THAT VERIFIES SAYS SO. `hello.voice_id` is `{ enrolled, phrase }`,
 * and only such a device is offered "learn my voice" / "forget my voice", and
 * only where VOICE_ENROLMENT_ENABLED. The voiceprint is made and deleted on the
 * device: the server sends `enrol_voice` / `forget_voice` and hears back
 * `voice_enrolment` / `voice_forgotten`, and no audio of the takes, and no
 * voiceprint, ever crosses this socket (ADR 0015 §8).
 *
 * MEDIA IS NOT SPEECH, and does not travel as PCM. `play_media` carries a
 * `source` of "radio" (with `urls`, best first — stations rot, so the device
 * tries the next) or "youtube" (with `video_id`). The DEVICE fetches and plays
 * it; the server never touches those bytes. Same reason `clear_audio` exists:
 * buffered audio lives on the device. A four-minute track is that rule at its
 * most extreme — streaming it server-side would put ~11 MB of PCM per song on
 * this socket alongside TTS. See src/tools/music.ts.
 *
 * `clear_audio` is the barge-in signal. The server decides; the device executes.
 * Buffered audio lives on the device, so only the device can actually drop it.
 * See docs/adr/0007-audio-front-end.md
 */

import { WebSocketServer, type WebSocket } from "ws";

import { loadConfig } from "@sp-i/shared/config/env.ts";
import { assertMatrixIntegrity, SPEAKABLE } from "@sp-i/ai/domain/languages.ts";
import { redundancyProfile } from "@sp-i/ai/domain/asr-failover.ts";
import {
  parseEnrolmentReport,
  parseVoiceIdHello,
  parseVoiceVerdict,
} from "@sp-i/ai/domain/attribution.ts";
import { pendingNativeReview } from "@sp-i/ai/copy/refusals.ts";
import { pendingCopyReview } from "@sp-i/ai/copy/fillers.ts";
import { Session } from "@sp-i/ai/orchestrator/session.ts";
import { SessionRegistry } from "@sp-i/ai/orchestrator/session-registry.ts";
import { HoldingAudio } from "@sp-i/ai/audio/holding-audio.ts";
import { buildMemory } from "./composition/memory.ts";
import { buildEscalationStore, startEscalationRunner } from "./composition/escalation.ts";
import { buildScheduleStore, startScheduler } from "./composition/scheduler.ts";
import { CAPABILITIES, externalSummary, registerCapabilities } from "./composition/tools.ts";

function log(level: string, msg: string, extra: Record<string, unknown> = {}): void {
  const line = { t: new Date().toISOString(), level, msg, ...extra };
  process.stdout.write(`${JSON.stringify(line)}
`);
}

export type ServerHandle = {
  wss: WebSocketServer;
  /** Stops the memory worker too — otherwise it keeps the process alive. */
  shutdown(): void;
};

/**
 * Boot order, and it is an order rather than a list.
 *
 * The matrix check comes first because a typo there is the one failure this
 * whole subsystem exists to prevent, and it is cheaper to find before anything
 * has opened a socket. Config next, since every builder below takes it. Then
 * memory, then the capabilities — one loop over `ai/src/capabilities`, each
 * reporting what it registered rather than leaving server.ts to recompute it
 * from config.
 *
 * This function was 500 lines of the same sequence written inline. The steps
 * have not changed; they are just nameable now, and reachable from a test
 * without a WebSocket server.
 */
export function start(): ServerHandle {
  // Fail fast on a malformed matrix. A typo here becomes a user hearing nothing,
  // which is the one failure this whole subsystem exists to prevent.
  assertMatrixIntegrity();

  const cfg = loadConfig();

  const pending = [
    ...pendingNativeReview().map((p) => p.language),
    ...pendingCopyReview().map((p) => p.language),
  ];
  if (pending.length > 0) {
    log("warn", "spoken copy pending native review — do not ship to users", {
      entries: pending.length,
      languages: [...new Set(pending)],
    });
  }

  const { store, memStream, longTerm, worker } = buildMemory(cfg, log);

  // Before the capabilities, because a capability writes reminders into one and
  // closes ladders in the other from inside a tool call. Nothing is opened or
  // started here — see composition/scheduler.ts and composition/escalation.ts.
  const schedules = buildScheduleStore(cfg);
  const escalations = buildEscalationStore(cfg);

  // Who is live right now. Built here rather than beside the WebSocket server
  // because a capability takes it at registration: a reminder has to be able to
  // find the conversation it belongs in. Empty until a device says hello.
  const sessions = new SessionRegistry();

  // One loop over ai/src/capabilities. This used to be three calls into three
  // differently-shaped composition modules, and the log below recomputed what
  // they had done from six config flags — so it could disagree with what was
  // actually registered. Each capability reports its own line now.
  const capabilities = registerCapabilities(cfg, log, {
    capabilities: CAPABILITIES,
    schedules,
    escalations,
    sessions,
  });
  const { tools } = capabilities;

  log("info", "tools registered", {
    count: tools.all().length,
    names: tools.all().map((t) => t.name),
    external: externalSummary(capabilities.reports, { weatherEnabled: cfg.weather.enabled }),
    note: "sarvam-105b tool-calling verified 2026-08-29 — npm run verify:tools",
  });

  // After the capabilities, because both dispatch to them. Silent and inert
  // until one of them registers a handler — the two are independent, and a
  // capability may reasonably want reminders without escalation.
  const scheduler = startScheduler(cfg, log, schedules, capabilities.occurrenceHandlers);
  const escalation = startEscalationRunner(cfg, log, escalations, capabilities.escalationHandlers);

  // The apology for a Bulbul outage, rendered ahead of time — the one message
  // that cannot be synthesised, because synthesis is what broke.
  const holdingAudio = new HoldingAudio({
    dir: cfg.holdingAudioDir,
    expectedSampleRate: cfg.audio.ttsSampleRate,
    log,
  });
  holdingAudio.load();

  // State the availability profile at boot rather than during an incident.
  const redundancy = redundancyProfile(SPEAKABLE.map((l) => l.code));
  log(cfg.asrFailover.enabled ? "info" : "warn", "asr failover", {
    enabled: cfg.asrFailover.enabled,
    key_present: cfg.deepgram.apiKey !== null,
    redundant_languages: redundancy.redundant,
    single_vendor_languages: redundancy.singleVendor.length,
    tts_failover: "none, for any language — docs/adr/0005-tts-provider-split.md",
    residency: cfg.asrFailover.enabled
      ? "ENABLED: a failover sends audio to Deepgram, which publishes no India region"
      : "disabled by default; enabling relocates audio out of India (docs/05 Q14)",
  });

  const wss = new WebSocketServer({ port: cfg.port });
  log("info", "listening", {
    port: cfg.port,
    speakable: SPEAKABLE.length,
    asrRate: cfg.audio.asrSampleRate,
    ttsRate: cfg.audio.ttsSampleRate,
    store: cfg.redisUrl ? "redis" : "memory",
  });

  wss.on("connection", (ws: WebSocket) => {
    let session: Session | null = null;

    ws.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        session?.pushAudio(data);
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString()) as Record<string, unknown>;
      } catch {
        log("warn", "device sent non-JSON control frame");
        return;
      }

      // Playback finished on the device. The session gates listening on a media
      // flag, so a track that ends without reporting it leaves the user unheard.
      if (msg["type"] === "media_ended") {
        session?.mediaEnded();
        return;
      }

      // Only meaningful to a session whose device said `listen: "on_wake"`;
      // any other ignores it.
      if (msg["type"] === "wake") {
        session?.wake(
          typeof msg["trigger"] === "string" ? msg["trigger"] : "unspecified",
          parseVoiceVerdict(msg["voice"]),
        );
        return;
      }

      // The device's own account of enrolling or forgetting a voice. Only a
      // session whose device said `voice_id` in its hello acts on either.
      if (msg["type"] === "voice_enrolment") {
        const report = parseEnrolmentReport(msg);
        if (report) session?.voiceEnrolment(report);
        return;
      }
      if (msg["type"] === "voice_forgotten") {
        session?.voiceForgotten(msg["existed"] === true);
        return;
      }

      if (msg["type"] === "hello" && session === null) {
        session = new Session({
          cfg,
          store,
          memStream,
          tools,
          longTerm,
          holdingAudio,
          // The alerter and `fetchContext`, each absent when the capability
          // that supplies it is unconfigured — which leaves the alarm path
          // inert rather than half-working, and leaves a session with no JSON
          // context rather than an unverified one. See the boot log above.
          //
          // `fetchContext` carried a `// wire your backend here` comment here
          // from the first commit. The safety service is now on the other end
          // of it: see ai/src/capabilities/vitals.ts. Without it, a session
          // runs with no identity and entitlement-gated tools are withheld
          // rather than offered unverified.
          ...capabilities.contributions,
          uid: String(msg["uid"] ?? "anonymous"),
          // A device reconnecting with its previous sid resumes that thread,
          // provided the idle window has not lapsed.
          sid: typeof msg["sid"] === "string" ? msg["sid"] : undefined,
          localeHint: typeof msg["locale_hint"] === "string" ? msg["locale_hint"] : undefined,
          // Anything but the one opt-in value is a device that streams all day,
          // which is what every device did before this field existed.
          listen: msg["listen"] === "on_wake" ? "on_wake" : "always",
          voiceId: parseVoiceIdHello(msg["voice_id"]),
          log,
          device: {
            sendAudio: (pcm) => {
              if (ws.readyState === ws.OPEN) ws.send(pcm, { binary: true });
            },
            sendControl: (m) => {
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
            },
            close: () => ws.close(),
          },
        });
        ws.send(JSON.stringify({ type: "ready", sid: session.sid }));
        sessions.add(session);
        void session.start();
      }
    });

    ws.on("close", () => {
      // Removed before close(), so nothing can be handed a session that is
      // already tearing down its sockets. The registry prunes closed sessions
      // on read as well — a session can end without the socket doing so.
      if (session) sessions.remove(session.sid);
      session?.close("device_disconnected");
    });
    ws.on("error", (err) => log("error", "device socket", { err: err.message }));
  });

  return {
    wss,
    shutdown() {
      worker.stop();
      // Capability-owned timers — the radio catalogue refresh is the only one
      // today. Unreferenced, so it never held the process open, but a test that
      // starts two servers would otherwise leave the first one's interval live.
      capabilities.dispose();
      void scheduler.stop().catch(() => {});
      void escalation.stop().catch(() => {});
      // One last drain attempt. A buffered backlog dies with the process — that
      // is what "bounded in-process buffer" means, and it is stated plainly in
      // docs/adr/0008-degradation-policy.md rather than discovered.
      void memStream.close().catch(() => {});
      // Redis holds live sockets, and closing the WSS does not touch them. Without
      // this the event loop never empties: `REDIS_URL=… npm test` hangs on
      // server.test.ts until the runner kills it, and the direct-run path below
      // only escapes because it force-exits on a timer.
      void store.close().catch(() => {});
      wss.close();
    },
  };
}

// Only auto-run when executed directly, so tests can drive start() themselves.
if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const handle = start();
  const shutdown = () => {
    log("info", "shutting down");
    handle.shutdown();
    setTimeout(() => process.exit(0), 100).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
