/**
 * The Voice tab's tap to talk, against a fake server. Most of these are about
 * when the tab must not offer the companion device: a server that does not
 * have the route, or will not admit this phone.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createDeviceTalk,
  TALK_SLEEP_PATH,
  TALK_STATUS_PATH,
  TALK_WAKE_PATH,
} from "../src/services/deviceTalk.ts";

type Call = { url: string; init: RequestInit | undefined };

function server(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return reply(call);
  };
  return { calls, talk: createDeviceTalk("http://laptop:8080", () => "u-amma", fetchImpl) };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("tap to talk, on the phone", () => {
  it("asks as the configured person, and reads the answer", async () => {
    const s = server(() => json({ devices: 1, listening: true }));

    assert.deepEqual(await s.talk.status(), { available: true, devices: 1, listening: true });
    assert.equal(s.calls[0]?.url, `http://laptop:8080${TALK_STATUS_PATH}`);
    assert.deepEqual(s.calls[0]?.init?.headers, { "X-Claimed-Uid": "u-amma" });
  });

  it("is unavailable, not broken, on a server without the route", async () => {
    const s = server(() => new Response("", { status: 404 }));
    assert.deepEqual(await s.talk.status(), { available: false, reason: "not_enabled" });
  });

  it("is unavailable on a server that will not admit this phone", async () => {
    const s = server(() => new Response("", { status: 401 }));
    assert.deepEqual(await s.talk.status(), { available: false, reason: "not_admitted" });
  });

  it("tells a network failure apart, because that one is worth trying again", async () => {
    const s = server(() => {
      throw new TypeError("Failed to fetch");
    });
    assert.deepEqual(await s.talk.status(), { available: false, reason: "unreachable" });
    assert.deepEqual(await s.talk.wake(), { woken: false, reason: "unreachable" });
  });

  it("wakes with a POST of an empty object, as the person", async () => {
    const s = server(() => json({ woken: true, devices: 1 }));

    assert.deepEqual(await s.talk.wake(), { woken: true });
    const call = s.calls[0];
    assert.equal(call?.url, `http://laptop:8080${TALK_WAKE_PATH}`);
    assert.equal(call?.init?.method, "POST");
    assert.equal(call?.init?.body, "{}");
    assert.equal((call?.init?.headers as Record<string, string>)["X-Claimed-Uid"], "u-amma");
  });

  it("says when there is no device to wake", async () => {
    const s = server(() => json({ woken: false, reason: "no_device" }));
    assert.deepEqual(await s.talk.wake(), { woken: false, reason: "no_device" });
  });

  it("switches the device's microphone off with a POST to the stop, as the person", async () => {
    const s = server(() => json({ slept: true, devices: 1 }));

    assert.deepEqual(await s.talk.sleep(), { slept: true });
    const call = s.calls[0];
    assert.equal(call?.url, `http://laptop:8080${TALK_SLEEP_PATH}`);
    assert.equal(call?.init?.method, "POST");
    assert.equal((call?.init?.headers as Record<string, string>)["X-Claimed-Uid"], "u-amma");
  });

  it("does not claim a stop landed when the server could not be reached", async () => {
    const s = server(() => {
      throw new TypeError("Failed to fetch");
    });
    assert.deepEqual(await s.talk.sleep(), { slept: false, reason: "unreachable" });
  });
});
