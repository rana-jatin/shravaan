/**
 * The device protocol against its own fixtures.
 *
 * The fixtures are the contract other languages read: the Pi's suite runs the
 * same files through its dispatcher (pi/tests/test_protocol_fixtures.py). So
 * these tests check both directions here, and that the set of fixtures and the
 * set of message types are the same set.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEVICE_TO_SERVER_TYPES,
  MAX_MOTION_FRAMES,
  SERVER_TO_DEVICE_TYPES,
  motionFrameCount,
  parseDeviceMessage,
  parseServerMessage,
} from "../src/device.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "device");

/** `wake.detector-down.json` → its type is `wake`. */
function fixtures(dir: string): { name: string; type: string; raw: unknown }[] {
  return readdirSync(join(FIXTURES, dir))
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({
      name: f,
      type: f.replace(/\.json$/, "").split(".")[0] ?? "",
      raw: JSON.parse(readFileSync(join(FIXTURES, dir, f), "utf8")) as unknown,
    }));
}

const deviceFixtures = fixtures("device-to-server");
const serverFixtures = fixtures("server-to-device");

test("every device message parses, as the type its filename names", () => {
  for (const f of deviceFixtures) {
    const parsed = parseDeviceMessage(f.raw);
    assert.ok(parsed.ok, `${f.name}: ${JSON.stringify(parsed)}`);
    assert.equal(parsed.message.type, f.type, f.name);
  }
});

test("every server message parses, as the type its filename names", () => {
  for (const f of serverFixtures) {
    const parsed = parseServerMessage(f.raw);
    assert.ok(parsed.ok, `${f.name}: ${JSON.stringify(parsed)}`);
    assert.equal(parsed.message.type, f.type, f.name);
  }
});

test("every message type has a fixture, and every fixture is a message type", () => {
  assert.deepEqual(
    [...new Set(deviceFixtures.map((f) => f.type))].sort(),
    [...DEVICE_TO_SERVER_TYPES].sort(),
  );
  assert.deepEqual(
    [...new Set(serverFixtures.map((f) => f.type))].sort(),
    [...SERVER_TO_DEVICE_TYPES].sort(),
  );
});

test("a server message survives parsing unchanged: the parser adds and drops nothing", () => {
  for (const f of serverFixtures) {
    const parsed = parseServerMessage(f.raw);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.message, f.raw, f.name);
  }
});

test("fields a device adds beyond the protocol are dropped, not refused", () => {
  const done = parseDeviceMessage({
    type: "voice_enrolment",
    status: "done",
    takes: 3,
    weakest_take: 0.7,
  });
  assert.deepEqual(done, {
    ok: true,
    message: { type: "voice_enrolment", status: "done", takes: 3 },
  });

  const forgot = parseDeviceMessage({ type: "voice_forgotten", existed: true, verifies: true });
  assert.deepEqual(forgot, { ok: true, message: { type: "voice_forgotten", existed: true } });
});

test("a device field of the wrong type is dropped and the rest of the message stands", () => {
  const hello = parseDeviceMessage({
    type: "hello",
    uid: 42,
    sid: "s1",
    listen: "sometimes",
    voice_id: { enrolled: "yes" },
  });
  // A listen of anything but the two values is a device that streams all day,
  // and a voice_id that does not parse is a device that does not verify.
  assert.deepEqual(hello, { ok: true, message: { type: "hello", sid: "s1" } });

  const wake = parseDeviceMessage({ type: "wake", trigger: 7, voice: { match: "no" } });
  assert.deepEqual(wake, { ok: true, message: { type: "wake" } });
});

test("telemetry keeps the numbers it was sent and drops anything that is not one", () => {
  const parsed = parseDeviceMessage({
    type: "telemetry",
    heart_rate_bpm: 71,
    spo2_percent: "97",
    pulse_rate_bpm: null,
    temperature_c: 36.2,
    accel_g: [0, 0, 1],
  });
  assert.deepEqual(parsed, {
    ok: true,
    message: { type: "telemetry", heart_rate_bpm: 71, temperature_c: 36.2 },
  });

  // Nothing measured is still a message: the device is there.
  assert.deepEqual(parseDeviceMessage({ type: "telemetry" }), {
    ok: true,
    message: { type: "telemetry" },
  });
});

test("motion is whole frames of base64 with a place in the stream, or it is nothing", () => {
  const frame = "AAD4AAAAAAAAAAAA"; // one 12-byte frame is exactly 16 characters
  assert.equal(motionFrameCount(frame), 1);
  assert.equal(motionFrameCount(frame.repeat(MAX_MOTION_FRAMES)), MAX_MOTION_FRAMES);
  assert.equal(
    motionFrameCount(frame.repeat(MAX_MOTION_FRAMES + 1)),
    null,
    "more than two seconds",
  );
  assert.equal(motionFrameCount(""), null, "no frames");
  assert.equal(motionFrameCount("AAD4AAAAAAAA"), null, "nine bytes: not a whole frame");
  assert.equal(motionFrameCount("AAD4AAAAAAAAAA=="), null, "padding means a partial frame");
  assert.equal(motionFrameCount("AAD4AAAA!AAAAAAA"), null, "not base64");

  const ok = { type: "motion", seq: 400, hz: 200, frames: frame };
  assert.deepEqual(parseDeviceMessage({ ...ok, extra: 1 }), { ok: true, message: ok });

  // One bad field spoils the batch, unlike telemetry: frames with no place in
  // the stream, or that are not whole, would put every sample after them out.
  for (const bad of [
    { ...ok, seq: -1 },
    { ...ok, seq: 1.5 },
    { ...ok, seq: "400" },
    { ...ok, hz: 0 },
    { ...ok, frames: "AAD4" },
    { type: "motion", seq: 0, hz: 200 },
  ]) {
    assert.deepEqual(
      parseDeviceMessage(bad),
      { ok: false, reason: "malformed", type: "motion" },
      JSON.stringify(bad),
    );
  }
});

test("a device message that cannot mean anything is malformed, and says which type it claimed", () => {
  assert.deepEqual(parseDeviceMessage({ type: "voice_enrolment", status: "halfway" }), {
    ok: false,
    reason: "malformed",
    type: "voice_enrolment",
  });
});

test("unknown types and non-objects are refusals, not exceptions", () => {
  assert.deepEqual(parseDeviceMessage({ type: "selfie" }), {
    ok: false,
    reason: "unknown_type",
    type: "selfie",
  });
  assert.deepEqual(parseDeviceMessage({}), { ok: false, reason: "unknown_type" });
  for (const raw of [null, 5, "hello", ["hello"]]) {
    assert.deepEqual(parseDeviceMessage(raw), { ok: false, reason: "not_an_object" });
    assert.deepEqual(parseServerMessage(raw), { ok: false, reason: "not_an_object" });
  }
});

test("a server message missing a required field is malformed: the server is the one writer", () => {
  assert.deepEqual(parseServerMessage({ type: "ready" }), {
    ok: false,
    reason: "malformed",
    type: "ready",
  });
  assert.deepEqual(
    parseServerMessage({ type: "play_media", volume: 70, source: "tape", title: "x" }),
    {
      ok: false,
      reason: "malformed",
      type: "play_media",
    },
  );
  assert.deepEqual(
    parseServerMessage({
      type: "play_media",
      volume: 70,
      source: "radio",
      title: "x",
      language: "hi-IN",
      urls: ["https://a", 3],
    }),
    { ok: false, reason: "malformed", type: "play_media" },
  );
});
