/**
 * Settings the person chose, and the rule that makes them worth having.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * EXPLICIT BEATS LEARNED BEATS DETECTED, and every assertion below is some
 * corner of that sentence. Before this existed the only language carried
 * between sessions was `Profile.preferred_language`, which the memory worker
 * fills from "the language of the most recent event that had one" — so somebody
 * who asked for Tamil and then had a single noisy Hindi turn was opened in Hindi
 * the next day, by a system that had been told the answer and preferred its own
 * guess.
 *
 * The two tests that matter most here are the ones that could pass by accident
 * in the wrong direction: an unspeakable stored language must still meet GATE 1
 * rather than route around it, and switching memory off must stop the writing
 * as well as the reading.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  AgentPreferences,
  JsonContext,
  MemWriteEvent,
  Profile,
} from "@sp-i/shared/domain/types.ts";
import type { MemWriteStream } from "../src/memory/stream.ts";
import { MemorySessionStore } from "../src/store/memory-store.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { setLanguage, setPreference, setSpeakingPace } from "../src/tools/builtin.ts";
import { callsTool, fakeHost, invocation, makeSession, says, settle, waitFor } from "./helpers.ts";

const at = "2026-09-01T10:00:00.000Z";

function context(preferences: AgentPreferences = {}): JsonContext {
  return {
    uid: "u1",
    fetched_at: at,
    identity: { display_name: "A Person" },
    entitlements: [],
    preferences,
  };
}

function profile(over: Partial<Profile> = {}): Profile {
  return {
    uid: "u1",
    distilled_at: at,
    preferred_language: "hi-IN",
    facts: [],
    recent_episodes: [],
    open_threads: [],
    ...over,
  };
}

/** The language a session actually opened in, as the gate-1 log line records it. */
function seedOf(logs: Array<{ msg: string; extra: Record<string, unknown> }>): unknown {
  return logs.find((l) => l.msg === "gate1")?.extra["seed"];
}

// ---------------------------------------------------------------------------
// Precedence
// ---------------------------------------------------------------------------

describe("which language a session opens in", () => {
  it("prefers what they asked for over what the distiller inferred", async () => {
    const h = makeSession({
      profile: profile({ preferred_language: "hi-IN" }),
      localeHint: "bn-IN",
      fetchContext: async () => context({ preferred_language: "ta-IN" }),
    });

    await h.session.start();

    assert.equal(seedOf(h.logs), "ta-IN");
    assert.equal(h.tts().opts.languageCode, "ta-IN");
  });

  it("falls back to the distilled profile when nothing was chosen", async () => {
    const h = makeSession({
      profile: profile({ preferred_language: "hi-IN" }),
      localeHint: "bn-IN",
      fetchContext: async () => context(),
    });

    await h.session.start();

    assert.equal(seedOf(h.logs), "hi-IN");
  });

  it("falls back to the device's locale hint when there is no profile either", async () => {
    const h = makeSession({
      localeHint: "bn-IN",
      fetchContext: async () => context(),
    });

    await h.session.start();

    assert.equal(seedOf(h.logs), "bn-IN");
  });

  it("still opens when there is no backend to ask", async () => {
    const h = makeSession({ profile: profile({ preferred_language: "ta-IN" }) });

    await h.session.start();

    assert.equal(seedOf(h.logs), "ta-IN");
  });

  it("records the stored choice as user_stated, not as a detection", async () => {
    // `LanguageSource` has had "user_stated" since the contracts were written.
    // A stored choice is exactly that, and calling it "profile" would make a
    // decision indistinguishable from an inference in the one place an
    // operator looks to tell the two apart.
    const store = new MemorySessionStore();
    const h = makeSession({
      store,
      fetchContext: async () => context({ preferred_language: "ta-IN" }),
    });

    await h.session.start();
    await settle();

    const saved = await store.loadState(h.session.sid);
    assert.equal(saved?.language, "ta-IN");
    assert.equal(saved?.language_source, "user_stated");
  });

  it("sends an unspeakable stored language to gate 1 rather than around it", async () => {
    // THE TEST THAT MATTERS MOST HERE. A preference is applied inside #restore,
    // which runs BEFORE start()'s gate-1 check — so a language nobody can speak
    // meets the same reviewed refusal as any other, instead of quietly becoming
    // a session that streams silence.
    const h = makeSession({
      fetchContext: async () => context({ preferred_language: "fr-FR" }),
    });

    await h.session.start();

    const gate1 = h.logs.find((l) => l.msg === "gate1");
    assert.equal(gate1?.extra["seed"], "fr-FR");
    assert.equal(gate1?.extra["action"], "refuse_pre_connect");
  });
});

