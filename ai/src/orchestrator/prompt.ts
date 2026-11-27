/**
 * The messages handed to the model.
 *
 * PURE, AND THAT IS THE POINT. These were two private methods on Session which
 * between them touched nothing but `#turns`, `#profile` and SYSTEM_PROMPT — so
 * they were already functions, just spelled as methods on an 1800-line class.
 * As functions they can be asserted on directly, and what the model is actually
 * told is the highest-leverage thing in this system and the hardest to see.
 *
 * SYSTEM_PROMPT itself stays in session-deps.ts with the other declarations,
 * because the measurement note attached to it is about the turn loop's
 * behaviour rather than about rendering a message.
 */

import type { ChatMessage } from "../providers/llm-client.ts";
import type { AgentPreferences, Profile, Turn } from "@sp-i/shared/domain/types.ts";
import type { HealthSnapshot } from "../domain/vitals.ts";
import type { Exchange } from "../store/recent-exchanges.ts";
import { wallClockIn } from "../scheduler/timezone.ts";
import { SYSTEM_PROMPT } from "./session-deps.ts";

/** A snapshot plus what it takes to say how old each reading is. */
export type RenderableSnapshot = {
  snapshot: HealthSnapshot;
  now: Date;
  /** The person's zone, so `at` is the time on their clock. */
  timezone: string;
};

/** The person's other conversations, plus the clock to stamp them with. */
export type RenderableExchanges = {
  exchanges: readonly Exchange[];
  /** The person's zone, so `at` is the time on their clock. */
  timezone: string;
};

/**
 * Build the LLM window: oldest first, capped, with each turn's own language.
 *
 * `language` is per turn rather than per session on purpose — a code-mixing
 * user produces a mixed window, and the model should see that rather than a
 * flattened single value (docs/02-data-contracts.md section 2.4).
 *
 * The system message is assembled in DURABILITY ORDER — the stable prompt, then
 * what the person chose, then what we inferred about them, then what they said
 * in their other conversations this last hour, then (where a deployment opted
 * in) the health snapshot — because that is also cache order. Preferences
 * change a few times in a lifetime, the profile every session, the other
 * conversations whenever the person uses another channel, and the snapshot
 * every turn, so this order extends the byte-identical prefix Sarvam prices at
 * roughly a third instead of stranding it behind something that moves.
 *
 * That prefix still ends at the first byte of the system message that moved,
 * and the history comes AFTER the system message. So a block that changes
 * every turn costs the cache the whole history behind it, not just itself.
 * That is part of why the device's own sensor readings are a tool
 * (tools/device-sensors.ts) and were taken out of here.
 */
export function buildMessages(
  turns: readonly Turn[],
  profile: Profile | null,
  userText: string,
  preferences?: AgentPreferences | null,
  health?: RenderableSnapshot | null,
  recent?: RenderableExchanges | null,
): ChatMessage[] {
  const history = [...turns]
    .reverse()
    .filter((t) => t.text.trim() !== "")
    .map((t) => ({
      role: t.role === "user" ? ("user" as const) : ("assistant" as const),
      content: t.text,
    }));

  // The current turn was just recorded, so it is already the last entry.
  const alreadyIncluded =
    history.length > 0 &&
    history[history.length - 1]!.role === "user" &&
    history[history.length - 1]!.content === userText;

  // Memory off means the profile is not rendered AT ALL — not trimmed, not
  // summarised. The other half of that switch is in the session, which stops
  // emitting mem:writes; one without the other would still be leaking
  // yesterday, or still be collecting.
  const remembering = preferences?.memory_enabled !== false;

  return [
    {
      role: "system" as const,
      content:
        SYSTEM_PROMPT +
        preferencesBlock(preferences) +
        (remembering ? profileBlock(profile) : "") +
        // Under the same switch as the profile: yesterday and the last hour
        // are both memory, and "memory off" that still carried what was typed
        // ten minutes ago into this conversation would not be off.
        (remembering && recent ? recentExchangesBlock(recent.exchanges, recent.timezone) : "") +
        // LAST, because it is the least durable thing here: the readings move
        // between turns and `minutes_ago` moves every turn, so anything after
        // it would fall out of the cached prefix with it.
        (health ? healthSnapshotBlock(health.snapshot, health.now, health.timezone) : ""),
    },
    ...history,
    ...(alreadyIncluded ? [] : [{ role: "user" as const, content: userText }]),
  ];
}

