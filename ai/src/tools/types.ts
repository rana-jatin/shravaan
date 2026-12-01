/**
 * Tool contract. Mirrors docs/02-data-contracts.md section 5.
 *
 * Two rules here are easy to get wrong and expensive to get wrong:
 *
 *   1. ENTITLEMENT GATES OFFERING, NOT JUST EXECUTION. A tool the user is not
 *      entitled to must never be *described* to them. Checking only at execution
 *      produces an agent that offers things and then withdraws them, which is a
 *      worse experience than never mentioning them.
 *
 *   2. FALLBACK MESSAGES ARE KEYS, NOT STRINGS. The message must be resolvable in
 *      whatever language the turn is in. An English error string reaching TTS
 *      would be spoken by a Hindi voice.
 */

import type {
  AgentPreferencesPatch,
  FactKind,
  JsonContext,
  LanguageCode,
} from "@sp-i/shared/domain/types.ts";
import type { SaveOutcome } from "../providers/elderguard.ts";
import type { Attribution } from "../domain/attribution.ts";
import type { MoodTrend } from "../domain/care-signals.ts";
import type { GameHost } from "../domain/games/types.ts";

/**
 * A preference write as a tool sees it: the safety service's answer, or the
 * session declining to ask because the voice was not the person's (ADR 0015
 * §8). Not a SaveOutcome variant — the service never says that; we do.
 */
export type PreferenceWrite = SaveOutcome | { saved: false; reason: "voice_not_matched" };

/**
 * Something only some devices can do, which a tool may need before it is
 * offered. Entitlement asks "may this person have it"; this asks "can the
 * thing on the table do it". A tool that needs a feature the device did not
 * announce is never described to the model (see ToolRegistry.offerableTo).
 */
export type DeviceFeature = "voice_id";

/** What the device said in `hello` about verifying voices (ADR 0015 §8). */
export type VoiceIdStatus = {
  /** A voiceprint is on the device now. */
  enrolled: boolean;
  /** The wake phrase the takes are made of, as the device says it. */
  phrase: string | null;
};

/** The answer to "learn my voice". A refusal is data, never an error. */
export type EnrolStart =
  | { started: true; takes: number; phrase: string | null; replacing: boolean }
  | {
      started: false;
      reason:
        | "device_cannot_verify"
        | "voice_not_matched"
        | "already_enrolling"
        | "media_playing"
        | "try_later";
    };

/**
 * The slice of the live session a tool is allowed to touch.
 *
 * WHY AN INTERFACE AND NOT THE SESSION ITSELF. The registry is built once per
 * deployment and shared by every concurrent session, but `repeat_that` means
 * *this* conversation's last reply. So the registry holds stateless definitions
 * and the session hands itself in at execution time, narrowed to this surface.
 * A tool cannot reach the ASR socket, the turn window or the degradation ledger,
 * because nothing it legitimately does needs them.
 *
 * Everything here is synchronous or fire-and-forget except the two memory reads,
 * which are the only tools that touch a store.
 */
export interface SessionToolHost {
  /** The most recent thing the agent said, for `repeat_that`. */
  lastAgentReply(): string | null;

  /**
   * Ask for a language. Routed through the SAME speakability verdict as gates
   * 2 and 3 — a tool must not be a side door around the one check that stops a
   * user hearing silence. A declined switch is spoken by the session in its own
   * reviewed copy, not improvised by the model.
   */
  requestLanguage(code: string): {
    switched: boolean;
    language: LanguageCode;
    reason?: "not_speakable" | "unknown_language" | "already_speaking_it";
  };

  /** Current TTS pace, and a setter that clamps to a sane speaking range. */
  pace(): number;
  setPace(pace: number): number;

  /**
   * Is there anywhere to write a setting down at all?
   *
   * Synchronous, and separate from `savePreference` for the reason `pace()` is
   * separate from `setPace()`: the two tools with a LIVE effect must answer
   * "will this last?" without waiting for a network round trip to find out.
   * Deployment shape is knowable now; whether one particular write landed is
   * not, and is not worth four seconds of somebody's turn.
   *
   * Also false while `speaker()` is `someone_else`: nothing said in that voice
   * is written down, so nothing said in it will last.
   */
  remembers(): boolean;

  /**
   * Whose voice woke the device, as far as the device could tell (ADR 0015 §8).
   *
   * `someone_else` is the only answer that withholds anything, and what it
   * withholds is a WRITE. Two ways to honour it, and a tool is one or the other:
   *
   *   - A tool whose whole effect is the write — confirming a dose, storing a
   *     reading, remembering or forgetting a fact — asks this and stops, with
   *     `reason: "voice_not_matched"` as data for the model to narrate.
   *   - A tool with a live effect — language, pace — runs, and the host
   *     declines the write behind it: `remembers()` is false and
   *     `savePreference` answers `voice_not_matched`. The voice changes for the
   *     conversation and is not changed tomorrow.
   *
   * Nothing else consults it. Help, stop, music, reads and conversation do not.
   */
  speaker(): Attribution;