// ---------------------------------------------------------------------------
// Pace
// ---------------------------------------------------------------------------

describe("speaking pace", () => {
  it("is live on the first word, not from the second sentence onward", async () => {
    // The TTS socket used to be opened with the deployment default regardless,
    // so a stored pace could not survive session open at all.
    const h = makeSession({
      fetchContext: async () => context({ speech_pace: 0.8 }),
    });

    await h.session.start();

    assert.equal(h.tts().opts.pace, 0.8);
  });

  it("is clamped on the way in, wherever the stored value came from", async () => {
    const h = makeSession({
      fetchContext: async () => context({ speech_pace: 0.2 }),
    });

    await h.session.start();

    assert.equal(h.tts().opts.pace, 0.6);
  });

  it("is left at the deployment default when nobody has chosen one", async () => {
    const h = makeSession({ fetchContext: async () => context() });

    await h.session.start();

    assert.equal(h.tts().opts.pace, 1.0);
  });
});

// ---------------------------------------------------------------------------
// The memory switch
// ---------------------------------------------------------------------------

describe("memory switched off", () => {
  it("stops collecting, not just stops reciting", async () => {
    // BOTH HALVES OR NEITHER. buildMessages stops rendering the profile; this
    // is the other half. Rendering without emitting would still be leaking
    // yesterday; emitting without rendering would still be collecting from
    // somebody who asked it to stop — and only the first is visible to them.
    const written: MemWriteEvent[] = [];
    const h = makeSession({
      fetchContext: async () => context({ memory_enabled: false }),
      memStream: recordingStream(written),
    });

    await h.session.start();
    h.session.close("test");
    await settle();

    assert.deepEqual(written, []);
  });

  it("keeps collecting when nobody turned it off", async () => {
    const written: MemWriteEvent[] = [];
    const h = makeSession({
      fetchContext: async () => context(),
      memStream: recordingStream(written),
    });

    await h.session.start();
    h.session.close("test");
    await settle();

    assert.ok(
      written.length > 0,
      "a session that closed with memory on should have said so on mem:writes",
    );
  });
});

// ---------------------------------------------------------------------------
// Writing a preference down
// ---------------------------------------------------------------------------

