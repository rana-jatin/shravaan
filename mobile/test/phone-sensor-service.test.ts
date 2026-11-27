/**
 * The Health tab's phone feed, against a fake accelerometer, battery, storage
 * and clock. What it must never do is the point of most of these: claim a
 * vital, call an unwatched hour still, or say it is counting when nothing is
 * arriving.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PhoneSensorService,
  type MotionAccess,
  type MotionSource,
} from "../src/services/phoneSensorService.ts";
import type { MotionSample } from "../src/services/steps.ts";
import { trace } from "./traces.ts";

/** 09:00 local on a fixed day, so hours are known. */
const NINE = new Date(2026, 10, 10, 9, 0, 0).getTime();

function harness(
  opts: { needsPermission?: boolean; supported?: boolean; answer?: MotionAccess } = {},
) {
  let now = NINE;
  let onSample: ((s: MotionSample) => void) | null = null;
  let watch: (() => void) | null = null;
  const stored = new Map<string, string>();
  const storage = {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
  };
  const motion: MotionSource = {
    supported: opts.supported ?? true,
    needsPermission: opts.needsPermission ?? false,
    request: async () => opts.answer ?? "granted",
    subscribe: (fn) => {
      onSample = fn;
      return () => {
        onSample = null;
      };
    },
  };
  const make = (battery: number | null = 0.42) =>
    new PhoneSensorService({
      motion,
      battery: async () => battery,
      storage,
      now: () => now,
      every: (_ms, fn) => {
        watch = fn;
        return () => {
          watch = null;
        };
      },
    });
  return {
    make,
    storage: stored,
    listening: () => onSample !== null,
    /** Feeds a trace's samples, moving the clock with them. */
    walk(samples: MotionSample[]) {
      for (const s of samples) {
        now = s.t;
        onSample?.(s);
      }
    },
    advance(ms: number) {
      now += ms;
      watch?.();
    },
    now: () => now,
  };
}

const settle = () => new Promise((r) => setImmediate(r));

describe("the phone as the Health tab's feed", () => {
  it("says it is a phone, and measures no vital at all", async () => {
    const h = harness();
    const phone = h.make();
    phone.start();
    h.walk(trace({ seconds: 2, start: NINE }));
    await phone.refresh();

    const state = phone.getState();
    assert.equal(state.source, "phone");
    assert.equal(state.status, "connected");
    assert.equal(state.loading, false);
    assert.deepEqual(state.availability, { temperature: false, sleep: false, steps: true });
    assert.equal(state.scripted, false);
    const snap = state.snapshot!;
    for (const vital of [
      "heartRate",
      "spo2",
      "pulseRate",
      "sleepDuration",
      "sleepQuality",
    ] as const) {
      assert.equal(snap[vital], null, vital);
    }
    assert.equal(snap.temperature, undefined);
    assert.equal(state.anomaly, null);
    assert.deepEqual(phone.series("heartRate").points, []);
    assert.deepEqual(phone.sleepNights(7), new Array(7).fill(null));
    assert.equal(phone.lastNight(), null);
    assert.deepEqual(phone.trends(), []);
  });

  it("counts a walk into today's steps", async () => {
    const h = harness();
    const phone = h.make();
    phone.start();
    h.walk(trace({ seconds: 60, stepHz: 1.8, start: NINE }));
    await phone.refresh();

    const steps = phone.getState().snapshot!.steps;
    assert.ok(Math.abs(steps - 108) <= 3, `counted ${steps}`);
    assert.equal(phone.activity("today").today.steps, steps);
  });

  it("calls an hour it was not listening in unknown, not still", async () => {
    const h = harness();
    const phone = h.make();
    phone.start();
    h.walk(trace({ seconds: 30, stepHz: 1.8, start: NINE }));
    await phone.refresh();

    const hourly = phone.activity("today").today.hourly;
    assert.equal(hourly[8], null, "before the app was opened");
    assert.ok((hourly[9] ?? 0) > 0, "the hour it walked in");
    assert.equal(hourly[10], null, "an hour still to come");
  });

  it("waits for a tap where the phone asks first, and listens once allowed", async () => {
    const h = harness({ needsPermission: true });
    const phone = h.make();
    phone.start();
    assert.equal(phone.getState().status, "no-device");
    assert.equal(h.listening(), false, "nothing is read before the person says so");

    await phone.reconnect();
    assert.equal(h.listening(), true);
    h.walk(trace({ seconds: 1, start: h.now() }));
    assert.equal(phone.getState().status, "connected");
  });

  it("stays off when the person says no", async () => {
    const h = harness({ needsPermission: true, answer: "denied" });
    const phone = h.make();
    phone.start();
    await phone.reconnect();
    assert.equal(phone.getState().status, "no-device");
    assert.equal(h.listening(), false);
  });

  it("is no device on a browser with no motion events, and does not wait to say so", () => {
    const h = harness({ supported: false });
    const phone = h.make();
    phone.start();
    assert.equal(phone.getState().status, "no-device");
    assert.equal(phone.getState().loading, false);
    assert.equal(phone.getState().snapshot, null);
  });

  it("gives up on a browser that has the event and never fires it", () => {
    const h = harness();
    const phone = h.make();
    phone.start();
    assert.equal(phone.getState().status, "syncing");
    h.advance(2000);
    assert.equal(phone.getState().status, "syncing");
    h.advance(3000);
    assert.equal(phone.getState().status, "no-device");
  });

  it("is paused when the sensor goes quiet, and counting again when it comes back", () => {
    const h = harness();
    const phone = h.make();
    phone.start();
    h.walk(trace({ seconds: 1, start: NINE }));
    h.advance(5000);
    assert.equal(phone.getState().status, "disconnected");
    h.walk(trace({ seconds: 1, start: h.now() + 10 }));
    assert.equal(phone.getState().status, "connected");
  });

  it("keeps today's count across a reload", async () => {
    const h = harness();
    const first = h.make();
    first.start();
    h.walk(trace({ seconds: 30, stepHz: 1.8, start: NINE }));
    first.stop();

    const second = h.make();
    assert.ok(h.storage.size > 0);
    assert.equal(second.activity("today").today.steps, first.activity("today").today.steps);
    assert.ok(second.activity("today").today.steps > 40);
  });

  it("reports the phone's battery where the browser says it, and no row where it does not", async () => {
    const h = harness();
    const withBattery = h.make(0.42);
    withBattery.start();
    await settle();
    await withBattery.refresh();
    assert.equal(withBattery.getState().batteryPercent, 42);

    const without = h.make(null);
    without.start();
    await without.refresh();
    assert.equal("batteryPercent" in without.getState(), false);
  });
});
