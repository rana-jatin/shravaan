/**
 * One conversation session. Owns turn state, the speakability gates, streaming
 * and barge-in.
 *
 * SCOPE — slices 1, 2 (server half), 3, 4, 6 and 7. Deliberately NOT here:
 * device-side AEC, wake word.
 *
 * The session PRODUCES memory events and CONSUMES a distilled profile; it never
 * queries long-term memory itself. Distillation lives in the worker, off the turn
 * path (src/memory/worker.ts). See docs/04-milestones.md
 *
 * BARGE-IN follows Sarvam's own documented rule: trigger on vad.speech_start or
 * early partials, NEVER on transcript.final. Note their guidance assumes a
 * telephony leg where the carrier already cancelled echo — on an open-air device
 * that assumption evaporates and AEC is ours (docs/adr/0007-audio-front-end.md).
 */

import { randomUUID } from "node:crypto";
import type { OpsEvent } from "@sp-i/protocol/events.ts";
import { resolveCopy } from "../copy/refusals.ts";
import { resolveFallback, resolveFiller, resolveProgress } from "../copy/fillers.ts";
import {
  blocksLlm,
  endsSession,
  gate1PreConnect,
  gate2FirstDetection,
  gate3Switch,
} from "../domain/gate.ts";
import { ClauseChunker } from "../domain/clause-chunker.ts";
import { EchoGuard } from "../domain/echo-guard.ts";
import { isSpeakable, normalizeLanguage } from "../domain/languages.ts";
import { transition } from "../domain/turn-state.ts";
import { TURN_WINDOW } from "@sp-i/shared/domain/redis-keys.ts";
import { LLM_RETRY, withBackoff } from "@sp-i/shared/domain/backoff.ts";
import { DEGRADATIONS, DegradationLedger, type DegradationKey } from "../domain/degradation.ts";
import {
  asrFirstProvider,
  planAsrFailover,
  standbyEarFor,
  standbyFor,
  type AsrFailoverPlan,
  type AsrProviderName,
} from "../domain/asr-failover.ts";
import {
  planTtsFailover,
  standbyVoiceFor,
  ttsFirstProvider,
  ttsStandbyFor,
  type TtsFailoverPlan,
  type TtsProviderName,
} from "../domain/tts-failover.ts";
import { moodTrend } from "../domain/care-signals.ts";
import { ASR_STABLE_MS, reopenDecision } from "../domain/asr-reopen.ts";
import { GameController } from "../domain/games/controller.ts";
import type { HealthSnapshot } from "../domain/vitals.ts";
import {
  attributionOf,
  type Attribution,
  type EnrolmentReport,
  type VoiceVerdict,
} from "../domain/attribution.ts";
import type {
  AgentPreferencesPatch,
  FactKind,
  GateDecision,
  JsonContext,
  LanguageCode,
  MemWriteEvent,
  MessageKey,
  Profile,
  SessionState,
  Turn,
  TurnPhase,
} from "@sp-i/shared/domain/types.ts";
import type { SaveOutcome } from "../providers/elderguard.ts";
import type { AsrClient } from "../providers/asr-client.ts";
import { createAsr, createLlm, createTts, type AsrSpec } from "../providers/factories.ts";
import {
  RateLimitError,
  EmptyCompletionError,
  isRetryableTransport,
  type ChatMessage,
  type LlmClient,
  type StreamChunk,
  type ToolChoice,
} from "../providers/llm-client.ts";
import type { TtsClient } from "../providers/tts-client.ts";
import { NullSessionStore, type SessionStore } from "../store/session-store.ts";
import { matchMediaIntent } from "../copy/stop-intent.ts";
import {
  matchEmergency,
  resolveEmergencyAck,
  resolveEmergencyFailed,
} from "../copy/emergency-intent.ts";
import { ToolExecutor } from "../tools/executor.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type {
  DeviceFeature,
  EnrolStart,
  PreferenceWrite,
  SessionToolHost,
  ToolResult,
  VoiceIdStatus,
} from "../tools/types.ts";
import { FORGET_MS } from "../tools/voice.ts";
import { VOICE_COPY } from "../copy/voice.ts";
import { t } from "../i18n/resolve.ts";
import {
  ASR_CONNECT_BUFFER_MS,
  GOODBYE_DRAIN_MS,
  LLM_FILLER_AFTER_MS,
  MAX_ASR_REOPENS,
  MAX_LLM_TURN_FAILURES,
  MAX_TOOL_ROUNDS,
  UTTERANCE_TIMEOUT_MS,
  type SessionDeps,
} from "./session-deps.ts";
import { buildMessages } from "./prompt.ts";
import type { ProactiveResult, ProactiveSpeech } from "./session-registry.ts";
import { TurnTimer } from "../domain/turn-timer.ts";
import { MediaController } from "./media-controller.ts";

// Re-exported so server.ts, the tests and scripts/ keep importing these from
// the module they have always come from. Splitting the file is not a reason to
// break every caller.
export { SYSTEM_PROMPT } from "./session-deps.ts";
export type { DeviceLink, ListenMode, SessionDeps } from "./session-deps.ts";

/** Features a device that verifies voices has. Shared, never mutated. */
const VOICE_ID_FEATURES: ReadonlySet<DeviceFeature> = new Set(["voice_id"]);
const NO_DEVICE_FEATURES: ReadonlySet<DeviceFeature> = new Set();
/** A reply that never reaches a gap does not leave an enrolment hanging. */
const ENROL_START_MS = 30_000;
/** The device gives up at 60 s; this is the backstop for one that went quiet. */
const ENROL_COLLECT_MS = 90_000;
/**
 * Enrolments that ended because the person did something else: called for
 * help, the conversation took the microphone back, or they asked to forget.
 * Apologising for "not hearing clearly" would be wrong about all three.
 */
const QUIET_ENROLMENT_ENDINGS: ReadonlySet<string> = new Set(["help", "interrupted", "forgotten"]);
/**
 * Two enrolments that ended with no voiceprint, and the next is refused until
 * the older of them is ENROL_RETRY_MS old. Found live on 2026-09-19: an
 * enrolment that ends reopens the microphone on somebody saying the phrase,
 * the model hears it and starts another, and that went round three times
 * before the person gave up. Whatever ends the next one, it goes round twice.
 */
const ENROL_MAX_FAILURES = 2;
const ENROL_RETRY_MS = 10 * 60_000;

export class Session {
  readonly sid: string;
  #phase: TurnPhase = "idle";
  #state: SessionState;
  /** Newest-first window, mirroring the Redis list. */
  #turns: Turn[] = [];
  #resumed = false;
  /** Warmed from the store at session open; the only long-term memory on the turn path. */
  #profile: Profile | null = null;
  #asr: AsrClient | null = null;
  #tts: TtsClient | null = null;
  /**
   * The deployment's first voice (Bulbul unless TTS_PRIMARY says otherwise)
   * until it is gone, then the other one for the rest of the session. Never
   * back: a voice that changed twice in one conversation would be worse than
   * one that changed once, and the next session starts on the first again.
   * Set from the seed language in start(), before the voice opens.
   */
  #ttsProvider: TtsProviderName = "sarvam";
  /** Which languages may fail over, in which voice. Validated at boot by server.ts. */
  #ttsPlanCache: TtsFailoverPlan | null = null;
  /** Which languages may fail over to Deepgram's ear. Validated at boot by server.ts. */
  #asrPlanCache: AsrFailoverPlan | null = null;
  readonly #llm: LlmClient;
  readonly #chunker = new ClauseChunker();
  readonly #echo: EchoGuard;
  readonly #store: SessionStore;
  readonly #tools: ToolRegistry | null;
  readonly #executor: ToolExecutor | null;
  /** Read-only backend data. NOT memory — see docs/01-architecture.md section 1. */
  #jsonContext: JsonContext | null = null;
  /**
   * The newest readings and fall, where the deployment opted in (ADR 0014).
   * Refreshed in the background, started by turns; a turn renders whatever is
   * here and never waits for a fetch. See #refreshHealthSnapshot.
   */
  #healthSnapshot: HealthSnapshot | null = null;
  /** When the last fetch was STARTED — a failing service is asked once per interval, not per turn. */
  #snapshotAttemptAt = Number.NEGATIVE_INFINITY;
  #snapshotInFlight = false;
  #fillerIndex = 0;
  /**
   * Has anything already been said in the current tool round — either by the
   * model preambling its own call, or by a filler that has already fired?
   * Reset per round; see `speakFiller` in the constructor.
   */
  #roundSpoke = false;
  #turnAbort: AbortController | null = null;
  #firstDetectionDone = false;
  #closed = false;
  /**
   * `session_opened` went out. A device that hangs up while its session is
   * still reading the store closes before it opens, and an operator's screen
   * must not then be told it opened, with no close ever to follow.
   */
  #announced = false;
  /**
   * What is playing on the device, if anything. Not a TurnPhase yet — see the
   * note in #onFinal. A formal `media_playing` phase belongs in turn-state.ts,
   * but that file is shared and this lands first as session-local state.
   */
  readonly #media: MediaController;
  /**
   * The game round, if one is being played. Session-scoped and nothing more —
   * a score is not written anywhere and does not survive the session, which is
   * deliberate: see the note in src/tools/games.ts on what this must never
   * become.
   */
  readonly #games = new GameController();
  /** Live TTS pace, adjustable mid-conversation by the `set_speaking_pace` tool. */
  #pace: number;
  /**
   * `end_conversation` fired. Honoured after the reply drains, never mid-word —
   * the farewell is the last thing the user hears and cutting it is the failure
   * the whole goodbye path exists to avoid.
   */
  #endRequested: string | null = null;

  // --- slice 8 ---------------------------------------------------------------
  /** What is currently broken. Mirrored into state.degraded. */
  #ledger!: DegradationLedger;
  #asrReopens = 0;
  #asrReopenTimer: NodeJS.Timeout | null = null;
  /** Consecutive turns that produced no reply. Reset by any turn that works. */
  #llmFailures = 0;

  /**
   * Timing for the turn in flight. Null between turns, and null for a turn that
   * never reaches audio — a refusal, a barge-in, a gate block. See
   * src/domain/turn-timer.ts.
   */
  #timer: TurnTimer | null = null;
  /** Set once a mute-severity failure has been announced, so we say it once. */
  #terminating = false;

  // --- a device that waits to be woken ---------------------------------------
  // All inert for `listen: "always"`, which is every device before this one.
  // See `wake` for the lifecycle, and ListenMode in session-deps.ts for why the
  // session opens at hello even though the ASR does not.
  readonly #onWake: boolean;
  /** The current ASR socket has said `open`. Until then its sendAudio drops. */
  #asrReady = false;
  /** Audio that arrived while a woken socket was still connecting. */
  #heldAudio: Buffer[] = [];
  #heldBytes = 0;
  /** A wake that arrived before `start()` had opened the session. */
  #wakeRequested = false;
  #sleepTimer: NodeJS.Timeout | null = null;
  /**
   * Sockets closed on purpose because nobody was talking. Their `close` is the
   * one we asked for, and feeding it to #onAsrDown would walk the reopen ladder
   * — and, three idle spells in, relocate somebody's voice to Deepgram over a
   * quiet afternoon.
   */
  readonly #asleep = new WeakSet<AsrClient>();
  /**
   * Whose voice the current stretch of listening belongs to (ADR 0015 §8). Set
   * by each wake the device sends, back to `unknown` when the ASR sleeps, and
   * never touched by a reminder's own wake: speaking a reminder is not a claim
   * about who answers it. See domain/attribution.ts.
   */
  #attribution: Attribution = "unknown";
  /**
   * What the device said about verifying voices, or null when it does not
   * (ADR 0015 W-3b). The voiceprint is on the device; this is only whether
   * there is one, so the model can say "I'll replace the voice I know".
   */
  #voiceId: VoiceIdStatus | null = null;
  /**
   * Enrolment, from the tool call to the device's report. `pending` waits for
   * the reply that gave the instructions to finish playing; `collecting` is the
   * device listening for the takes with the ASR asleep. See #beginEnrolment.
   */
  #enrolment:
    { state: "idle" } | { state: "pending" | "collecting"; takes: number; timer: NodeJS.Timeout } =
    {
      state: "idle",
    };
  /** When recent enrolments ended with no voiceprint. See ENROL_MAX_FAILURES. */
  #enrolFailures: number[] = [];
  /** `forget_my_voice` calls waiting for the device to say it is done. */
  #forgetWaiters: Array<{
    resolve: (r: { existed: boolean }) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  /**
   * Somebody is talking, and this is when we stop waiting for the ASR to say
   * how it ended. Set only while the phase is `user_speaking` or `interrupted`.
   * See UTTERANCE_TIMEOUT_MS and #skipTurn (D14).
   */
  #utteranceDeadline: NodeJS.Timeout | null = null;

  /**
   * When the device will have finished playing everything we have sent it, as
   * far as the server can tell: the reply's audio, laid end to end from the
   * moment its first chunk left. A lower bound — the device's own buffering
   * adds to it, and that is not measured.
   */
  #playoutEndsAt = 0;
  /** Waits out the gap between Bulbul's `done` and the device's last sample. */
  #drainTimer: NodeJS.Timeout | null = null;
  /** Bumped by every clause handed to Bulbul and every chunk it sends back. */
  #ttsActivity = 0;

  readonly #d: SessionDeps;