describe("saving a preference, through a real tool round", () => {
  /** Just `set_preference`, so the model in these tests has one thing it can do. */
  const registry = (): ToolRegistry => {
    const r = new ToolRegistry();
    r.register({ ...setPreference, filler_threshold_ms: 0 });
    return r;
  };

  /** The tool message the session fed back to the model. */
  const toolResult = (h: ReturnType<typeof makeSession>): Record<string, unknown> =>
    JSON.parse(String(h.llm.calls[1]!.messages.at(-1)!.content)) as Record<string, unknown>;

  it("reaches the next turn's prompt without refetching the whole context", async () => {
    // A refetch would be a full backend call inside a turn already over its
    // latency budget, and the write already handed back the merged row. What
    // the user perceives is the PROMPT, so that is what this asserts.
    let fetches = 0;
    const h = makeSession({
      tools: registry(),
      fetchContext: async () => {
        fetches += 1;
        return context();
      },
      savePreferences: async () => ({ saved: true, preferences: { preferred_name: "Amma" } }),
    });
    await h.session.start();

    h.llm.script.push(
      callsTool("set_preference", { setting: "name", value: "Amma" }),
      says("Theek hai, Amma."),
      says("Haan ji."),
    );

    h.asr().final("Mujhe Amma bulao");
    await waitFor(() => h.tts().spoken.includes("Theek hai, Amma."), "the confirmation");

    h.asr().final("Aur kuch");
    await waitFor(() => h.llm.calls.length >= 3, "a following turn");

    const system = String(h.llm.calls[2]!.messages[0]!.content);
    assert.match(system, /They ask to be called Amma/);
    assert.equal(fetches, 1, "saving a preference must not refetch the whole context");
  });

  it("tells the model there was nowhere to write it, rather than failing the turn", async () => {
    // No `savePreferences` dep at all — the shape of a deployment with no
    // safety service. The tool is still offered and the turn still succeeds.
    const h = makeSession({ tools: registry(), fetchContext: async () => context() });
    await h.session.start();

    h.llm.script.push(
      callsTool("set_preference", { setting: "name", value: "Amma" }),
      says("Abhi ke liye theek hai."),
    );

    h.asr().final("Mujhe Amma bulao");
    await waitFor(() => h.tts().spoken.includes("Abhi ke liye theek hai."), "the reply");

    assert.deepEqual(toolResult(h), {
      updated: false,
      setting: "name",
      reason: "not_configured",
    });
  });

  it("survives a backend that throws, because this result is spoken aloud", async () => {
    const h = makeSession({
      tools: registry(),
      fetchContext: async () => context(),
      savePreferences: async () => {
        throw new Error("connection refused");
      },
    });
    await h.session.start();

    h.llm.script.push(
      callsTool("set_preference", { setting: "name", value: "Amma" }),
      says("Abhi likh nahi paaya."),
    );

    h.asr().final("Mujhe Amma bulao");
    await waitFor(() => h.tts().spoken.includes("Abhi likh nahi paaya."), "the reply");

    assert.deepEqual(toolResult(h), {
      updated: false,
      setting: "name",
      reason: "unavailable",
    });
    assert.deepEqual(h.session.degraded, [], "a failed preference write is not a degradation");
  });
});

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

describe("set_preference", () => {
  it("stores what they want to be called", async () => {
    const saved: unknown[] = [];
    const result = await setPreference.handler(
      { setting: "name", value: "Amma" },
      invocation({
        host: fakeHost({
          savePreference: async (patch) => {
            saved.push(patch);
            return { saved: true, preferences: { preferred_name: "Amma" } };
          },
        }),
      }),
    );

    assert.deepEqual(saved, [{ preferred_name: "Amma" }]);
    assert.deepEqual(result, { updated: true, setting: "name", value: "Amma" });
  });

  it("clears the name with null, so the setting can actually be undone", async () => {
    // NOT `undefined`. JSON.stringify drops an undefined key, so a clear
    // expressed that way arrives at the backend as "leave it alone".
    const saved: Array<Record<string, unknown>> = [];
    await setPreference.handler(
      { setting: "name", value: "default" },
      invocation({
        host: fakeHost({
          savePreference: async (patch) => {
            saved.push(patch);
            return { saved: true, preferences: {} };
          },
        }),
      }),
    );

    assert.deepEqual(saved, [{ preferred_name: null }]);
    assert.ok("preferred_name" in saved[0]!, "the key must survive JSON.stringify");
    assert.equal(JSON.parse(JSON.stringify(saved[0])).preferred_name, null);
  });

  it("maps the words a model actually sends onto the two reply lengths", async () => {
    for (const [spoken, stored] of [
      ["brief", "brief"],
      ["short", "brief"],
      ["normal", "normal"],
      ["default", "normal"],
    ] as const) {
      const saved: unknown[] = [];
      await setPreference.handler(
        { setting: "reply_length", value: spoken },
        invocation({
          host: fakeHost({
            savePreference: async (patch) => {
              saved.push(patch);
              return { saved: true, preferences: {} };
            },
          }),
        }),
      );
      assert.deepEqual(saved, [{ response_length: stored }], `for ${spoken}`);
    }
  });

  it("turns memory off and on", async () => {
    for (const [spoken, stored] of [
      ["off", false],
      ["no", false],
      ["on", true],
      ["yes", true],
    ] as const) {
      const saved: unknown[] = [];
      await setPreference.handler(
        { setting: "memory", value: spoken },
        invocation({
          host: fakeHost({
            savePreference: async (patch) => {
              saved.push(patch);
              return { saved: true, preferences: {} };
            },
          }),
        }),
      );
      assert.deepEqual(saved, [{ memory_enabled: stored }], `for ${spoken}`);
    }
  });

  it("refuses an invented value as DATA, never as an error", async () => {
    // `ok: false` costs a spoken_fallback_key and every key costs eleven
    // translations, nine of them still placeholder. A model that guessed
    // "medium" gets told so in a shape it can narrate in the turn's own
    // language, for free.
    let called = false;
    const result = await setPreference.handler(
      { setting: "reply_length", value: "medium" },
      invocation({
        host: fakeHost({
          savePreference: async () => {
            called = true;
            return { saved: true, preferences: {} };
          },
        }),
      }),
    );

    assert.deepEqual(result, { updated: false, setting: "reply_length", reason: "invalid_value" });
    assert.equal(called, false, "an unparseable value must not reach the backend");
  });

  it("passes a failed write back as something the model can say", async () => {
    const result = await setPreference.handler(
      { setting: "name", value: "Amma" },
      invocation({
        host: fakeHost({
          savePreference: async () => ({ saved: false, reason: "not_configured" }),
        }),
      }),
    );

    assert.deepEqual(result, { updated: false, setting: "name", reason: "not_configured" });
  });
});

