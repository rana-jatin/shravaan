/**
 * The recent-exchange bridge: the last hour of a person's other conversations,
 * and the voice session's two ends of it.
 *
 * What is being protected is one companion across two channels — a photo
 * described in the typed chat is known on the next voice turn — without the
 * bridge becoming a way round either memory switch. The store tests pin the
 * bounds (an hour, four lines, three hundred characters) because every line
 * here rides in the voice prompt on every turn.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AgentPreferences, JsonContext } from "@sp-i/shared/domain/types.ts";
import {
  InMemoryRecentExchanges,
  RECENT_RENDER_CAP,
  RECENT_TEXT_CAP,
  RECENT_WINDOW_MS,
  type Exchange,
} from "../src/store/recent-exchanges.ts";
import { makeSession, manualClock, says, settle, waitFor } from "./helpers.ts";

const t0 = new Date("2026-09-27T10:00:00.000Z");
const later = (ms: number) => new Date(t0.getTime() + ms);

function exchange(over: Partial<Exchange> = {}): Exchange {
  return {
    sid: "chat:a",
    channel: "chat",
    at: t0.toISOString(),
    user: "what is this tablet?",
    agent: "That looks like a strip of paracetamol.",
    ...over,
  };
}

/** The session's clock, stopped at `at` — what `now` means for the window. */
function stoppedAt(at: Date) {
  return { ...manualClock(), now: () => at.getTime() };
}

function context(preferences: AgentPreferences = {}): JsonContext {
  return {
    uid: "u1",
    fetched_at: t0.toISOString(),
    identity: { display_name: "A Person", timezone: "Asia/Kolkata" },
    entitlements: [],
    preferences,
  };
}

describe("InMemoryRecentExchanges", () => {
  it("returns another conversation's exchanges, oldest first", () => {
    const r = new InMemoryRecentExchanges();
    r.append("u1", exchange({ user: "first" }));
    r.append("u1", exchange({ user: "second" }));

    const got = r.list("u1", { excludeSids: ["voice-1"], now: t0 });
    assert.deepEqual(
      got.map((e) => e.user),
      ["first", "second"],
    );
  });

  it("leaves out the conversation asking, which already has its own turns", () => {
    const r = new InMemoryRecentExchanges();
    r.append("u1", exchange({ sid: "chat:a", user: "typed" }));
    r.append("u1", exchange({ sid: "voice-1", channel: "voice", user: "said" }));

    assert.deepEqual(
      r.list("u1", { excludeSids: ["voice-1"], now: t0 }).map((e) => e.user),
      ["typed"],
    );
    // Plural: a chat screen that outlived its idle close has two sids.
    assert.deepEqual(r.list("u1", { excludeSids: ["chat:a", "voice-1"], now: t0 }), []);
  });

  it("keeps one person's conversations from another's", () => {
    const r = new InMemoryRecentExchanges();
    r.append("u1", exchange());
    assert.deepEqual(r.list("u2", { excludeSids: [], now: t0 }), []);
  });

  it("forgets an exchange once it is older than the window", () => {
    const r = new InMemoryRecentExchanges();
    r.append("u1", exchange());

    assert.equal(r.list("u1", { excludeSids: [], now: later(RECENT_WINDOW_MS) }).length, 1);
    assert.equal(r.list("u1", { excludeSids: [], now: later(RECENT_WINDOW_MS + 1) }).length, 0);
  });

  it("renders at most the cap, and the newest ones", () => {
    const r = new InMemoryRecentExchanges();
    for (let i = 0; i < RECENT_RENDER_CAP + 3; i++) r.append("u1", exchange({ user: `m${i}` }));

    const got = r.list("u1", { excludeSids: [], now: t0 });
    assert.equal(got.length, RECENT_RENDER_CAP);
    assert.equal(got.at(-1)?.user, `m${RECENT_RENDER_CAP + 2}`);
  });

  it("clips a long description rather than carrying a paragraph into every voice turn", () => {
    const r = new InMemoryRecentExchanges();
    r.append("u1", exchange({ agent: "word ".repeat(200) }));

    const [got] = r.list("u1", { excludeSids: [], now: t0 });
    assert.ok(got!.agent.length <= RECENT_TEXT_CAP);
    assert.ok(got!.agent.endsWith("…"));
  });
});

describe("the voice session's end of the bridge", () => {
  it("tells the voice model what was just said in the typed chat", async () => {
    const recent = new InMemoryRecentExchanges();
    recent.append(
      "u1",
      exchange({
        user: "",
        image: true,
        agent: "A strip of Dolo 650 tablets.",
        at: t0.toISOString(),
      }),
    );
    const h = makeSession({
      recent,
      fetchContext: async () => context(),
      clock: stoppedAt(later(60_000)),
    });
    await h.session.start();

    h.llm.script.push(says("Woh Dolo 650 thi."));
    h.asr().utterance("Maine abhi kaunsi goli dikhayi?");
    await waitFor(() => h.llm.rounds === 1, "the turn");

    const system = String(h.llm.calls[0]!.messages[0]!.content);
    assert.match(system, /Earlier this hour, in their other conversations with you/);
    assert.match(system, /15:30, typed chat: they sent a photo; you replied "A strip of Dolo 650/);
  });

  it("hands its own exchanges to the chat, and never reads them back to itself", async () => {
    const recent = new InMemoryRecentExchanges();
    const h = makeSession({ recent, fetchContext: async () => context(), clock: stoppedAt(t0) });
    await h.session.start();

    h.llm.script.push(says("Achha, Chennai."), says("Haan."));
    h.asr().utterance("Main Friday ko Chennai ja rahi hoon");
    await waitFor(() => recent.list("u1", { excludeSids: [], now: t0 }).length === 1, "the append");

    const [mine] = recent.list("u1", { excludeSids: [], now: t0 });
    assert.equal(mine!.channel, "voice");
    assert.equal(mine!.sid, h.session.sid);
    assert.equal(mine!.user, "Main Friday ko Chennai ja rahi hoon");
    assert.equal(mine!.agent, "Achha, Chennai.");

    h.asr().utterance("Aur kuch nahi");
    await waitFor(() => h.llm.rounds === 2, "the next turn");
    const system = String(h.llm.calls[1]!.messages[0]!.content);
    assert.ok(!system.includes("Earlier this hour"), "its own turn came back as another's");
  });

  it("neither reads nor writes the bridge when memory is switched off", async () => {
    const recent = new InMemoryRecentExchanges();
    recent.append("u1", exchange({ user: "typed earlier" }));
    const h = makeSession({
      recent,
      fetchContext: async () => context({ memory_enabled: false }),
      clock: stoppedAt(t0),
    });
    await h.session.start();

    h.llm.script.push(says("Achha."));
    h.asr().utterance("Kuch bhi");
    await waitFor(() => h.llm.rounds === 1, "the turn");
    await settle();

    assert.ok(!String(h.llm.calls[0]!.messages[0]!.content).includes("typed earlier"));
    assert.deepEqual(
      recent.list("u1", { excludeSids: [], now: t0 }).map((e) => e.channel),
      ["chat"],
      "a voice turn was kept for somebody who switched memory off",
    );
  });
});
