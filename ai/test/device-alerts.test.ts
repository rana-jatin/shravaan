/**
 * Device alerts (docs/adr/0018): a device's readings and falls, onto the
 * alert ladder, and the statuses the phone labels.
 *
 * The bands themselves live in `@sp-i/safety` and are tested there; this
 * package may not import them, so the judge below is a stand-in with the same
 * shape. backend/test/device-alerts.test.ts wires the real one.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Motion, Telemetry } from "@sp-i/protocol/device.ts";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { deviceAlertsCapability } from "../src/capabilities/device-alerts.ts";
import { createFallForwarder, fallCapability } from "../src/capabilities/fall.ts";
import { registerCapabilities } from "../src/capabilities/register.ts";
import { sensorsCapability } from "../src/capabilities/sensors.ts";
import { VITALS_COPY } from "../src/copy/vitals.ts";
import { MemoryEscalationStore } from "../src/escalation/memory-escalation-store.ts";
import { EscalationRunner, type EscalationHandler } from "../src/escalation/runner.ts";
import { openEscalation } from "../src/escalation/ladder.ts";
import { t } from "../src/i18n/resolve.ts";
import { SessionRegistry, type LiveSession } from "../src/orchestrator/session-registry.ts";
import type { ScoreResult } from "../src/providers/fall-detector.ts";
import {
  DEVICE_ALERTS_CAPABILITY,
  DeviceAlerts,
  type ReadingJudge,
} from "../src/vitals/device-alerts.ts";
import { testConfig } from "./helpers.ts";

const T0 = Date.UTC(2026, 10, 28, 9, 0, 0);
const MINUTE = 60_000;
const PRINCIPAL = { uid: "u1", deviceId: null };

/** Stand-in bands: a pulse above 180, or SpO₂ below 90, is out. */
const judge: ReadingJudge = (values) => {
  const statuses: Record<string, "in_range" | "out_of_range"> = {};
  const findings: ReturnType<ReadingJudge>["findings"] = [];
  const hr = values["heart_rate_bpm"];
  if (typeof hr === "number") {
    statuses["heart_rate_bpm"] = hr > 180 ? "out_of_range" : "in_range";
    if (hr > 180) {
      findings.push({ metric: "heart_rate_bpm", value: hr, direction: "high", threshold: 180 });
    }
  }
  const spo2 = values["spo2_percent"];
  if (typeof spo2 === "number") {
    statuses["spo2_percent"] = spo2 < 90 ? "out_of_range" : "in_range";
    if (spo2 < 90) {
      findings.push({ metric: "spo2_percent", value: spo2, direction: "low", threshold: 90 });
    }
  }
  return { statuses, findings };
};

function recorder() {
  const lines: Array<{ level: string; msg: string; extra: Record<string, unknown> }> = [];
  return {
    lines,
    log: (level: string, msg: string, extra: Record<string, unknown> = {}) =>
      lines.push({ level, msg, extra }),
  };
}

function harness(over: { sustainMs?: number; cooldownMs?: number } = {}) {
  let clock = T0;
  const store = new MemoryEscalationStore();
  const r = recorder();
  const alerts = new DeviceAlerts({
    judge,
    escalations: store,
    now: () => clock,
    log: r.log,
    sustainMs: over.sustainMs ?? 10_000,
    cooldownMs: over.cooldownMs ?? 15 * MINUTE,
  });
  return {
    alerts,
    store,
    lines: r.lines,
    now: () => clock,
    advance: (ms: number) => (clock += ms),
    /** `n` frames two seconds apart, each sent at the current time, then wait for any write. */
    async frames(values: Record<string, number | null>, n: number): Promise<void> {
      for (let i = 0; i < n; i++) {
        alerts.observeReadings("u1", values);
        clock += 2000;
      }
      await alerts.settle("u1");
    },
  };
}

