/**
 * The Health tab's device feed, against a fake readings route and clock. Most
 * of these are about what it must not claim: a device that is not there, a
 * reading it did not take, or steps it cannot count.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DeviceSensorService,
  parseAlerts,
  parseFall,
  parseReadings,
} from "../src/services/deviceSensorService.ts";

/** 09:00 local on a fixed day, so the day's slots are known. */
const NINE = new Date(2026, 10, 25, 9, 0, 0).getTime();

type Wire = Record<
  "heart_rate_bpm" | "spo2_percent" | "pulse_rate_bpm" | "temperature_c",
  number | null
>;

function nothing(): Wire {
  return { heart_rate_bpm: null, spo2_percent: null, pulse_rate_bpm: null, temperature_c: null };
}

/** What the route answers, on a server whose clock is `skew` ahead of the phone's. */
function body(
  phoneNow: number,
  opts: {
    skew?: number;
    lastSeenAgo?: number | null;
    latest?: Partial<Wire>;
    minutes?: Array<{ ago: number } & Partial<Wire>>;
  } = {},
) {
  const serverNow = phoneNow + (opts.skew ?? 0);
  const seen = opts.lastSeenAgo === undefined ? 1000 : opts.lastSeenAgo;
  return {
    now: serverNow,
    last_seen_at: seen === null ? null : serverNow - seen,
    latest: seen === null ? null : { at: serverNow - seen, ...nothing(), ...opts.latest },
    minutes: (opts.minutes ?? []).map(({ ago, ...values }) => ({
      t: serverNow - ago,
      ...nothing(),
      ...values,
    })),
  };
}

function harness(answer: () => unknown) {
  let now = NINE;
  const warnings: string[] = [];
  const service = new DeviceSensorService({
    fetchReadings: async () => {
      const a = answer();
      if (a instanceof Error) throw a;
      return a;
    },
    now: () => now,
    every: () => () => {},
    warn: (m) => warnings.push(m),
  });
  return {
    service,
    warnings,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("DeviceSensorService", () => {
  it("is a real band to the screen, with no ⋮ menu, no steps and no sleep", () => {
    const h = harness(() => body(NINE));
    const state = h.service.getState();
    assert.equal(state.source, "band");
    assert.equal(state.scripted, false);
    assert.equal(state.loading, true);
    assert.deepEqual(state.availability, { temperature: false, sleep: false, steps: false });
  });

  it("shows the newest reading as measured, and a missing one as missing", async () => {
    const h = harness(() => body(NINE, { latest: { heart_rate_bpm: 72, spo2_percent: 97 } }));
    await h.service.refresh();
    const state = h.service.getState();
    assert.equal(state.status, "connected");
    assert.equal(state.loading, false);
    assert.equal(state.snapshot?.heartRate, 72);
    assert.equal(state.snapshot?.spo2, 97);
    assert.equal(state.snapshot?.pulseRate, null);
    assert.equal("temperature" in (state.snapshot ?? {}), false);
    assert.equal(state.anomaly, null);
  });

  it("says no device when nothing has ever reported, and draws no history", async () => {
    const h = harness(() => body(NINE, { lastSeenAgo: null }));
    await h.service.refresh();
    assert.equal(h.service.getState().status, "no-device");
    assert.equal(h.service.getState().snapshot, null);
    assert.deepEqual(h.service.series("heartRate", "today").points, []);
  });

  it("calls a device quiet for more than ten seconds disconnected", async () => {
    const h = harness(() => body(NINE, { lastSeenAgo: 30_000, latest: { heart_rate_bpm: 70 } }));
    await h.service.refresh();
    assert.equal(h.service.getState().status, "disconnected");
    // The last reading stays on screen, aged by the header.
    assert.equal(h.service.getState().snapshot?.heartRate, 70);
  });

  it("measures age on the server's clock, so a phone a minute out still says connected", async () => {
    const h = harness(() => body(NINE, { skew: 60_000, lastSeenAgo: 2000 }));
    await h.service.refresh();
    const state = h.service.getState();
    assert.equal(state.status, "connected");
    assert.equal(state.lastSyncedAt, NINE - 2000);
  });

  it("is not connected when the server cannot be read, and says why once", async () => {
    const h = harness(() => new Error("HTTP 404"));
    await h.service.refresh();
    await h.service.refresh();
    assert.equal(h.service.getState().status, "disconnected");
    assert.equal(h.service.getState().loading, false);
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0] ?? "", /HTTP 404.*DEVICE_SENSORS_ENABLED/);
  });

  it("refuses an answer that is not the route's, rather than showing it", () => {
    assert.equal(parseReadings({ latest: { heart_rate_bpm: 70 } }, NINE), null);
    assert.equal(parseReadings("ok", NINE), null);
  });

  it("knows the device has a thermometer from anything it measured today", async () => {
    const h = harness(() => body(NINE, { minutes: [{ ago: 5 * 60_000, temperature_c: 36.4 }] }));
    await h.service.refresh();
    assert.equal(h.service.getState().availability.temperature, true);
  });

  it("draws today from the first reading, a quarter hour at a time, with gaps where none came", async () => {
    const h = harness(() =>
      body(NINE, {
        minutes: [
          // 08:00 and 08:05: one slot, averaged.
          { ago: 60 * 60_000, heart_rate_bpm: 70 },
          { ago: 55 * 60_000, heart_rate_bpm: 74 },
          // 08:45: three slots later.
          { ago: 15 * 60_000, heart_rate_bpm: 80, spo2_percent: 96 },
        ],
      }),
    );
    await h.service.refresh();
    const series = h.service.series("heartRate", "today");
    assert.deepEqual(
      series.points.map((p) => p.value),
      // 08:00, 08:15, 08:30, 08:45, and 09:00 still empty.
      [72, null, null, 80, null],
    );
    assert.equal(series.min, 72);
    assert.equal(series.max, 80);
    assert.equal(series.average, 76);
    assert.equal(series.unit, "bpm");
    assert.equal(series.gaps.length, 2);

    // A metric measured once starts where it was measured.
    assert.deepEqual(
      h.service.series("spo2", "today").points.map((p) => p.value),
      [96, null],
    );
  });

  it("has no steps, sleep or trends to show, rather than zeros", () => {
    const h = harness(() => body(NINE));
    assert.deepEqual(h.service.activity("today").today.hourly, new Array(24).fill(null));
    assert.equal(h.service.lastNight(), null);
    assert.deepEqual(h.service.sleepNights(3), [null, null, null]);
    assert.deepEqual(h.service.trends(), []);
  });

  it("asks one question at a time", async () => {
    let calls = 0;
    let release: (() => void) | null = null;
    const service = new DeviceSensorService({
      fetchReadings: () => {
        calls += 1;
        return new Promise((resolve) => {
          release = () => resolve(body(NINE));
        });
      },
      now: () => NINE,
      every: () => () => {},
    });
    const first = service.refresh();
    const second = service.refresh();
    assert.equal(calls, 1);
    (release as (() => void) | null)?.();
    await Promise.all([first, second]);
    assert.equal(service.getState().status, "connected");
  });
});

