/**
 * Which way a device is admitted, decided at boot, and what admission asks.
 *
 * server.test.ts drives this end to end over a socket. These pin the parts a
 * socket makes awkward to reach: every way the boot refuses, and that a bad
 * token never costs a round trip to the safety service.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";

import { loadConfig, type Config } from "@sp-i/shared/config/env.ts";
import type { DeviceDirectory, DeviceOwner } from "@sp-i/ai/providers/elderguard.ts";
import type { IncomingMessage } from "node:http";
import { parseDeviceMessage } from "@sp-i/protocol/device.ts";
import { chatCredentials } from "../src/composition/chat.ts";
import {
  buildDeviceAuth,
  trustedDeviceAuth,
  verifiedDeviceAuth,
} from "../src/composition/device-auth.ts";
import { credentialsOf } from "../src/transport/device-gateway.ts";
import { bearerToken } from "../src/transport/http.ts";

const SECRET = "device-auth-test-secret-32-characters!";
const NOW = 1_800_000_000;

function config(env: Record<string, string>): Config {
  const saved = process.env;
  try {
    process.env = { SARVAM_API_KEY: "test-key-never-used-no-sockets-are-opened", ...env };
    return loadConfig();
  } finally {
    process.env = saved;
  }
}

function mint(claims: Record<string, unknown>): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signed = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
  return `${signed}.${createHmac("sha256", SECRET).update(signed).digest("base64url")}`;
}

/** A directory that records what it was asked and answers from a table. */
function directory(answer: (id: string) => DeviceOwner | Error): DeviceDirectory & {
  asked: string[];
} {
  const asked: string[] = [];
  return {
    asked,
    async resolveDevice(id) {
      asked.push(id);
      const a = answer(id);
      if (a instanceof Error) throw a;
      return a;
    },
  };
}

const quiet = () => {};

describe("buildDeviceAuth refuses to boot", () => {
  const verified = {
    DEVICE_TOKEN_SECRET: SECRET,
    VITALS_API_BASE: "http://127.0.0.1:8000/api/v1",
    VITALS_API_KEY: "k",
  };

  it("with neither a secret nor the dev escape hatch, and names both", () => {
    assert.throws(
      () => buildDeviceAuth(config({}), quiet),
      (e: Error) =>
        e.message.includes("DEVICE_TOKEN_SECRET") && e.message.includes("DEV_TRUSTED_UID"),
    );
  });

  it("with both, rather than picking one", () => {
    assert.throws(
      () => buildDeviceAuth(config({ ...verified, DEV_TRUSTED_UID: "true" }), quiet),
      /both set/,
    );
  });

  it("with a secret the safety service itself would refuse", () => {
    assert.throws(
      () => buildDeviceAuth(config({ ...verified, DEVICE_TOKEN_SECRET: "short" }), quiet),
      /at least 32/,
    );
  });

  it("with a secret and nowhere to ask whose a device is", () => {
    assert.throws(
      () => buildDeviceAuth(config({ DEVICE_TOKEN_SECRET: SECRET }), quiet),
      /VITALS_API_BASE and VITALS_API_KEY/,
    );
  });

  it("with a safety service URL that is not one", () => {
    assert.throws(
      () => buildDeviceAuth(config({ ...verified, VITALS_API_BASE: "localhost:8000" }), quiet),
      /not an http\(s\) URL/,
    );
  });

  it("and otherwise picks the mode it was told, saying so", () => {
    const lines: [string, string][] = [];
    const log = (level: string, msg: string) => void lines.push([level, msg]);

    assert.equal(buildDeviceAuth(config(verified), log).mode, "verified");
    assert.equal(buildDeviceAuth(config({ DEV_TRUSTED_UID: "true" }), log).mode, "trusted");
    // The open mode is the loud one.
    assert.deepEqual(lines, [
      ["info", "device auth"],
      ["warn", "device auth OFF — any device may claim any uid"],
    ]);
  });
});

