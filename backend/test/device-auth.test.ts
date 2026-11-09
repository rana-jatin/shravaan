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
import { buildDeviceAuth, verifiedDeviceAuth } from "../src/composition/device-auth.ts";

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
      device_token: mint({ sub: "dev-1", type: "device", exp: NOW + 60 }),
      uid: "a-claim-nobody-checks",
    });
    assert.deepEqual(who, { ok: true, uid: "owner-uid", deviceId: "dev-1" });
    assert.deepEqual(dir.asked, ["dev-1"]);
  });

  it("never asks the safety service about a token it could refuse on its own", async () => {
    const dir = owned();
    for (const hello of [
      {},
      { device_token: 42 },
      { device_token: "" },
      { device_token: "not.a.token" },
      { device_token: mint({ sub: "dev-1", type: "device", exp: NOW - 1 }) },
      { device_token: mint({ sub: "dev-1", type: "user", exp: NOW + 60 }) },
    ]) {
      const who = await auth(dir).admit(hello);
      assert.equal(who.ok, false);
      assert.equal(!who.ok && who.reason, "unauthorized");
    }
    assert.deepEqual(dir.asked, []);
  });

  it("refuses a device the safety service will not vouch for, and keeps its words", async () => {
    const dir = directory(() => ({ found: false, detail: "Device is revoked" }));
    const who = await auth(dir).admit({
      device_token: mint({ sub: "dev-1", type: "device", exp: NOW + 60 }),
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
      device_token: mint({ sub: "dev-1", type: "device", exp: NOW + 60 }),
    });
    assert.equal(who.ok, false);
    assert.equal(!who.ok && who.reason, "auth_unavailable");
  });
});