describe("a reading that goes out of range", () => {
  it("opens nothing until it has stayed out for the sustain time", async () => {
    const h = harness();
    // Frames at 0, 2, 4, 6 and 8 seconds: eight seconds out, not ten.
    await h.frames({ heart_rate_bpm: 195 }, 5);
    assert.deepEqual(await h.store.open(), []);
    // The sixth, at ten seconds.
    await h.frames({ heart_rate_bpm: 195 }, 1);
    assert.equal((await h.store.open()).length, 1);
  });

  it("opens one anomaly, with what was out, dated from when it went out", async () => {
    const h = harness();
    await h.frames({ heart_rate_bpm: 195, spo2_percent: 97 }, 6);
    const [record] = await h.store.open();
    assert.ok(record);
    assert.equal(record.uid, "u1");
    assert.equal(record.capability, DEVICE_ALERTS_CAPABILITY);
    assert.equal(record.payload["alert_type"], "anomaly");
    assert.equal(record.payload["observed_at"], new Date(T0).toISOString());
    assert.deepEqual(record.payload["readings"], [
      { metric: "heart_rate_bpm", value: 195, direction: "high", threshold: 180 },
    ]);
    // Due when it opened, so the ladder's give-up clock starts now.
    assert.equal(record.dueAt, new Date(T0 + 10_000).toISOString());
  });

  it("starts the count again when a frame is back in range", async () => {
    const h = harness();
    await h.frames({ heart_rate_bpm: 195 }, 4);
    await h.frames({ heart_rate_bpm: 120 }, 1);
    await h.frames({ heart_rate_bpm: 195 }, 4);
    assert.deepEqual(await h.store.open(), []);
  });

  it("starts the count again when a frame measured nothing, as a lifted finger does", async () => {
    const h = harness();
    await h.frames({ heart_rate_bpm: 195 }, 4);
    await h.frames({ heart_rate_bpm: null }, 1);
    await h.frames({ heart_rate_bpm: 195 }, 4);
    assert.deepEqual(await h.store.open(), []);
  });

  it("opens one ladder for one episode, however long it lasts", async () => {
    const h = harness();
    await h.frames({ heart_rate_bpm: 195 }, 60);
    assert.equal((await h.store.open()).length, 1);
    assert.equal(h.lines.filter((l) => l.msg.startsWith("device alert")).length, 1);
  });

  it("waits out the cooldown after a ladder ends, then opens again", async () => {
    const h = harness();
    await h.frames({ heart_rate_bpm: 195 }, 6);
    const [first] = await h.store.open();
    assert.ok(first);
    // The person answered and the ladder closed.
    await h.store.remove(first.id);

    await h.frames({ heart_rate_bpm: 195 }, 30); // a minute more: inside the cooldown
    assert.deepEqual(await h.store.open(), []);

    h.advance(15 * MINUTE);
    await h.frames({ heart_rate_bpm: 195 }, 1);
    const [second] = await h.store.open();
    assert.ok(second);
    assert.notEqual(second.id, first.id);
    // Still the same run, so the family message says when it went out.
    assert.equal(second.payload["observed_at"], new Date(T0).toISOString());
  });

  it("logs which reading, and never its value", async () => {
    const h = harness();
    await h.frames({ heart_rate_bpm: 195 }, 6);
    const line = h.lines.find((l) => l.msg === "device alert: a reading out of range");
    assert.deepEqual(line?.extra["metrics"], ["heart_rate_bpm"]);
    assert.ok(!JSON.stringify(line).includes("195"));
  });
});

