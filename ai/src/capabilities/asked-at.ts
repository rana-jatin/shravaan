/**
 * Has this conversation moved on since we asked.
 *
 * Shared by the daily check-in and vitals, which both settle their escalation
 * the same way: the person is not confirming an act, they are answering a
 * question by SAYING ANYTHING AT ALL. No tool call can represent that, so both
 * capabilities mark where the question was asked and poll whether the
 * conversation has had another turn since. See checkin.ts and vitals.ts for
 * why "any reply" is the right bar for each of them.
 */

import type { Escalation } from "../escalation/types.ts";
import type { SessionRegistry } from "../orchestrator/session-registry.ts";

/**
 * Where the question was asked: which conversation, and at which turn.
 *
 * BOTH HALVES ARE LOAD-BEARING. The turn number alone is meaningless across a
 * reconnect — a fresh session starts counting again, so a person happily
 * chatting in a new session could still read as not having answered. Pinning
 * the sid means a restart resolves to "cannot tell", and the ladder's next rung
 * asks again in the new conversation and marks it there.
 */
export type AskedAt = { sid: string; turn: number };

export function askedAt(record: Escalation): AskedAt | null {
  const mark = record.payload["askedAt"];
  if (typeof mark !== "object" || mark === null) return null;
  const { sid, turn } = mark as Partial<AskedAt>;
  return typeof sid === "string" && typeof turn === "number" ? { sid, turn } : null;
}

/**
 * One bit: has this conversation moved on since we asked.
 *
 * A NEW SESSION READS AS "CANNOT TELL" rather than as an answer, and that is
 * the safe direction for a wellbeing check — but it is not a dead end, because
 * the next rung asks again in the new conversation and re-marks it there. So a
 * device that rebooted between the question and the answer costs one extra
 * prompt, not a false alarm.
 */
export async function answeredSinceAsked(
  sessions: SessionRegistry,
  record: Escalation,
): Promise<boolean> {
  const mark = askedAt(record);
  if (!mark) return false;

  const session = sessions.reach(record.uid);
  if (!session || session.sid !== mark.sid) return false;

  return session.state.turn_no > mark.turn;
}