  constructor(deps: SessionDeps) {
    this.#d = deps;
    this.sid = deps.sid ?? randomUUID();
    this.#onWake = deps.listen === "on_wake";
    // Verification runs on the wake clip, so only a device that waits for a
    // wake has anything to verify.
    this.#voiceId = this.#onWake ? (deps.voiceId ?? null) : null;
    this.#llm = (deps.makeLlm ?? createLlm)(deps.cfg);
    this.#echo = new EchoGuard(deps.cfg.echoGuard);
    this.#store = deps.store ?? new NullSessionStore();
    this.#tools = deps.tools ?? null;
    this.#pace = deps.cfg.audio.ttsPace;
    this.#media = new MediaController({
      sendControl: (msg) => deps.device.sendControl(msg),
      defaultVolume: deps.cfg.music.volume,
      log: (level, msg, extra) => this.#log(level, msg, extra),
    });
    this.#executor = this.#tools
      ? new ToolExecutor({
          registry: this.#tools,
          uid: deps.uid,
          sid: this.sid,
          host: this.#host(),
          speakFiller: (lang, progressKey) => {
            // ONE progress line per round, and none at all if something has
            // already been said in it.
            //
            // The round guard is the load-bearing half. Calls run concurrently
            // now (#runTools), so two slow tools reach their thresholds
            // independently and would speak two fillers back to back — "One
            // moment." "Let me check." — which sounds like a stutter rather
            // than patience.
            //
            // The already-spoke half carries most of the traffic. Under the
            // current prompt the model announces its own call about 78% of the
            // time (see SYSTEM_PROMPT), and that line is better than ours —
            // specific to the question, and fluent in the nine languages where
            // our progress copy is still placeholder. Following it with "one
            // moment" would be padding, so we stay quiet and let it stand.
            //
            // The remaining ~22% is why this is a floor and not a fallback.
            if (this.#roundSpoke) return;
            this.#roundSpoke = true;

            // Fillers rotate so a companion that waits often does not sound
            // like a loop. The tool's own line is used when it has one.
            this.#emitToTts(
              progressKey
                ? resolveProgress(progressKey, lang, this.#fillerIndex++)
                : resolveFiller(lang, this.#fillerIndex++),
            );
            this.#tts?.flush();
          },
          invalidateContext: async () => {
            await this.#store.invalidateContext(deps.uid);
          },
          ...(deps.log ? { log: deps.log } : {}),
        })
      : null;

    const now = new Date().toISOString();
    const seed = this.#resolveSeed();
    this.#state = {
      sid: this.sid,
      user_id: deps.uid,
      language: seed.code,
      language_source: seed.source,
      turn_no: 0,
      agent_speaking: false,
      last_tool: null,
      slots: {},
      started_at: now,
      last_activity_at: now,
      asr_provider: this.#asrFirst(seed.code),
      degraded: [],
      switch_declined_acknowledged: false,
    };

    // The ledger owns `degraded`; nothing else pushes to that array. Keeping one
    // writer is what stops the same key appearing four times in the incident log
    // of a session where Redis flapped four times.
    this.#ledger = new DegradationLedger([], (keys) => {
      this.#state.degraded = keys;
    });
  }

  /** What the session has lost, and whether it can still hold a conversation. */
  get degraded(): DegradationKey[] {
    return this.#ledger.list();
  }

  /** True when this session picked up an existing thread from the store. */
  get resumed(): boolean {
    return this.#resumed;
  }

  /** Newest-first, as stored. */
  get turns(): readonly Turn[] {
    return this.#turns;
  }

  get state(): Readonly<SessionState> {
    return this.#state;
  }
  get phase(): TurnPhase {
    return this.#phase;
  }
  /** Whose voice the current stretch of listening is attributed to. See `wake`. */
  get speaker(): Attribution {
    return this.#attribution;
  }

  /** Whose conversation this is. The registry indexes on it. */
  get uid(): string {
    return this.#d.uid;
  }

  /**
   * Ended, or ending.
   *
   * `#terminating` counts: a session on its way out through a dependency
   * failure has already said its goodbye, and a reminder arriving behind that
   * would be the last thing a person heard before the line went dead.
   */
  get closed(): boolean {
    return this.#closed || this.#terminating;
  }

  /** The device said `listen: "on_wake"`. See LiveSession. */
  get wakesOnDemand(): boolean {
    return this.#onWake;
  }

  /**
   * The ear is open, or the reopen ladder is bringing it back. For a device
   * that streams all day that is the whole life of the session, outages
   * aside. For one that waits to be woken, it is from a wake to the next
   * sleep. Asleep is `#asr` null with no reopen pending, and that is what
   * this reads.
   */
  get listening(): boolean {
    return !this.closed && (this.#asr !== null || this.#asrReopenTimer !== null);
  }

  /**
   * The session as a tool sees it — see SessionToolHost.
   *
   * Built once and handed to the executor. Every method is bound to this
   * session, so a tool cannot reach across to another conversation, and the
   * surface is narrow enough to read in one sitting: no socket, no ledger, no
   * turn window beyond the last reply.
   */
  #host(): SessionToolHost {
    return {
      lastAgentReply: () => {
        // #turns is newest-first, and the user's turn is recorded before the
        // reply is composed — so the most recent agent entry is the one before
        // the question currently being answered.
        const last = this.#turns.find((t) => t.role === "agent" && t.text.trim() !== "");
        return last?.text ?? null;
      },

      requestLanguage: (raw: string) => {
        const code = normalizeLanguage(raw);
        if (!code) {
          return {
            switched: false,
            language: this.#state.language,
            reason: "unknown_language" as const,
          };
        }
        if (code === this.#state.language) {
          return { switched: false, language: code, reason: "already_speaking_it" as const };
        }
        if (!isSpeakable(code)) {
          // Same answer gate 3 gives, in the same reviewed words. A tool must
          // not become a second, sloppier way to refuse a language.
          if (!this.#state.switch_declined_acknowledged) {
            this.#state.switch_declined_acknowledged = true;
            this.#speak(resolveCopy("gate.switch_declined", this.#state.language).text);
          }
          this.#log("info", "language switch declined via tool", { requested: code });
          return {
            switched: false,
            language: this.#state.language,
            reason: "not_speakable" as const,
          };
        }
        this.#setLanguage(code, "user_stated");
        return { switched: true, language: code };
      },

      pace: () => this.#pace,
      setPace: (next: number) => this.#setPace(next),

      remembers: () =>
        this.#d.savePreferences !== undefined && this.#attribution !== "someone_else",
      savePreference: (patch) => this.#savePreference(patch),
      speaker: () => this.#attribution,

      voiceId: () => (this.#voiceId ? { ...this.#voiceId } : null),
      enrolVoice: (takes: number) => this.#enrolVoice(takes),
      forgetVoice: () => this.#forgetVoice(),

      requestEnd: (reason: string) => {
        this.#endRequested = reason;
      },

      rememberFact: (text: string, kind: FactKind) => {
        this.#emitMemWrite({
          kind: "explicit_recall",
          tid: this.#state.turn_no,
          user_text: text,
          language: this.#state.language,
          hints: { stated_preference: true, emotional_salience: "high" },
        });
        this.#log("info", "explicit memory write", { kind, chars: text.length });
      },

      forgetFacts: async (subject: string) => {
        const store = this.#d.longTerm;
        if (!store) return { forgotten: 0, texts: [] };

        const hits = await store.search(this.#d.uid, subject, 5);
        // Only what clearly matches. A vague "forget about my sister" must not
        // quietly take out five neighbouring facts — over-forgetting is
        // unrecoverable in a way that under-forgetting is not, and the user can
        // always ask again more precisely.
        const strong = hits.filter((h) => h.score >= 0.5);
        for (const h of strong) await store.softDelete(h.fact.id, "user_requested");
        this.#log("info", "facts forgotten at user request", {
          matched: hits.length,
          forgotten: strong.length,
        });
        return { forgotten: strong.length, texts: strong.map((h) => h.fact.text) };
      },

      recallFacts: async (query: string, limit: number) => {
        const store = this.#d.longTerm;
        if (!store) return [];
        const hits = await store.search(this.#d.uid, query, limit);
        return hits.map((h) => ({ text: h.fact.text, score: Math.round(h.score * 100) / 100 }));
      },

      recentMood: async (sessions: number) => {
        const store = this.#d.longTerm;
        if (!store) return null;
        // Episodes we already hold. The analysis that produced these ran in the
        // memory worker hours ago; nothing on this turn leaves the process.
        const episodes = await store.listEpisodes(this.#d.uid, sessions);
        return moodTrend(episodes);
      },

      timezone: () => this.#jsonContext?.identity.timezone ?? this.#d.cfg.defaultTimezone,

      playMedia: (req) => this.#media.start(req),

      stopMedia: (reason: string) => this.#media.stop(reason),

      recentMedia: () => this.#media.recentKeys(),

      games: () => this.#games,
    };
  }

  /** True while a station or track is playing on the device. */
  get mediaPlaying(): boolean {
    return this.#media.playing;
  }

  /**
   * The device reports playback finished on its own — the stream ended, dropped,
   * or every fallback URL failed.
   *
   * WITHOUT THIS THE SESSION GOES DEAF. `#onFinal` returns early while media is
   * playing, so a track that ends without telling us leaves the flag stuck and
   * every later transcript is swallowed. The user talks and nothing happens,
   * indefinitely, and the only escape is guessing that "stop" still works.
   */
  mediaEnded(): void {
    this.#media.endedOnDevice();
  }

  /**
   * Say something nobody asked for, then listen for the answer.
   *
   * ───────────────────────────────────────────────────────────────────────────
   * THE ONLY WAY INTO A CONVERSATION FROM OUTSIDE IT, and it is one sentence
   * wide. It does not run a turn, call the model, or dispatch a tool: a
   * background job that could do those things could hold somebody's attention
   * indefinitely, and nobody outside the room would see it happening.
   *
   * IT REFUSES RATHER THAN WAITS. Every `spoken: false` below is an ordinary
   * state of a conversation — someone is mid-sentence, the radio is on, the
   * device went away — so refusing is data and the caller decides what it
   * means. Queueing here would be the wrong home for the decision twice over:
   * a hydration prompt that missed its gap should simply be dropped, while a
   * medication dose should be retried on a schedule that also escalates, and
   * this method can tell the difference between neither.
   *
   * THE ANSWER COMES BACK AS AN ORDINARY TURN. `playback_drained` returns the
   * phase to `listening` exactly as it does after a reply, so "yes, I took it"
   * is heard by the same path as everything else, and barge-in works — talking
   * over a reminder you have already acted on is the correct thing to do.
   * ───────────────────────────────────────────────────────────────────────────
   */
  async speakProactively(utterance: ProactiveSpeech): Promise<ProactiveResult> {
    const result = await this.#speakProactively(utterance);
    // Refusals too, which the log does not carry: "eight attempts, all
    // `media`" is what an operator asks about when a reminder went unheard.
    this.#emit(
      result.spoken
        ? {
            type: "proactive_spoken",
            sid: this.sid,
            purpose: utterance.reason,
            language: result.language,
          }
        : {
            type: "proactive_refused",
            sid: this.sid,
            purpose: utterance.reason,
            refusal: result.reason,
          },
    );
    return result;
  }

  /** The body of `speakProactively`, which reports what this decided. */
  async #speakProactively(utterance: ProactiveSpeech): Promise<ProactiveResult> {
    if (this.closed) return { spoken: false, reason: "closed" };
    if (!this.#tts) return { spoken: false, reason: "no_voice" };
    // Media is device-side, so speaking over it would be two sounds in one room
    // — and `#onFinal` returns early while it plays, so the answer would not be
    // heard either. Stopping it is a decision for whoever owns the content.
    if (this.#media.playing) return { spoken: false, reason: "media" };

    const language = this.#state.language;
    const text = utterance.text(language).trim();
    // A missing translation is not a broken session. Saying nothing is right;
    // saying it in the wrong language, or saying "undefined", is not.
    if (text === "") {
      this.#log("error", "proactive speech resolved to nothing — copy is missing", {
        reason: utterance.reason,
        language,
      });
      return { spoken: false, reason: "no_copy" };
    }

    // The gap test and the claim on it, in one step. `proactive_speech` is legal
    // only from `listening` (see domain/turn-state.ts), so an unchanged phase
    // here IS the answer to "is this conversation busy" — and because #apply is
    // synchronous there is no window between asking and taking it.
    if (!this.#apply({ type: "proactive_speech" }).changed) {
      return { spoken: false, reason: "busy" };
    }

    // A device that waits to be woken is almost always asleep when a reminder
    // is due — and the answer, "haan, le liya", comes without a wake word. So we
    // open its microphone ourselves, now rather than after the sentence ends:
    // talking over a reminder you have already acted on is allowed, and is
    // barge-in like any other. A no-op for a device that streams all day.
    this.#wake("proactive");

    // `turn_no` IS NOT INCREMENTED, and that is load-bearing rather than an
    // omission. It counts what the PERSON has said — every other increment is
    // in `#onFinal` — and the daily check-in asks "have they answered" by
    // watching it move. Counting our own unprompted speech would make one
    // capability's reminder look like a reply to another's question, which is
    // exactly what happened the first time a check-in and a medication
    // reminder shared a conversation: the tablet prompt settled the check-in.
    //
    // The cost is that this utterance shares a tid with the exchange before it.
    // Nothing correlates on tid across a proactive turn — no mem:writes event
    // is emitted for one — so the shared number costs nothing real.

    this.#log("info", "proactive speech", {
      reason: utterance.reason,
      language,
      chars: text.length,
    });

    this.#emitToTts(text);
    this.#tts.flush();

    // Recorded like any other agent turn, and this is not optional: without it
    // the next thing the person says — "what?", "say that again" — meets an
    // agent with no idea what it just said. `repeat_that` reads this window.
    //
    // NO mem:writes EVENT, though. `turn_completed` carries a user_text, and
    // there is not one; telling the distiller somebody said nothing would be a
    // different claim from nobody having been asked. What reaches long-term
    // memory is the REPLY to this, which arrives as an ordinary turn.
    await this.#recordTurn({ role: "agent", text, language });

    return { spoken: true, language, text };
  }

  #resolveSeed() {
    const profileLang = this.#d.profile?.preferred_language;
    if (profileLang) return { code: normalizeLanguage(profileLang)!, source: "profile" as const };
    if (this.#d.localeHint) {
      return { code: normalizeLanguage(this.#d.localeHint)!, source: "context" as const };
    }
    return { code: this.#d.cfg.defaultSeedLanguage, source: "default" as const };
  }

  /**
   * Open the session. Runs GATE 1 before any socket is created — refusing here
   * costs nothing and saves a connection against a 20-socket ceiling.
   */
  async start(): Promise<void> {
    await this.#restore();
    if (!this.#closed) {
      this.#announced = true;
      this.#emit({
        type: "session_opened",
        sid: this.sid,
        uid: this.#d.uid,
        resumed: this.#resumed,
        language: this.#state.language,
      });
    }
    // Started here so the first turn usually has it, and not awaited so the
    // first word never waits on it. A first turn that beats it renders none.
    this.#refreshHealthSnapshot();

    const g1 = gate1PreConnect(this.#state.language);
    this.#log("info", "gate1", { seed: this.#state.language, action: g1.action });

    if (g1.action !== "proceed") {
      await this.#refuse(g1);
      return;
    }

    // The voice opens either way: a reminder has to be sayable into a session
    // nobody has woken, and that is the reason the session exists at all.
    // The language may have moved since the constructor (a stored preference), and
    // a resumed session starts on the first provider again, as it always did.
    this.#state.asr_provider = this.#asrFirst(this.#state.language);
    this.#ttsProvider = this.#ttsFirst(this.#state.language);
    this.#openTts(this.#state.language);
    if (!this.#onWake) this.#openAsr();
    this.#apply({ type: "session_open" });
    // The device is told `ready` before this method runs, so a key pressed the
    // instant it arrives can beat the store read above.
    if (this.#wakeRequested) {
      this.#wakeRequested = false;
      this.#wake("before_open");
    }
    await this.#persistState();
  }

  /**
   * Resume within the idle window, or start fresh.
   *
   * A store outage is NOT fatal here: we fall back to a clean stateless session
   * and mark it degraded. The companion becomes shallow but stays alive, which
   * is the specified trade (docs/01-architecture.md section 6).
   */
  async #restore(): Promise<void> {
    this.#profile = this.#d.profile ?? null;

    try {
      const ctx = await this.#store.loadForTurn(this.sid, this.#d.uid, TURN_WINDOW);
      if (ctx.profile) this.#profile = ctx.profile;

      // JSON context: cached copy first, backend on a miss. Fetched once at
      // session open and refreshed only when a tool mutates it.
      this.#jsonContext = await this.#store.loadContext(this.#d.uid);
      if (!this.#jsonContext) {
        this.#jsonContext = await this.#fetchContext();
        if (this.#jsonContext) await this.#store.saveContext(this.#jsonContext);
      }

      // Before the resumed-session return, because these apply either way: a
      // resumed session keeps the language it was speaking (that thread is
      // mid-conversation and switching under it would be jarring), but the
      // pace belongs to the person rather than to the socket.
      this.#applyPreferences();

      if (ctx.state) {
        this.#state = ctx.state;
        this.#turns = ctx.turns;
        this.#resumed = true;
        // A resumed session inherits whatever was still broken when it paused,
        // and the ledger takes the array over from here. Starting clean would
        // hide a degradation that has been running for an hour.
        this.#ledger = new DegradationLedger(ctx.state.degraded, (keys) => {
          this.#state.degraded = keys;
        });
        this.#firstDetectionDone = ctx.turns.length > 0;
        this.#log("info", "session resumed", {
          turns: ctx.turns.length,
          turn_no: ctx.state.turn_no,
          language: ctx.state.language,
        });
        return;
      }

      // No stored state, so the seed is decided here — and this is the whole
      // of the precedence rule: EXPLICIT beats LEARNED beats DETECTED.
      //
      // `#resolveSeed` already ordered the last two, but it runs from the
      // CONSTRUCTOR, before any context has been fetched, so a stored choice
      // cannot be considered there and has to land here instead. Gate 1 still
      // runs after this, in start() — a preference for a language we cannot
      // speak meets the same refusal as any other, rather than routing around
      // the one check that stops a user hearing silence.
      const chosen = this.#jsonContext?.preferences?.preferred_language;
      const seed = chosen
        ? { code: normalizeLanguage(chosen), source: "user_stated" as const }
        : this.#profile?.preferred_language
          ? {
              code: normalizeLanguage(this.#profile.preferred_language),
              source: "profile" as const,
            }
          : null;

      if (seed?.code) {
        this.#state.language = seed.code;
        this.#state.language_source = seed.source;
      }
    } catch (err) {
      this.#markStoreDegraded(err);
    }
  }

  /**
   * Settings that are not the language: applied on every open, resumed or not.
   *
   * Pace goes through `#setPace` rather than assigning `#pace` directly, so the
   * intelligibility clamp is the one the tool path uses and not a second copy
   * of it — a stored 0.2, however it got stored, must not reach the TTS socket.
   */
  #applyPreferences(): void {
    const pace = this.#jsonContext?.preferences?.speech_pace;
    if (typeof pace === "number" && Number.isFinite(pace)) this.#setPace(pace);
  }

  /**
   * The speaking rate, clamped.
   *
   * Bulbul's own range is undocumented; these bounds are about intelligibility
   * rather than the API. Below 0.6 the voice drags enough to sound broken,
   * above 1.4 it stops being restful, which is the point of the product.
   *
   * A private method rather than a closure on the host because it is now
   * called from two places — a tool, and session open restoring what the
   * person chose last week — and the clamp must be the same one both times.
   */
  #setPace(next: number): number {
    const clamped = Math.min(1.4, Math.max(0.6, Math.round(next * 100) / 100));
    if (clamped === this.#pace) return clamped;
    this.#pace = clamped;
    this.#tts?.reconfigure({ pace: clamped });
    this.#log("info", "speaking pace changed", { pace: clamped });
    return clamped;
  }

  /**
   * Write a setting down, and keep this conversation's copy in step.
   *
   * NO `context_mutated`, DELIBERATELY. That flag makes the tool round refetch
   * the whole JSON context from the backend — a round trip inside a turn that
   * is already over its latency budget (see the note at #runTools). The write
   * hands back the merged object, so the cached copy is patched here and the
   * shared one is invalidated for the next session to warm. Nothing is stale
   * and nobody waits.
   *
   * Never throws: a tool result is narrated to the user in whatever language
   * the turn is in, and "I could not write that down" is a sentence the model
   * can say. An exception would be a spoken apology from a key that has nine
   * placeholder translations.
   */
  async #savePreference(patch: AgentPreferencesPatch): Promise<PreferenceWrite> {
    // Before the backend is asked, not after: a setting is the person's, and a
    // voice the device did not match is not theirs to change for good. The live
    // effect — a pace, a language — has already happened for this conversation.
    if (this.#attribution === "someone_else") {
      this.#log("info", "preference not written — the voice that woke it was not theirs", {
        fields: Object.keys(patch),
      });
      return { saved: false, reason: "voice_not_matched" };
    }
    if (!this.#d.savePreferences) return { saved: false, reason: "not_configured" };

    let outcome: SaveOutcome;
    try {
      outcome = await this.#d.savePreferences(this.#d.uid, patch);
    } catch (err) {
      this.#log("warn", "preference write failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      return { saved: false, reason: "unavailable" };
    }

    if (!outcome.saved) {
      this.#log("warn", "preference not saved", { reason: outcome.reason });
      return outcome;
    }

    if (this.#jsonContext) this.#jsonContext.preferences = outcome.preferences;
    try {
      await this.#store.invalidateContext(this.#d.uid);
    } catch (err) {
      // The next session refetches on a cache miss anyway; a stale cached copy
      // costs one session of an old setting, not a lost one.
      this.#log("warn", "context cache invalidation failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    this.#log("info", "preference saved", { fields: Object.keys(patch) });
    return outcome;
  }

  async #persistState(): Promise<void> {
    try {
      this.#state.last_activity_at = new Date().toISOString();
      await this.#store.saveState(this.#state);
      await this.#store.touch(this.sid);
    } catch (err) {
      this.#markStoreDegraded(err);
    }
  }

  /**
   * Mark a degradation and log the transition ONCE.
   *
   * The "once" is the point. A flapping dependency logs on every turn otherwise,
   * and the line that says what the user is actually losing gets buried under a
   * thousand copies of itself.
   */
  #degrade(key: DegradationKey, extra: Record<string, unknown> = {}): void {
    if (!this.#ledger.mark(key)) return;
    const spec = DEGRADATIONS[key];
    this.#log(spec.severity === "mute" ? "error" : "warn", "degraded", {
      key,
      severity: spec.severity,
      lost: spec.lost,
      ...extra,
    });
    this.#emit({ type: "degraded", sid: this.sid, key, severity: spec.severity });
  }

  #recover(key: DegradationKey): void {
    if (!this.#ledger.clear(key)) return;
    this.#log("info", "recovered", { key });
    this.#emit({ type: "recovered", sid: this.sid, key });
  }

  #markStoreDegraded(err: unknown): void {
    this.#degrade("store_unavailable", {
      err: err instanceof Error ? err.message : String(err),
    });
  }

  /** Who hears a session in this language first: ASR_PRIMARY, for the languages it covers. */
  #asrFirst(language: LanguageCode): AsrProviderName {
    return asrFirstProvider(language, {
      primary: this.#d.cfg.asrFailover.primary,
      hasKey: this.#d.cfg.deepgram.apiKey !== null,
      plan: this.#asrPlan(),
    });
  }

  /** Who speaks first in this language: TTS_PRIMARY, for the languages with a voice. */
  #ttsFirst(language: LanguageCode): TtsProviderName {
    return ttsFirstProvider(language, {
      primary: this.#d.cfg.ttsFailover.primary,
      hasKey: this.#d.cfg.deepgram.apiKey !== null,
      plan: this.#ttsPlan(),
    });
  }

  #openAsr(provider: AsrProviderName = this.#state.asr_provider): void {
    const spec: AsrSpec =
      provider === "deepgram"
        ? this.#standbySpec()
        : {
            provider,
            // Auto-detect on the first turn so the user's actual language wins
            // over the seed. The token itself is unresolved in Sarvam's docs
            // (docs/05 Q1).
            opts: {
              languageCode: this.#d.cfg.sarvam.asrAutodetectToken,
              mode: "codemix",
              returnTimestamps: true,
            },
          };

    const asr = (this.#d.makeAsr ?? createAsr)(this.#d.cfg, spec);

    // Opening proves nothing. Sarvam accepts the upgrade and only then rejects a
    // bad parameter, so a doomed socket fires `open` exactly like a healthy one.
    // Resetting the failure count here made both thresholds in #onAsrDown
    // unreachable — see src/domain/asr-reopen.ts for what that cost.
    let openedAt: number | null = null;
    this.#asrReady = false;
    asr.on("open", () => {
      openedAt = Date.now();
      if (this.#asr !== asr) return;
      this.#asrReady = true;
      // Empty for a device that streams all day; see #holdAudio.
      this.#releaseHeldAudio(asr);
    });
    asr.on("speech_start", () => this.#onSpeechStart());
    asr.on("partial", (t) => this.#onPartial(t.text));
    asr.on("final", (t) => void this.#onFinal(t.text, t.language, t.languageProbability));
    // Anything the ASR says about the utterance in progress pushes back the
    // deadline on it (D14). `speech_end` has no other listener: turn state moves
    // on the final, and this is the only thing that needs to know it arrived —
    // on Deepgram it is the whole of what a cough produces.
    asr.on("speech_start", () => this.#heard());
    asr.on("partial", () => this.#heard());
    asr.on("speech_end", () => this.#heard());
    asr.on("final", () => this.#heard());
    asr.on("error", (e) =>
      // A socket put to sleep mid-connect reports that it was closed before it
      // opened. True, and the thing we asked for.
      this.#log(this.#asleep.has(asr) ? "debug" : "error", "asr", { provider, err: e.message }),
    );
    asr.on("close", ({ code }) => {
      if (this.#asleep.has(asr)) return;
      if (this.#closed || this.#terminating) return;
      // Whether this socket ever worked is decided here, while we still know how
      // long it lived. A connection that carried a conversation for a while and
      // then dropped is a new incident; one rejected on connect is the same
      // incident continuing.
      const stable = openedAt !== null && Date.now() - openedAt >= ASR_STABLE_MS;
      this.#log("warn", "asr closed", { provider, code, stable });
      this.#onAsrDown(`socket closed with ${code}`, stable);
    });

    asr.connect();
    this.#asr = asr;
    this.#state.asr_provider = provider;
  }

  #openTts(language: LanguageCode): void {
    let speaker = this.#d.cfg.audio.ttsSpeaker;
    if (this.#ttsProvider === "deepgram") {
      // Reached from #refuse, which opens a voice for a language the session was
      // not in. On the standby that language may have no voice at all.
      const voice = standbyVoiceFor(language, this.#ttsPlan());
      if (voice === null) {
        // Deepgram first: a language it has no voice for is Bulbul's, not a loss.
        if (this.#d.cfg.ttsFailover.primary === "deepgram") {
          this.#ttsProvider = "sarvam";
        } else {
          this.#loseVoice(new Error(`on the standby voice, which has none for ${language}`));
          return;
        }
      } else {
        speaker = voice;
      }
    }
    const provider = this.#ttsProvider;
    const tts = (this.#d.makeTts ?? createTts)(
      this.#d.cfg,
      {
        languageCode: language,
        speaker,
        // `#pace`, NOT the config default. This socket is opened more than once —
        // at session start, and again on the degradation path at #refuse — and
        // reading the deployment default here meant a pace the user had asked
        // for was silently discarded the second time. It also meant a stored
        // preference could not survive session open at all, which is how this
        // was found.
        pace: this.#pace,
      },
      provider,
    );
    tts.on("audio", (buf) => {
      // First audio of a reply starts the echo suppression window — the clock
      // begins when sound leaves for the device, not when the LLM finished.
      if (!this.#echo.isSpeaking) {
        this.#echo.onPlaybackStart();
        // Same instant, and the reason the two are together: this is the moment
        // the silence the user was sitting in actually ends.
        this.#timer?.mark("first_audio");
        this.#reportTiming();
      }
      const ms = (buf.length / 2 / this.#d.cfg.audio.ttsSampleRate) * 1000;
      this.#playoutEndsAt = Math.max(this.#playoutEndsAt, Date.now()) + ms;
      this.#ttsActivity++;
      this.#d.device.sendAudio(buf);
    });
    tts.on("done", () => this.#drainWhenPlayed());
    tts.on("error", (e) => this.#log("error", "tts", { err: e.message }));

    // A reconnect is routine — Bulbul closes the socket after ~1 min idle and a
    // companion pauses for far longer than that. Logged, not degraded.
    tts.on("reconnecting", ({ attempt, delayMs }) =>
      this.#log("info", "tts reconnecting", { attempt, delayMs }),
    );

    // Speech that went stale while the socket was down. The reply was composed
    // and never heard, so the turn record above it is now a lie by omission —
    // worth a warning even though the conversation survives.
    tts.on("dropped", ({ chars, ageMs }) =>
      this.#log("warn", "tts dropped stale speech", {
        chars,
        ageMs,
        note: "spoken this late it would answer a question the user has moved past",
      }),
    );

    // Bulbul has spent its reconnects, or the standby has. The first may fail
    // over (docs/adr/0019-deepgram-tts-standby.md); the second ends the session.
    tts.on("unavailable", (err) => this.#onTtsDown(err));

    tts.connect();
    this.#tts = tts;
  }

  // ---------------------------------------------------------------------------
  // Slice 8 — what happens when a dependency goes.
  //
  // Three of these end the session. They all funnel through #terminate() so that
  // the closing message is said EXACTLY ONCE: a Bulbul outage takes the TTS
  // socket down, which drops the ASR reply path, which looks like a second
  // failure, and a naive implementation apologises three times on the way out.
  // ---------------------------------------------------------------------------

  /**
   * The ASR socket dropped.
   *
   * Note the deliberate reluctance to fail over on the first failure. Deepgram
   * publishes EU and AU endpoints and no India region, while Sarvam's pitch
   * includes India data residency — so a failover moves a user's voice out of the
   * country. Doing that in response to one transient socket close would be a
   * compliance decision made by a network blip. We reconnect first, and only
   * relocate if Sarvam genuinely will not come back.
   */
  #onAsrDown(reason: string, socketWasStable = false): void {
    if (this.#closed || this.#terminating || this.#asrReopenTimer) return;

    this.#asr?.close();
    this.#asr = null;

    const standby = this.#asrStandby();

    const decision = reopenDecision({
      reopens: this.#asrReopens,
      socketWasStable,
      standbyAvailable: standby.available,
      maxReopens: MAX_ASR_REOPENS,
      // The reopen delay is a real timer, so its jitter is the one thing that
      // decides how long a test of the failover ladder actually takes.
      ...(this.#d.clock?.rand ? { rand: this.#d.clock.rand } : {}),
    });
    this.#asrReopens = decision.reopens;

    if (decision.action === "failover") {
      // The other one: only ever reached with a standby available, which is
      // Sarvam for a session that Deepgram was serving first, and Deepgram
      // otherwise. Moving TOWARD Sarvam is toward India, so no residency line.
      const next: AsrProviderName = this.#state.asr_provider === "deepgram" ? "sarvam" : "deepgram";
      this.#degrade("asr_failover_active", {
        from: reason,
        language: this.#state.language,
        to: next,
        ear: standby.available ? standby.model : undefined,
        ...(next === "deepgram"
          ? {
              residency: `audio now goes to Deepgram at ${hostOf(this.#d.cfg.deepgram.wsBase)} (docs/05 Q14)`,
            }
          : {}),
      });
      this.#openAsr(next);
      return;
    }

    if (decision.action === "lose_hearing") {
      this.#loseHearing(standby.available ? reason : `${reason} (no standby: ${standby.detail})`);
      return;
    }

    const delayMs = decision.delayMs;
    this.#log("warn", "reopening asr", {
      attempt: this.#asrReopens,
      delayMs,
      standby: standby.available ? "available" : standby.reason,
    });
    this.#asrReopenTimer = setTimeout(() => {
      this.#asrReopenTimer = null;
      if (!this.#closed && !this.#terminating) this.#openAsr(this.#state.asr_provider);
    }, delayMs);
    this.#asrReopenTimer.unref?.();
  }

  /**
   * Where this session's hearing goes if its ear will not stay up. With Sarvam
   * first that is Deepgram, if the deployment allowed this language
   * (src/domain/asr-failover.ts). With Deepgram first (ASR_PRIMARY) it is Sarvam,
   * which needs no flag and covers every language; and a session already on
   * Sarvam has no third ear, whether it started there or came back to it.
   */
  #asrStandby():
    | { available: true; provider: AsrProviderName; model?: "flux" | "nova-3" }
    | { available: false; reason: string; detail: string } {
    if (this.#d.cfg.asrFailover.primary === "deepgram") {
      return this.#state.asr_provider === "deepgram"
        ? { available: true, provider: "sarvam" }
        : {
            available: false,
            reason: "already_on_sarvam",
            detail: "already on Sarvam; there is no third provider",
          };
    }
    const d = standbyFor(this.#state.language, {
      configured: this.#d.cfg.asrFailover.enabled && this.#d.cfg.deepgram.apiKey !== null,
      current: this.#state.asr_provider,
      plan: this.#asrPlan(),
    });
    return d.available ? { available: true, provider: "deepgram", model: d.model } : d;
  }

  /**
   * ASR_PRIMARY=deepgram only: the session moved to a language Deepgram was not
   * asked to hear (or cannot), so the ear moves to Sarvam for the rest of the
   * session. Not a failure and not an incident; Deepgram would transcribe it
   * into the wrong script. Never back, for the reason the voice never goes back.
   */
  #followLanguageWithAsr(code: LanguageCode): void {
    if (this.#d.cfg.asrFailover.primary !== "deepgram") return;
    if (this.#state.asr_provider !== "deepgram") return;
    if (this.#asrFirst(code) === "deepgram") return;
    const asr = this.#asr;
    this.#state.asr_provider = "sarvam";
    this.#log("info", "asr follows the language", { to: code, provider: "sarvam" });
    // Asleep or between reopens: whoever opens the next socket reads the state.
    if (!asr) return;
    this.#asleep.add(asr);
    asr.close();
    this.#asr = null;
    this.#asrReady = false;
    this.#openAsr("sarvam");
  }

  /**
   * Which of Deepgram's ears this language gets: Flux for Hindi and English,
   * Nova-3 for the rest (src/domain/asr-failover.ts). Reached on the failover,
   * and again on every reopen of the standby, always for the language the
   * session is in NOW. A language no ear covers cannot be here — #onAsrDown
   * would not have failed over — but if it is, Flux with the bare subtag is what
   * this did before Nova existed.
   */
  #standbySpec(): AsrSpec {
    const ear = standbyEarFor(this.#state.language);
    if (ear?.model === "nova-3") {
      return { provider: "deepgram", model: "nova-3", opts: { language: ear.language } };
    }
    return {
      provider: "deepgram",
      opts: { languageHint: ear?.languageHint ?? this.#state.language.split("-")[0]! },
    };
  }

  #asrPlan(): AsrFailoverPlan {
    this.#asrPlanCache ??= planAsrFailover(this.#d.cfg.asrFailover).plan;
    return this.#asrPlanCache;
  }

  #ttsPlan(): TtsFailoverPlan {
    this.#ttsPlanCache ??= planTtsFailover(this.#d.cfg.ttsFailover).plan;
    return this.#ttsPlanCache;
  }

  /**
   * A voice spent its reconnects. Fail over to Deepgram if this language has a
   * voice there and the deployment said yes; otherwise apologise and close.
   *
   * WHAT IS LOST ON THE WAY: whatever Bulbul was asked to say while it was
   * failing. Its queue drops text past three seconds old, and the reconnects
   * take longer than that, so the reply in flight is gone and is not replayed:
   * spoken now it would answer a question the person has probably asked again.
   * The phase is put back to listening once what DID reach the device has
   * played, because no `done` is coming for the reply Bulbul never finished.
   *
   * Unlike the ASR standby there is no reconnect-first rung here: SarvamTts has
   * already been through its whole backoff before it says `unavailable`.
   */
  #onTtsDown(err: Error): void {
    if (this.#closed || this.#terminating) return;
    if (this.#d.cfg.ttsFailover.primary === "deepgram") {
      // The first voice was Deepgram's; Bulbul is the standby, for every
      // language, with no flag. A session already on Bulbul has no third voice.
      if (this.#ttsProvider !== "deepgram") {
        this.#loseVoice(new Error(`${err.message} (no standby voice: already on Bulbul)`));
        return;
      }
      this.#degrade("tts_failover_active", {
        from: err.message,
        language: this.#state.language,
        to: "sarvam",
      });
      this.#tts?.close();
      this.#tts = null;
      this.#ttsProvider = "sarvam";
      this.#openTts(this.#state.language);
      this.#drainWhenPlayed();
      return;
    }
    const standby = ttsStandbyFor(this.#state.language, {
      configured: this.#d.cfg.ttsFailover.enabled && this.#d.cfg.deepgram.apiKey !== null,
      current: this.#ttsProvider,
      plan: this.#ttsPlan(),
    });
    if (!standby.available) {
      this.#loseVoice(new Error(`${err.message} (no standby voice: ${standby.detail})`));
      return;
    }

    this.#degrade("tts_failover_active", {
      from: err.message,
      language: this.#state.language,
      voice: standby.voice,
      endpoint: hostOf(this.#d.cfg.deepgram.ttsBase),
    });
    this.#tts?.close();
    this.#tts = null;
    this.#ttsProvider = "deepgram";
    this.#openTts(this.#state.language);
    this.#drainWhenPlayed();
  }

  /**
   * The voice follows the language. On Bulbul that is a config frame; on the
   * standby it is a different Deepgram voice, and a language the standby has no
   * voice for leaves the session with nothing to speak it in.
   */
  #retargetTts(code: LanguageCode): void {
    if (!this.#tts) return;
    if (this.#ttsProvider === "sarvam") {
      this.#tts.reconfigure({ languageCode: code });
      return;
    }
    const voice = standbyVoiceFor(code, this.#ttsPlan());
    if (voice === null) {
      if (this.#d.cfg.ttsFailover.primary === "deepgram") {
        // Not an outage: the person moved to a language Deepgram has no voice
        // for, and Bulbul speaks it. Never back, as with a failover.
        this.#tts.close();
        this.#tts = null;
        this.#ttsProvider = "sarvam";
        this.#log("info", "tts follows the language", { to: code, provider: "sarvam" });
        this.#openTts(code);
        return;
      }
      this.#loseVoice(new Error(`on the standby voice, which has none for ${code}`));
      return;
    }
    this.#tts.reconfigure({ languageCode: code, speaker: voice });
  }

  /** No voice is left: Bulbul is gone, and no standby could take over. */
  #loseVoice(err: Error): void {
    this.#terminate("tts_unavailable", err.message);
  }

  /** Nothing the user says reaches us. We can still say why. */
  #loseHearing(reason: string): void {
    this.#terminate("asr_unavailable", reason);
  }

  /** The LLM is unreachable after backoff. Distinct from a slow turn. */
  #loseThinking(err: unknown): void {
    this.#terminate("llm_unavailable", err instanceof Error ? err.message : String(err));
  }

  /**
   * Say the one thing worth saying, then close.
   *
   * Idempotent by design — see the block comment above. Anything already in
   * flight is abandoned first: a half-composed reply arriving after the goodbye
   * is worse than no reply at all.
   */
  #terminate(key: DegradationKey, detail: string): void {
    if (this.#terminating || this.#closed) return;
    this.#terminating = true;
    this.#degrade(key, { detail });

    this.#turnAbort?.abort();
    this.#chunker.reset();
    void this.#executor?.clearAll();

    const spec = DEGRADATIONS[key];
    if (spec.message_key) {
      this.#sayGoodbye(spec.message_key, spec.requires_prerendered_audio === true);
    }

    setTimeout(() => this.close(key), GOODBYE_DRAIN_MS).unref?.();
  }

  /**
   * Speak the closing line, synthesising it if we still can and playing bytes off
   * disk if we cannot.
   *
   * The pre-rendered branch is the whole reason src/audio/holding-audio.ts
   * exists. If it is missing we say so loudly in the logs, because the user just
   * experienced the exact silent failure this system is built to never produce,
   * and the only trace will be this line.
   */
  #sayGoodbye(key: MessageKey, mustBePreRendered: boolean): void {
    const language = this.#state.language;

    if (!mustBePreRendered && this.#tts) {
      this.#speak(resolveCopy(key, language).text);
      return;
    }

    const pcm = this.#d.holdingAudio?.get(key, language) ?? null;
    if (pcm) {
      this.#log("info", "playing pre-rendered holding audio", { key, language, bytes: pcm.length });
      this.#d.device.sendAudio(pcm);
      return;
    }

    this.#log("error", "no pre-rendered audio — closing in silence", {
      key,
      language,
      consequence: "the user hears nothing and is given no reason",
      fix: "npm run render:holding, then commit assets/holding/",
    });
    // Tell the device, even though nobody hears it. A device with a screen or a
    // light can still show something, and it is the only channel left.
    this.#d.device.sendControl({ type: "notice", key, language });
  }

  /** Device audio in. */
  pushAudio(pcm: Buffer): void {
    if (!this.#onWake) {
      this.#asr?.sendAudio(pcm);
      return;
    }
    if (this.#asr && this.#asrReady) {
      this.#asr.sendAudio(pcm);
      return;
    }
    // Connecting, or the reopen ladder is between attempts, or a wake is
    // waiting for start(). In every case there will be a socket to give it to.
    if (this.#asr || this.#asrReopenTimer || this.#wakeRequested) {
      this.#holdAudio(pcm);
      return;
    }
    // Asleep. These are frames the device sent before our `sleep` reached it.
    // Audio is NOT a wake — if it were, those frames would reopen the socket
    // the instant it closed, and the session could never go to sleep at all.
  }

  /**
   * The device was woken — a wake word, a button, a key — and is streaming.
   *
   * ───────────────────────────────────────────────────────────────────────────
   * THE LIFECYCLE, for a device that sent `listen: "on_wake"`:
   *
   *   asleep ──wake──▶ connecting ──open──▶ listening ──idle──▶ asleep
   *                        │                                       ▲
   *                        └── audio held, released on open ───────┘ `sleep` sent
   *
   * Only the ASR socket sleeps. The session, the TTS socket and the turn phase
   * do not, because a reminder has to be sayable at any moment; and when the
   * sweep says one, `speakProactively` wakes the ASR itself — nobody answers
   * "time for your tablet" by saying the wake word first.
   *
   * WE SAY `listen` WHENEVER WE WAKE, including when the device asked. A `wake`
   * can cross a `sleep` on the wire, and a device that believed the `sleep`
   * would hold its microphone shut against a socket we just opened. Whatever
   * we said last is what the device does.
   *
   * A DEVICE WAKE ALSO SAYS WHOSE VOICE IT WAS, when the device verifies
   * (ADR 0015 §8): `voice` is its verdict on the wake phrase, and everything
   * heard until the ASR sleeps is attributed by it. A wake with no verdict is
   * `unknown`, which withholds nothing. Each device wake replaces the last —
   * the phrase said again mid-conversation, by somebody else, is theirs.
   * ───────────────────────────────────────────────────────────────────────────
   */
  wake(trigger: string, voice: VoiceVerdict | null = null): void {
    if (!this.#onWake || this.#closed || this.#terminating) return;
    const attribution = attributionOf(voice);
    if (voice) {
      // The score is logged for calibration (W-0 item 6) and is not a
      // voiceprint: the print never leaves the device.
      this.#log("info", "voice attribution", {
        trigger,
        attribution,
        model: voice.model,
        score: Math.round(voice.score * 100) / 100,
      });
    }
    this.#attribution = attribution;
    this.#wake(trigger);
  }

  /**
   * Open the ear. Also how a reminder wakes it, and a wake that beat start():
   * neither says anything about who is speaking, so neither touches
   * #attribution.
   */
  #wake(trigger: string): void {
    if (!this.#onWake || this.#closed || this.#terminating) return;
    if (this.#phase === "idle") {
      // start() has not finished, or gate 1 refused and the session is on its
      // way out. The first is honoured at the end of start(); the second never
      // reaches it.
      this.#wakeRequested = true;
      return;
    }
    this.#armSleep();
    // Already awake, or the ladder owns the next socket. Opening one here would
    // skip its backoff — and its count, which is what decides a failover.
    if (this.#asr || this.#asrReopenTimer) return;

    this.#log("info", "asr waking", { trigger, provider: this.#state.asr_provider });
    // The provider the ladder left us on, not Sarvam by default. A session
    // that has already failed over stays failed over; sleeping is not recovery.
    this.#openAsr(this.#state.asr_provider);
    this.#d.device.sendControl({ type: "listen" });
  }

  /** Restart the quiet-time clock. Called from a gap, and from a wake. */
  #armSleep(): void {
    if (!this.#onWake || this.#closed) return;
    if (this.#sleepTimer) clearTimeout(this.#sleepTimer);
    this.#sleepTimer = setTimeout(() => {
      this.#sleepTimer = null;
      this.#sleepIfQuiet();
    }, this.#d.cfg.listening.idleMs);
    this.#sleepTimer.unref?.();
  }

  #sleepIfQuiet(): void {
    if (this.#closed || this.#terminating || !this.#asr) return;
    // Only from a gap. Mid-turn somebody is talking or being answered. And while
    // music plays, "stop" has to be heard WITHOUT a wake word, as it always has
    // been — shouting at a radio that will not stop is the worst moment this
    // product can produce (see #onFinal). The music ending returns us here.
    // And never under our own voice. The phase can read `listening` with a
    // reply playing — a final that arrives with no speech_start before it runs
    // its turn from there (see FakeAsr.utterance) — and sleeping then would
    // take barge-in away mid-sentence.
    if (this.#phase !== "listening" || this.#media.playing || this.#echo.isSpeaking) {
      this.#armSleep();
      return;
    }

    this.#sleepNow("idle");
  }

  /**
   * Close the ear now, because somebody asked: the stop on the phone's tap to
   * talk (capabilities/talk.ts), the other half of `wake`.
   *
   * ───────────────────────────────────────────────────────────────────────────
   * NOT FROM A GAP, unlike the idle sleep, and that is the point: the person
   * pressed stop, and a microphone they turned off must go off now, not when
   * the conversation allows. So it closes mid-sentence too. What they were
   * saying is dropped, and the utterance deadline (D14) skips the turn it
   * started. A reply already being written still plays. It is not a hang-up.
   *
   * IT ALSO CANCELS A REOPEN. Between attempts the ladder holds a timer and no
   * socket, and left alone that timer would open the ear again a moment after
   * the stop. The count the ladder kept stands: sleeping is not recovery.
   *
   * A REMINDER CAN STILL OPEN IT, the same as after any sleep, so that "time
   * for your tablet" can be answered. Stop is "stop listening now", not "never
   * listen again". Nothing for a device that streams all day.
   * ───────────────────────────────────────────────────────────────────────────
   */
  sleep(trigger: string): void {
    if (!this.#onWake || this.#closed || this.#terminating) return;
    // A wake still waiting for start() is withdrawn with it.
    this.#wakeRequested = false;
    const reopen = this.#asrReopenTimer;
    if (reopen) clearTimeout(reopen);
    this.#asrReopenTimer = null;
    if (!this.#asr && !reopen) return; // already asleep
    this.#sleepNow("asked", trigger);
  }

  /** Close the ear now. The caller has decided this is a gap, or was asked. */
  #sleepNow(why: "idle" | "enrolment" | "asked", trigger?: string): void {
    const asr = this.#asr;
    // Nothing open is nothing to close, except after a stop that cancelled a
    // reopen: the device is still streaming, toward a socket that is not coming.
    if (!asr && why !== "asked") return;
    if (this.#sleepTimer) clearTimeout(this.#sleepTimer);
    this.#sleepTimer = null;
    if (asr) this.#asleep.add(asr);
    this.#asr = null;
    this.#asrReady = false;
    // The stretch the verdict was about is over. Whoever speaks next either
    // wakes it, and says who they are, or answers a reminder, and is unknown.
    this.#attribution = "unknown";
    this.#dropHeldAudio();
    asr?.close();
    this.#d.device.sendControl({ type: "sleep" });
    this.#log(
      "info",
      "asr asleep",
      why === "idle"
        ? { idle_ms: this.#d.cfg.listening.idleMs }
        : why === "asked"
          ? { why, trigger }
          : { why },
    );
  }

  // ── Voice enrolment (ADR 0015 W-3b) ──────────────────────────────────────
  //
  // The tool asks, the reply that gives the instructions plays, and only then
  // does the device start listening for the takes — so what it learns is the
  // person, not the companion reading the instructions aloud. While it listens
  // the ASR sleeps: the takes ARE the wake phrase, and the wake phrase never
  // leaves the device. The device reports; we speak the result through the
  // proactive path, which also wakes the ASR for whatever they say next.

  #deviceFeatures(): ReadonlySet<DeviceFeature> {
    return this.#voiceId ? VOICE_ID_FEATURES : NO_DEVICE_FEATURES;
  }

  #enrolVoice(takes: number): EnrolStart {
    if (!this.#voiceId) return { started: false, reason: "device_cannot_verify" };
    // A write about the person (CONTRIBUTING.md): a visitor enrolling their own
    // voice would make the person the stranger on their own device.
    if (this.#attribution === "someone_else")
      return { started: false, reason: "voice_not_matched" };
    if (this.#enrolment.state !== "idle") return { started: false, reason: "already_enrolling" };
    const now = Date.now();
    this.#enrolFailures = this.#enrolFailures.filter((at) => now - at < ENROL_RETRY_MS);
    if (this.#enrolFailures.length >= ENROL_MAX_FAILURES) {
      this.#log("info", "voice enrolment refused — it has not worked twice", {
        failures: this.#enrolFailures.length,
      });
      return { started: false, reason: "try_later" };
    }
    // The ASR sleeps during enrolment, and "band karo" must never need a wake.
    if (this.#media.playing) return { started: false, reason: "media_playing" };
    const timer = setTimeout(() => this.#abandonEnrolment("never_started"), ENROL_START_MS);
    timer.unref?.();
    this.#enrolment = { state: "pending", takes, timer };
    this.#log("info", "voice enrolment requested", {
      takes,
      replacing: this.#voiceId.enrolled,
      attribution: this.#attribution,
    });
    return {
      started: true,
      takes,
      phrase: this.#voiceId.phrase,
      replacing: this.#voiceId.enrolled,
    };
  }

  /** Called at every gap; acts once the instructions have played. */
  #beginEnrolment(): void {
    const e = this.#enrolment;
    if (e.state !== "pending" || this.#closed || this.#terminating) return;
    if (this.#phase !== "listening" || this.#echo.isSpeaking) return;
    clearTimeout(e.timer);
    this.#sleepNow("enrolment");
    const timer = setTimeout(() => this.#abandonEnrolment("device_silent"), ENROL_COLLECT_MS);
    timer.unref?.();
    this.#enrolment = { state: "collecting", takes: e.takes, timer };
    this.#d.device.sendControl({ type: "enrol_voice", takes: e.takes });
    this.#log("info", "voice enrolment started on the device", { takes: e.takes });
  }

  #abandonEnrolment(why: string): void {
    const e = this.#enrolment;
    if (e.state === "idle") return;
    clearTimeout(e.timer);
    this.#enrolment = { state: "idle" };
    this.#enrolFailures.push(Date.now());
    this.#log("warn", "voice enrolment abandoned", { why, state: e.state });
  }

  /**
   * The device's report on an enrolment: a take, done, or failed.
   *
   * A report nobody asked for still updates whether a voice is enrolled — the
   * device is the authority on its own file — but only one we asked for is
   * spoken, and a failure the person caused by talking (help, or the
   * conversation taking the microphone back) is not apologised for.
   */
  voiceEnrolment(report: EnrolmentReport): void {
    if (this.#closed || !this.#voiceId) return;
    if (report.status === "take") {
      this.#log("info", "voice enrolment take", { n: report.n, of: report.of });
      return;
    }
    const asked = this.#enrolment.state === "collecting";
    if (this.#enrolment.state !== "idle") clearTimeout(this.#enrolment.timer);
    this.#enrolment = { state: "idle" };

    if (report.status === "done") {
      this.#voiceId = { ...this.#voiceId, enrolled: true };
      this.#enrolFailures = [];
      this.#log("info", "voice enrolled on the device", { takes: report.takes, asked });
      if (asked) this.#sayVoiceLine("enrolled");
      return;
    }
    this.#log("info", "voice enrolment failed on the device", {
      reason: report.reason,
      takes: report.takes,
      asked,
    });
    // Forgetting is the person changing their mind, not enrolment failing.
    if (asked && report.reason !== "forgotten") this.#enrolFailures.push(Date.now());
    if (asked && !QUIET_ENROLMENT_ENDINGS.has(report.reason)) this.#sayVoiceLine("enrol_failed");
  }

  #sayVoiceLine(key: "enrolled" | "enrol_failed"): void {
    void this.speakProactively({
      reason: `voice_${key}`,
      text: (language) => t(VOICE_COPY, key, language),
    }).then((r) => {
      if (!r.spoken)
        this.#log("info", "voice enrolment result not spoken", { key, reason: r.reason });
    });
  }

  #forgetVoice(): Promise<{ existed: boolean }> {
    if (!this.#voiceId) return Promise.reject(new Error("this device does not verify voices"));
    if (this.#enrolment.state !== "idle") {
      // The device ends its own enrolment on a forget; a report will not come.
      clearTimeout(this.#enrolment.timer);
      this.#enrolment = { state: "idle" };
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#forgetWaiters = this.#forgetWaiters.filter((w) => w !== waiter);
          reject(new Error("the device did not confirm the voiceprint was deleted"));
        }, FORGET_MS),
      };
      this.#forgetWaiters.push(waiter);
      this.#d.device.sendControl({ type: "forget_voice" });
      this.#log("info", "voiceprint deletion requested", { attribution: this.#attribution });
    });
  }

  /** The device deleted the voiceprint, or had none. */
  voiceForgotten(existed: boolean): void {
    if (this.#voiceId) this.#voiceId = { ...this.#voiceId, enrolled: false };
    this.#log("info", "voiceprint deleted on the device", { existed });
    const waiters = this.#forgetWaiters;
    this.#forgetWaiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve({ existed });
    }
  }

  /** Newest kept. A bound on staleness — see ASR_CONNECT_BUFFER_MS. */
  #holdAudio(pcm: Buffer): void {
    const cap = (this.#d.cfg.audio.asrSampleRate * 2 * ASR_CONNECT_BUFFER_MS) / 1000;
    this.#heldAudio.push(pcm);
    this.#heldBytes += pcm.length;
    while (this.#heldBytes > cap && this.#heldAudio.length > 1) {
      this.#heldBytes -= this.#heldAudio.shift()!.length;
    }
  }

  #releaseHeldAudio(asr: AsrClient): void {
    const held = this.#heldAudio;
    this.#dropHeldAudio();
    for (const pcm of held) asr.sendAudio(pcm);
  }

  #dropHeldAudio(): void {
    this.#heldAudio = [];
    this.#heldBytes = 0;
  }

  /**
   * Barge-in, stage one. Driven by vad.speech_start — never by transcript.final,
   * which arrives far too late to feel like an interruption.
   *
   * A bare VAD trigger is NOT sufficient while we are speaking: on an open-air
   * device it is as likely to be our own voice as the user's. The echo guard
   * decides, and by default defers to a transcript.
   */
  #onSpeechStart(): void {
    if (!this.#echo.isSpeaking) {
      this.#apply({ type: "speech_start" });
      return;
    }

    const d = this.#echo.onSpeechStart();
    if (!d.accept) {
      this.#log("debug", "barge-in withheld", { reason: d.reason, detail: d.detail });
      return;
    }
    this.#commitBargeIn("vad");
  }

  /**
   * Barge-in, stage two — and where echo is actually caught. Our own voice
   * returns as our own words, which is a signal no energy-based method has.
   */
  #onPartial(text: string): void {
    if (!this.#echo.isSpeaking) return;

    const d = this.#echo.onPartial(text);
    if (!d.accept) {
      if (d.reason === "self_echo") {
        this.#log("warn", "self-echo rejected — AEC is leaking", {
          detail: d.detail,
          heard: text.slice(0, 60),
        });
      }
      return;
    }
    this.#commitBargeIn("partial");
  }

  #commitBargeIn(trigger: "vad" | "partial"): void {
    this.#apply({ type: "speech_start" });
    this.#turnAbort?.abort();
    this.#chunker.reset();
    // Abandon in-flight tools too. A pending entry that outlives the turn makes
    // the agent claim it is still working on something the user interrupted.
    void this.#executor?.clearAll();
    this.#echo.onPlaybackEnd();
    // The device drops what it had queued. Nothing is left to wait for, and the
    // next reply's clock starts from now, not from the end of one nobody hears.
    this.#cancelDrain();
    this.#playoutEndsAt = 0;
    this.#d.device.sendControl({ type: "clear_audio" });
    this.#log("info", "barge-in", { trigger });
  }

  /**
   * Bulbul has finished synthesising. The reply is over when the device has
   * finished PLAYING it, which for a five-second reply is about four seconds
   * later (measured live: 4.7 s of audio, all of it sent within 0.9 s).
   *
   * Calling it over at `done` instead would put the phase back in `listening`
   * with our own voice still coming out of the speaker. The echo guard would
   * stand down while there is still echo to guard against, somebody talking
   * over the rest of the reply would not stop it, and a woken device would
   * start counting its quiet time before the person has heard the question.
   *
   * `done` comes once per flush, and a turn can flush twice — a filler while a
   * tool runs, then the reply. The filler's drain lands when the FILLER has
   * played, which can be after the reply has put the phase in `speaking` and
   * before its first audio has arrived; draining then would call the reply
   * over before a word of it was heard. So the drain stands down if anything
   * went to Bulbul or came back after the `done` that set it. That text was
   * flushed too, and its own `done` sets the drain that counts.
   */
  #drainWhenPlayed(): void {
    this.#cancelDrain();
    // Under a millisecond is below what a timer can resolve: over now.
    const left = this.#playoutEndsAt - Date.now();
    if (left < 1) {
      this.#drained();
      return;
    }
    const seen = this.#ttsActivity;
    this.#drainTimer = setTimeout(() => {
      this.#drainTimer = null;
      if (this.#ttsActivity !== seen) return;
      this.#drained();
    }, left);
    this.#drainTimer.unref?.();
  }

  #drained(): void {
    this.#echo.onPlaybackEnd();
    this.#apply({ type: "playback_drained" });
  }

  #cancelDrain(): void {
    if (this.#drainTimer) clearTimeout(this.#drainTimer);
    this.#drainTimer = null;
  }

  /** The ASR is still talking about the utterance. Only matters while one is open. */
  #heard(): void {
    if (this.#utteranceDeadline) this.#armUtteranceDeadline();
  }

  #armUtteranceDeadline(): void {
    if (this.#utteranceDeadline) clearTimeout(this.#utteranceDeadline);
    this.#utteranceDeadline = setTimeout(() => {
      this.#utteranceDeadline = null;
      this.#skipTurn();
    }, UTTERANCE_TIMEOUT_MS);
    this.#utteranceDeadline.unref?.();
  }

  /**
   * The utterance is over and no model turn will run for it (D14). Back to a
   * gap, so a reminder can be said and a woken device can go back to sleep.
   *
   * NOT WHILE WE ARE SPEAKING. The alarm path says "help is on the way" from
   * `user_speaking` — it never becomes a model turn — and a gap under that
   * sentence is exactly where a medication reminder would cut across it. We
   * wait for our own voice to finish and try again.
   */
  #skipTurn(): void {
    if (this.#closed) return;
    if (this.#phase !== "user_speaking" && this.#phase !== "interrupted") return;
    if (this.#echo.isSpeaking) {
      this.#armUtteranceDeadline();
      return;
    }
    const from = this.#phase;
    this.#apply({ type: "turn_skipped" });
    this.#log("info", "turn skipped — the ASR went quiet with nothing to answer", {
      from,
      after_ms: UTTERANCE_TIMEOUT_MS,
    });
  }

  async #onFinal(text: string, detected?: string, confidence?: number): Promise<void> {
    // A session on its way out still receives whatever the ASR had buffered.
    // Answering it would talk over our own goodbye.
    if (this.#closed || this.#terminating || text.trim() === "") return;

    // The clock on the silence starts here: the user has stopped talking and is
    // now waiting. Every path below that returns early abandons this timer
    // unreported, which is correct — a refusal is not a slow reply.
    this.#timer = new TurnTimer(this.#d.clock?.now ?? Date.now);
    this.#timer.mark("asr_final");

    // ⚠ FIRST. BEFORE EVERYTHING.
    //
    // Before the media short-circuit, before the language gate, before the
    // turn lock, before any request that can be rate-limited. Someone calling
    // for help must not be beaten to it by a gate that decided their language
    // was unsupported, or by a radio station playing over them, or by a lock
    // held by the turn they interrupted.
    //
    // This is the one path in the product where slow and wrong are the same
    // outcome. See src/copy/emergency-intent.ts for why it is a table rather
    // than a model call.
    if (this.#d.alerter) {
      const alarm = matchEmergency(text, this.#state.language);
      if (alarm) {
        await this.#raiseAlarm(text, alarm.kind, alarm.matched);
        return;
      }
    }

    // WHILE MEDIA PLAYS, two things are true at once and they pull opposite ways.
    //
    // "Stop" must be deterministic. It is matched locally, with no LLM round
    // trip, because an elderly user shouting at a device that will not stop is
    // the worst moment this product can produce — worse than any wrong answer,
    // because it is loud and they cannot escape it. That short-circuit is not
    // negotiable and runs first.
    //
    // But the rest of what they say must still REACH the companion. The first
    // version of this dropped every non-stop transcript, on the theory that the
    // ASR would otherwise transcribe the song's own lyrics and the model would
    // answer them. It does do that — but the cure was worse: asking for the
    // weather while the radio played got silence, and a companion that stops
    // listening the moment it starts entertaining you is not a companion.
    //
    // So lyrics reaching the model is now an accepted cost, bounded by
    // `restrictListeningDuringMedia` for a deployment that finds it intolerable.
    // The real fix is ducking the music on speech_start, which needs the device
    // side and does not exist yet.
    if (this.#media.playing) {
      const intent = matchMediaIntent(text, this.#state.language);
      if (intent === "stop") {
        this.#media.stop("user_asked");
        return;
      }
      if (intent === "quieter" || intent === "louder") {
        this.#media.adjustVolume(intent);
        return;
      }
    }
    if (this.#media.playing && this.#d.cfg.music.restrictListening) {
      this.#log("info", "ignored while media playing", { text: text.slice(0, 60) });
      return;
    }

    this.#apply({ type: "speech_end", text });

    const decision = this.#runLanguageGate(detected, confidence);
    if (decision) {
      // GATE 2/3 blocked this turn. Critically, we return BEFORE the LLM call —
      // never spend a rate-limited request on a reply we cannot speak.
      if (blocksLlm(decision)) {
        await this.#refuse(decision);
        return;
      }
      if (decision.action === "decline_switch") {
        if (decision.message_key) {
          this.#state.switch_declined_acknowledged = true;
          this.#speak(resolveCopy(decision.message_key, decision.respond_in).text);
        }
        // Session continues in the previous language. Never terminate here.
        return;
      }
    }

    // One turn at a time per session. Without this, a barge-in can race a
    // completing turn into a corrupted window.
    const token = randomUUID();
    let held = false;
    try {
      held = await this.#store.acquireLock(this.sid, token);
    } catch (err) {
      this.#markStoreDegraded(err);
      held = true; // A store outage must not stop the conversation.
    }
    if (!held) {
      this.#log("warn", "turn skipped, lock held elsewhere");
      return;
    }

    try {
      this.#state.turn_no += 1;
      await this.#recordTurn({ role: "user", text, language: this.#state.language });
      await this.#respond(text);
    } finally {
      try {
        await this.#store.releaseLock(this.sid, token);
      } catch {
        // Lock expires on its own; nothing useful to do here.
      }
    }
  }

  /** Append to the capped window and keep the in-process copy in step. */
  async #recordTurn(
    partial: Pick<Turn, "role" | "text" | "language"> & Partial<Turn>,
  ): Promise<void> {
    const turn: Turn = {
      tid: this.#state.turn_no,
      at: new Date().toISOString(),
      ...partial,
    };
    this.#turns.unshift(turn);
    this.#turns = this.#turns.slice(0, TURN_WINDOW);

    try {
      await this.#store.appendTurn(this.sid, turn, TURN_WINDOW);
      await this.#persistState();
    } catch (err) {
      this.#markStoreDegraded(err);
    }
  }

  /**
   * Fire-and-forget append to mem:writes.
   *
   * NEVER awaited on the turn path and never allowed to throw into it: a failure
   * here degrades tomorrow's conversation, not today's turn. That asymmetry is
   * the entire reason the seam exists.
   */
  #emitMemWrite(event: Omit<MemWriteEvent, "event_id" | "sid" | "uid" | "at">): void {
    const stream = this.#d.memStream;
    if (!stream) return;
    // Here rather than at each of the three call sites because a fourth one
    // added later would otherwise keep writing for somebody who asked it to
    // stop, and nothing would notice — what the user perceives is the prompt,
    // and the prompt would look correct.
    if (this.#jsonContext?.preferences?.memory_enabled === false) return;
    // The close still goes for a visitor's session: the episode is the
    // person's turns, not nothing. See #mayRecord.
    if (event.kind !== "session_closed" && !this.#mayRecord()) return;

    const full: MemWriteEvent = {
      event_id: randomUUID(),
      sid: this.sid,
      uid: this.#d.uid,
      at: new Date().toISOString(),
      ...event,
    };

    void stream.append(full).catch((err: unknown) => {
      // The stream is expected to buffer rather than throw (see
      // src/memory/buffered-stream.ts), so reaching here means even the buffer
      // gave up. Today's conversation is unaffected; tomorrow's is thinner.
      this.#degrade("long_term_memory_unavailable", {
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Whether what was just said may outlive this conversation — as a
   * `mem:writes` event, or as a line in the recent-exchange bridge that the
   * person's typed chat reads. ONE predicate for both, so the bridge cannot
   * become the way round either switch.
   */
  #mayRecord(): boolean {
    // THE OTHER HALF OF THE MEMORY SWITCH. buildMessages stops rendering the
    // profile; this stops collecting.
    if (this.#jsonContext?.preferences?.memory_enabled === false) return false;
    // A VISITOR'S WORDS ARE NOT FACTS ABOUT THE PERSON (ADR 0015 §8). Whatever
    // is said while the device believes someone else woke it never reaches the
    // distiller — not as a fact, not in the episode summary, not in the mood
    // signals read from it — and never reaches the person's chat either.
    return this.#attribution !== "someone_else";
  }

  /**
   * GATE 2 on the first detection, GATE 3 on every subsequent one.
   * Returns null when the turn may proceed untouched.
   */
  #runLanguageGate(detected?: string, confidence?: number): GateDecision | null {
    if (!this.#firstDetectionDone) {
      this.#firstDetectionDone = true;
      const d = gate2FirstDetection({
        detected,
        confidence,
        seed: this.#state.language,
        profileLanguage: this.#profile?.preferred_language,
      });
      this.#log("info", "gate2", { detected, action: d.action });

      if (d.action === "proceed" && d.verdict.status === "speakable") {
        this.#setLanguage(d.verdict.code, "detected", confidence);
        return null;
      }
      return d;
    }

    const { decision, pending_switch } = gate3Switch({
      detected,
      confidence,
      state: this.#state,
      profileLanguage: this.#profile?.preferred_language,
    });
    this.#state.pending_switch = pending_switch;

    if (decision.action === "proceed" && decision.verdict.status === "speakable") {
      // Both languages speakable — including Hindi<->English code-mixing, which
      // must never be treated as a decline.
      if (decision.verdict.code !== this.#state.language) {
        this.#setLanguage(decision.verdict.code, "detected", confidence);
      }
      return null;
    }
    if (decision.action === "fallback_to_seed") return null;
    return decision;
  }

  #setLanguage(code: LanguageCode, source: SessionState["language_source"], conf?: number): void {
    if (this.#state.language === code) return;
    this.#state.language = code;
    this.#state.language_source = source;
    if (conf !== undefined) this.#state.language_confidence = conf;
    // Voice follows the language. Whether the speaker sounds like the same
    // person across languages is undocumented — docs/05 Q2.
    this.#retargetTts(code);
    this.#followLanguageWithAsr(code);
    this.#log("info", "language switched", { to: code });
  }

  async #respond(userText: string): Promise<void> {
    this.#turnAbort?.abort();
    const abort = new AbortController();
    this.#turnAbort = abort;
    this.#chunker.reset();

    // For the NEXT turn, if one is due. This turn renders what is already here.
    this.#refreshHealthSnapshot();
    const now = new Date(this.#nowMs());
    const timezone = this.#jsonContext?.identity.timezone ?? this.#d.cfg.defaultTimezone;
    const messages = buildMessages(
      this.#turns,
      this.#profile,
      userText,
      this.#jsonContext?.preferences,
      this.#healthSnapshot ? { snapshot: this.#healthSnapshot, now, timezone } : null,
      // Every turn rather than once at open: in-process and synchronous, so it
      // costs nothing measurable, and a photo sent from the phone in the middle
      // of a conversation on the Pi is known by the next thing said.
      this.#d.recent
        ? {
            exchanges: this.#d.recent.list(this.#d.uid, { excludeSids: [this.sid], now }),
            timezone,
          }
        : null,
    );

    // Declared out here so the interrupted and failed paths can both record what
    // was actually said. The window must reflect the conversation the user
    // HEARD, not the one we intended to have.
    let reply = "";
    let spokeAnything = false;
    let failure: unknown = null;
    /** Whether any tool round ran — a turn that acted is not a silent turn. */
    let ranAnyTool = false;
    /**
     * Failed calls from the most recent round, held rather than spoken.
     *
     * The old code spoke the localised fallback the instant a tool failed AND
     * fed the error back to the model, so the user heard our apology and then
     * the model's apology for the same failure. The error still goes back — the
     * model needs it to answer honestly — and this is the safety net for the
     * case where it then says nothing at all.
     */
    let unanswered: ToolResult[] = [];

    const speak = (text: string) => {
      // Called per content delta, so this is first-token time — mark() ignores
      // every call after the first.
      this.#timer?.mark("llm_first_token");
      for (const chunk of this.#chunker.push(text)) {
        if (!spokeAnything) {
          this.#timer?.mark("first_clause");
          this.#apply({ type: "first_clause_ready" });
          spokeAnything = true;
        }
        this.#emitToTts(chunk);
      }
    };

    try {
      // Tool rounds. Bounded so a model that keeps calling tools cannot hold the
      // conversation open indefinitely — the user is waiting in real time.
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        const calls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
        let roundText = "";

        const offered = this.#tools
          ? this.#tools.schemasFor(this.#jsonContext, new Date(), this.#deviceFeatures())
          : [];

        // The last round must produce prose. `tool_choice: "none"` says exactly
        // that — verified honoured on sarvam-105b — and it is better than the
        // alternative of withdrawing the tool list, which changes the prompt
        // prefix mid-turn and invites the model to explain that it has lost
        // capabilities it appeared to have a moment ago.
        const toolChoice: ToolChoice = round < MAX_TOOL_ROUNDS ? "auto" : "none";

        // Retries live inside here and stop at the first chunk — see the method.
        // Only the FIRST round counts: a second tool round is a second request
        // the user is waiting through, but it is not the time-to-first-token
        // the budget is about. mark() keeps the first write.
        this.#timer?.mark("llm_sent");
        const it = this.#llmStream(messages, offered, toolChoice, abort.signal, !spokeAnything);

        for (let res = await it.next(); !res.done; res = await it.next()) {
          if (abort.signal.aborted) break;
          const chunk = res.value;
          if (chunk.type === "text") {
            roundText += chunk.text;
            reply += chunk.text;
            speak(chunk.text);
          } else {
            calls.push({ id: chunk.id, name: chunk.name, args: chunk.args });
          }
        }
        // The generator holds an open response body. A `break` above leaves it
        // dangling, so close it explicitly rather than waiting for GC.
        if (abort.signal.aborted) await it.return(undefined).catch(() => {});

        if (abort.signal.aborted || calls.length === 0) break;

        this.#apply({ type: "tool_dispatched" });
        // A turn that acted is not a silent turn, even if it never spoke. See
        // `saidNothing` at the end of this method.
        ranAnyTool = true;

        // Anything the model said before calling counts as having spoken for
        // this round — usually it has, since the prompt asks for it explicitly
        // and gets it about 78% of the time. The filler covers the rest.
        this.#roundSpoke = roundText.trim() !== "";

        const results = await this.#runTools(calls, abort.signal);
        this.#apply({ type: "tool_result" });
        unanswered = results.filter((r) => !r.ok);
        if (abort.signal.aborted) break;

        // Once per round, not once per call. A mutating tool invalidates the
        // cached JSON context, and the refetch is a full backend round trip
        // sitting inside a turn that is already over its latency budget —
        // paying for it twice because the model called two mutating tools is
        // pure waste.
        if (results.some((r) => r.ok && r.context_mutated)) {
          this.#jsonContext = await this.#fetchContext();
        }

        messages.push({
          role: "assistant",
          content: roundText,
          tool_calls: calls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        });
        for (const r of results) {
          messages.push({
            role: "tool",
            tool_call_id: r.call_id,
            content: JSON.stringify(r.ok ? r.data : { error: r.error.code }),
          });
        }
      }

      if (!abort.signal.aborted) {
        const tail = this.#chunker.flush();
        if (tail) {
          if (!spokeAnything) this.#apply({ type: "first_clause_ready" });
          this.#emitToTts(tail);
        }

        // The model was handed the tool error and still said nothing. The user
        // asked for something and is owed an answer either way, so the reviewed
        // per-language fallback is spoken here — the one place it cannot
        // duplicate whatever the model chose to say.
        if (!spokeAnything && unanswered.length > 0) {
          const first = unanswered[0]!;
          if (!first.ok) {
            this.#emitToTts(resolveFallback(first.error.spoken_fallback_key, this.#state.language));
            spokeAnything = true;
          }
        }

        this.#tts?.flush();
      }
    } catch (err) {
      failure = err;
    }

    const interrupted = abort.signal.aborted;

    if (reply.trim() !== "") {
      await this.#recordTurn({
        role: "agent",
        text: reply.trim(),
        language: this.#state.language,
        ...(interrupted ? { interrupted: true } : {}),
      });

      // Off the turn path. The user text is the one just recorded above it.
      this.#emitMemWrite({
        kind: "turn_completed",
        tid: this.#state.turn_no,
        user_text: userText,
        agent_text: reply.trim(),
        language: this.#state.language,
      });
      // So the typed chat knows what was just said out loud, before the
      // distiller has decided whether any of it is worth keeping.
      if (this.#d.recent && this.#mayRecord()) {
        this.#d.recent.append(this.#d.uid, {
          sid: this.sid,
          channel: "voice",
          at: new Date(this.#nowMs()).toISOString(),
          user: userText,
          agent: reply.trim(),
        });
      }
    }

    /**
     * The turn ran to completion and the user heard nothing.
     *
     * `EmptyCompletionError` catches the common case — a stream that yields no
     * content at all now throws, and lands in the branch below. This catches
     * what survives that: content that arrived but amounted to nothing once the
     * chunker was done with it. Whitespace is the real shape, not a hypothetical
     * — `tool_choice: "required"` was observed returning 3,037 characters of
     * "\n  " before hitting the token cap.
     *
     * Without this it falls to `!failure` and is scored as a HEALTHY turn: the
     * consecutive-failure counter resets and a recovery is filed, so a run of
     * silent turns reads in the ledger as the LLM repeatedly getting better. A
     * turn that says nothing is a failed turn, whatever the transport thought.
     *
     * Tool rounds are exempt: `unanswered` above already speaks a fallback for a
     * failed tool, and a round that ran tools successfully and stayed quiet is
     * the model acting rather than talking, which is legitimate.
     */
    const saidNothing =
      !failure && !interrupted && !spokeAnything && reply.trim() === "" && !ranAnyTool;

    if (failure && !interrupted) {
      this.#onTurnFailed(failure, spokeAnything);
      this.#apply({ type: "playback_drained" });
    } else if (saidNothing) {
      this.#log("warn", "turn produced no speech", {
        turn_no: this.#state.turn_no,
        chars_received: reply.length,
      });
      this.#onTurnFailed(new Error("turn completed without speaking"), false);
      this.#apply({ type: "playback_drained" });
    } else if (!failure) {
      // A turn that completed is evidence the LLM is back. Recovery is as
      // reportable as failure, or the ledger only ever grows.
      this.#llmFailures = 0;
      this.#recover("llm_retrying");
    }

    // `end_conversation` fired during this turn. Honour it only now, so the
    // farewell the model composed is spoken in full — and drop it entirely if
    // the user interrupted, because someone who talks over a goodbye has not
    // finished the conversation.
    if (this.#endRequested !== null) {
      const reason = this.#endRequested;
      this.#endRequested = null;
      if (interrupted) {
        this.#log("info", "end request cancelled by barge-in", { reason });
      } else {
        this.#log("info", "ending at user request", { reason });
        setTimeout(() => this.close(reason), GOODBYE_DRAIN_MS).unref?.();
      }
    }
  }

  /**
   * Open the LLM stream, retrying ONLY until the first chunk arrives.
   *
   * That boundary is the interesting decision. Once a clause has been synthesised
   * the user has heard the start of a sentence; replaying the request would
   * produce a different completion and the bot would talk over its own opening.
   * So a 429 before first token is retryable, and a failure after it is not — it
   * becomes a truncated reply, recorded as what the user actually heard.
   *
   * Sarvam-105B's limit is 40 req/min on Starter and it is per ACCOUNT, not per
   * session ([ADR 0003](../../docs/adr/0003-llm.md)). When it trips it trips for
   * every live conversation at once, which is why the backoff is jittered — see
   * shared/src/domain/backoff.ts.
   */
  async *#llmStream(
    messages: ChatMessage[],
    offered: ReturnType<ToolRegistry["schemasFor"]>,
    toolChoice: ToolChoice,
    signal: AbortSignal,
    maySpeakFiller: boolean,
  ): AsyncGenerator<StreamChunk, void, undefined> {
    let fillerSpoken = false;

    const opened = await withBackoff(
      async () => {
        const it = this.#llm.stream(messages, {
          signal,
          ...(offered.length > 0 ? { tools: offered, toolChoice } : {}),
          // A divergent tool-call stream is a provider-contract problem, and the
          // only place it is visible is here. Losing it to a silent catch is
          // what made the `{}{}` bug expensive to find in the first place.
          onWarn: (msg, extra) => this.#log("warn", msg, extra),
        });
        // The fetch does not happen until the first pull, so this is what
        // actually surfaces a 429 and makes it retryable.
        const first = await it.next();
        return { it, first };
      },
      {
        policy: LLM_RETRY,
        // Real time and Math.random unless a test says otherwise. The filler
        // threshold below is measured against these, so they are the difference
        // between asserting the silence policy and waiting out a coin toss.
        now: this.#d.clock?.now,
        sleep: this.#d.clock?.sleep,
        rand: this.#d.clock?.rand,
        // A 500 or a malformed request will not fix itself in 250 ms, and
        // retrying it burns the same rate limit a 429 is already telling us
        // about. So this stays narrow — but it was previously narrower than the
        // failures that actually occur.
        //
        // Measured over 12 loaded calls: three empty completions, two dropped
        // sockets, and NOT ONE 429. Keying the retry on `RateLimitError` alone
        // meant every failure we actually saw skipped the retry entirely. The
        // 2.5 s budget in LLM_RETRY is what keeps this honest — and because that
        // budget counts elapsed time rather than sleep time, a slow empty
        // completion is abandoned rather than retried into more silence.
        retryable: (err) =>
          err instanceof RateLimitError ||
          err instanceof EmptyCompletionError ||
          isRetryableTransport(err),
        signal,
        onRetry: ({ attempt, delayMs, elapsedMs, err }) => {
          this.#degrade("llm_retrying");
          // The cause is the whole point of the entry: "rate limited", "said
          // nothing" and "socket died" are three different operational stories
          // that the ledger reason alone can no longer distinguish.
          this.#log("warn", "llm retry", {
            attempt,
            delayMs,
            elapsedMs,
            cause: err instanceof Error ? err.name : typeof err,
            detail: err instanceof Error ? err.message : undefined,
          });

          // Fill the silence only once it has become a silence. Below the
          // threshold the retry is invisible and speaking would make a fast
          // turn feel slow.
          if (!fillerSpoken && maySpeakFiller && elapsedMs + delayMs >= LLM_FILLER_AFTER_MS) {
            fillerSpoken = true;
            this.#emitToTts(resolveFiller(this.#state.language, this.#fillerIndex++));
            this.#tts?.flush();
          }
        },
      },
    );

    if (!opened.first.done) yield opened.first.value;
    yield* opened.it;
  }

  /**
   * A turn produced nothing.
   *
   * ONE failure is answered and survived: the user asked something and is owed a
   * reply, exactly as with a failed tool call, and silence after a "one moment"
   * filler is the worst of both worlds. Repeated failures are a different claim —
   * at that point we are not having a conversation and pretending otherwise
   * wastes the user's evening.
   */
  #onTurnFailed(failure: unknown, spokeAnything: boolean): void {
    this.#llmFailures += 1;

    if (failure instanceof RateLimitError) {
      this.#degrade("llm_retrying", { consecutive: this.#llmFailures });
    } else {
      this.#log("error", "llm", {
        consecutive: this.#llmFailures,
        err: failure instanceof Error ? failure.message : String(failure),
      });
    }

    if (this.#llmFailures >= MAX_LLM_TURN_FAILURES) {
      this.#loseThinking(failure);
      return;
    }

    // A partial reply already reached the user; appending an apology to half a
    // sentence reads worse than letting it stand.
    if (!spokeAnything) this.#speak(resolveCopy("degraded.turn_failed", this.#state.language).text);
  }

  /**
   * Run a round of tool calls — CONCURRENTLY.
   *
   * sarvam-105b returns multiple calls in one round (verified: "what time is it
   * and what's the weather" came back as two). Running them in sequence made the
   * user wait for the sum of the deadlines: two 8 s tools is 16 s of a live
   * conversation, and three rounds of that outlives anyone's patience. Run
   * together, a round costs the SLOWEST call instead of all of them.
   *
   * Each call still carries its own deadline and its own pending entry, so one
   * timing out neither cancels nor delays its siblings. `allSettled` rather than
   * `all` for the same reason — a handler that rejects outside the executor's
   * own catch must not discard the results of calls that succeeded.
   *
   * Failures are returned, not spoken. See `unanswered` in #respond for why.
   */
  async #runTools(
    calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
    signal: AbortSignal,
  ): Promise<ToolResult[]> {
    if (!this.#executor) return [];
    const executor = this.#executor;

    const settled = await Promise.allSettled(
      calls.map((c) =>
        executor.execute(
          { call_id: c.id, name: c.name, args: c.args },
          { language: this.#state.language, jsonContext: this.#jsonContext, signal },
        ),
      ),
    );

    const results: ToolResult[] = [];
    for (const [i, outcome] of settled.entries()) {
      const c = calls[i]!;
      if (outcome.status === "rejected") {
        // The executor is written to resolve on every path, so this is a bug in
        // a handler that escaped it. Report it as a tool failure rather than
        // letting one bad tool take down the turn.
        const message =
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        this.#log("error", "tool executor rejected", { tool: c.name, err: message });
        results.push({
          call_id: c.id,
          name: c.name,
          ok: false,
          elapsed_ms: 0,
          error: { code: "upstream_error", message, spoken_fallback_key: "tool.unavailable" },
        });
        continue;
      }

      const result = outcome.value;
      results.push(result);
      this.#state.last_tool = c.name;
      if (result.ok) {
        this.#log("info", "tool ok", { tool: c.name, ms: result.elapsed_ms });
      } else {
        this.#log("warn", "tool failed", {
          tool: c.name,
          code: result.error.code,
          ms: result.elapsed_ms,
        });
      }
    }
    return results;
  }

  /**
   * Start a health-snapshot fetch if one is due. Returns immediately.
   *
   * ─────────────────────────────────────────────────────────────────────────
   * NOT A LOOP, and that is the constraint it was written under: this process
   * has three background loops and a fourth should be a conversation. A turn
   * starts the fetch; nothing fetches for a session nobody is talking to.
   *
   * NEVER AWAITED BY A TURN. The latency budget (docs/03) has no room for a
   * round trip to the safety service before the model is even asked, so a turn
   * renders what the last fetch brought and this one lands for the next turn.
   * The readings carry their own times, so a snapshot that is one turn old is
   * still honest about how old each number is.
   *
   * A FAILURE KEEPS WHAT WE HAD rather than dropping it. The service being
   * unreachable does not make the oxygen reading from twenty minutes ago less
   * true, and `minutes_ago` is computed at render time, so it keeps ageing
   * visibly rather than going stale silently.
   * ─────────────────────────────────────────────────────────────────────────
   */
  #refreshHealthSnapshot(): void {
    const fetchSnapshot = this.#d.fetchHealthSnapshot;
    if (!fetchSnapshot || this.#snapshotInFlight || this.#closed) return;

    const now = this.#nowMs();
    if (now - this.#snapshotAttemptAt < this.#d.cfg.vitals.snapshot.refreshSeconds * 1000) return;
    this.#snapshotAttemptAt = now;
    this.#snapshotInFlight = true;

    void Promise.resolve()
      .then(() => fetchSnapshot(this.#d.uid))
      .then(
        (snapshot) => {
          this.#healthSnapshot = snapshot;
        },
        (err: unknown) => {
          // No values in this line, same rule as `log_vital`: an operator
          // reading server logs has no business seeing somebody's oxygen level.
          this.#log("warn", "health snapshot fetch failed", {
            err: err instanceof Error ? err.message : String(err),
            kept_previous: this.#healthSnapshot !== null,
          });
        },
      )
      .finally(() => {
        this.#snapshotInFlight = false;
      });
  }

  #nowMs(): number {
    return (this.#d.clock?.now ?? Date.now)();
  }

  async #fetchContext(): Promise<JsonContext | null> {
    if (!this.#d.fetchContext) return null;
    try {
      return await this.#d.fetchContext(this.#d.uid);
    } catch (err) {
      // Without context, entitlement-gated tools are withheld rather than
      // offered unverified. Fewer capabilities beats phantom ones.
      this.#log("warn", "json context fetch failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Raise the alarm, and say so.
   *
   * ORDER IS THE WHOLE DESIGN HERE.
   *
   * 1. Stop the music. The user has to be able to hear the answer, and a device
   *    playing a film song while someone lies on the floor is its own harm.
   * 2. SPEAK FIRST, before the email is even attempted. The send takes seconds
   *    over a mail relay; the reassurance cannot wait for it, and the words are
   *    what stops a frightened person shouting at the device.
   * 3. Send.
   * 4. If it failed, SAY SO. A companion that claims help is coming when it is
   *    not is worse than one with no alarm at all — it stops the user trying
   *    anything else. This is the reason the alerter returns a result instead
   *    of being fire-and-forget.
   *
   * The turn is deliberately not recorded and no lock is taken: an alarm is not
   * a conversational turn, and it must not be able to lose a race with one.
   */
  async #raiseAlarm(text: string, kind: string, matched: string): Promise<void> {
    const alerter = this.#d.alerter;
    if (!alerter) return;

    this.#log("warn", "EMERGENCY detected", {
      trigger: kind,
      matched,
      language: this.#state.language,
      text: text.slice(0, 120),
    });

    if (this.#media.playing) this.#media.stop("emergency");

    const language = this.#state.language;
    this.#speak(resolveEmergencyAck(language, alerter.names));

    const result = await alerter.raise({
      uid: this.#d.uid,
      sid: this.sid,
      language,
      timezone: this.#jsonContext?.identity.timezone ?? this.#d.cfg.defaultTimezone,
      spoken: text,
      trigger: kind as "phrase" | "repeated" | "bare",
      detail: `matched "${matched}"`,
      // Oldest last in the window, so it reads as a conversation to whoever
      // opens the email at three in the morning.
      recent: this.#turns
        .slice(0, 6)
        .reverse()
        .map((t) => ({ role: t.role, text: t.text })),
    });

    if (!result.sent) {
      this.#speak(resolveEmergencyFailed(language));
    }
  }

  #speak(text: string): void {
    this.#apply({ type: "first_clause_ready" });
    this.#emitToTts(text);
    this.#tts?.flush();
  }

  /**
   * Every outgoing chunk is also recorded with the echo guard. That record is
   * the correlation reference that lets us recognise our own voice if it comes
   * back through the microphone.
   */
  #emitToTts(text: string): void {
    this.#ttsActivity++;
    this.#echo.onSpeakText(text);
    this.#tts?.speak(text);
  }

  /**
   * Refusals are SPOKEN, never silent — that is the entire point of the gate.
   * `respond_in` is guaranteed speakable by resolveRespondIn().
   */
  async #refuse(decision: GateDecision): Promise<void> {
    const copy = resolveCopy(
      decision.message_key ?? "gate.unsupported_language",
      decision.respond_in,
    );
    this.#log("info", "refusing", {
      gate: decision.gate,
      verdict: decision.verdict.status,
      code: decision.verdict.code,
      respond_in: decision.respond_in,
    });

    // Gate 1 fires before any socket exists, so open one purely to apologise.
    if (!this.#tts) this.#openTts(decision.respond_in);
    else this.#retargetTts(decision.respond_in);
    // On the standby voice, a language it cannot speak ends the session there,
    // and the goodbye is already playing in its place.
    if (this.#terminating) return;

    this.#speak(copy.text);

    if (endsSession(decision)) {
      // Give the apology time to reach the device before tearing down.
      setTimeout(() => this.close("unsupported_language"), GOODBYE_DRAIN_MS).unref();
    }
  }

  #apply(event: Parameters<typeof transition>[1]) {
    const result = transition(this.#phase, event);
    this.#phase = result.phase;
    this.#state.agent_speaking = result.phase === "speaking";
    // The quiet time is counted from the moment the conversation reaches a gap
    // — the end of our reply, usually — not from the wake. A long answer must
    // not use up the time the person has to respond to it.
    if (result.changed && result.phase === "listening" && this.#asr) this.#armSleep();
    // A voice enrolment waits for exactly this: the instructions have played.
    // Deferred, because #apply is called from inside the turn loop.
    if (result.changed && result.phase === "listening" && this.#enrolment.state === "pending") {
      queueMicrotask(() => this.#beginEnrolment());
    }
    // Somebody started talking: from here the ASR owes us an ending, and the
    // deadline is how long we wait for it. Any other phase has one already.
    if (result.phase === "user_speaking" || result.phase === "interrupted") {
      if (result.changed) this.#armUtteranceDeadline();
    } else if (this.#utteranceDeadline) {
      clearTimeout(this.#utteranceDeadline);
      this.#utteranceDeadline = null;
    }
    return result;
  }

  /**
   * Close the transport. Session keys are LEFT TO EXPIRE rather than deleted —
   * that is what makes resume-within-the-idle-window work. A companion that
   * drops the thread because someone walked away for five minutes is the exact
   * failure the idle TTL exists to prevent (docs/02-data-contracts.md section 6).
   */
  close(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    // Before anything else. A session that ends while a station plays must not
    // leave the device playing to an empty room with nothing left to stop it —
    // the socket is about to go, and with it the only route to stop_media.
    this.#media.stop(`session_${reason}`);
    if (this.#enrolment.state !== "idle") clearTimeout(this.#enrolment.timer);
    this.#enrolment = { state: "idle" };
    for (const w of this.#forgetWaiters) {
      clearTimeout(w.timer);
      w.reject(new Error("session closed before the device confirmed"));
    }
    this.#forgetWaiters = [];
    // A round abandoned mid-question. Nothing to tear down — it holds no
    // handles — but it is the one thing about this session an operator cannot
    // reconstruct from the turn log, since the score lives nowhere else.
    const abandoned = this.#games.end();
    if (abandoned.ended) {
      this.#log("info", "game abandoned at session close", {
        kind: abandoned.kind,
        correct: abandoned.correct,
        asked: abandoned.asked,
      });
    }
    this.#turnAbort?.abort();
    if (this.#asrReopenTimer) clearTimeout(this.#asrReopenTimer);
    this.#asrReopenTimer = null;
    if (this.#sleepTimer) clearTimeout(this.#sleepTimer);
    this.#sleepTimer = null;
    if (this.#utteranceDeadline) clearTimeout(this.#utteranceDeadline);
    this.#utteranceDeadline = null;
    this.#cancelDrain();
    this.#dropHeldAudio();
    this.#asr?.close();
    this.#tts?.close();
    void this.#persistState().catch(() => {});

    // Everything the user quietly lost, in one line, at the one moment someone
    // reading the logs has the whole session in front of them.
    const silent = this.#ledger.silentLosses();
    if (silent.length > 0) this.#log("warn", "session ran degraded", { losses: silent });

    // The episode is written from this event — a session is only summarisable
    // once it has ended.
    this.#emitMemWrite({
      kind: "session_closed",
      tid: this.#state.turn_no,
      turn_count: this.#state.turn_no,
      language: this.#state.language,
      duration_s: Math.round((Date.now() - Date.parse(this.#state.started_at)) / 1000),
    });
    this.#d.device.sendControl({ type: "session_closed", reason });
    this.#d.device.close(reason);
    this.#log("info", "session closed", {
      reason,
      turns: this.#state.turn_no,
      degraded: this.#ledger.list(),
      survivability: this.#ledger.survivability.level,
      asr_provider: this.#state.asr_provider,
    });
    if (this.#announced) {
      this.#emit({ type: "session_closed", sid: this.sid, reason, turns: this.#state.turn_no });
    }
  }

  /**
   * One line per answered turn, naming which stage spent the time.
   *
   * At INFO when everything is inside its allowance and WARN when it is not, so
   * a slow deployment is greppable rather than something you have to already
   * suspect. `over_budget` names the stages worst-first, which is the whole
   * point: "it got slower" is not actionable, "llm_ttft_ms=4100ms>250ms" is.
   */
  #reportTiming(): void {
    const t = this.#timer?.report();
    this.#timer = null;
    if (!t) return;
    const { over_budget, ...stages } = t;
    this.#log(over_budget.length > 0 ? "warn" : "info", "turn timing", {
      ...stages,
      ...(over_budget.length > 0 ? { over_budget } : {}),
      note: "server-side only — device capture, both network hops and playback priming are not visible here (docs/03 section 3)",
    });
  }

  #log(level: string, msg: string, extra: Record<string, unknown> = {}): void {
    this.#d.log?.(level, msg, { sid: this.sid, ...extra });
  }

  #emit(event: OpsEvent): void {
    this.#d.events?.(event);
  }
}

/** For a log line: which host the standby voice went to, never the key. */
function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
}
