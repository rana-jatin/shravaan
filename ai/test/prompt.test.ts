/**
 * What the model is actually told.
 *
 * These assertions were impossible to write until buildMessages and
 * profileBlock came out of Session as free functions: reaching them meant
 * constructing a whole session, which meant opening sockets. They are the
 * highest-leverage strings in the product and they now have a test.
 *
 * The cache-prefix property below is the one most likely to be broken by an
 * innocent-looking edit, and the one with a bill attached.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildMessages,
  healthSnapshotBlock,
  preferencesBlock,
  profileBlock,
  recentExchangesBlock,
} from "../src/orchestrator/prompt.ts";
import type { Exchange } from "../src/store/recent-exchanges.ts";
import { SYSTEM_PROMPT } from "../src/orchestrator/session-deps.ts";
import type { HealthSnapshot } from "../src/domain/vitals.ts";
import type { Profile, Turn } from "@sp-i/shared/domain/types.ts";

const at = "2026-09-01T10:00:00.000Z";

function turn(tid: number, role: "user" | "agent", text: string): Turn {
  return { tid, role, text, language: "hi-IN", at };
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

describe("buildMessages", () => {
  it("puts the system prompt first and the history oldest-first", () => {
    // #turns is newest-first, mirroring the Redis list.
    const turns = [turn(3, "user", "and now?"), turn(2, "agent", "hello"), turn(1, "user", "hi")];

    const msgs = buildMessages(turns, null, "and now?");

    assert.equal(msgs[0]!.role, "system");
    assert.deepEqual(
      msgs.slice(1).map((m) => m.content),
      ["hi", "hello", "and now?"],
    );
  });

  it("does not repeat the current turn, which is already the last entry", () => {
    const turns = [turn(1, "user", "what time is it")];

    const msgs = buildMessages(turns, null, "what time is it");

    assert.equal(msgs.filter((m) => m.content === "what time is it").length, 1);
  });

  it("appends the current turn when the window does not already hold it", () => {
    const turns = [turn(1, "agent", "hello there")];

    const msgs = buildMessages(turns, null, "what time is it");

    assert.equal(msgs.at(-1)!.role, "user");
    assert.equal(msgs.at(-1)!.content, "what time is it");
  });

  it("drops empty turns — an interrupted reply must not become a blank message", () => {
    const turns = [turn(2, "agent", "   "), turn(1, "user", "hi")];

    const msgs = buildMessages(turns, null, "next");

    assert.ok(msgs.every((m) => m.content.trim() !== ""));
  });

  it("maps agent turns to the assistant role", () => {
    const msgs = buildMessages([turn(1, "agent", "hello")], null, "hi");

    assert.equal(msgs[1]!.role, "assistant");
  });

  it("keeps the cached prefix byte-identical when there is no profile", () => {
    // Sarvam prices cached input at roughly a third of fresh input, and that is
    // only reachable while the prefix does not churn between turns.
    const a = buildMessages([turn(1, "user", "hi")], null, "hi");
    const b = buildMessages([turn(9, "user", "much later")], null, "much later");

    assert.equal(a[0]!.content, b[0]!.content);
    assert.equal(a[0]!.content, SYSTEM_PROMPT);
  });

  it("appends the profile as a SUFFIX, leaving the prefix untouched", () => {
    const msgs = buildMessages(
      [turn(1, "user", "hi")],
      profile({ facts: [{ id: "f1", text: "They live in Pune", salience: 1 }] }),
      "hi",
    );

    assert.ok(
      msgs[0]!.content.startsWith(SYSTEM_PROMPT),
      "the profile must never be spliced into the middle of the cached prefix",
    );
  });

  it("orders the suffix by durability, so the cached prefix is as long as possible", () => {
    // Preferences change a few times in a lifetime; the profile changes every
    // session. Preferences first means the byte-identical prefix covers both
    // the system prompt AND the settings, instead of stopping at the system
    // prompt because something that moves sits in front of them.
    const msgs = buildMessages(
      [turn(1, "user", "hi")],
      profile({ facts: [{ id: "f1", text: "They live in Pune", salience: 1 }] }),
      "hi",
      { preferred_name: "Amma" },
    );
    const content = msgs[0]!.content;

    assert.ok(content.startsWith(SYSTEM_PROMPT));
    assert.ok(
      content.indexOf("Amma") < content.indexOf("They live in Pune"),
      "preferences belong in front of the profile",
    );
  });

  it("renders no profile at all when memory is switched off", () => {
    // Not trimmed, not summarised — absent. The other half of this switch is
    // in the session, which stops emitting mem:writes; see preferences.test.ts.
    const msgs = buildMessages(
      [turn(1, "user", "hi")],
      profile({ facts: [{ id: "f1", text: "They live in Pune", salience: 1 }] }),
      "hi",
      { memory_enabled: false },
    );

    assert.ok(!msgs[0]!.content.includes("They live in Pune"));
    assert.ok(!msgs[0]!.content.includes("What you know about them"));
  });

  it("still honours the settings of somebody who turned memory off", () => {
    // Switching memory off is not switching the person off. A name they asked
    // for is something they said, not something we worked out about them.
    const msgs = buildMessages([turn(1, "user", "hi")], profile(), "hi", {
      memory_enabled: false,
      preferred_name: "Amma",
    });

    assert.match(msgs[0]!.content, /called Amma/);
  });
});

describe("preferencesBlock", () => {
  it("renders nothing when nobody has chosen anything", () => {
    assert.equal(preferencesBlock(null), "");
    assert.equal(preferencesBlock(undefined), "");
    assert.equal(preferencesBlock({}), "");
    assert.equal(preferencesBlock({ memory_enabled: true }), "");
  });

  it("hedges the name, because a companion is not a call centre", () => {
    const out = preferencesBlock({ preferred_name: "Amma" });

    assert.match(out, /called Amma/);
    assert.match(out, /not in every sentence/);
  });

  it("carries pronouns as stated", () => {
    assert.match(preferencesBlock({ pronouns: "she/her" }), /Refer to them as she\/her\./);
  });

  it("says nothing about pronouns when they were never stated", () => {
    // Absent means they/them, which the model does by default. An instruction
    // asserting it would be this system inventing a fact about a person.
    assert.equal(preferencesBlock({ preferred_name: "Amma" }).includes("Refer to them"), false);
  });

  it("instructs brevity only when brevity was asked for", () => {
    assert.match(preferencesBlock({ response_length: "brief" }), /keep it short/);
    assert.equal(preferencesBlock({ response_length: "normal" }), "");
  });

  it("NEVER mentions the language, whatever was stored", () => {
    // A stored language is a seed and a TTS voice. As a standing instruction it
    // would fight gates 2 and 3 on every code-mixed turn, which is most turns
    // for most of these users.
    const out = preferencesBlock({ preferred_language: "ta-IN", preferred_name: "Amma" });

    assert.equal(out.includes("ta-IN"), false);
    assert.equal(/tamil|language/i.test(out), false);
  });

  it("NEVER mentions the pace, which is a TTS parameter and not a writing style", () => {
    // A model told to "speak slowly" writes shorter sentences with more full
    // stops. That is a different thing from a slower voice, and not the thing
    // anybody asked for.
    const out = preferencesBlock({ speech_pace: 0.7, preferred_name: "Amma" });

    assert.equal(out.includes("0.7"), false);
    assert.equal(/slow|pace|speed/i.test(out), false);
  });

  it("does not leak bookkeeping into the prompt", () => {
    const out = preferencesBlock({
      preferred_name: "Amma",
      timezone: "Asia/Kolkata",
      updated_at: at,
    });

    assert.equal(out.includes("Asia/Kolkata"), false);
    assert.equal(out.includes(at), false);
  });
});

describe("profileBlock", () => {
  it("renders nothing without a profile", () => {
    assert.equal(profileBlock(null), "");
  });

  it("renders nothing for a profile that knows nothing", () => {
    assert.equal(profileBlock(profile()), "");
  });

  it("renders facts, open threads and episodes under their own headings", () => {
    const out = profileBlock(
      profile({
        facts: [{ id: "f1", text: "Their sister is Meera", salience: 1 }],
        open_threads: [{ id: "t1", text: "the hospital appointment", last_touched: at }],
        recent_episodes: [{ id: "e1", summary: "talked about the garden", at }],
      }),
    );

    assert.match(out, /What you know about them:\n- Their sister is Meera/);
    assert.match(out, /Left unfinished last time:\n- the hospital appointment/);
    assert.match(out, /Recently:\n- talked about the garden/);
  });

  it("caps episodes at three so an old fortnight cannot crowd out the prompt", () => {
    const out = profileBlock(
      profile({
        recent_episodes: [1, 2, 3, 4, 5].map((n) => ({ id: `e${n}`, summary: `ep${n}`, at })),
      }),
    );

    assert.ok(out.includes("ep3"));
    assert.ok(!out.includes("ep4"), "only the three most recent episodes belong on the turn path");
  });

  it("tells the model not to recite what it remembers", () => {
    // Opening with a list of remembered facts reads as unsettling rather than
    // warm — the instruction is the guard against it.
    const out = profileBlock(profile({ facts: [{ id: "f1", text: "x", salience: 1 }] }));

    assert.match(out, /do not recite it/i);
    assert.match(out, /do not open by listing what you remember/i);
  });
});

describe("healthSnapshotBlock (ADR 0014)", () => {
  const now = new Date("2026-09-18T05:00:00Z"); // 10:30 in Kolkata
  const snapshot = (over: Partial<HealthSnapshot> = {}): HealthSnapshot => ({
    readings: [
      { kind: "spo2", value: 96, unit: "%", at: "2026-09-18T04:48:00Z", source: "device" },
      {
        kind: "blood_pressure",
        value: 138,
        second: 84,
        unit: "mmHg",
        at: "2026-09-18T02:10:00Z",
        source: "self_reported",
      },
    ],
    lastFall: { at: "2026-09-18T04:15:00Z", source: "device" },
    ...over,
  });

  /** The JSON line, parsed — the part a model reads as data. */
  function json(block: string): {
    readings: Array<Record<string, unknown>>;
    last_fall?: Record<string, unknown>;
  } {
    return JSON.parse(block.trim().split("\n").at(-1)!);
  }

  it("renders nothing when there is nothing recent", () => {
    // The same to the model as no snapshot at all; recent_vitals still
    // answers a question about something older.
    assert.equal(healthSnapshotBlock({ readings: [], lastFall: null }, now, "Asia/Kolkata"), "");
  });

  it("writes each reading's time on the person's clock and its age in minutes", () => {
    const [spo2, bp] = json(healthSnapshotBlock(snapshot(), now, "Asia/Kolkata")).readings;

    assert.deepEqual(spo2, {
      kind: "spo2",
      value: 96,
      unit: "%",
      at: "2026-09-18 10:18",
      minutes_ago: 12,
      source: "device",
    });
    assert.deepEqual(bp, {
      kind: "blood_pressure",
      value: 138,
      second: 84,
      unit: "mmHg",
      at: "2026-09-18 07:40",
      minutes_ago: 170,
      source: "self_reported",
    });
  });

  it("carries a fall as a time and a source, and nothing about confidence", () => {
    const body = json(healthSnapshotBlock(snapshot(), now, "Asia/Kolkata"));
    assert.deepEqual(body.last_fall, { at: "2026-09-18 09:45", minutes_ago: 45, source: "device" });
  });

  it("leaves the fall out entirely when none was detected", () => {
    const body = json(healthSnapshotBlock(snapshot({ lastFall: null }), now, "Asia/Kolkata"));
    assert.equal("last_fall" in body, false);
  });

  it("carries no key that judges a reading", () => {
    // THE ASSERTION THIS BLOCK EXISTS UNDER. Every key the model receives is
    // named here, so a `direction`, a band or a probability cannot arrive by
    // being added somewhere upstream.
    const body = json(healthSnapshotBlock(snapshot(), now, "Asia/Kolkata"));
    const allowed = new Set(["kind", "value", "second", "unit", "at", "minutes_ago", "source"]);
    for (const reading of body.readings) {
      for (const key of Object.keys(reading)) {
        assert.ok(allowed.has(key), `${key} reached the prompt`);
      }
    }
    assert.deepEqual(Object.keys(body).sort(), ["last_fall", "readings"]);
  });

  it("tells the model the readings are reference, not a topic", () => {
    const block = healthSnapshotBlock(snapshot(), now, "Asia/Kolkata");
    assert.match(block, /do not bring these up yourself/i);
    assert.match(block, /never say whether a reading is high, low, normal/i);
    assert.match(block, /do not mention it unless they do/i);
  });

  it("never reports a negative age for a device clock running ahead", () => {
    const ahead = snapshot({
      readings: [
        {
          kind: "heart_rate",
          value: 72,
          unit: "bpm",
          at: "2026-09-18T05:03:00Z",
          source: "device",
        },
      ],
    });
    assert.equal(
      json(healthSnapshotBlock(ahead, now, "Asia/Kolkata")).readings[0]!["minutes_ago"],
      0,
    );
  });

  it("falls back to a labelled UTC time rather than failing to build a turn", () => {
    const [spo2] = json(healthSnapshotBlock(snapshot(), now, "Not/AZone")).readings;
    assert.equal(spo2!["at"], "2026-09-18 04:48 UTC");
  });

  it("goes after the profile, so the cached prefix does not move with it", () => {
    const withMemory = profile({ facts: [{ id: "f1", text: "has a sister", salience: 1 }] });
    const plain = buildMessages([turn(1, "user", "hi")], withMemory, "hi", { pronouns: "she/her" });
    const withHealth = buildMessages(
      [turn(1, "user", "hi")],
      withMemory,
      "hi",
      { pronouns: "she/her" },
      {
        snapshot: snapshot(),
        now,
        timezone: "Asia/Kolkata",
      },
    );

    const before = plain[0]!.content;
    const after = withHealth[0]!.content;
    assert.ok(after.startsWith(before), "everything before the snapshot is byte-identical");
    assert.ok(after.length > before.length);
    assert.match(after.slice(before.length), /^\n\nHealth readings on record/);
  });

  it("is absent from the prompt when no snapshot is passed", () => {
    const msgs = buildMessages([turn(1, "user", "hi")], null, "hi", null, null);
    assert.ok(!msgs[0]!.content.includes("Health readings"));
  });
});