describe("the fall detector on the Health tab", () => {
  /** The fall route's answer, on a server `skew` ahead of the phone. */
  function fallBody(phoneNow: number, opts: { skew?: number; fallsAgo?: number[] } = {}) {
    const serverNow = phoneNow + (opts.skew ?? 0);
    return {
      now: serverNow,
      state: "watching",
      model: "fall_detector_v1",
      last_scored_at: serverNow - 200,
      falls: (opts.fallsAgo ?? []).map((ago) => ({ at: serverNow - ago })),
    };
  }

  function withFall(fall: () => unknown) {
    let now = NINE;
    const warnings: string[] = [];
    const service = new DeviceSensorService({
      fetchReadings: async () => body(now),
      fetchFall: async () => {
        const a = fall();
        if (a instanceof Error) throw a;
        return a;
      },
      now: () => now,
      every: () => () => {},
      warn: (m) => warnings.push(m),
    });
    return { service, warnings, advance: (ms: number) => void (now += ms) };
  }

  it("moves the falls onto this phone's clock, newest first", () => {
    const parsed = parseFall(fallBody(NINE, { skew: 60_000, fallsAgo: [600_000, 5_000] }), NINE);
    assert.deepEqual(parsed, {
      state: "watching",
      model: "fall_detector_v1",
      lastScoredAt: NINE - 200,
      falls: [{ at: NINE - 5_000 }, { at: NINE - 600_000 }],
    });
  });

  it("refuses an answer that is not the route's, rather than showing an empty list", () => {
    assert.equal(parseFall({ now: NINE, state: "fine", falls: [] }, NINE), null);
    assert.equal(parseFall({ now: NINE, state: "watching" }, NINE), null);
    assert.equal(parseFall("watching", NINE), null);
  });

  it("puts the detector's report in the feed, beside the readings", async () => {
    const h = withFall(() => fallBody(NINE, { fallsAgo: [90_000] }));
    await h.service.refresh();
    const fall = h.service.getState().fall;
    assert.equal(fall?.state, "watching");
    assert.deepEqual(fall?.falls, [{ at: NINE - 90_000 }]);
    assert.deepEqual(h.warnings, []);
  });

  it("draws no card when the server runs no detector, and says nothing about it", async () => {
    const h = withFall(() => null); // the route answered 404
    await h.service.refresh();
    assert.equal(h.service.getState().fall, null);
    assert.equal(h.service.getState().status, "connected", "the vitals are not affected");
    assert.deepEqual(h.warnings, []);
  });

  it("draws no card when the route fails, and says why once", async () => {
    const h = withFall(() => new Error("HTTP 500"));
    await h.service.refresh();
    await h.service.refresh();
    assert.equal(h.service.getState().fall, null);
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0] ?? "", /fall detector \(HTTP 500\)/);
  });

  it("has no fall field at all for a feed without the route", async () => {
    const h = harness(() => body(NINE));
    await h.service.refresh();
    assert.ok(!("fall" in h.service.getState()));
  });
});