describe("a fall", () => {
  it("opens at once, dated when it happened", async () => {
    const h = harness();
    h.alerts.observeFall("u1", T0 - 1500, "fall-1");
    await h.alerts.settle("u1");
    const [record] = await h.store.open();
    assert.equal(record?.payload["alert_type"], "fall");
    assert.equal(record?.payload["observed_at"], new Date(T0 - 1500).toISOString());
    assert.deepEqual(record?.payload["readings"], []);
  });

  it("folds a second fall into the ladder the first one opened", async () => {
    // The model reports adjacent windows of one fall as more than one.
    const h = harness();
    h.alerts.observeFall("u1", T0, "fall-1");
    h.alerts.observeFall("u1", T0 + 500, "fall-2");
    await h.alerts.settle("u1");
    assert.equal((await h.store.open()).length, 1);
  });

  it("is its own kind: a fall and a reading are asked about separately", async () => {
    const h = harness();
    await h.frames({ heart_rate_bpm: 195 }, 6);
    h.alerts.observeFall("u1", h.now(), "fall-1");
    await h.alerts.settle("u1");
    const kinds = (await h.store.open()).map((r) => r.payload["alert_type"]).sort();
    assert.deepEqual(kinds, ["anomaly", "fall"]);
  });

  it("keeps people apart", async () => {
    const h = harness();
    h.alerts.observeFall("u1", T0, "fall-1");
    h.alerts.observeFall("u2", T0, "fall-2");
    await Promise.all([h.alerts.settle("u1"), h.alerts.settle("u2")]);
    assert.equal((await h.store.open()).length, 2);
  });

  it("says so loudly when the record cannot be written, and does not throw", async () => {
    const r = recorder();
    const store = new MemoryEscalationStore();
    store.put = async () => {
      throw new Error("disk full");
    };
    const alerts = new DeviceAlerts({
      judge,
      escalations: store,
      now: () => T0,
      log: r.log,
      sustainMs: 0,
      cooldownMs: MINUTE,
    });
    alerts.observeFall("u1", T0, "fall-1");
    await alerts.settle("u1");
    assert.equal(r.lines.at(-1)?.level, "error");
    assert.match(r.lines.at(-1)?.msg ?? "", /NOT opened/);
  });
});

describe("what the phone's banner reads", () => {
  it("names the readings, never their values, and says when the family was told", async () => {
    const h = harness();
    await h.frames({ heart_rate_bpm: 195 }, 6);
    const [record] = await h.store.open();
    assert.ok(record);
    assert.deepEqual(await h.alerts.open("u1"), [
      {
        id: record.id,
        kind: "anomaly",
        observed_at: new Date(T0).toISOString(),
        stage: "pending",
        family_told: false,
        metrics: ["heart_rate_bpm"],
      },
    ]);
    await h.store.put({ ...record, stage: "escalated" });
    const [told] = await h.alerts.open("u1");
    assert.equal(told?.family_told, true);
    assert.ok(!JSON.stringify(await h.alerts.open("u1")).includes("195"));
  });

  it("lists only its own records, not a safety-service alert's", async () => {
    const h = harness();
    await h.store.put(
      openEscalation(
        {
          uid: "u1",
          capability: "vitals",
          scheduleId: "alert-1",
          dueAt: new Date(T0),
          payload: { alert_type: "fall" },
        },
        new Date(T0),
      ),
    );
    assert.deepEqual(await h.alerts.open("u1"), []);
  });
});

// ---------------------------------------------------------------------------
// The wiring
// ---------------------------------------------------------------------------

describe("DEVICE_ALERTS_ENABLED", () => {
  function load(env: Record<string, string>) {
    const saved = process.env;
    try {
      process.env = { SARVAM_API_KEY: "test-key", ...env };
      return loadConfig();
    } finally {
      process.env = saved;
    }
  }

  it("is off by default, and refuses to boot without the readings it would judge", () => {
    assert.deepEqual(load({}).deviceAlerts, {
      enabled: false,
      sustainSeconds: 10,
      cooldownMinutes: 15,
    });
    assert.throws(
      () => load({ DEVICE_ALERTS_ENABLED: "true" }),
      /DEVICE_ALERTS_ENABLED=true requires DEVICE_SENSORS_ENABLED=true/,
    );
    assert.equal(
      load({ DEVICE_ALERTS_ENABLED: "true", DEVICE_SENSORS_ENABLED: "true" }).deviceAlerts.enabled,
      true,
    );
  });

  it("refuses a sustain or cooldown outside its range", () => {
    const on = { DEVICE_ALERTS_ENABLED: "true", DEVICE_SENSORS_ENABLED: "true" };
    assert.throws(() => load({ ...on, DEVICE_ALERT_SUSTAIN_SECONDS: "-1" }), /SUSTAIN/);
    assert.throws(() => load({ ...on, DEVICE_ALERT_COOLDOWN_MINUTES: "0" }), /COOLDOWN/);
  });
});