/**
 * What they asked for, as standing instructions.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT IS DELIBERATELY NOT IN HERE, because both omissions look like bugs.
 *
 * NOTHING ABOUT LANGUAGE. SYSTEM_PROMPT already says to reply in the language
 * the user is speaking, and gates 2 and 3 own switching. A stored language is a
 * SEED and a TTS voice — it opens the session and picks the voice — and as a
 * standing instruction it would fight the gate on every code-mixed turn, which
 * is most turns for most of these users.
 *
 * NOTHING ABOUT PACE. That is a parameter on the TTS socket. A model told to
 * "speak slowly" writes shorter sentences with more full stops, which is a
 * different thing than a slower voice and not the thing anybody asked for.
 *
 * The name instruction carries its own hedge for the same reason profileBlock
 * does: a companion that opens every sentence with your name is not warm, it is
 * a call centre.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export function preferencesBlock(preferences: AgentPreferences | null | undefined): string {
  const p = preferences;
  if (!p) return "";

  const lines: string[] = [];
  if (p.preferred_name) {
    lines.push(
      `They ask to be called ${p.preferred_name}. Use it when it is natural, ` +
        `not in every sentence.`,
    );
  }
  if (p.pronouns) lines.push(`Refer to them as ${p.pronouns}.`);
  if (p.response_length === "brief") {
    lines.push(`They have asked you to keep it short: one sentence unless they ask for more.`);
  }
  if (lines.length === 0) return "";

  return `\n\n${lines.join("\n")}`;
}

/**
 * The only long-term memory on the turn path. Capped upstream in
 * buildProfile(); this just renders it.
 *
 * Kept as a stable suffix on the system message so the prefix stays
 * byte-identical across turns — Sarvam prices cached input at roughly a third
 * of fresh input, which is only reachable if we do not churn the prefix.
 */
export function profileBlock(profile: Profile | null): string {
  const p = profile;
  if (!p) return "";

  const parts: string[] = [];
  if (p.facts.length > 0) {
    parts.push(`What you know about them:\n${p.facts.map((f) => `- ${f.text}`).join("\n")}`);
  }
  if (p.open_threads.length > 0) {
    parts.push(
      `Left unfinished last time:\n${p.open_threads.map((t) => `- ${t.text}`).join("\n")}`,
    );
  }
  // An episode whose distillation came back empty has nothing to say, and a
  // bare "- " line reads to the model as something it forgot.
  const episodes = p.recent_episodes.filter((e) => e.summary.trim() !== "");
  if (episodes.length > 0) {
    parts.push(
      `Recently:\n${episodes
        .slice(0, 3)
        .map((e) => `- ${e.summary}`)
        .join("\n")}`,
    );
  }
  if (parts.length === 0) return "";

  return (
    `\n\n${parts.join("\n\n")}\n\n` +
    `Draw on this only when it is genuinely relevant. Do not recite it, and do not ` +
    `open by listing what you remember — that is unsettling rather than warm.`
  );
}

/**
 * What the person said to us elsewhere in the last hour, verbatim — the typed
 * chat, as seen from a voice call, and the other way round.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * The gap between said and remembered: see the header of
 * store/recent-exchanges.ts for why the profile cannot carry this.
 *
 * "you said" RATHER THAN "the chat said". It is one companion on two channels,
 * and the person experiences it that way. A model told that a different
 * assistant described the photo would hedge about it ("the other assistant
 * thought…") where the person expects it simply to know.
 *
 * A PHOTO IS A MARKER AND A DESCRIPTION, never the picture. The model reading
 * this may not be able to see, and the description is what it can use.
 *
 * The standing instruction is profileBlock's, for profileBlock's reason: a
 * companion that opens a call with "I see you were just asking about your
 * tablets" has been reading over someone's shoulder.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export function recentExchangesBlock(exchanges: readonly Exchange[], timezone: string): string {
  if (exchanges.length === 0) return "";

  const lines = exchanges.map((e) => {
    const where = e.channel === "chat" ? "typed chat" : "voice call";
    const said = [e.user !== "" ? `they said "${e.user}"` : "", e.image ? "they sent a photo" : ""]
      .filter(Boolean)
      .join(" and ");
    return `- ${clockTime(e.at, timezone)}, ${where}: ${said}; you replied "${e.agent}"`;
  });

  return (
    `\n\nEarlier this hour, in their other conversations with you:\n${lines.join("\n")}\n\n` +
    `This is the same person. If they refer to any of it, pick it up naturally as ` +
    `something you already know. Do not recite it or bring it up yourself.`
  );
}

/**
 * The standing instructions that travel with the readings.
 *
 * Each clause is a failure somebody would otherwise meet:
 *
 * - "Do not bring these up yourself." A companion that opens with this
 *   morning's oxygen level is the product the context payload was kept clean
 *   to avoid. The model knowing is the decision (ADR 0014); the model raising
 *   it is not.
 * - "whether their device measured it or they told you". "You told me" and
 *   "your band measured" are not interchangeable sentences, for the same reason
 *   `source` travels on `recent_vitals`.
 * - "Never say whether a reading is high, low, normal…" The rule the whole
 *   vitals capability exists under. The JSON below carries nothing that judges
 *   a reading, so the only way one gets judged is the model improvising —
 *   which is what this sentence is for.
 * - "do not mention it unless they do". The escalation ladder asks about a
 *   fall in reviewed copy and decides whether it was answered. A model that
 *   also asked would be a second, unreviewed voice on the same question, and a
 *   false alarm (the detector's rate is about one an hour of activity on its
 *   own test set) would be raised twice.
 */
