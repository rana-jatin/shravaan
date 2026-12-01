/**
 * Provider fakes: ASR, TTS and LLM clients that open no socket.
 *
 * In src/ rather than test/ so that every package can drive a real Session or
 * a real server with them: the backend suite boots `start()` on these instead
 * of a live Sarvam endpoint, and anything plugging a new transport into the
 * turn loop can test it the same way. Moved here from ai/test/helpers.ts,
 * which re-exports them.
 *
 * NEVER IMPORTED BY PRODUCTION CODE. Nothing under src/ outside this directory
 * may reach it; it exists to be handed in through `makeAsr` / `makeTts` /
 * `makeLlm`.
 */

import { EventEmitter } from "node:events";
import type { Config } from "@sp-i/shared/config/env.ts";
import type { AsrClient, AsrEvents } from "../providers/asr-client.ts";
import type { AsrProviderName } from "../domain/asr-failover.ts";
import type { TtsProviderName } from "../domain/tts-failover.ts";
import type { AsrFactory, AsrSpec, LlmFactory, TtsFactory } from "../providers/factories.ts";
import type {
  ChatMessage,
  LlmClient,
  StreamChunk,
  StreamOptions,
} from "../providers/llm-client.ts";
import type { TtsClient, TtsEvents, TtsOptions } from "../providers/tts-client.ts";

/**
 * An ASR client that records what it was told and emits what a test tells it to.
 *
 * Carries the `spec` it was built from, because which provider a socket is
 * standing in for is load-bearing: the failover ladder relocates a user's audio
 * out of India, and the standby is the only one that needs telling about a
 * language switch.
 */
export class FakeAsr extends EventEmitter<AsrEvents> implements AsrClient {
  readonly provider: AsrProviderName;
  readonly spec: AsrSpec;
  readonly sent: Buffer[] = [];
  readonly languageUpdates: string[] = [];
  connects = 0;
  flushes = 0;
  closes = 0;

  constructor(spec: AsrSpec) {
    super();
    this.spec = spec;
    this.provider = spec.provider;
  }

  connect(): void {
    this.connects += 1;
  }
  sendAudio(pcm: Buffer): void {
    this.sent.push(pcm);
  }
  updateLanguage(languageCode: string): void {
    this.languageUpdates.push(languageCode);
  }
  flush(): void {
    this.flushes += 1;
  }
  close(): void {
    this.closes += 1;
  }

  // --- drive it --------------------------------------------------------------
  open(): void {
    this.emit("open");
  }
  speechStart(): void {
    this.emit("speech_start");
  }
  partial(text: string): void {
    this.emit("partial", { text });
  }
  final(text: string, language?: string, languageProbability?: number): void {
    this.emit("final", {
      text,
      ...(language !== undefined ? { language } : {}),
      ...(languageProbability !== undefined ? { languageProbability } : {}),
    });
  }
  /**
   * A whole utterance the way a real provider delivers one: the VAD trigger
   * first, then the transcript.
   *
   * Use this wherever the turn PHASE matters. A bare `final()` leaves the state
   * machine in `listening`, where `speech_end` is not a legal event — so the
   * turn never reaches `speaking` and `agent_speaking` stays false. That is the
   * machine working as specified, not a defect, but it makes a bare final a
   * misleading way to open a turn.
   */
  utterance(text: string, language?: string, languageProbability?: number): void {
    this.speechStart();
    this.final(text, language, languageProbability);
  }
  /** The socket died. `stable` decides whether it counts as a fresh incident. */
  dropSocket(code = 1006, reason = "test"): void {
    this.emit("close", { code, reason });
  }
}

/**
 * A TTS client that collects the words instead of synthesising them.
 *
 * `speak()` does NOT emit audio on its own. Arming the echo guard is a separate
 * act here on purpose — the guard's window opens when sound leaves for the
 * device, not when text is queued, and conflating the two would hide exactly the
 * ordering the barge-in tests are checking.
 */
export class FakeTts extends EventEmitter<TtsEvents> implements TtsClient {
  readonly opts: TtsOptions;
  /** Which voice this stands in for: Bulbul, or the Deepgram standby. */
  readonly provider: TtsProviderName;
  readonly spoken: string[] = [];
  readonly reconfigures: Array<Partial<TtsOptions>> = [];
  connects = 0;
  flushes = 0;
  cleared = 0;
  closes = 0;

  constructor(opts: TtsOptions, provider: TtsProviderName = "sarvam") {
    super();
    this.opts = opts;
    this.provider = provider;
  }

