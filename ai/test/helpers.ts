/**
 * Shared test doubles.
 *
 * Not a `*.test.ts` file on purpose: `npm test` globs that pattern, and
 * importing one test file from another would register its suites twice.
 *
 * The provider fakes below are what make `Session` constructible without a
 * network. Everything here is push-driven and synchronous: a test emits an ASR
 * transcript, the session runs a turn against a scripted LLM, and the words it
 * chose to say land in an array. No sockets, no credentials, no real clocks.
 */

import { loadConfig, type Config } from "@sp-i/shared/config/env.ts";
import { FakeAsr, FakeLlm, FakeTts } from "../src/testing/fake-providers.ts";
import { Session, type DeviceLink, type SessionDeps } from "../src/orchestrator/session.ts";
import { GameController } from "../src/domain/games/controller.ts";
import type { SessionToolHost, ToolDefinition } from "../src/tools/types.ts";

/** A SessionToolHost that records rather than acts. */
export function fakeHost(over: Partial<SessionToolHost> = {}): SessionToolHost {
  // Built ONCE per host, not once per `games()` call. A fresh controller each
  // time would hand every call its own empty round, so `start_game` followed by
  // `answer_game` would answer a game that was never started — the fake would
  // be testing itself.
  const games = new GameController();

  return {
    lastAgentReply: () => null,
    requestLanguage: (code) => ({ switched: true, language: code }),
    pace: () => 1.0,
    setPace: (p) => p,
    // Configured by default, so a tool asserting `remembered: true` is asserting
    // its own logic rather than the fake's shape. Override with
    // `{ remembers: () => false }` to exercise the no-backend path.
    remembers: () => true,
    savePreference: async (patch) => ({
      saved: true,
      // The service answers with the MERGED row, in which a cleared field is
      // absent rather than null. Mirroring that here stops a test passing
      // against a shape the real backend never sends.
      preferences: Object.fromEntries(
        Object.entries(patch).filter(([, v]) => v !== null && v !== undefined),
      ),
    }),
    // A device that does not verify — every device before ADR 0015 §8, and the
    // answer that withholds nothing. Override to exercise the gates.
    speaker: () => "unknown",
    voiceId: () => null,
    enrolVoice: () => ({ started: false, reason: "device_cannot_verify" }),
    forgetVoice: () => Promise.reject(new Error("this device does not verify voices")),
    requestEnd: () => {},
    rememberFact: () => {},
    forgetFacts: async () => ({ forgotten: 0, texts: [] }),
    recallFacts: async () => [],
    recentMood: async () => null,
    timezone: () => "Asia/Kolkata",
    playMedia: () => {},
    stopMedia: () => {},
    recentMedia: () => [],
    // A real one: it is pure, needs nothing, and a fake that always answered
    // "no game running" would make every games test assert against the fake
    // rather than against the round. Pass `{ games: () => … }` for a seeded one.
    games: () => games,
    ...over,
  };
}