describe("verifiedDeviceAuth.admit", () => {
  const owned = () => directory(() => ({ found: true, uid: "owner-uid" }));
  const auth = (dir: DeviceDirectory) =>
    verifiedDeviceAuth({ secret: SECRET, directory: dir, now: () => NOW });

  it("admits a good token as whoever the safety service says owns the device", async () => {
    const dir = owned();
    const who = await auth(dir).admit({
      deviceToken: mint({ sub: "dev-1", type: "device", exp: NOW + 60 }),
      claimedUid: "a-claim-nobody-checks",
    });
    assert.deepEqual(who, { ok: true, uid: "owner-uid", deviceId: "dev-1" });
    assert.deepEqual(dir.asked, ["dev-1"]);
  });

  it("never asks the safety service about a token it could refuse on its own", async () => {
    const dir = owned();
    // A token that is not a string never gets this far: the transports pass
    // strings only (see the credentials tests below).
    for (const presented of [
      {},
      { claimedUid: "only-a-claim" },
      { deviceToken: "" },
      { deviceToken: "not.a.token" },
      { deviceToken: mint({ sub: "dev-1", type: "device", exp: NOW - 1 }) },
      { deviceToken: mint({ sub: "dev-1", type: "user", exp: NOW + 60 }) },
    ]) {
      const who = await auth(dir).admit(presented);
      assert.equal(who.ok, false);
      assert.equal(!who.ok && who.reason, "unauthorized");
    }
    assert.deepEqual(dir.asked, []);
  });

  it("refuses a device the safety service will not vouch for, and keeps its words", async () => {
    const dir = directory(() => ({ found: false, detail: "Device is revoked" }));
    const who = await auth(dir).admit({
      deviceToken: mint({ sub: "dev-1", type: "device", exp: NOW + 60 }),
    });
    assert.deepEqual(who, {
      ok: false,
      reason: "unauthorized",
      detail: "device dev-1: Device is revoked",
    });
  });

  it("fails closed, as a different reason, when the safety service cannot answer", async () => {
    const dir = directory(() => new Error("safety service returned HTTP 503"));
    const who = await auth(dir).admit({
      deviceToken: mint({ sub: "dev-1", type: "device", exp: NOW + 60 }),
    });
    assert.equal(who.ok, false);
    assert.equal(!who.ok && who.reason, "auth_unavailable");
  });
});

describe("credentials, whatever carried them", () => {
  it("takes both from a hello, and leaves which one counts to the mode", () => {
    const parsed = parseDeviceMessage({ type: "hello", device_token: "t", uid: "u" });
    assert.ok(parsed.ok && parsed.message.type === "hello");
    assert.deepEqual(credentialsOf(parsed.message), { deviceToken: "t", claimedUid: "u" });
  });

  it("never passes on a token that is not a string", () => {
    const parsed = parseDeviceMessage({ type: "hello", device_token: 42, uid: "u" });
    assert.ok(parsed.ok && parsed.message.type === "hello");
    assert.deepEqual(credentialsOf(parsed.message), { claimedUid: "u" });
  });

  it("reads a chat body the way it always did: a trimmed uid, a non-empty token", () => {
    assert.deepEqual(chatCredentials({ uid: "  u-1 ", device_token: "t" }), {
      deviceToken: "t",
      claimedUid: "u-1",
    });
    for (const body of [
      { uid: "   " },
      { uid: "x".repeat(129) },
      { uid: 7 },
      { device_token: "" },
      { device_token: 7 },
    ]) {
      assert.deepEqual(chatCredentials(body), {}, JSON.stringify(body));
    }
  });

  it("under DEV_TRUSTED_UID believes the claim, ignores any token, and says anonymous for none", async () => {
    const auth = trustedDeviceAuth();
    assert.deepEqual(await auth.admit({ claimedUid: "u-1", deviceToken: "ignored" }), {
      ok: true,
      uid: "u-1",
      deviceId: null,
    });
    assert.deepEqual(await auth.admit({}), { ok: true, uid: "anonymous", deviceId: null });
  });

  it("reads a Bearer token and nothing that only looks like one", () => {
    const req = (authorization?: string) =>
      ({ headers: authorization === undefined ? {} : { authorization } }) as IncomingMessage;
    assert.equal(bearerToken(req("Bearer abc.def")), "abc.def");
    assert.equal(bearerToken(req("bearer abc")), "abc");
    for (const header of [undefined, "Basic abc", "Bearer", "Bearer a b", "abc"]) {
      assert.equal(bearerToken(req(header)), null, String(header));
    }
  });
});
