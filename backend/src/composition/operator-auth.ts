/**
 * Who may watch the ops event stream: whoever holds OPERATOR_TOKEN.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * NOT DeviceAuth. A device token names one paired device, and its owner may
 * read that person's data on a capability route. The event stream is every
 * person's sessions at once, which no device's owner should see. So it gets a
 * credential of its own, held by whoever runs the deployment.
 *
 * ONE SHARED SECRET, deliberately small. There is one kind of operator and one
 * thing they can do, which is watch. Accounts, roles and revocation belong to
 * the safety service, which has users; if operators ever need to be told
 * apart, that is where they would log in.
 *
 * UNSET MEANS THERE IS NO STREAM, not an open one: the same rule as a tool
 * nobody configured.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { Config } from "@sp-i/shared/config/env.ts";
import type { Log } from "./types.ts";

export type OperatorAuth = {
  /** Constant-time, so a wrong guess says nothing about how wrong it was. */
  verify(token: string): boolean;
};

/** The same floor as DEVICE_TOKEN_SECRET: `openssl rand -hex 16` and up. */
const MIN_TOKEN_LENGTH = 32;

export function operatorAuth(secret: string): OperatorAuth {
  // Hashed first, so the comparison is between two equal-length buffers
  // whatever was presented: timingSafeEqual throws on a length mismatch, and
  // checking the length first would leak it.
  const expected = createHash("sha256").update(secret).digest();
  return {
    verify(token) {
      return timingSafeEqual(createHash("sha256").update(token).digest(), expected);
    },
  };
}

/** Null when unset, and a refusal to boot when set too short to be one. */
export function buildOperatorAuth(cfg: Config, log: Log): OperatorAuth | null {
  const { token } = cfg.operator;
  if (token === null) return null;
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `OPERATOR_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters: it admits a view of ` +
        "every live session on this server. `openssl rand -hex 32` makes one.",
    );
  }
  log("info", "ops event stream", {
    path: "/events",
    admitted_by: "OPERATOR_TOKEN",
    carries: "session, degradation and reminder events; never what anybody said or a reading",
  });
  return operatorAuth(token);
}