describe("set_speaking_pace and set_language, once they persist", () => {
  it("changes the voice even where there is nowhere to write it down", async () => {
    // A pace is a live TTS parameter and works with no backend at all, so the
    // tool stays registered — only the durability degrades, and it says so
    // rather than promising forever and delivering until the socket closes.
    let applied: number | null = null;
    const result = (await setSpeakingPace.handler(
      { change: "slower" },
      invocation({
        host: fakeHost({
          setPace: (p) => {
            applied = p;
            return p;
          },
          remembers: () => false,
        }),
      }),
    )) as { pace: number; remembered: boolean };

    assert.equal(applied, 0.85);
    assert.equal(result.pace, 0.85);
    assert.equal(result.remembered, false);
  });

  it("does not wait on the write, because the turn budget is 250ms", async () => {
    // Fire-and-forget on the same principle as #emitMemWrite: a failure here
    // degrades tomorrow's conversation, not today's turn.
    let resolveWrite: (() => void) | null = null;
    const blocked = new Promise<void>((r) => (resolveWrite = r));

    const result = await setSpeakingPace.handler(
      { change: "faster" },
      invocation({
        host: fakeHost({
          savePreference: async () => {
            await blocked;
            return { saved: true, preferences: {} };
          },
        }),
      }),
    );

    assert.equal((result as { pace: number }).pace, 1.15);
    resolveWrite!();
  });

  it("writes a language down only when the switch actually happened", async () => {
    const saved: unknown[] = [];
    const host = fakeHost({
      requestLanguage: () => ({
        switched: false,
        language: "hi-IN",
        reason: "not_speakable" as const,
      }),
      savePreference: async (patch) => {
        saved.push(patch);
        return { saved: true, preferences: {} };
      },
    });

    await setLanguage.handler({ language: "ta-IN" }, invocation({ host }));

    assert.deepEqual(saved, [], "a declined switch is not a preference");
  });

  it("writes a language down when it did", async () => {
    const saved: unknown[] = [];
    const host = fakeHost({
      requestLanguage: (code) => ({ switched: true, language: code }),
      savePreference: async (patch) => {
        saved.push(patch);
        return { saved: true, preferences: {} };
      },
    });

    await setLanguage.handler({ language: "ta-IN" }, invocation({ host }));
    await settle();

    assert.deepEqual(saved, [{ preferred_language: "ta-IN" }]);
  });
});

// ---------------------------------------------------------------------------
// Local fakes
// ---------------------------------------------------------------------------

function recordingStream(into: MemWriteEvent[]): MemWriteStream {
  return {
    append: async (event) => void into.push(event),
    read: async () => [],
    ack: async () => {},
    pendingCount: async () => 0,
    close: async () => {},
  };
}