  connect(): void {
    this.connects += 1;
  }
  speak(text: string): void {
    const trimmed = text.trim();
    if (trimmed !== "") this.spoken.push(trimmed);
  }
  flush(): void {
    this.flushes += 1;
  }
  reconfigure(opts: Partial<TtsOptions>): void {
    this.reconfigures.push(opts);
  }
  clearQueue(): void {
    this.cleared += 1;
  }
  close(): void {
    this.closes += 1;
  }

  /** Everything said since the last call, as one string. */
  said(): string {
    return this.spoken.join(" ");
  }

  // --- drive it --------------------------------------------------------------
  emitAudio(bytes = 4): void {
    this.emit("audio", Buffer.alloc(bytes, 1));
  }
  /** Bulbul signalled the utterance is complete. NOTE: synthesis, not playback. */
  emitDone(): void {
    this.emit("done");
  }
  emitUnavailable(err = new Error("bulbul unreachable")): void {
    this.emit("unavailable", err);
  }
  emitDropped(chars = 40, ageMs = 5000): void {
    this.emit("dropped", { chars, ageMs });
  }
}

/** One LLM round: the chunks to yield, or the failure to raise. */
export type LlmStep = StreamChunk[] | Error;

/** Sugar for the common case — a round that is nothing but prose. */
export function says(...text: string[]): StreamChunk[] {
  return text.map((t) => ({ type: "text", text: t }));
}

/** Sugar for a round that calls one tool. */
export function callsTool(
  name: string,
  args: Record<string, unknown> = {},
  id = `call-${name}`,
): StreamChunk[] {
  return [{ type: "tool_call", id, name, args }];
}

/**
 * A scripted LLM.
 *
 * One step per `stream()` call, which is one per tool round AND one per retry —
 * an `Error` step is raised on the first pull, exactly where the real client
 * surfaces a 429, so it reaches `withBackoff` the same way. Past the end of the
 * script the stream is empty, which ends the turn rather than looping.
 */
export class FakeLlm implements LlmClient {
  readonly script: LlmStep[];
  readonly calls: Array<{ messages: ChatMessage[]; opts: StreamOptions }> = [];
  /**
   * Called before each chunk is yielded. The seam a test needs to interrupt a
   * reply mid-sentence: it runs inside the generator, so a barge-in raised here
   * lands between two chunks the way a real one does.
   */
  beforeChunk: ((index: number, chunk: StreamChunk) => void | Promise<void>) | null = null;

  #next = 0;

  /**
   * Empty by default, and deliberately not a friendly "Hello there." — a
   * pre-seeded step would be consumed as round one, so every test that pushed
   * its own script would silently assert against the greeting instead.
   */
  constructor(script: LlmStep[] = []) {
    this.script = script;
  }

  /** How many rounds the session actually asked for. */
  get rounds(): number {
    return this.calls.length;
  }

  async *stream(messages: ChatMessage[], opts: StreamOptions = {}): AsyncGenerator<StreamChunk> {
    // Copied, not held: the turn loop pushes tool results into the same array.
    this.calls.push({ messages: [...messages], opts });

    const step = this.script[this.#next];
    this.#next += 1;
    if (step === undefined) return;
    if (step instanceof Error) throw step;

    for (let i = 0; i < step.length; i++) {
      const chunk = step[i]!;
      if (this.beforeChunk) await this.beforeChunk(i, chunk);
      if (opts.signal?.aborted) return;
      yield chunk;
    }
  }
}

/**
 * All three factories at once, and every client they made, for a test that
 * boots something which builds its own sessions: the server, a transport.
 * Each LLM is built with `script`; past its end a stream is empty.
 */
export function fakeProviders(script: LlmStep[] = []): {
  makeAsr: AsrFactory;
  makeTts: TtsFactory;
  makeLlm: LlmFactory;
  asrs: FakeAsr[];
  ttss: FakeTts[];
  llms: FakeLlm[];
} {
  const asrs: FakeAsr[] = [];
  const ttss: FakeTts[] = [];
  const llms: FakeLlm[] = [];
  return {
    makeAsr: (_cfg: Config, spec: AsrSpec) => {
      const asr = new FakeAsr(spec);
      asrs.push(asr);
      return asr;
    },
    makeTts: (_cfg: Config, opts: TtsOptions, provider?: TtsProviderName) => {
      const tts = new FakeTts(opts, provider);
      ttss.push(tts);
      return tts;
    },
    makeLlm: () => {
      const llm = new FakeLlm([...script]);
      llms.push(llm);
      return llm;
    },
    asrs,
    ttss,
    llms,
  };
}
