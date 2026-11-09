/**
 * A reminder's move up its ladder, as an ops event.
 *
 * One function, because two places move a reminder: the sweep (runner.ts),
 * and an acknowledgement, which a tool can cause between sweeps
 * (acknowledge.ts). Both must describe the move the same way.
 *
 * The payload, which holds the person's own words for their medication, is
 * left behind: see protocol/src/events.ts on why no event carries a label.
 */

import type { EscalationStepEvent } from "@sp-i/protocol/events.ts";
import type { Escalation, EscalationStage } from "./types.ts";

export function escalationStepEvent(from: EscalationStage, now: Escalation): EscalationStepEvent {
  return {
    type: "escalation_step",
    id: now.id,
    uid: now.uid,
    capability: now.capability,
    from,
    to: now.stage,
    attempts: now.attempts,
    ...(now.reason === undefined ? {} : { reason: now.reason }),
  };
}