  /**
   * Write down a setting, because they asked for it.
   *
   * ⚠ THE CALLER IS WHAT MAKES THIS HONEST. Nothing on the other end can tell a
   * choice from a guess, so only a tool the user actually triggered may reach
   * this — never detection, never the distiller.
   *
   * AWAIT THIS ONLY WHERE THE WRITE *IS* THE EFFECT. Setting a name changes
   * nothing until it is stored, so `set_preference` waits on it. A pace or a
   * language has already changed the voice by the time this is called, and
   * waiting on the write would put a backend round trip inside a 250 ms tool —
   * so those fire it and forget it, on the same principle as `#emitMemWrite`:
   * a failure here degrades tomorrow's conversation, not today's turn.
   *
   * Never throws. A backend that is missing or unreachable comes back as
   * `saved: false` with a reason, because a tool result is narrated to the user
   * and "I could not write that down" is a sentence; an exception is a spoken
   * apology from a key with nine placeholder translations.
   */
  savePreference(patch: AgentPreferencesPatch): Promise<PreferenceWrite>;

  /**
   * Whether this device verifies voices, and whether it has one enrolled.
   * Null for every device that does not, which is every device before W-3b.
   */
  voiceId(): VoiceIdStatus | null;

  /**
   * Ask the device to learn the person's voice from `takes` repetitions of the
   * wake phrase, starting once this reply has finished playing, so that the
   * instructions, in the companion's own voice, are not what it learns. The
   * ASR sleeps while it listens: the takes are the wake phrase, which never
   * leaves the device. The session speaks the result when the device reports.
   *
   * Refused for `someone_else`: a voiceprint is a write about the person, and
   * a visitor replacing it would make the person the stranger (ADR 0015 §8).
   */
  enrolVoice(takes: number): EnrolStart;

  /**
   * Delete the voiceprint from the device, and wait for it to say so. Anyone
   * may ask: deleting it is the direction consent runs, and the device falls
   * back to `unknown`, which is where every device started. Throws if the
   * device does not answer, which is the device failing, not a domain outcome.
   */
  forgetVoice(): Promise<{ existed: boolean }>;

  /** Close once the current reply has drained. Never mid-sentence. */
  requestEnd(reason: string): void;

  /** Fire-and-forget write to `mem:writes`. Never blocks the turn. */
  rememberFact(text: string, kind: FactKind): void;

  /** Soft-delete at the user's request. Returns what was actually forgotten. */
  forgetFacts(subject: string): Promise<{ forgotten: number; texts: string[] }>;

  /** Semantic search over long-term memory. Empty when no store is wired. */
  recallFacts(query: string, limit: number): Promise<Array<{ text: string; score: number }>>;

  /**
   * How recent sessions have been going, from signals the memory worker already
   * wrote. A LOCAL READ — no provider is called here, on any turn, ever. Null
   * when nothing has been analysed. See ADR 0009.
   */
  recentMood(sessions: number): Promise<MoodTrend | null>;

  /** IANA zone from JSON context identity, falling back to the deployment default. */
  timezone(): string;

  /**
   * Start media on the device. Returns as soon as the request is DISPATCHED,
   * never when the track ends — a handler that waited would blow its deadline
   * and hold the turn open for the length of a song.
   *
   * The session forwards it over the control channel and marks itself
   * media-playing; nothing here touches audio. See src/tools/music.ts.
   */
  playMedia(req: MediaRequest): void;

  /** Stop whatever is playing. Safe to call when nothing is. */
  stopMedia(reason: string): void;

  /**
   * What this conversation has already played, oldest first (`mediaKey`). Lets
   * `play_music` answer "change it" with something DIFFERENT; without it the tool
   * can only ever choose the top-ranked station again.
   */
  recentMedia(): readonly string[];

  /**
   * This conversation's game round — start it, answer it, end it.
   *
   * ONE ACCESSOR RATHER THAN FIVE FLAT METHODS, unlike `playMedia`/`stopMedia`
   * next door. Media needs exactly two verbs and no state worth naming; a round
   * is a small machine with an invariant of its own (the answer key must not
   * leave it before the answer arrives), so it stays one object rather than
   * being spread across this interface.
   *
   * Everything behind it is in-process and synchronous — no store, no provider,
   * no clock. See src/domain/games/controller.ts.
   */
  games(): GameHost;
}

/**
 * What the session hands to the device. Neither mode sends audio.
 *
 * Defined here rather than in tools/music.ts, which produces it: this file
 * declares `SessionToolHost`, so a definition over there made types.ts import
 * music.ts while music.ts imported types.ts back. The cycle was type-only and
 * so erased at runtime, but the arrow still pointed the wrong way — a data
 * contract belongs with the interface that consumes it, not with one producer
 * of it.
 */
export type MediaRequest =
  | { source: "radio"; title: string; language: LanguageCode; urls: string[] }
  | { source: "youtube"; title: string; artist: string | null; video_id: string };