/** An invocation context for calling a tool handler directly. */
export function invocation(
  over: Partial<Parameters<NonNullable<ToolDefinition["handler"]>>[1]> = {},
) {
  return {
    uid: "u1",
    sid: "s1",
    language: "hi-IN",
    jsonContext: null,
    signal: new AbortController().signal,
    host: fakeHost(),
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * A real `Config`, built hermetically.
 *
 * `loadConfig()` rather than a hand-written literal so the shape cannot drift
 * from what the session actually reads — and with the environment swapped out
 * for the duration of the call, so a developer who happens to have
 * `ASR_FAILOVER_ENABLED` or a real API key exported does not get a different
 * test run from CI. Every value is the documented default unless a test says
 * otherwise.
 */
/**
 * One level of nesting per section, so a test can override `deepgram.apiKey`
 * without restating the other three Deepgram fields.
 *
 * A plain `Partial<Config>` stopped being usable when Config became nested:
 * a shallow spread of `{ deepgram: { apiKey: null } }` REPLACES the section and
 * silently drops wsBase, asrModel and readBase. This merges one level down,
 * which is exactly as deep as Config goes — except mail.smtp, which gets the
 * same treatment explicitly.
 */
export type ConfigOverride = {
  [K in keyof Config]?: Config[K] extends object ? Partial<Config[K]> : Config[K];
};

export function testConfig(over: ConfigOverride = {}): Config {
  const saved = process.env;
  try {
    process.env = { SARVAM_API_KEY: "test-key-never-used-no-sockets-are-opened" };
    return mergeConfig(loadConfig(), over);
  } finally {
    process.env = saved;
  }
}

function isSection(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Merge one level down. `out` is a real Config from the first line and stays one
 * throughout — the two assertions are on the WRITE, where TypeScript cannot see
 * that spreading a `Partial<Config[K]>` over a `Config[K]` is still a
 * `Config[K]` for an unresolved `K`. Nothing here can invent a shape: `over` is
 * checked against ConfigOverride at every call site, which is the property the
 * old `as unknown as Config` fixtures threw away.
 */
function mergeConfig(base: Config, over: ConfigOverride): Config {
  const out = { ...base };
  for (const key of Object.keys(over) as Array<keyof Config>) {
    mergeSection(out, key, over);
  }
  return out;
}

/**
 * Generic in K on purpose. Writing through `out[key]` where `key` is the whole
 * `keyof Config` union types the target as `never` — the intersection of every
 * section type — so the write has to be resolved one key at a time.
 */
function mergeSection<K extends keyof Config>(out: Config, key: K, over: ConfigOverride): void {
  // Widened to unknown so `isSection` narrows to a spreadable record. Narrowing
  // a generic `Config[K]` in place leaves TypeScript unable to spread it.
  const v: unknown = over[key];
  if (v === undefined) return;
  const cur: unknown = out[key];
  out[key] = (isSection(cur) && isSection(v) ? { ...cur, ...v } : v) as Config[K];
}

// ---------------------------------------------------------------------------
// Provider fakes — moved to src/testing/ so the backend suite can use them.
// ---------------------------------------------------------------------------

export {
  FakeAsr,
  FakeLlm,
  FakeTts,
  callsTool,
  fakeProviders,
  says,
  type LlmStep,
} from "../src/testing/fake-providers.ts";

/** A DeviceLink that records rather than writes to a socket. */
export function recordingDevice(): DeviceLink & {
  audio: Buffer[];
  control: Array<Record<string, unknown>>;
  closed: string | null;
} {
  const audio: Buffer[] = [];
  const control: Array<Record<string, unknown>> = [];
  return {
    audio,
    control,
    closed: null,
    sendAudio(pcm) {
      audio.push(pcm);
    },
    sendControl(msg) {
      control.push(msg);
    },
    close(reason) {
      this.closed = reason;
    },
  };
}

/**
 * Virtual time for the LLM retry path.
 *
 * `sleep` advances the clock and resolves immediately, so a test asserting "says
 * something after 600 ms of silence" costs no wall-clock time. `rand` returns 1
 * by default — full jitter is uniform over [0, raw), so 1 is the top of the
 * range and makes the retry schedule the deterministic worst case.
 */
export function manualClock(rand = () => 1): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  rand: () => number;
  elapsed: () => number;
} {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    rand,
    elapsed: () => t,
  };
}

// ---------------------------------------------------------------------------
// Session assembly
// ---------------------------------------------------------------------------

export type LogLine = { level: string; msg: string; extra: Record<string, unknown> };

export type SessionHarness = {
  session: Session;
  device: ReturnType<typeof recordingDevice>;
  llm: FakeLlm;
  clock: ReturnType<typeof manualClock>;
  /** Everything the session logged. Some behaviour is only observable here. */
  logs: LogLine[];
  /** Every ASR opened, in order. A failover opens a second one. */
  asrs: FakeAsr[];
  /** Every TTS opened, in order. A gate-1 refusal opens one to apologise. */
  ttss: FakeTts[];
  /** The live ASR. Throws rather than returning undefined — a missing one is the bug. */
  asr: () => FakeAsr;
  tts: () => FakeTts;
};

/**
 * A `Session` wired to fakes.
 *
 * The echo guard's suppression window defaults to 0 here. It is real wall-clock
 * time inside `EchoGuard`, so a 400 ms window would put a real sleep in front of
 * every barge-in assertion — and what the window does is already covered
 * exhaustively in echo-guard.test.ts. These tests are about the wiring.
 */
export function makeSession(over: Partial<SessionDeps> = {}): SessionHarness {
  const device = over.device ?? recordingDevice();
  const llm = new FakeLlm();
  const clock = manualClock();
  const asrs: FakeAsr[] = [];
  const ttss: FakeTts[] = [];

  const cfg =
    over.cfg ??
    testConfig({
      echoGuard: {
        suppressionWindowMs: 0,
        requireTranscript: true,
        selfEchoThreshold: 0.6,
        halfDuplex: false,
      },
    });

  const logs: LogLine[] = [];

  const session = new Session({
    cfg,
    uid: "u1",
    log: (level, msg, extra) => void logs.push({ level, msg, extra: extra ?? {} }),
    makeAsr: (_cfg, spec) => {
      const asr = new FakeAsr(spec);
      asrs.push(asr);
      return asr;
    },
    makeTts: (_cfg, opts, provider) => {
      const tts = new FakeTts(opts, provider);
      ttss.push(tts);
      return tts;
    },
    makeLlm: () => llm,
    clock,
    ...over,
    // `device` is resolved above so the harness can hand back the recorder it
    // actually wired, whether or not the caller supplied one.
    device,
  });

  return {
    session,
    device: device as ReturnType<typeof recordingDevice>,
    llm,
    clock,
    logs,
    asrs,
    ttss,
    asr: () => {
      const a = asrs.at(-1);
      if (!a) throw new Error("no ASR was opened");
      return a;
    },
    tts: () => {
      const t = ttss.at(-1);
      if (!t) throw new Error("no TTS was opened");
      return t;
    },
  };
}

/**
 * Let pending work drain.
 *
 * A transcript arrives on an event emitter and the turn it starts is async, so
 * there is nothing to await at the call site. `setImmediate` rather than a sleep
 * so real timers set to 0 — the tool filler threshold, for one — still fire.
 */
export async function settle(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i++) await new Promise((r) => setImmediate(r));
}

/**
 * Drain until `predicate` holds, or fail loudly naming what never happened.
 *
 * A real 1 ms timer per tick, not `setImmediate`: some of what a turn waits on
 * is a genuine timer — a tool's own latency, the filler threshold — and an
 * immediate-only spin completes hundreds of iterations inside a single
 * millisecond, timing out on work that was about to finish. Returns on the tick
 * the predicate holds, so the common case still costs ~1 ms.
 */
export async function waitFor(
  predicate: () => boolean,
  label = "condition",
  ticks = 300,
): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error(`waitFor timed out waiting for ${label}`);
}

/**
 * A `fetch` that answers every call with the same JSON body.
 *
 * Typed as the real `fetch` because that is what the Google client takes, but
 * only the four members it actually touches are implemented — `ok`, `status`,
 * `json` and `text`. Anything else would be scaffolding nobody reads.
 */
export function jsonFetch(body: unknown, status = 200): typeof globalThis.fetch {
  const calls: string[] = [];
  const f = (async (input: unknown) => {
    calls.push(String(input));
    return {
      ok: status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as Response;
  }) as typeof globalThis.fetch & { calls: string[] };
  f.calls = calls;
  return f;
}
