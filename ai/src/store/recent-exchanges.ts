/**
 * The last hour of a person's conversations, across every channel they use.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS WHEN LONG-TERM MEMORY ALREADY DOES. The distiller is the
 * judgement layer, and its judgement is deliberately narrow: durable facts, no
 * transient state, a summary only once a conversation has CLOSED. So somebody
 * who photographs their tablets in the typed chat and then taps Voice to ask
 * "what was that one I just showed you?" meets a voice model that knows
 * nothing — the chat thread is still open, so there is no episode, and "they
 * sent a picture of a blister strip" is exactly the passing remark the
 * distiller is told not to keep. This is the gap between "said a minute ago
 * somewhere else" and "remembered", and it is only ever that gap: the window
 * below outlives the chat's idle close, so by the time an exchange falls out
 * of here its conversation has become an episode.
 *
 * A picture never lives here — only what the vision model SAID about it. That
 * is the only form of an image the voice model (which cannot see) can use, and
 * it keeps a photo from inside somebody's home out of process memory.
 *
 * SYNCHRONOUS, BECAUSE THE VOICE TURN READS IT. `Session.#respond` builds the
 * prompt on every turn, and an await there would be a hop on the latency
 * budget for a feature most turns do not need.
 *
 * IN-PROCESS ONLY, EVEN WITH `REDIS_URL` SET, the same as `mem:writes` and
 * `InMemoryLongTermStore`: a restart forgets the last hour, and two replicas do
 * not see each other's. A Redis implementation would need this interface to
 * become async; that is the reason it is not one yet, not an oversight.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Iso8601 } from "@sp-i/shared/domain/types.ts";

export type Channel = "voice" | "chat";

export type Exchange = {
  /** Which conversation it came from — a voice sid, or `chat:<thread>`. */
  sid: string;
  channel: Channel;
  at: Iso8601;
  /** What the person said or typed. Empty for a photo sent without a caption. */
  user: string;
  /** What the companion answered. For a photo, its description of it. */
  agent: string;
  /** The person attached a picture to this one. */
  image?: true;
};

export interface RecentExchanges {
  /** Fire and forget. Never throws: this is an extra, not a record. */
  append(uid: string, exchange: Exchange): void;
  /**
   * Oldest first, newest last, capped. `excludeSids` is the conversation
   * asking — it already has its own turns, and seeing them twice would read
   * to the model as the person repeating themselves. Plural because a chat
   * screen left open past the idle close carries on under a new sid while its
   * history still holds the old one's turns.
   */
  list(uid: string, opts: { excludeSids: readonly string[]; now: Date }): Exchange[];
}

/**
 * An hour, where the chat closes a thread after thirty idle minutes
 * (`TTL.SESSION_SECONDS`) and the memory worker then needs a few seconds to
 * distil it. The margin is what stops an exchange from disappearing here
 * before its episode exists there; the overlap costs a line of prompt that the
 * summary repeats, which is the cheaper failure.
 */
export const RECENT_WINDOW_MS = 60 * 60 * 1000;

/**
 * What one prompt carries. Every line of this rides in the voice system
 * message on every turn, and docs/03 charges prompt size against first-audio
 * latency. Four is enough for "what did I just show you" and "as I was typing
 * earlier"; a model that needs more of the other conversation than that needs
 * the summary, not the transcript.
 */
export const RECENT_RENDER_CAP = 4;

/** Held per person, so a chatty hour cannot grow this without bound. */
const RECENT_HELD_CAP = 16;

/**
 * Per side, per exchange. A vision reply describing a whole photo can run to
 * several hundred words, and the voice model needs the gist rather than the
 * paragraph.
 */
export const RECENT_TEXT_CAP = 300;

export class InMemoryRecentExchanges implements RecentExchanges {
  readonly #byUid = new Map<string, Exchange[]>();

  append(uid: string, exchange: Exchange): void {
    const list = this.#byUid.get(uid) ?? [];
    list.push({
      ...exchange,
      user: clip(exchange.user),
      agent: clip(exchange.agent),
    });
    if (list.length > RECENT_HELD_CAP) list.splice(0, list.length - RECENT_HELD_CAP);
    this.#byUid.set(uid, list);
  }

  list(
    uid: string,
    { excludeSids, now }: { excludeSids: readonly string[]; now: Date },
  ): Exchange[] {
    const list = this.#byUid.get(uid);
    if (!list) return [];

    const cutoff = now.getTime() - RECENT_WINDOW_MS;
    const live = list.filter((e) => Date.parse(e.at) >= cutoff);
    // Pruned on read rather than on a timer: a person who has gone quiet costs
    // one small array until they are next heard from, and nothing has to run
    // in the background to make that true.
    if (live.length === 0) this.#byUid.delete(uid);
    else if (live.length !== list.length) this.#byUid.set(uid, live);

    return live.filter((e) => !excludeSids.includes(e.sid)).slice(-RECENT_RENDER_CAP);
  }
}

function clip(text: string): string {
  const t = text.trim();
  return t.length <= RECENT_TEXT_CAP ? t : `${t.slice(0, RECENT_TEXT_CAP - 1).trimEnd()}…`;
}