function wire(opts: { enabled?: boolean; judge?: ReadingJudge | undefined } = {}) {
  const escalations = new MemoryEscalationStore();
  const sessions = new SessionRegistry();
  let clock = T0;
  const r = recorder();
  const cfg = testConfig({
    deviceSensors: { enabled: true },
    deviceAlerts: { enabled: opts.enabled ?? true, sustainSeconds: 0 },
    emergency: { contacts: "Aman <a@x.invalid>" },
    mail: { from: "d@x.invalid", transport: "smtp" },
  });
  const wiring = registerCapabilities(cfg, r.log, {
    capabilities: [sensorsCapability, deviceAlertsCapability],
    escalations,
    sessions,
    now: () => clock,
    judge: "judge" in opts ? opts.judge : judge,
  });
  const route = (capability: string, path: string) => {
    const found = wiring.reports
      .find((rep) => rep.name === capability)
      ?.routes?.find((rt) => rt.path === path);
    assert.ok(found, `${capability} has no ${path} route`);
    return found;
  };
  const telemetry = (reading: Omit<Telemetry, "type">) => {
    for (const h of wiring.telemetryHandlers) h("u1", { type: "telemetry", ...reading });
  };
  return {
    wiring,
    escalations,
    sessions,
    lines: r.lines,
    route,
    telemetry,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
  };
}

describe("the sensors capability, judged", () => {
  it("labels each newest reading on the readings route", async () => {
    const w = wire();
    w.telemetry({ heart_rate_bpm: 195, spo2_percent: 97 });
    const reply = await w.route("sensors", "readings").handler(PRINCIPAL, {});
    assert.ok(reply.ok);
    assert.deepEqual(reply.body["statuses"], {
      heart_rate_bpm: "out_of_range",
      spo2_percent: "in_range",
    });
  });

  it("labels nothing, and adds no field, when the feature is off", async () => {
    const w = wire({ enabled: false });
    w.telemetry({ heart_rate_bpm: 195 });
    const reply = await w.route("sensors", "readings").handler(PRINCIPAL, {});
    assert.ok(reply.ok);
    assert.equal("statuses" in reply.body, false);
    assert.deepEqual(await w.escalations.open(), []);
  });

  it("opens a ladder from telemetry, and the banner route lists it", async () => {
    const w = wire();
    w.telemetry({ heart_rate_bpm: 195 });
    // The open runs behind the telemetry handler; give it a turn.
    await new Promise((r) => setImmediate(r));
    const open = await w.escalations.open();
    assert.equal(open.length, 1);
    const reply = await w.route(DEVICE_ALERTS_CAPABILITY, "open").handler(PRINCIPAL, {});
    assert.ok(reply.ok);
    const body = reply.body as { now: number; alerts: Array<{ kind: string }> };
    assert.equal(body.now, w.now());
    assert.deepEqual(
      body.alerts.map((a) => a.kind),
      ["anomaly"],
    );
  });

  it("refuses to register device alerts, out loud, when no judge was handed in", () => {
    const w = wire({ judge: undefined });
    const report = w.wiring.reports.find((r) => r.name === DEVICE_ALERTS_CAPABILITY);
    assert.equal(report?.registered, false);
    assert.ok(w.lines.some((l) => l.level === "error" && /NOT registered/.test(l.msg)));
    assert.equal(w.wiring.escalationHandlers.has(DEVICE_ALERTS_CAPABILITY), false);
  });
});

/** A LiveSession that records what it was asked to say. */
function fakeSession(): LiveSession & { said: string[] } {
  const said: string[] = [];
  return {
    sid: "s1",
    uid: "u1",
    closed: false,
    said,
    state: { turn_no: 3, last_activity_at: new Date(T0).toISOString() } as any,
    speakProactively: async (speech: { text: (language: string) => string }) => {
      said.push(speech.text("hi-IN"));
      return { spoken: true };
    },
  } as unknown as LiveSession & { said: string[] };
}

