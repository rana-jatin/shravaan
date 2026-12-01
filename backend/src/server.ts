/**
 * Device-facing WebSocket server.
 *
 * THE PROTOCOL IS `protocol/src/device.ts`: every message in both directions,
 * typed, with one example of each in `protocol/fixtures/device/`. It used to
 * be listed here and copied into every client, and the copies drifted. What
 * stays here is why the server behaves as it does.
 *
 * THE UID IS THE TOKEN'S, NOT THE HELLO'S. `device_token` is what the safety
 * service issued the device when it was paired; the server verifies it under
 * the same secret, asks that service who owns the device, and opens the
 * session as that person. A hello without one, or with one that fails either
 * check, gets `session_closed` with `reason: "unauthorized"` — or
 * `"auth_unavailable"` when the safety service did not answer — and the socket
 * closes (1008 / 1013). `uid` is ignored unless the server runs with
 * DEV_TRUSTED_UID, which believes it as sent and is for local work only. See
 * composition/device-auth.ts.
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

import { createServer, type Server as HttpServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

import { loadConfig, type Config } from "@sp-i/shared/config/env.ts";
import { atLevel } from "@sp-i/shared/domain/log.ts";
import { nodeStreamFetch, type HttpFetch, type StreamFetch } from "@sp-i/shared/providers/http.ts";
import type { AsrFactory, LlmFactory, TtsFactory } from "@sp-i/ai/providers/factories.ts";
import { assertMatrixIntegrity, SPEAKABLE } from "@sp-i/ai/domain/languages.ts";
import { planTtsFailover, ttsRedundancyProfile } from "@sp-i/ai/domain/tts-failover.ts";
import { planAsrFailover, redundancyProfile } from "@sp-i/ai/domain/asr-failover.ts";
import { pendingNativeReview } from "@sp-i/ai/copy/refusals.ts";
import { pendingCopyReview } from "@sp-i/ai/copy/fillers.ts";
import { SessionRegistry } from "@sp-i/ai/orchestrator/session-registry.ts";
import { createOpsEventBus } from "@sp-i/ai/events/bus.ts";
import { HoldingAudio } from "@sp-i/ai/audio/holding-audio.ts";
import { buildChatHandler, MAX_BODY_BYTES, type ChatLlm } from "./composition/chat.ts";
import { buildDeviceAuth } from "./composition/device-auth.ts";
import { buildOperatorAuth } from "./composition/operator-auth.ts";
import { buildMemory } from "./composition/memory.ts";
import { buildEscalationStore, startEscalationRunner } from "./composition/escalation.ts";
import { buildScheduleStore, startScheduler } from "./composition/scheduler.ts";
import { CAPABILITIES, externalSummary, registerCapabilities } from "./composition/tools.ts";
import { deviceReadingJudge } from "./composition/device-alerts.ts";
import type { Log } from "./composition/types.ts";
import { capabilityRoutes } from "./transport/capability-routes.ts";
import { createDeviceGateway } from "./transport/device-gateway.ts";
import { healthRoutes } from "./transport/health.ts";
import { createRouter, originAllowed } from "./transport/http.ts";
import { routeUpgrades } from "./transport/upgrade.ts";
import { attachWebSocketChat } from "./transport/ws-chat.ts";
import { attachWebSocketDevice } from "./transport/ws-device.ts";
import { attachWebSocketEvents, opsSnapshot } from "./transport/ws-events.ts";

function stdoutLog(level: string, msg: string, extra: Record<string, unknown> = {}): void {
  const line = { t: new Date().toISOString(), level, msg, ...extra };
  process.stdout.write(`${JSON.stringify(line)}
`);
}

/**
 * What a caller may hand `start` in place of the real thing. Every field is
 * optional, and leaving one out is the deployment: config from the
 * environment, stdout for the log, Sarvam for voice, Groq for chat, and the
 * global `fetch` for every HTTP client composition builds.
 *
 * WHY THIS EXISTS. `start()` took nothing, so the backend suite could only set
 * `process.env` and boot the real thing, and that opened a WebSocket to
 * Sarvam's TTS endpoint on every test run with a key named
 * "test-key-not-used-for-network-calls" (it was used, and got a 403). The
 * turn loop's rule, that every I/O boundary is injectable, stopped one level
 * short of the process that builds it. See docs/09 step 2.1.
 */
