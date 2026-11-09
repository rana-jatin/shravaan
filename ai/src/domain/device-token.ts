/**
 * A device token, checked the way the safety service checks one.
 *
 * `elderguard-backend` signs a token when a device is paired — `create_token`
 * in its `app/core/security.py`, `{ sub: <device id>, type: "device", exp }`,
 * HS256 under `JWT_SECRET_KEY` — and checks it with `decode_token(token,
 * "device")`. This is that check, on this side, under the same secret. A test
 * pins it against a token python-jose actually minted, so the two cannot
 * drift apart without the suite noticing.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY NOT A JWT LIBRARY. The token has one shape and one algorithm, and every
 * way a general library goes wrong here is a feature this does not need:
 * choosing the algorithm from the token's own header is how `alg: none` and
 * RS256-as-HMAC tokens got accepted in the first place. This pins HS256,
 * checks the signature before parsing a byte of the token's claims, and knows
 * exactly the three claims `create_token` writes. Forty lines of `node:crypto`
 * against a dependency in the one path that decides who somebody is.
 *
 * WHAT IT DOES NOT TELL YOU is whose device it is. `sub` is a DEVICE id; the
 * person is the device's owner, which lives in the safety service's database
 * and can change — a device is revoked or re-paired long before its year-long
 * token runs out. That lookup is `ElderguardClient.resolveDevice`, and a token
 * that passes here is only half of admission.
 *
 * AN OUTCOME, NOT AN EXCEPTION. A bad token is a device we refuse, which is
 * ordinary; the reason is kept so the log can say which kind of bad it was.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export type DeviceTokenCheck =
  | { ok: true; deviceId: string }
  | {
      ok: false;
      /**
       * `malformed` — not three base64url parts, not JSON, or missing a claim
       * `create_token` always writes. `signature` — not signed with our secret.
       * `algorithm` — signed, but its header names something other than HS256.
       * `wrong_type` — a real token, for a person rather than a device: a user
       * session must never open a device's conversation. `expired` — past `exp`.
       */
      reason: "malformed" | "signature" | "algorithm" | "wrong_type" | "expired";
    };

/**
 * A device is not trusted to keep this short, and the check below HMACs the
 * whole thing. A real token is ~200 characters.
 */
const MAX_TOKEN_LENGTH = 2048;

/**
 * `nowSeconds` is Unix time. Injected rather than read, so a test can stand on
 * either side of `exp` without a clock.
 */
export function verifyDeviceToken(
  token: string,
  secret: string,
  nowSeconds: number,
): DeviceTokenCheck {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return fail("malformed");
  const parts = token.split(".");
  if (parts.length !== 3) return fail("malformed");
  const [header, payload, signature] = parts as [string, string, string];
  if (header === "" || payload === "" || signature === "") return fail("malformed");

  // THE SIGNATURE FIRST, before either JSON half is parsed. Nothing an
  // unauthenticated device wrote is interpreted until we know we signed it.
  // Compared as base64url TEXT rather than decoded bytes, because Node's
  // base64url decoder skips characters it does not recognise — decoding would
  // accept more than one spelling of the same signature.
  const expected = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  if (!constantTimeEqual(expected, signature)) return fail("signature");

  const head = decodeJson(header);
  if (head === null) return fail("malformed");
  if (head["alg"] !== "HS256") return fail("algorithm");

  const claims = decodeJson(payload);
  if (claims === null) return fail("malformed");
  if (claims["type"] !== "device") return fail("wrong_type");

  const sub = claims["sub"];
  if (typeof sub !== "string" || sub.trim() === "") return fail("malformed");

  // REQUIRED HERE, where python-jose would let a token without one live
  // forever. `create_token` always writes it, so a device token with no expiry
  // was not minted by the service and is not one.
  const exp = claims["exp"];
  if (typeof exp !== "number" || !Number.isFinite(exp)) return fail("malformed");
  if (nowSeconds >= exp) return fail("expired");

  return { ok: true, deviceId: sub };
}

function fail(reason: Extract<DeviceTokenCheck, { ok: false }>["reason"]): DeviceTokenCheck {
  return { ok: false, reason };
}

/** `timingSafeEqual` throws on a length mismatch, and length is not a secret. */
function constantTimeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function decodeJson(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