describe("the server's bands and alerts on the Health tab (docs/adr/0018)", () => {
  /** The alerts route's answer, on a server `skew` ahead of the phone. */
  function alertsBody(
    phoneNow: number,
    alerts: Array<Record<string, unknown> & { ago: number }>,
    skew = 0,
  ) {
    const serverNow = phoneNow + skew;
    return {
      now: serverNow,
      alerts: alerts.map(({ ago, ...rest }) => ({
        observed_at: new Date(serverNow - ago).toISOString(),
        ...rest,
      })),
    };
  }

  function withAlerts(readings: () => unknown, alerts: () => unknown) {
    let now = NINE;
    const warnings: string[] = [];
    const service = new DeviceSensorService({
      fetchReadings: async () => readings(),
      fetchAlerts: async () => {
        const a = alerts();
        if (a instanceof Error) throw a;
        return a;
      },
      now: () => now,
      every: () => () => {},
      warn: (m) => warnings.push(m),
    });
    return { service, warnings, advance: (ms: number) => void (now += ms) };
  }

  it("reads each newest reading's band onto this screen's metrics", () => {
    const parsed = parseReadings(
      {
        ...body(NINE, { latest: { heart_rate_bpm: 72, spo2_percent: 86 } }),
        statuses: { heart_rate_bpm: "in_range", spo2_percent: "out_of_range" },
      },
      NINE,
    );
    assert.deepEqual(parsed?.statuses, { heartRate: "in_range", spo2: "out_of_range" });
  });

  it("knows a server that judges nothing, rather than calling every reading safe", () => {
    assert.equal(parseReadings(body(NINE), NINE)?.statuses, null);
  });

  it("drops a status it does not know, rather than guessing at one", () => {
    const parsed = parseReadings(
      { ...body(NINE), statuses: { heart_rate_bpm: "fine", spo2_percent: "in_range" } },
      NINE,
    );
    assert.deepEqual(parsed?.statuses, { spo2: "in_range" });
  });

  it("puts the statuses in the feed, and none once the server stops sending them", async () => {
    let judged = true;
    const h = withAlerts(
      () =>
        judged
          ? {
              ...body(NINE, { latest: { heart_rate_bpm: 195 } }),
              statuses: { heart_rate_bpm: "out_of_range" },
            }
          : body(NINE, { latest: { heart_rate_bpm: 195 } }),
      () => null,
    );
    await h.service.refresh();
    assert.deepEqual(h.service.getState().statuses, { heartRate: "out_of_range" });
    judged = false;
    await h.service.refresh();
    assert.deepEqual(h.service.getState().statuses, {});
  });

  it("moves alerts onto this phone's clock, newest first, names only", () => {
    const parsed = parseAlerts(
      alertsBody(
        NINE,
        [
          {
            id: "a",
            kind: "anomaly",
            stage: "reminded",
            family_told: false,
            metrics: ["spo2_percent"],
            ago: 600_000,
          },
          { id: "f", kind: "fall", stage: "escalated", family_told: true, metrics: [], ago: 5_000 },
        ],
        60_000,
      ),
      NINE,
    );
    assert.deepEqual(parsed, [
      {
        id: "f",
        kind: "fall",
        observedAt: NINE - 5_000,
        stage: "escalated",
        familyTold: true,
        metrics: [],
      },
      {
        id: "a",
        kind: "anomaly",
        observedAt: NINE - 600_000,
        stage: "reminded",
        familyTold: false,
        metrics: ["spo2"],
      },
    ]);
  });

  it("refuses an answer that is not the route's", () => {
    assert.equal(parseAlerts({ now: NINE }, NINE), null);
    assert.equal(parseAlerts({ alerts: [] }, NINE), null);
    assert.deepEqual(
      parseAlerts({ now: NINE, alerts: [{ kind: "storm", observed_at: "x" }] }, NINE),
      [],
    );
  });

  it("has no banner on a server without device alerts, and says nothing about it", async () => {
    const h = withAlerts(
      () => body(NINE),
      () => null,
    ); // the route answered 404
    await h.service.refresh();
    assert.equal(h.service.getState().alerts, null);
    assert.deepEqual(h.warnings, []);
  });

  it("keeps the last alerts when one poll fails, rather than reading as all clear", async () => {
    let fail = false;
    const h = withAlerts(
      () => body(NINE),
      () =>
        fail
          ? new Error("HTTP 500")
          : alertsBody(NINE, [
              {
                id: "f",
                kind: "fall",
                stage: "reminded",
                family_told: false,
                metrics: [],
                ago: 1000,
              },
            ]),
    );
    await h.service.refresh();
    assert.equal(h.service.getState().alerts?.length, 1);
    fail = true;
    await h.service.refresh();
    assert.equal(h.service.getState().alerts?.length, 1);
    assert.equal(h.warnings.length, 1);
  });

  it("has no alerts field at all for a feed without the route", async () => {
    const h = harness(() => body(NINE));
    await h.service.refresh();
    assert.ok(!("alerts" in h.service.getState()));
  });
});
