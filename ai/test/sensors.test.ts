/**
 * The device's sensors: the store that keeps a day of them, and the
 * capability that files `telemetry` and serves it to the phone.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { registerCapabilities } from "../src/capabilities/register.ts";
import { motionOf, plausibleValues, sensorsCapability } from "../src/capabilities/sensors.ts";
import { SensorReadings } from "../src/store/sensor-readings.ts";
import { validateArgs } from "../src/tools/registry.ts";
import { fakeHost, invocation, testConfig } from "./helpers.ts";

const T0 = Date.UTC(2026, 10, 25, 9, 0, 0);

function clock(start = T0) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("SensorReadings", () => {
  it("knows nothing about somebody who never reported", () => {
    const c = clock();
    const store = new SensorReadings({ now: c.now });
    assert.deepEqual(store.read("nobody"), {
      now: T0,
      last_seen_at: null,
      latest: null,
      motion: null,
      minutes: [],
    });
  });

  it("keeps the newest report as sent, and each minute as a mean of what was measured in it", () => {
    const c = clock();
    const store = new SensorReadings({ now: c.now });
    store.record("u", { heart_rate_bpm: 70, temperature_c: 36.1 });
    c.advance(2_000);
    store.record("u", { heart_rate_bpm: 75 });

    const read = store.read("u");
    assert.equal(read.last_seen_at, T0 + 2_000);
    // The newest message had no temperature: now, there is none.
    assert.deepEqual(read.latest, {
      at: T0 + 2_000,
      heart_rate_bpm: 75,
      spo2_percent: null,
      pulse_rate_bpm: null,
      temperature_c: null,
    });
    assert.deepEqual(read.minutes, [
      {
        t: T0,
        heart_rate_bpm: 72.5,
        spo2_percent: null,
        pulse_rate_bpm: null,
        // A mean of the one reading the minute had, not of it and a missing one.
        temperature_c: 36.1,
      },
    ]);
  });

  it("starts a new minute when the clock crosses one", () => {
    const c = clock();
    const store = new SensorReadings({ now: c.now });
    store.record("u", { spo2_percent: 97 });
    c.advance(60_000);
    store.record("u", { spo2_percent: 95 });
    assert.deepEqual(
      store.read("u").minutes.map((m) => [m.t, m.spo2_percent]),
      [
        [T0, 97],
        [T0 + 60_000, 95],
      ],
    );
  });

  it("counts a report with nothing measured as heard from, and files no minute for it", () => {
    const c = clock();
    const store = new SensorReadings({ now: c.now });
    store.record("u", {});
    const read = store.read("u");
    assert.equal(read.last_seen_at, T0);
    assert.equal(read.latest?.heart_rate_bpm, null);
    assert.deepEqual(read.minutes, []);
  });

  it("forgets minutes older than a day", () => {
    const c = clock();
    const store = new SensorReadings({ now: c.now });
    store.record("u", { heart_rate_bpm: 70 });
    c.advance(24 * 60 * 60_000 + 60_000);
    assert.deepEqual(store.read("u").minutes, []);
  });

  it("holds a bounded number of people, and lets go of the one heard from least recently", () => {
    const store = new SensorReadings({ maxPeople: 2 });
    store.record("a", { heart_rate_bpm: 70 });
    store.record("b", { heart_rate_bpm: 71 });
    store.record("a", { heart_rate_bpm: 72 });
    store.record("c", { heart_rate_bpm: 73 });
    assert.equal(store.read("b").last_seen_at, null);
    assert.notEqual(store.read("a").last_seen_at, null);
    assert.notEqual(store.read("c").last_seen_at, null);
  });

  it("keeps people apart", () => {
    const store = new SensorReadings();
    store.record("a", { heart_rate_bpm: 70 });
    assert.equal(store.read("b").latest, null);
  });
});

describe("plausibleValues", () => {
  it("drops what no person has, by the safety service's own ingest limits", () => {
    assert.deepEqual(
      plausibleValues({
        type: "telemetry",
        heart_rate_bpm: 0,
        spo2_percent: 104,
        pulse_rate_bpm: 64,
        temperature_c: 36.6,
      }),
      { pulse_rate_bpm: 64, temperature_c: 36.6 },
    );
  });
});

describe("sensors capability", () => {
  it("is off unless a deployment turns it on, and then there is nothing to read", () => {
    const wiring = registerCapabilities(testConfig(), undefined, {
      capabilities: [sensorsCapability],
    });
    assert.deepEqual(wiring.unconfigured, ["sensors"]);
    assert.deepEqual(wiring.telemetryHandlers, []);
  });

  it("files telemetry under the admitted person and serves it back to them only", async () => {
    const c = clock();
    const wiring = registerCapabilities(
      testConfig({ deviceSensors: { enabled: true } }),
      undefined,
      { capabilities: [sensorsCapability], now: c.now },
    );
    const report = wiring.reports[0];
    assert.ok(report);
    assert.equal(report.registered, true);
    assert.deepEqual(report.tools, []);
    assert.deepEqual(
      (report.routes ?? []).map((r) => `${r.method} ${r.path}`),
      ["GET readings", "GET status"],
    );

    const [handle] = wiring.telemetryHandlers;
    assert.ok(handle);
    handle("u-amma", { type: "telemetry", heart_rate_bpm: 68, spo2_percent: 300 });

    const route = report.routes?.[0];
    assert.ok(route);
    const mine = await route.handler({ uid: "u-amma", deviceId: null }, {});
    assert.ok(mine.ok);
    assert.equal(mine.body["last_seen_at"], T0);
    assert.deepEqual(mine.body["latest"], {
      at: T0,
      heart_rate_bpm: 68,
      spo2_percent: null,
      pulse_rate_bpm: null,
      temperature_c: null,
    });

    const someoneElse = await route.handler({ uid: "u-other", deviceId: null }, {});
    assert.ok(someoneElse.ok);
    assert.equal(someoneElse.body["latest"], null);
  });

  it("reports telemetry heartbeat freshness without exposing sensor readings", async () => {
    const c = clock();
    const wiring = registerCapabilities(
      testConfig({ deviceSensors: { enabled: true } }),
      undefined,
      { capabilities: [sensorsCapability], now: c.now },
    );
    const report = wiring.reports[0];
    const statusRoute = report?.routes?.find((route) => route.path === "status");
    const [handle] = wiring.telemetryHandlers;
    assert.ok(statusRoute);
    assert.ok(handle);

    const neverSeen = await statusRoute.handler({ uid: "u", deviceId: null }, {});
    assert.ok(neverSeen.ok);
    assert.deepEqual(neverSeen.body, {
      status: "never_seen",
      connected: false,
      last_seen_at: null,
      age_ms: null,
      stale_after_ms: 10_000,
    });

    handle("u", { type: "telemetry" });
    const connected = await statusRoute.handler({ uid: "u", deviceId: null }, {});
    assert.ok(connected.ok);
    assert.deepEqual(connected.body, {
      status: "connected",
      connected: true,
      last_seen_at: T0,
      age_ms: 0,
      stale_after_ms: 10_000,
    });

    c.advance(10_000);
    const atBoundary = await statusRoute.handler({ uid: "u", deviceId: null }, {});
    assert.ok(atBoundary.ok);
    assert.equal(atBoundary.body["status"], "connected");
    assert.equal(atBoundary.body["age_ms"], 10_000);

    c.advance(1);
    const stale = await statusRoute.handler({ uid: "u", deviceId: null }, {});
    assert.ok(stale.ok);
    assert.equal(stale.body["status"], "stale");
    assert.equal(stale.body["connected"], false);
    assert.equal(stale.body["age_ms"], 10_001);
  });

  it("does not register device_readings by default, and puts nothing in the session", () => {
    const wiring = registerCapabilities(
      testConfig({ deviceSensors: { enabled: true } }),
      undefined,
      { capabilities: [sensorsCapability] },
    );
    assert.equal(wiring.tools.get("device_readings"), undefined);
    assert.deepEqual(wiring.reports[0]?.tools, []);
    assert.deepEqual(wiring.contributions, {}, "readings never reach a prompt by contribution");
  });
});

describe("device_readings", () => {
  function wired() {
    const c = clock();
    const wiring = registerCapabilities(
      testConfig({ deviceSensors: { enabled: true, toolEnabled: true } }),
      undefined,
      { capabilities: [sensorsCapability], now: c.now },
    );
    const tool = wiring.tools.get("device_readings");
    const [handle] = wiring.telemetryHandlers;
    assert.ok(tool, "registered when opted in");
    assert.ok(handle);
    return {
      c,
      wiring,
      handle,
      call: (uid = "u") =>
        tool.handler({}, invocation({ uid, host: fakeHost({ timezone: () => "Asia/Kolkata" }) })),
    };
  }

  it("is registered, named on the report, and contributes nothing to the prompt", () => {
    const { wiring } = wired();
    assert.deepEqual(wiring.reports[0]?.tools, ["device_readings"]);
    assert.equal(wiring.reports[0]?.detail["device_sensors_tool"], "on");
    assert.deepEqual(wiring.contributions, {});
  });

  it("answers the newest fresh frame as numbers, units and a time, and nothing else", async () => {
    const { c, handle, call } = wired();
    handle("u", { type: "telemetry", heart_rate_bpm: 72, spo2_percent: 97 });
    c.advance(3_400);

    const out = await call();
    assert.deepEqual(out, {
      available: true,
      source: "device_estimate",
      // T0 is 09:00 UTC, which is 14:30 in Kolkata.
      received_at: "14:30",
      seconds_ago: 3,
      readings: [
        { kind: "heart_rate_bpm", value: 72, unit: "bpm" },
        { kind: "spo2_percent", value: 97, unit: "%" },
      ],
    });
    // deepEqual above already pins every key. Spelled out as well, because
    // this is the line a well-meant "add a status field" would cross.
    const text = JSON.stringify(out);
    for (const key of ["band", "severity", "normal", "trend", "direction", "raw_ir", "minutes"]) {
      assert.equal(text.includes(`"${key}"`), false, `${key} must not reach the model`);
    }
  });

  it("never presents a stale frame as current", async () => {
    const { c, handle, call } = wired();
    handle("u", { type: "telemetry", heart_rate_bpm: 72 });
    c.advance(10_001);
    assert.deepEqual(await call(), { available: false, reason: "device_not_reporting" });
  });

  it("tells a device that has never reported from a finger that is not on the sensor", async () => {
    const { handle, call } = wired();
    assert.deepEqual(await call(), { available: false, reason: "device_not_reporting" });
    handle("u", { type: "telemetry" });
    assert.deepEqual(await call(), { available: false, reason: "nothing_measured" });
  });

  it("answers only for the person in this conversation", async () => {
    const { handle, call } = wired();
    handle("someone-else", { type: "telemetry", heart_rate_bpm: 90 });
    assert.deepEqual(await call("u"), { available: false, reason: "device_not_reporting" });
  });

  it("takes the junk argument object the model invents for a no-argument tool", () => {
    const { wiring } = wired();
    const tool = wiring.tools.get("device_readings");
    assert.ok(tool);
    assert.deepEqual(validateArgs(tool, { "{}": "{}" }), { ok: true });
  });
});

describe("device sensor tool configuration", () => {
  function load(env: Record<string, string>) {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "test-key", ...env };
      return loadConfig();
    } finally {
      process.env = saved;
    }
  }

  it("is off by default and requires device sensor storage when enabled", () => {
    assert.deepEqual(load({}).deviceSensors, { enabled: false, toolEnabled: false });
    assert.throws(
      () => load({ DEVICE_SENSORS_TOOL: "true" }),
      /DEVICE_SENSORS_TOOL=true requires DEVICE_SENSORS_ENABLED=true/,
    );
    assert.deepEqual(
      load({ DEVICE_SENSORS_ENABLED: "true", DEVICE_SENSORS_TOOL: "true" }).deviceSensors,
      { enabled: true, toolEnabled: true },
    );
  });

  it("refuses the old name turned on, rather than booting with the feature silently off", () => {
    assert.throws(
      () => load({ DEVICE_SENSORS_ENABLED: "true", DEVICE_SENSORS_IN_PROMPT: "true" }),
      /DEVICE_SENSORS_IN_PROMPT was renamed DEVICE_SENSORS_TOOL/,
    );
    // Every copy of the old .env.example says =false, which the new default
    // already means. That must keep booting.
    assert.deepEqual(load({ DEVICE_SENSORS_IN_PROMPT: "false" }).deviceSensors, {
      enabled: false,
      toolEnabled: false,
    });
  });
});

describe("motion (MPU-6050)", () => {
  const sample = {
    type: "telemetry" as const,
    accel_x_g: 0.01,
    accel_y_g: -0.02,
    accel_z_g: 1,
    gyro_x_dps: 0.5,
    gyro_y_dps: 0,
    gyro_z_dps: -1.5,
  };

  it("keeps a whole sample and serves it as the newest motion", () => {
    const c = clock();
    const store = new SensorReadings({ now: c.now });
    const motion = motionOf(sample);
    assert.ok(motion);
    store.record("u", {}, motion);
    const record = store.read("u");
    assert.deepEqual(record.motion, {
      at: T0,
      accel_g: { x: 0.01, y: -0.02, z: 1 },
      gyro_dps: { x: 0.5, y: 0, z: -1.5 },
    });
  });

  it("drops a half sample and one the part cannot produce", () => {
    assert.equal(motionOf({ type: "telemetry", accel_x_g: 0, accel_y_g: 0, accel_z_g: 1 }), null);
    assert.equal(motionOf({ ...sample, accel_z_g: 40 }), null);
    assert.equal(motionOf({ ...sample, gyro_x_dps: 5000 }), null);
  });

  it("has no motion for a device that sent none", () => {
    const store = new SensorReadings({ now: clock().now });
    store.record("u", { heart_rate_bpm: 70 });
    assert.equal(store.read("u").motion, null);
  });
});