describe("recentExchangesBlock — the other channel, this last hour", () => {
  const photo: Exchange = {
    sid: "chat:a",
    channel: "chat",
    at: "2026-09-18T04:48:00.000Z",
    user: "",
    agent: "A strip of Dolo 650 tablets.",
    image: true,
  };
  const spoken: Exchange = {
    sid: "voice-1",
    channel: "voice",
    at: "2026-09-18T05:02:00.000Z",
    user: "Main Friday ko Chennai ja rahi hoon",
    agent: "Achha, Chennai.",
  };

  it("says which channel, when on their clock, and what each side said", () => {
    const block = recentExchangesBlock([photo, spoken], "Asia/Kolkata");
    assert.match(block, /^\n\nEarlier this hour, in their other conversations with you:/);
    assert.match(
      block,
      /- 10:18, typed chat: they sent a photo; you replied "A strip of Dolo 650 tablets\."/,
    );
    assert.match(
      block,
      /- 10:32, voice call: they said "Main Friday ko Chennai ja rahi hoon"; you replied "Achha, Chennai\."/,
    );
    assert.match(block, /Do not recite it or bring it up yourself\./);
  });

  it("keeps a caption alongside the photo", () => {
    const block = recentExchangesBlock([{ ...photo, user: "what is this?" }], "Asia/Kolkata");
    assert.match(block, /they said "what is this\?" and they sent a photo;/);
  });

  it("renders nothing for nothing", () => {
    assert.equal(recentExchangesBlock([], "Asia/Kolkata"), "");
  });

  it("goes after the profile and before the health snapshot, keeping cache order", () => {
    const withMemory = profile({ facts: [{ id: "f1", text: "has a sister", salience: 1 }] });
    const turns = [turn(1, "user", "hi")];
    const recent = { exchanges: [photo], timezone: "Asia/Kolkata" };
    const health = {
      snapshot: {
        readings: [
          {
            kind: "spo2" as const,
            value: 97,
            unit: "%",
            at: "2026-09-18T04:48:00.000Z",
            source: "device" as const,
          },
        ],
        lastFall: null,
      },
      now: new Date("2026-09-18T05:00:00.000Z"),
      timezone: "Asia/Kolkata",
    };

    const plain = buildMessages(turns, withMemory, "hi")[0]!.content;
    const bridged = buildMessages(turns, withMemory, "hi", null, null, recent)[0]!.content;
    const both = buildMessages(turns, withMemory, "hi", null, health, recent)[0]!.content;

    assert.ok(bridged.startsWith(plain), "the profile prefix moved");
    assert.match(bridged.slice(plain.length), /^\n\nEarlier this hour/);
    assert.ok(both.startsWith(bridged), "the bridge must sit before the snapshot");
    assert.match(both.slice(bridged.length), /^\n\nHealth readings on record/);
  });

  it("is withheld with the profile when memory is switched off", () => {
    const recent = { exchanges: [photo], timezone: "Asia/Kolkata" };
    const off = buildMessages(
      [turn(1, "user", "hi")],
      null,
      "hi",
      { memory_enabled: false },
      null,
      recent,
    );
    assert.ok(!off[0]!.content.includes("Earlier this hour"));
  });
});

describe("profileBlock — an episode with nothing to say", () => {
  it("skips a blank summary rather than rendering a bare dash", () => {
    const block = profileBlock(
      profile({
        recent_episodes: [
          { id: "e1", summary: "", at },
          { id: "e2", summary: "Talked about the trip.", at },
        ],
      }),
    );
    assert.match(block, /Recently:\n- Talked about the trip\./);
    assert.ok(!/^- $/m.test(block));
  });

  it("drops the heading when every summary is blank", () => {
    const block = profileBlock(profile({ recent_episodes: [{ id: "e1", summary: " ", at }] }));
    assert.equal(block, "");
  });
});