export type BootOverrides = {
  cfg?: Config;
  log?: Log;
  /** Handed to every Session. */
  makeAsr?: AsrFactory;
  /** Handed to every Session, and to chat's read-aloud. */
  makeTts?: TtsFactory;
  /** Handed to every Session, and to the memory distiller. */
  makeLlm?: LlmFactory;
  /** For every HTTP client composition builds: admission, care signals, capabilities. */
  fetch?: HttpFetch;
  /** For the safety service's alert stream, the one response read as it arrives. */
  streamFetch?: StreamFetch;
  /** The typed chat's model. */
  chatLlm?: ChatLlm;
};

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
export function start(overrides: BootOverrides = {}): ServerHandle {
  // Fail fast on a malformed matrix. A typo here becomes a user hearing nothing,
  // which is the one failure this whole subsystem exists to prevent.
  assertMatrixIntegrity();

  const cfg = overrides.cfg ?? loadConfig();
  // LOG_LEVEL filters what reaches stdout. A caller's own logger is its own business.
  const log = overrides.log ?? atLevel(cfg.logLevel, stdoutLog);
  const { makeAsr, makeTts, makeLlm, fetch } = overrides;

  // Before anything is built that would have to be torn down: a server that
  // cannot tell who a device is must not start, and the error names the fix.
  const deviceAuth = buildDeviceAuth(cfg, log, fetch);
  // The same, for whoever watches the ops event stream. Null is no stream.
  const operator = buildOperatorAuth(cfg, log);

  // The TTS standby's plan is checked here, not on the first outage: a language
  // Deepgram has no voice for, or a voice that does not exist, is a standby the
  // deployment believes it has and does not. Checked even while disabled, so
  // turning the flag on later cannot be the moment a typo is found.
  const ttsPlan = planTtsFailover(cfg.ttsFailover);
  // The same for the ear: a language Deepgram cannot hear is a standby that is
  // not there.
  const asrPlan = planAsrFailover(cfg.asrFailover);
  if (asrPlan.problems.length > 0) {
    throw new Error(
      `ASR failover is misconfigured:\n  - ${asrPlan.problems.join("\n  - ")}\n` +
        "See docs/adr/0020-nova-3-asr-standby.md.",
    );
  }
  if (ttsPlan.problems.length > 0) {
    throw new Error(
      `TTS failover is misconfigured:\n  - ${ttsPlan.problems.join("\n  - ")}\n` +
        "See docs/adr/0019-deepgram-tts-standby.md.",
    );
  }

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

  const {
    store,
    memStream,
    longTerm,
    worker,
    recent,
    health: memoryHealth,
  } = buildMemory(cfg, log, { makeLlm, fetch });

  // Before the capabilities, because a capability writes reminders into one and
  // closes ladders in the other from inside a tool call. Nothing is opened or
  // started here — see composition/scheduler.ts and composition/escalation.ts.
  const schedules = buildScheduleStore(cfg);
  const escalations = buildEscalationStore(cfg);

  // Who is live right now. Built here rather than beside the WebSocket server
  // because a capability takes it at registration: a reminder has to be able to
  // find the conversation it belongs in. Empty until a device says hello.
  const sessions = new SessionRegistry();

  // Ops events: what the sessions and the escalation sweep did, for an
  // operator's screen (ai/src/events/bus.ts). One bus, handed to every
  // producer as a bare function, so none of them knows who is watching.
  const events = createOpsEventBus({ log });

  // One loop over ai/src/capabilities. This used to be three calls into three
  // differently-shaped composition modules, and the log below recomputed what
  // they had done from six config flags — so it could disagree with what was
  // actually registered. Each capability reports its own line now.
  const capabilities = registerCapabilities(cfg, log, {
    capabilities: CAPABILITIES,
    schedules,
    escalations,
    sessions,
    fetch,
    streamFetch: overrides.streamFetch ?? nodeStreamFetch(),
    events: events.emit,
    // The anomaly bands, for a device's own readings (DEVICE_ALERTS_ENABLED).
    // Always handed in; the capabilities use it only when that is on.
    judge: deviceReadingJudge,
  });
  const { tools } = capabilities;

  log("info", "tools registered", {
    count: tools.all().length,
    names: tools.all().map((t) => t.name),
    external: externalSummary(capabilities.reports, { weatherEnabled: cfg.weather.enabled }),
    note: "sarvam-105b tool-calling verified 2026-08-29 — npm run verify:tools",
  });

  // The mobile app's typed-chat mode. Not the voice `Session` — see the header
  // of composition/chat.ts for why — but, under CHAT_SHARED_MEMORY, the same
  // memory: so after buildMemory, and after the capabilities, because the
  // safety service's context arrives as one of their contributions.
  const chat = buildChatHandler(cfg, log, {
    deviceAuth,
    store,
    memStream,
    recent,
    fetchContext: capabilities.contributions.fetchContext,
    llm: overrides.chatLlm,
    makeTts,
  });
  log(cfg.groq.enabled ? "info" : "warn", "mobile text chat", {
    enabled: cfg.groq.enabled,
    model: cfg.groq.model,
    residency: cfg.groq.enabled
      ? "ENABLED: typed chat text is sent to Groq Cloud, which publishes no India region"
      : "disabled by default; enabling relocates typed text out of India (docs/05 Q14)",
  });
  // Its own line, because it is its own decision: see cfg.groq.sharedMemory.
  if (cfg.groq.sharedMemory) {
    log("warn", "chat shares the voice line's memory", {
      CHAT_SHARED_MEMORY: true,
      ...(cfg.groq.enabled
        ? {
            residency:
              "ENABLED: remembered facts, conversation summaries and the last hour of voice " +
              "exchanges are sent to Groq Cloud with every typed message from an admitted user",
            identity: `chat admits a user the way the socket does (${deviceAuth.mode})`,
          }
        : { effect: "none — ignored because GROQ_ENABLED is not true" }),
    });
  }

  // After the capabilities, because both dispatch to them. Silent and inert
  // until one of them registers a handler — the two are independent, and a
  // capability may reasonably want reminders without escalation.
  const scheduler = startScheduler(cfg, log, schedules, capabilities.occurrenceHandlers);
  const escalation = startEscalationRunner(
    cfg,
    log,
    escalations,
    capabilities.escalationHandlers,
    events.emit,
  );

  // The apology for a Bulbul outage, rendered ahead of time — the one message
  // that cannot be synthesised, because synthesis is what broke.
  const holdingAudio = new HoldingAudio({
    dir: cfg.holdingAudioDir,
    expectedSampleRate: cfg.audio.ttsSampleRate,
    log,
  });
  holdingAudio.load();

  // State the availability profile at boot rather than during an incident.
  for (const warning of asrPlan.warnings) log("warn", "asr failover", { warning });
  const redundancy = redundancyProfile(
    SPEAKABLE.map((l) => l.code),
    cfg.asrFailover.enabled ? asrPlan.plan : new Set(),
  );
  log(cfg.asrFailover.enabled ? "info" : "warn", "asr failover", {
    enabled: cfg.asrFailover.enabled,
    key_present: cfg.deepgram.apiKey !== null,
    redundant_languages: redundancy.redundant,
    single_vendor_languages: redundancy.singleVendor.length,
    endpoint: cfg.deepgram.wsBase,
    residency: cfg.asrFailover.enabled
      ? "ENABLED: a failover sends audio to Deepgram at the endpoint above (docs/05 Q14)"
      : "disabled by default; enabling sends audio to Deepgram (docs/05 Q14)",
  });

  if (cfg.llm.primary === "openai") {
    log("warn", "llm primary", {
      provider: "openai-compatible",
      model: cfg.openaiCompat.model,
      endpoint: cfg.openaiCompat.base,
      residency:
        "ENABLED: every turn's prompt and the memory distiller's transcripts go to this endpoint; " +
        "whether that stays in India is the deployment region's contract to state (docs/05 Q14)",
      caution:
        "tool calling and latency are properties of the deployment: `npm run verify:llm -- --provider openai` measures this one (docs/adr/0021)",
    });
  }
  if (cfg.llm.primary === "deepgram") {
    log("warn", "llm primary", {
      provider: "deepgram",
      model: cfg.deepgram.llmModel,
      endpoint: cfg.deepgram.llmBase,
      residency:
        "ENABLED: every turn's prompt (name, remembered facts, readings if enabled) and the " +
        "memory distiller's transcripts go to Deepgram's global endpoint",
      training: cfg.deepgram.llmMipOptOut
        ? "opted out of Deepgram's Model Improvement Program"
        : "Deepgram KEEPS every request for training (think-fast requires it)",
      early_access: "contract customers only; Deepgram says not for production",
      caution:
        "tool calling measured 77% on the repo's scenarios, against Sarvam's 7/7 contract: " +
        "it can say it did something and not call the tool (docs/adr/0021, npm run verify:llm)",
    });
  }

  // Who serves FIRST, stated on its own line so nobody has to infer it from the
  // standby lines around it. Deepgram first is not an incident-response side
  // effect like the failover: it is every conversation, all the time.
  if (cfg.asrFailover.primary === "deepgram") {
    log("warn", "asr primary", {
      provider: "deepgram",
      languages: [...asrPlan.plan],
      others: "Sarvam",
      standby: "Sarvam, for every language, with no flag",
      endpoint: cfg.deepgram.wsBase,
      residency: "ENABLED: every word spoken in these languages goes to Deepgram (docs/05 Q14)",
    });
    if (asrPlan.plan.size === 0) {
      log("warn", "asr primary", { warning: "ASR_FAILOVER_LANGUAGES is empty: Sarvam hears all" });
    }
  }
  if (cfg.ttsFailover.primary === "deepgram") {
    log("warn", "tts primary", {
      provider: "deepgram",
      voices: Object.fromEntries(ttsPlan.plan),
      others: "Bulbul",
      standby: "Bulbul, for every language, with no flag",
      endpoint: cfg.deepgram.ttsBase,
      residency: "ENABLED: every reply's text in these languages goes to Deepgram",
      note: "a different voice from Bulbul's, in every conversation",
    });
    if (ttsPlan.plan.size === 0) {
      log("warn", "tts primary", { warning: "TTS_FAILOVER_LANGUAGES is empty: Bulbul speaks all" });
    }
  }

  for (const warning of ttsPlan.warnings) log("warn", "tts failover", { warning });
  const ttsRedundancy = ttsRedundancyProfile(
    SPEAKABLE.map((l) => l.code),
    cfg.ttsFailover.enabled ? ttsPlan.plan : new Map(),
  );
  log(cfg.ttsFailover.enabled ? "info" : "warn", "tts failover", {
    enabled: cfg.ttsFailover.enabled,
    key_present: cfg.deepgram.apiKey !== null,
    redundant_languages: ttsRedundancy.redundant,
    voices: Object.fromEntries(cfg.ttsFailover.enabled ? ttsPlan.plan : []),
    single_vendor_languages: ttsRedundancy.singleVendor.length,
    endpoint: cfg.deepgram.ttsBase,
    note: cfg.ttsFailover.enabled
      ? "a Bulbul outage moves a session in these languages to a different voice, and sends its replies' text to Deepgram"
      : "disabled by default: a Bulbul outage ends every session (docs/adr/0019-deepgram-tts-standby.md)",
  });

  // One port for both surfaces: the device WebSocket upgrades on it, and the
  // mobile app's chat POST rides it as a plain HTTP request. Splitting them
  // across two ports would be one more thing a deployment has to open.
  //
  // HTTP goes through a router now (transport/http.ts), where it used to go
  // straight to the chat handler, which did its own routing. Chat is two
  // routes on it; the health checks are two more; and each configured
  // capability may add its own under /api/cap/<name>/, every one admitted by
  // the same DeviceAuth as a device (transport/capability-routes.ts).
  let shuttingDown = false;
  const router = createRouter({ cors: cfg.corsOrigins, log });
  router.mount(chat.routes);
  router.mount(healthRoutes({ memory: memoryHealth, shuttingDown: () => shuttingDown }));
  const capRoutes = capabilityRoutes(capabilities.reports, { deviceAuth, log });
  router.mount(capRoutes);
  if (capRoutes.length > 0) {
    log("info", "capability routes", {
      routes: capRoutes.map((r) => `${r.method} ${r.path}`),
      admitted_by: `DeviceAuth (${deviceAuth.mode})`,
    });
  }
  const httpServer: HttpServer = createServer((req, res) => void router.handle(req, res));
  if (cfg.corsOrigins === "*" && deviceAuth.mode === "verified") {
    log("warn", "CORS allows any origin", {
      CORS_ALLOWED_ORIGINS: "unset",
      effect: "any web page can call the chat and capability endpoints from a browser",
      fix: "set CORS_ALLOWED_ORIGINS to the app's origin",
    });
  }

  // Every device connection goes through the gateway, which knows nothing
  // about WebSockets (transport/device-gateway.ts); ws-device.ts is the
  // adapter. What is the same for every session is decided here, once.
  const devices = createDeviceGateway({
    log,
    deviceAuth,
    sessions,
    // What a device's sensors report, to whichever capability keeps it.
    // Empty unless DEVICE_SENSORS_ENABLED. See ai/src/capabilities/sensors.ts.
    telemetry: capabilities.telemetryHandlers,
    // The motion stream, to the fall model. Empty unless FALL_DETECTOR_URL.
    // See ai/src/capabilities/fall.ts.
    motion: capabilities.motionHandlers,
    // Radio for a device with no decoder (the ESP32). Only run for a hello
    // that says `media: "pcm"`; see transport/pcm-media-relay.ts.
    ...(cfg.music.enabled ? { pcmRelay: { ffmpegPath: cfg.music.ffmpegPath } } : {}),
    session: {
      cfg,
      store,
      memStream,
      tools,
      longTerm,
      // The last hour of this person's typed chat, and where this call's own
      // exchanges go for the chat to read. See store/recent-exchanges.ts.
      recent,
      holdingAudio,
      // The alerter, `fetchContext` and the rest, each absent when the
      // capability that supplies it is unconfigured. See the gateway.
      ...capabilities.contributions,
      log,
      events: events.emit,
      // The provider seam. Undefined is the real Sarvam clients.
      makeAsr,
      makeTts,
      makeLlm,
    },
  });
  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (ws: WebSocket) => attachWebSocketDevice(ws, devices, log));
  // The typed chat again, on a socket, so a reply can be shown while it is
  // written (docs/09 step 4.3). The same service as the POST, so the two
  // cannot disagree. Frames are capped at the POST's body limit: `ws` would
  // otherwise take 100 MiB. Origins are checked here because a browser does
  // not apply CORS to a WebSocket.
  const chatWss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES });
  chatWss.on("connection", (ws: WebSocket) => attachWebSocketChat(ws, chat.service, log));

  // The ops event stream, only where OPERATOR_TOKEN is set. Its one inbound
  // frame is a subscribe, so the payload cap is a token's worth.
  let eventsWss: WebSocketServer | null = null;
  if (operator) {
    eventsWss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    eventsWss.on("connection", (ws: WebSocket) =>
      attachWebSocketEvents(ws, {
        log,
        operator,
        bus: events,
        snapshot: () => opsSnapshot(sessions.all(), capabilities.reports),
      }),
    );
  }

  // `/device` names the device socket, and every path nobody else claims is it
  // too: that is where every existing client connects. See transport/upgrade.ts.
  routeUpgrades(
    httpServer,
    {
      "/device": { wss },
      "/chat": {
        wss: chatWss,
        admit: (req) => originAllowed(cfg.corsOrigins, req.headers.origin),
      },
      // A browser dashboard is the client, so the same origin check as chat.
      "/events": eventsWss && {
        wss: eventsWss,
        admit: (req) => originAllowed(cfg.corsOrigins, req.headers.origin),
      },
    },
    { wss },
  );

  httpServer.listen(cfg.port);
  log("info", "listening", {
    port: cfg.port,
    speakable: SPEAKABLE.length,
    asrRate: cfg.audio.asrSampleRate,
    ttsRate: cfg.audio.ttsSampleRate,
    store: cfg.redisUrl ? "redis" : "memory",
  });

  // Said at every boot rather than discovered when a second replica's
  // reminders go unsaid. Each of these lives in this process and nothing
  // routes between processes, so a scheduler on one replica cannot reach a
  // conversation open on another (docs/09 F15; what fixing it takes is 8.2).
  // A warning only where REDIS_URL is set, because that is when somebody could
  // reasonably think the server already scales out.
  log(cfg.redisUrl ? "warn" : "info", "single replica only", {
    in_process: [
      "live sessions",
      "chat threads, photo notes and read-aloud tokens",
      "the recent-exchange bridge",
      "mem:writes and long-term memory",
      "ops events",
    ],
    effect:
      "a second replica cannot reach a conversation open on this one: its reminders go " +
      "unsaid, and chat and voice there stop sharing memory",
    ...(cfg.redisUrl
      ? { note: "REDIS_URL shares sessions, schedules and escalations, not the above" }
      : {}),
  });

  // Sarvam is India-resident; this hop is only as resident as its host. A
  // decision recorded in docs/05 Q14 — test data only — said where an operator
  // reads it, not only in a document.
  if (cfg.railwayRegion) {
    log("warn", "hosted outside India", {
      region: cfg.railwayRegion,
      effect: "voice audio and conversation state pass through and are held in this region",
      decision: "test data only until this moves in-country — docs/05 Q14",
    });
  }

  return {
    wss,
    shutdown() {
      // First, so /readyz says so while the rest winds down.
      shuttingDown = true;
      worker.stop();
      // Capability-owned timers — the radio catalogue refresh is the only one
      // today. Unreferenced, so it never held the process open, but a test that
      // starts two servers would otherwise leave the first one's interval live.
      capabilities.dispose();
      void scheduler.stop().catch(() => {});
      void escalation.stop().catch(() => {});
      // Before the drain below, so every open chat conversation's close is in
      // it. That only survives the process once mem:writes is the Redis stream
      // docs/02 specifies; in-process it goes with the rest of the backlog, as
      // a voice session's close does.
      chat.close();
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
      // A chat reply still being written when the process stops is abandoned,
      // and so not remembered: nobody saw it.
      for (const client of chatWss.clients) client.terminate();
      chatWss.close();
      for (const client of eventsWss?.clients ?? []) client.terminate();
      eventsWss?.close();
      // wss takes its upgrades from httpServer rather than opening its own
      // listener, so closing it does not free the port — that is this call's job.
      httpServer.close();
    },
  };
}

// Only auto-run when executed directly, so tests can drive start() themselves.
if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const handle = start();
  const shutdown = () => {
    stdoutLog("info", "shutting down");
    handle.shutdown();
    setTimeout(() => process.exit(0), 100).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
