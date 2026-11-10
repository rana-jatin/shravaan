/**
 * The browser as a device, against fakes for the socket, the speaker and the
 * microphone — and against the protocol's own fixtures, which is how this
 * client's `SERVER_MESSAGES` declaration is held to what it actually does
 * (docs/09 step 7.3). The Pi's equivalent is pi/tests/test_protocol_fixtures.py.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SERVER_TO_DEVICE_TYPES } from "@sp-i/protocol/device.ts";
import { DeviceSocket, SERVER_MESSAGES } from "../src/device-socket.ts";
import { FakeMic, FakePlayer, settle, sockets } from "./fakes.ts";

const FIXTURES = join(import.meta.dirname, "..", "..", "..", "protocol", "fixtures", "device");

function serverFixtures(): { name: string; msg: { type: string } & Record<string, unknown> }[] {
  const dir = join(FIXTURES, "server-to-device");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({
      name: f,
      msg: JSON.parse(readFileSync(join(dir, f), "utf8")) as { type: string },
    }));
}

function harness(opts: { mic?: FakeMic } = {}) {
  const net = sockets();
  const players: FakePlayer[] = [];
  const mics: FakeMic[] = [];
  const device = new DeviceSocket({
    uid: () => "u-test",
    openSocket: net.open,
    makePlayer: () => {
      const p = new FakePlayer();
      players.push(p);
      return p;
    },
    makeMic: () => {
      const m = opts.mic ?? new FakeMic();
      mics.push(m);
      return m;
    },
  });
  return { device, net, players, mics, player: () => players.at(-1)! };
}

describe("the device socket", () => {
  it("says hello with its uid, and the session and language it was asked for", () => {
    const h = harness();
    h.device.connect("ws://server", { localeHint: "ta-IN", resumeSid: "s-old" });
    assert.equal(h.device.getState().status, "connecting");
    h.net.last().open();

    assert.equal(h.net.last().url, "ws://server");
    assert.equal(h.net.last().binaryType, "arraybuffer");
    assert.deepEqual(h.net.last().json(), [
      { type: "hello", uid: "u-test", sid: "s-old", locale_hint: "ta-IN" },
    ]);
  });

  it("is ready with the sid the server gave, and remembers it for a resume", () => {
    const h = harness();
    h.device.connect("ws://server");
    h.net.last().open();
    h.net.last().receiveJson({ type: "ready", sid: "s-1" });

    const state = h.device.getState();
    assert.equal(state.status, "ready");
    assert.equal(state.sid, "s-1");
    assert.equal(state.lastSid, "s-1");

    h.device.connect("ws://server");
    assert.equal(h.device.getState().sid, null);
    assert.equal(h.device.getState().lastSid, "s-1");
  });

  it("plays the server's audio and drops it on a barge-in", () => {
    const h = harness();
    h.device.connect("ws://server");
    h.net.last().open();
    const pcm = new Int16Array([1, 2, 3]).buffer;
    h.net.last().receive(pcm);
    h.net.last().receiveJson({ type: "clear_audio" });

    assert.deepEqual(h.player().written, [pcm]);
    assert.equal(h.player().flushes, 1);
  });

  it("tells its subscribers about every change, with a new snapshot each time", () => {
    const h = harness();
    const seen: unknown[] = [];
    const leave = h.device.subscribe(() => seen.push(h.device.getState()));
    h.device.connect("ws://server");
    h.net.last().open();
    h.net.last().receiveJson({ type: "ready", sid: "s-1" });
    leave();
    h.net.last().receiveJson({ type: "session_closed", reason: "idle" });

    assert.equal(seen.length, 2);
    assert.notEqual(seen[0], seen[1]);
  });

  it("ignores a frame that is not the protocol rather than failing on it", () => {
    const h = harness();
    h.device.connect("ws://server");
    h.net.last().open();
    h.net.last().receive("not json");
    h.net.last().receiveJson({ type: "selfie" });
    h.net.last().receiveJson({ type: "ready" });
    assert.equal(h.device.getState().lastMessage, null);
    assert.equal(h.device.getState().status, "connecting");
  });

  it("is closed when the server closes it, and says so when it could not connect", () => {
    const h = harness();
    h.device.connect("ws://server");
    h.net.last().fail();
    h.net.last().drop();
    assert.equal(h.device.getState().status, "error");
    assert.match(h.device.getState().error ?? "", /backend running/);

    h.device.connect("ws://server");
    h.net.last().open();
    h.net.last().drop(1000);
    assert.equal(h.device.getState().status, "closed");
  });

  it("is not marked closed by the socket a reconnect replaced", () => {
    const h = harness();
    h.device.connect("ws://server");
    const first = h.net.last();
    first.open();
    h.device.connect("ws://server");
    h.net.last().open();
    h.net.last().receiveJson({ type: "ready", sid: "s-2" });

    first.drop();
    first.receiveJson({ type: "session_closed", reason: "replaced" });
    assert.equal(h.device.getState().status, "ready");
    assert.equal(first.closedWith !== null, true, "the old socket was closed");
  });

  it("streams the microphone once allowed, and silence while muted", async () => {
    const h = harness();
    h.device.connect("ws://server");
    h.net.last().open();
    h.device.toggleTalk();
    await settle();
    assert.equal(h.device.getState().talking, true);

    const frame = new Int16Array([5, 6]).buffer;
    h.mics[0]!.onFrame!(frame);
    h.device.setMicMuted(true);
    h.mics[0]!.onFrame!(frame);

    const audio = h.net.last().sent.filter((d) => d instanceof ArrayBuffer);
    assert.deepEqual(new Int16Array(audio[0]!), new Int16Array([5, 6]));
    assert.deepEqual(new Int16Array(audio[1]!), new Int16Array([0, 0]));

    h.device.toggleTalk();
    assert.equal(h.device.getState().talking, false);
    assert.equal(h.mics[0]!.stopped, true);
  });

  it("does not say it is talking when the mic was stopped before permission came", async () => {
    const mic = new FakeMic(false);
    const h = harness({ mic });
    h.device.connect("ws://server");
    h.net.last().open();
    h.device.toggleTalk();
    h.device.toggleTalk();
    mic.allow();
    await settle();
    assert.equal(h.device.getState().talking, false);
  });

  it("reports a refused microphone as an error it can show", async () => {
    const mic = new FakeMic(false);
    const h = harness({ mic });
    h.device.connect("ws://server");
    h.net.last().open();
    h.device.toggleTalk();
    mic.deny("Permission denied");
    await settle();
    assert.equal(h.device.getState().error, "Permission denied");
    assert.equal(h.device.getState().talking, false);
  });

  it("lets go of everything on disconnect", async () => {
    const h = harness();
    h.device.connect("ws://server");
    h.net.last().open();
    h.device.toggleTalk();
    await settle();
    h.device.disconnect();

    assert.equal(h.device.getState().status, "closed");
    assert.equal(h.device.getState().talking, false);
    assert.equal(h.mics[0]!.stopped, true);
    assert.equal(h.player().closed, true);
    assert.notEqual(h.net.last().closedWith, null);
  });
});

describe("what this client does with each server message (docs/09 step 7.3)", () => {
  it("declares every message the protocol has", () => {
    assert.deepEqual(Object.keys(SERVER_MESSAGES).sort(), [...SERVER_TO_DEVICE_TYPES].sort());
  });

  it("has a fixture for every message it declares", () => {
    const types = new Set(serverFixtures().map((f) => f.msg.type));
    for (const type of Object.keys(SERVER_MESSAGES)) assert.ok(types.has(type), type);
  });

  for (const { name, msg } of serverFixtures()) {
    const declared = SERVER_MESSAGES[msg.type as keyof typeof SERVER_MESSAGES];
    it(`${declared === "handled" ? "acts on" : "only shows"} ${name}`, () => {
      const h = harness();
      h.device.connect("ws://server");
      h.net.last().open();
      const before = h.device.getState();
      const sentBefore = h.net.last().sent.length;

      h.net.last().receiveJson(msg);

      const after = h.device.getState();
      // Every message this protocol defines is shown, handled or not.
      assert.deepEqual(after.lastMessage, msg, `${name} parsed and kept`);
      const acted =
        after.status !== before.status ||
        after.sid !== before.sid ||
        h.player().flushes > 0 ||
        h.net.last().sent.length > sentBefore;
      assert.equal(acted, declared === "handled", `${name}: declared ${declared}`);
    });
  }
});