export type JsonSchemaProperty = {
  type: "string" | "number" | "integer" | "boolean" | "array";
  description?: string;
  /**
   * MUST be language-neutral tokens, never translated values.
   *
   * The model is reasoning in Hindi about a tool described in English, so an
   * enum of `["सुबह","शाम"]` invites it to answer in whichever language the turn
   * is in, and validation then rejects a call the user legitimately made. Keep
   * the tokens English and let the model map — it is bilingual, the enum is not.
   */
  enum?: string[];
  /** For `type: "array"` — the element type. Arrays of objects are not supported. */
  items?: { type: "string" | "number" | "integer" | "boolean" };
};

export type JsonSchema = {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  /**
   * OpenAI `strict` mode's companion. Emitted to the model and enforced locally
   * by validateArgs regardless of whether Sarvam honours it.
   */
  additionalProperties?: false;
};

export type ToolDefinition = {
  name: string;
  /** Shown to the LLM. Written for the model, not the user. */
  description: string;
  parameters: JsonSchema;

  /** Hard deadline. Exceeded → error result, spoken fallback, pending cleared. */
  deadline_ms: number;
  /** Above this, speak a filler while waiting. */
  filler_threshold_ms: number;
  /**
   * Tool-specific progress line, spoken instead of the generic filler.
   *
   * Omit unless this tool can genuinely run long enough to need one. The
   * session speaks at most ONE progress line per round regardless of how many
   * tools are in flight, and none at all if the model already introduced the
   * call itself — see `speakFiller` in the orchestrator.
   */
  progress_key?: ProgressKey | undefined;
  /** Does success mutate JSON context? If so, invalidate user:{uid}:ctx. */
  mutates_context: boolean;
  /** Entitlement required to OFFER this tool at all. */
  requires_entitlement?: string | undefined;
  /** A device feature required to offer it. See DeviceFeature. */
  requires_device?: DeviceFeature | undefined;

  handler: (
    args: Record<string, unknown>,
    ctx: ToolInvocationContext,
  ) => Promise<Record<string, unknown>>;
};

export type ToolInvocationContext = {
  uid: string;
  sid: string;
  language: LanguageCode;
  jsonContext: JsonContext | null;
  signal: AbortSignal;
  /** The live conversation, narrowed. See SessionToolHost. */
  host: SessionToolHost;
};

/**
 * Deadline tiers. A tool picks the one that matches what it actually does.
 *
 * These were private to tools/builtin.ts until wellbeing.ts was split out of it
 * and needed STORE_MS too. They live here, beside the default, so the tiers can
 * be compared at a glance rather than rediscovered per file.
 *
 * The network tier is deliberately NOT here: it lives in tools/external.ts with
 * the residency argument that governs every tool allowed to use it.
 */

/** In-process work. Anything slower than this is stuck, not busy. */
export const INSTANT_MS = 250;

/** Touches a store, which may be Redis or Postgres one day. */
export const STORE_MS = 2500;

/** What a tool gets when it does not say. Sized for a network call. */
export const DEFAULT_DEADLINE_MS = 8000;
export const DEFAULT_FILLER_THRESHOLD_MS = 500;

export type ToolCall = {
  call_id: string;
  name: string;
  args: Record<string, unknown>;
};

export type ToolErrorCode =
  "timeout" | "upstream_error" | "not_entitled" | "invalid_args" | "unavailable" | "unknown_tool";

export type ToolResult =
  | {
      call_id: string;
      name: string;
      ok: true;
      data: Record<string, unknown>;
      elapsed_ms: number;
      /** True → orchestrator invalidates user:{uid}:ctx before the next turn. */
      context_mutated: boolean;
    }
  | {
      call_id: string;
      name: string;
      ok: false;
      error: {
        code: ToolErrorCode;
        /** For logs. NEVER spoken verbatim. */
        message: string;
        /** Key into per-language copy. Resolved at speak time. */
        spoken_fallback_key: FallbackKey;
      };
      elapsed_ms: number;
    };

export type FallbackKey =
  "tool.timeout" | "tool.unavailable" | "tool.not_entitled" | "tool.invalid_args" | "tool.generic";

/**
 * What the agent says WHILE a slow tool runs, instead of the generic filler.
 *
 * Only worth defining for a tool that can actually be slow. Every key here is
 * eleven translations, and a tool capped at 250 ms will never reach its own
 * threshold — the built-ins deliberately have none.
 *
 * Phrase these as a person, not a process: "let me check the weather", never
 * "fetching weather data". ADR 0008's rule that a companion should not narrate
 * its own infrastructure applies to progress just as much as to failure.
 */
export type ProgressKey =
  "progress.weather" | "progress.news" | "progress.calendar" | "progress.mail";

/** In-flight call, mirrored into sess:{sid}:pending. */
export type PendingCall = {
  call_id: string;
  name: string;
  args: Record<string, unknown>;
  dispatched_at: string;
  deadline_ms: number;
  /** Did we already say "one moment"? Prevents stacking fillers. */
  filler_spoken: boolean;
};
