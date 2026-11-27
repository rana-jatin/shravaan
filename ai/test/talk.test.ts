/**
 * Tap to talk from the phone (capabilities/talk.ts), against a registry of
 * fake sessions. What these pin is who gets woken: only the admitted person's
 * devices, only the ones that wait to be woken, and never the phone's own call,
 * which streams all day and would otherwise count as a companion device.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import type { SessionState } from "@sp-i/shared/domain/types.ts";
import { registerCapabilities } from "../src/capabilities/register.ts";
import { PHONE_TAP_TRIGGER, talkCapability } from "../src/capabilities/talk.ts";
import type { CapabilityRoute } from "../src/capabilities/types.ts";
import { type LiveSession, SessionRegistry } from "../src/orchestrator/session-registry.ts";
import { testConfig } from "./helpers.ts";

type FakeDevice = LiveSession & { wakes: string[]; sleeps: string[] };

function device(
  sid: string,
  uid: string,
  over: { wakesOnDemand?: boolean; listening?: boolean; closed?: boolean } = {},
): FakeDevice {
  const wakes: string[] = [];
  const sleeps: string[] = [];
  return {
    sid,
    uid,
    phase: "listening",
    closed: over.closed ?? false,
    wakesOnDemand: over.wakesOnDemand ?? true,
    listening: over.listening ?? false,
    state: { last_activity_at: "2026-11-25T14:00:00.000Z" } as unknown as SessionState,
    speakProactively: async () => ({ spoken: false, reason: "closed" }),
    wake: (trigger) => void wakes.push(trigger),
    sleep: (trigger) => void sleeps.push(trigger),
    wakes,
    sleeps,
  };
}

function wire(...sessions: LiveSession[]) {
  const registry = new SessionRegistry();
  for (const s of sessions) registry.add(s);
  const wiring = registerCapabilities(testConfig({ listening: { tapToTalk: true } }), undefined, {
    capabilities: [talkCapability],
    sessions: registry,
  });
  const report = wiring.reports[0];
  assert.ok(report);
  const route = (method: string, path: string): CapabilityRoute => {
    const found = report.routes?.find((r) => r.method === method && r.path === path);
    assert.ok(found, `${method} ${path}`);
    return found;
  };
  return {
    report,
    status: (uid: string) => route("GET", "status").handler({ uid, deviceId: null }, {}),
    wake: (uid: string) => route("POST", "wake").handler({ uid, deviceId: null }, {}),
    sleep: (uid: string) => route("POST", "sleep").handler({ uid, deviceId: null }, {}),
  };
}

describe("tap to talk", () => {
  it("is not registered, and so not routed, unless a deployment turns it on", () => {
    const wiring = registerCapabilities(testConfig(), undefined, {
      capabilities: [talkCapability],
    });
    assert.deepEqual(wiring.reports, []);
    assert.deepEqual(wiring.unconfigured, ["talk"]);
  });

  it("reads TAP_TO_TALK_ENABLED, and is off without it", () => {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "k" };
      assert.equal(loadConfig().listening.tapToTalk, false);
      process.env = { SARVAM_API_KEY: "k", TAP_TO_TALK_ENABLED: "true" };
      assert.equal(loadConfig().listening.tapToTalk, true);
    } finally {
      process.env = saved;
    }
  });

  it("offers a status, a wake and a stop, and no tools", () => {
    const { report } = wire();
    assert.equal(report.registered, true);
    assert.deepEqual(report.tools, []);
    assert.deepEqual(
      (report.routes ?? []).map((r) => `${r.method} ${r.path}`),
      ["GET status", "POST wake", "POST sleep"],
    );
  });

  it("stops the admitted person's waiting device, and nobody else's", async () => {
    const mine = device("s-esp32", "u-amma", { listening: true });
    const theirs = device("s-other", "u-other", { listening: true });
    const phone = device("s-phone", "u-amma", { wakesOnDemand: false, listening: true });
    const t = wire(mine, theirs, phone);

    const reply = await t.sleep("u-amma");

    assert.deepEqual(reply, { ok: true, body: { slept: true, devices: 1 } });
    assert.deepEqual(mine.sleeps, [PHONE_TAP_TRIGGER]);
    assert.deepEqual(theirs.sleeps, [], "somebody else's microphone is not this caller's to touch");
    assert.deepEqual(phone.sleeps, [], "the phone's own call is hung up by the phone, not here");
  });

  it("says there is nothing to stop as data, not as an error", async () => {
    const t = wire();
    assert.deepEqual(await t.sleep("u-amma"), {
      ok: true,
      body: { slept: false, reason: "no_device" },
    });
  });

  it("wakes the admitted person's waiting device, and nobody else's", async () => {
    const mine = device("s-esp32", "u-amma");
    const theirs = device("s-other", "u-other");
    const t = wire(mine, theirs);

    const reply = await t.wake("u-amma");

    assert.deepEqual(reply, { ok: true, body: { woken: true, devices: 1 } });
    assert.deepEqual(mine.wakes, [PHONE_TAP_TRIGGER]);
    assert.deepEqual(theirs.wakes, []);
  });

  it("leaves a device that streams all day alone, and does not count it", async () => {
    // The phone's own call is one of these. Counted, the phone would say a
    // companion device is on when the only thing on is the phone.
    const phone = device("s-phone", "u-amma", { wakesOnDemand: false, listening: true });
    const t = wire(phone);

    assert.deepEqual(await t.wake("u-amma"), {
      ok: true,
      body: { woken: false, reason: "no_device" },
    });
    assert.deepEqual(phone.wakes, []);
    assert.deepEqual(await t.status("u-amma"), {
      ok: true,
      body: { devices: 0, listening: false },
    });
  });

  it("says there is nothing to wake as data, not as an error", async () => {
    const t = wire(device("s-gone", "u-amma", { closed: true }));
    assert.deepEqual(await t.wake("u-amma"), {
      ok: true,
      body: { woken: false, reason: "no_device" },
    });
  });

  it("reports whether a waiting device is listening, and never what it heard", async () => {
    const t = wire(device("s-asleep", "u-amma"), device("s-awake", "u-amma", { listening: true }));

    const reply = await t.status("u-amma");

    assert.deepEqual(reply, { ok: true, body: { devices: 2, listening: true } });
  });
});
