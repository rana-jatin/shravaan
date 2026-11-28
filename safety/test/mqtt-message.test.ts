/**
 * MQTT parsing. Ported from the parsing half of
 * elderguard-backend/tests/test_mqtt_consumer.py, case for case. The writing
 * and threading half belongs to the consumer, stage 6 of docs/adr/0017.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseMqttMessage, type MqttParse } from "../src/domain/mqtt-message.ts";
import { fixedDefaults } from "./helpers.ts";

const DEVICE_ID = "11111111-2222-3333-4444-555555555555";
const OTHER_ID = "99999999-8888-7777-6666-555555555555";
const sosTopic = (id = DEVICE_ID) => `shravaan/devices/${id}/sos`;
const telemetryTopic = (id = DEVICE_ID) => `shravaan/devices/${id}/telemetry`;

const bytes = (text: string) => new TextEncoder().encode(text);
const parse = (topic: string, raw: Uint8Array) => parseMqttMessage(topic, raw, fixedDefaults());

function command(result: MqttParse) {
  if (!result.ok) throw new Error(`expected a command, got ${result.reason}`);
  return result.command;
}

describe("an SOS", () => {
  it("parses into a command", () => {
    // The regression test. This exact call raised UnboundLocalError in Python,
    // twice over, and the paho thread swallowed both.
    const sos = command(parse(sosTopic(), bytes('{"button": "held", "battery": 12}')));
    assert.deepEqual(sos, {
      kind: "sos",
      deviceId: DEVICE_ID,
      details: { button: "held", battery: 12 },
    });
  });

  for (const [label, raw] of [
    ["empty", new Uint8Array()],
    ["not json", bytes("not json at all")],
    ["invalid utf-8", new Uint8Array([0xff, 0xfe, 0x00])],
    ["json null", bytes("null")],
  ] as const) {
    it(`is raised even when its payload is unreadable (${label})`, () => {
      // The alarm is the message; the JSON is commentary.
      const sos = command(parse(sosTopic(), raw));
      assert.equal(sos.kind, "sos");
      assert.equal(sos.deviceId, DEVICE_ID);
      if (sos.kind === "sos") {
        assert.ok(Object.keys(sos.details).length > 0, "details must carry something to read");
      }
    });
  }

  it("says (empty) for an empty payload, rather than nothing", () => {
    const sos = command(parse(sosTopic(), new Uint8Array()));
    assert.deepEqual(sos.kind === "sos" && sos.details, { raw: "(empty)" });
  });

  it("keeps a payload that is not an object verbatim", () => {
    const sos = command(parse(sosTopic(), bytes('"help"')));
    assert.deepEqual(sos.kind === "sos" && sos.details, { payload: "help" });
  });
});

describe("telemetry", () => {
  it("parses into a point", () => {
    const t = command(
      parse(
        telemetryTopic(),
        bytes('{"heart_rate_bpm": 72, "spo2_percent": 98, "motion_state": "walking"}'),
      ),
    );
    assert.equal(t.kind, "telemetry");
    if (t.kind === "telemetry") {
      assert.equal(t.point.heart_rate_bpm, 72);
      assert.equal(t.point.motion_state, "walking");
    }
  });

  it("is stamped with its time of arrival when it carries none", () => {
    // The defect this guards: an explicit null for an omitted recorded_at made
    // every message from a device without a clock invalid.
    const t = command(parse(telemetryTopic(), bytes('{"heart_rate_bpm": 72}')));
    assert.ok(t.kind === "telemetry");
    assert.deepEqual(t.point.recorded_at, new Date("2026-11-28T10:00:00Z"));
  });

  it("says it came over MQTT when it carries no raw_payload, or an empty one", () => {
    for (const raw of ['{"heart_rate_bpm": 72}', '{"heart_rate_bpm": 72, "raw_payload": {}}']) {
      const t = command(parse(telemetryTopic(), bytes(raw)));
      assert.deepEqual(t.kind === "telemetry" && t.point.raw_payload, { source: "mqtt" }, raw);
    }
  });

  it("is dropped when unreadable, rather than stored", () => {
    // Nothing to store, so nothing to do: the opposite call from an SOS.
    assert.deepEqual(parse(telemetryTopic(), bytes("not json")), {
      ok: false,
      reason: "invalid_payload",
    });
    assert.equal(parse(telemetryTopic(), bytes('"a string"')).ok, false);
  });

  it("is dropped when out of range", () => {
    const result = parse(telemetryTopic(), bytes('{"heart_rate_bpm": 400}'));
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.reason, "invalid_point");
  });

  it("is dropped when the payload names a different device", () => {
    const raw = bytes(`{"device_id": "${OTHER_ID}", "heart_rate_bpm": 72}`);
    assert.deepEqual(parse(telemetryTopic(), raw), { ok: false, reason: "device_id_mismatch" });
  });

  it("is kept when the payload agrees with the topic", () => {
    const raw = bytes(`{"device_id": "${DEVICE_ID}", "heart_rate_bpm": 72}`);
    assert.equal(command(parse(telemetryTopic(), raw)).kind, "telemetry");
  });
});

describe("the topic", () => {
  for (const topic of [
    `shravaan/devices/${DEVICE_ID}/unknown`,
    `shravaan/devices/${DEVICE_ID}`,
    `other/devices/${DEVICE_ID}/sos`,
    `shravaan/devices/${DEVICE_ID}/sos/extra`,
    "",
  ]) {
    it(`refuses ${JSON.stringify(topic)}, outside the contract`, () => {
      assert.deepEqual(parse(topic, bytes("{}")), {
        ok: false,
        reason: "invalid_topic",
        detail: topic,
      });
    });
  }

  it("refuses a device id that is not a UUID", () => {
    assert.equal(!parse("shravaan/devices/not-a-uuid/sos", bytes("{}")).ok, true);
  });
});