describe("a device alert, from the reading to the family", () => {
  it("asks with the vitals copy, never a number, and tells the family when nobody answers", async () => {
    const w = wire();
    const session = fakeSession();
    w.sessions.add(session);
    w.telemetry({ heart_rate_bpm: 195 });
    await new Promise((r) => setImmediate(r));

    const handler = w.wiring.escalationHandlers.get(DEVICE_ALERTS_CAPABILITY);
    assert.ok(handler);
    const notices: string[] = [];
    const watched: EscalationHandler = {
      ...handler,
      notify: async (record) => {
        notices.push(String(record.payload["alert_type"]));
        return { delivered: true };
      },
    };
    const runner = new EscalationRunner({
      store: w.escalations,
      handlers: new Map([[DEVICE_ALERTS_CAPABILITY, watched]]),
      now: w.now,
    });

    await runner.sweep(); // asks
    assert.deepEqual(session.said, [t(VITALS_COPY, "ask_reading", "hi-IN")]);
    assert.ok(!/\d/.test(session.said[0]!), "the device never says the number");

    w.advance(2 * MINUTE + 1000);
    await runner.sweep(); // asks again
    assert.deepEqual(notices, []);

    w.advance(3 * MINUTE + 1000);
    await runner.sweep(); // nobody answered: the family
    assert.deepEqual(notices, ["anomaly"]);
    const reply = await w.route(DEVICE_ALERTS_CAPABILITY, "open").handler(PRINCIPAL, {});
    assert.ok(reply.ok);
    const [shown] = (reply.body as { alerts: Array<{ family_told: boolean }> }).alerts;
    assert.equal(shown?.family_told, true);
  });

  it("closes the ladder when the person answers, and the banner empties", async () => {
    const w = wire();
    const session = fakeSession();
    w.sessions.add(session);
    w.telemetry({ heart_rate_bpm: 195 });
    await new Promise((r) => setImmediate(r));
    const runner = new EscalationRunner({
      store: w.escalations,
      handlers: w.wiring.escalationHandlers,
      now: w.now,
    });
    await runner.sweep(); // asks
    (session.state as any).turn_no = 4; // any reply at all is the answer
    await runner.sweep();
    assert.deepEqual(await w.escalations.open(), []);
  });
});

describe("the fall capability, alerting", () => {
  const FRAME = "AAD4AAAAAAAAAAAA";
  const batch = (seq: number): Motion => ({ type: "motion", seq, hz: 200, frames: FRAME });
  const answer = (agoS: number): ScoreResult => ({
    model: "fall_detector_v1",
    threshold: 0.9,
    restarted: false,
    falls: [{ agoS, window: null, why: null }],
    windows: [],
    trace: null,
  });

  it("hands each detected fall on, with its time and its own id", async () => {
    const r = recorder();
    const told: Array<{ uid: string; at: number; id: string }> = [];
    const fwd = createFallForwarder({
      scorer: { score: async () => answer(1.5) },
      log: r.log,
      now: () => T0,
      onFall: (uid, at, id) => told.push({ uid, at, id }),
    });
    fwd.push({ uid: "u1", connection: "c1" }, batch(0));
    await fwd.settled();

    assert.equal(told.length, 1);
    assert.equal(told[0]?.uid, "u1");
    assert.equal(told[0]?.at, T0 - 1500);
    // The fall's own id (the one its fall-log lines carry), so one fall is
    // one record, and the same fall the phone shows.
    assert.match(told[0]?.id ?? "", /^[0-9a-f-]{36}$/);
    assert.equal(fwd.moments("u1").moments[0]?.at, told[0]?.at);
    const line = r.lines.find((l) => l.msg === "FALL detected");
    assert.match(String(line?.extra["told"]), /alert ladder/);
  });

  it("says at boot that a fall is alerted, when device alerts are on", () => {
    const r = recorder();
    const cfg = testConfig({
      deviceSensors: { enabled: true },
      deviceAlerts: { enabled: true },
      fallDetector: { url: "http://127.0.0.1:8790", logPath: null },
    });
    const wiring = registerCapabilities(cfg, r.log, {
      capabilities: [fallCapability, deviceAlertsCapability],
      judge,
    });
    const armed = r.lines.find((l) => l.msg === "fall detection ARMED");
    assert.match(String(armed?.extra["on_a_fall"]), /alert ladder/);
    wiring.dispose();
  });
});