const HEALTH_SNAPSHOT_RULES =
  "Health readings on record, for reference only. Do not bring these up yourself. " +
  "If they ask about their health or a reading, you may tell them the number, the unit, " +
  "when it was taken, and whether their device measured it or they told you. Never say " +
  "whether a reading is high, low, normal, better or worse, or what it might mean. If a " +
  "fall is listed, do not mention it unless they do — the device asks about falls separately.";

/**
 * The newest reading of each kind, and the newest fall, as reference.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ONLY IN A DEPLOYMENT THAT SWITCHED IT ON (`VITALS_SNAPSHOT_IN_PROMPT`), and it
 * reverses the rule that vitals reach the model only when asked for. See
 * docs/adr/0014-health-snapshot-in-prompt.md for why, and for what it still
 * forbids.
 *
 * WHAT IS DELIBERATELY NOT IN HERE: a band, a direction, an alert, a trend, a
 * detector's probability. The snapshot type cannot hold them — `parseSnapshot`
 * builds it field by field — and this function names every key it writes, so
 * neither half can pass one through by accident.
 *
 * `minutes_ago` IS COMPUTED HERE rather than left to the model, which has no
 * clock and does date arithmetic badly. `at` is the person's own wall clock,
 * written with the date because the window reaches back three days and "10:30"
 * alone would be yesterday's as easily as today's.
 *
 * EMPTY RENDERS NOTHING. No readings and no fall is the same to the model as no
 * snapshot at all, and `recent_vitals` still answers a question about an older
 * reading.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export function healthSnapshotBlock(snapshot: HealthSnapshot, now: Date, timezone: string): string {
  const readings = snapshot.readings.map((r) => ({
    kind: r.kind,
    value: r.value,
    ...(r.second === undefined ? {} : { second: r.second }),
    unit: r.unit,
    at: localStamp(r.at, timezone),
    minutes_ago: minutesAgo(r.at, now),
    source: r.source,
  }));
  const fall = snapshot.lastFall;
  if (readings.length === 0 && !fall) return "";

  const body = {
    readings,
    ...(fall
      ? {
          last_fall: {
            at: localStamp(fall.at, timezone),
            minutes_ago: minutesAgo(fall.at, now),
            source: fall.source,
          },
        }
      : {}),
  };
  return `\n\n${HEALTH_SNAPSHOT_RULES}\n${JSON.stringify(body)}`;
}

/** Whole minutes, never negative: a device clock running ahead is "just now". */
function minutesAgo(at: string, now: Date): number {
  return Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 60_000));
}

/**
 * `2026-09-18 10:30` on the person's clock.
 *
 * An unusable zone falls back to UTC, marked as such, rather than throwing out
 * of prompt assembly — a wrong clock face is a worse answer than a labelled
 * one, and a turn that fails to build is worse than both.
 */
function localStamp(at: string, timezone: string): string {
  const instant = new Date(at);
  try {
    const w = wallClockIn(instant, timezone);
    return `${w.year}-${pad(w.month)}-${pad(w.day)} ${pad(w.hour)}:${pad(w.minute)}`;
  } catch {
    return `${instant.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  }
}

/**
 * `10:42` on the person's clock. No date: everything this stamps is from the
 * last hour. Same UTC fallback as `localStamp`, for the same reason.
 */
function clockTime(at: string, timezone: string): string {
  const instant = new Date(at);
  try {
    const w = wallClockIn(instant, timezone);
    return `${pad(w.hour)}:${pad(w.minute)}`;
  } catch {
    return `${instant.toISOString().slice(11, 16)} UTC`;
  }
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
