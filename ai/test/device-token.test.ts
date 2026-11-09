/**
 * The device token check, against what the safety service actually signs.
 *
 * The two golden tokens below were minted by python-jose 3.x in
 * `elderguard-backend`'s own environment, with the same call `create_token`
 * makes — so "accepts a token the service signed" is a claim about the
 * service, not about a token this file built to agree with itself.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";

import { verifyDeviceToken } from "../src/domain/device-token.ts";

const SECRET = "parity-fixture-secret-at-least-32-characters";

// jwt.encode({"sub": ..., "type": "device", "exp": datetime(2030, 1, 1, tzinfo=UTC)},
//            SECRET, algorithm="HS256")
const DEVICE_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
  "eyJzdWIiOiIzZjJiOGMxZS01YTRkLTRlNmYtOWI3YS0wYzFkMmUzZjRhNWIiLCJ0eXBlIjoiZGV2aWNlIiwiZXhwIjoxODkzNDU2MDAwfQ." +
  "URS4hPvaluSPZ25tqYr5QGaCj4Q6qm4oQ5p_K02IXaw";
const DEVICE_ID = "3f2b8c1e-5a4d-4e6f-9b7a-0c1d2e3f4a5b";

// The same call with "type": "user" — what /auth/login hands a caregiver.
const USER_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
  "eyJzdWIiOiI3ZDFlMmYzYS00YjVjLTRkNmUtOGY5YS0wYjFjMmQzZTRmNWEiLCJ0eXBlIjoidXNlciIsImV4cCI6MTg5MzQ1NjAwMH0." +
  "iIRfhisgUFVIsBDEYGgzCiO0MZEOjGc2sif81wmt2Mo";

/** 2030-01-01T00:00:00Z, the golden tokens' `exp`. */
const EXP = 1893456000;
const BEFORE = EXP - 3600;

/** A token this side signs, for the shapes python-jose would never produce. */
function mint(header: Record<string, unknown>, claims: Record<string, unknown>, secret = SECRET) {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signed = `${part(header)}.${part(claims)}`;
  return `${signed}.${createHmac("sha256", secret).update(signed).digest("base64url")}`;
}

describe("verifyDeviceToken", () => {
  it("accepts a device token the safety service signed, and names the device", () => {
    assert.deepEqual(verifyDeviceToken(DEVICE_TOKEN, SECRET, BEFORE), {
      ok: true,
      deviceId: DEVICE_ID,
    });
  });

  it("refuses a caregiver's session token, though it is genuinely signed", () => {
    // The `type` claim is what keeps a year-long device credential and a
    // thirty-minute person credential apart, in both directions.
    assert.deepEqual(verifyDeviceToken(USER_TOKEN, SECRET, BEFORE), {
      ok: false,
      reason: "wrong_type",
    });
  });

  it("refuses a token signed with any other secret", () => {
    const check = verifyDeviceToken(
      DEVICE_TOKEN,
      "some-other-secret-also-32-characters-long",
      BEFORE,
    );
    assert.deepEqual(check, { ok: false, reason: "signature" });
  });

  it("refuses a token whose claims were edited after signing", () => {
    const [header, , signature] = DEVICE_TOKEN.split(".");
    const forged = Buffer.from(
      JSON.stringify({ sub: "someone-elses-device", type: "device", exp: EXP }),
    ).toString("base64url");
    const check = verifyDeviceToken(`${header}.${forged}.${signature}`, SECRET, BEFORE);
    assert.deepEqual(check, { ok: false, reason: "signature" });
  });

  it("is good up to its expiry and not at it", () => {
    assert.equal(verifyDeviceToken(DEVICE_TOKEN, SECRET, EXP - 1).ok, true);
    assert.deepEqual(verifyDeviceToken(DEVICE_TOKEN, SECRET, EXP), {
      ok: false,
      reason: "expired",
    });
  });

  it("refuses alg:none, which has no signature to check", () => {
    const none = mint({ alg: "none" }, { sub: DEVICE_ID, type: "device", exp: EXP })
      .split(".")
      .slice(0, 2)
      .join(".");
    assert.deepEqual(verifyDeviceToken(`${none}.`, SECRET, BEFORE), {
      ok: false,
      reason: "malformed",
    });
  });

  it("refuses a header naming another algorithm, even over a valid HS256 MAC", () => {
    // Only the secret's holder could make this, so it is a bug rather than an
    // attack — and still not something to accept on a guess.
    const token = mint({ alg: "HS512", typ: "JWT" }, { sub: DEVICE_ID, type: "device", exp: EXP });
    assert.deepEqual(verifyDeviceToken(token, SECRET, BEFORE), { ok: false, reason: "algorithm" });
  });

  it("refuses a device token with no expiry, which the service never mints", () => {
    const token = mint({ alg: "HS256", typ: "JWT" }, { sub: DEVICE_ID, type: "device" });
    assert.deepEqual(verifyDeviceToken(token, SECRET, BEFORE), { ok: false, reason: "malformed" });
  });

  it("refuses a signed token with no usable subject", () => {
    for (const sub of [undefined, 42, "", "   "]) {
      const token = mint({ alg: "HS256" }, { sub, type: "device", exp: EXP });
      assert.deepEqual(verifyDeviceToken(token, SECRET, BEFORE), {
        ok: false,
        reason: "malformed",
      });
    }
  });

  it("reads garbage as malformed, not as an exception", () => {
    for (const junk of ["", "abc", "a.b", "a.b.c.d", "..", `${"x".repeat(3000)}.a.b`]) {
      const check = verifyDeviceToken(junk, SECRET, BEFORE);
      assert.equal(check.ok, false, junk.slice(0, 20));
    }
  });
});
