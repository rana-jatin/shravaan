/**
 * Device alerts through the real server (docs/adr/0018): telemetry on the
 * device socket, judged by the real anomaly bands from `@sp-i/safety`, read
 * back on the two routes the phone polls.
 *
 * ai/test/device-alerts.test.ts covers the ladder with a stand-in judge,
 * because `ai/` may not import the bands. This is the test that the
 * composition root actually hands the real ones in.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import { fakeProviders } from "@sp-i/ai/testing/fake-providers.ts";
import type { ServerHandle } from "../src/server.ts";

const PORT = 18097;
const UID = "shravaan-s3-01";
let handle: ServerHandle;
const booted: Array<{ level: string; msg: string; extra: Record<string, unknown> }> = [];

async function get(path: string): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    headers: { "X-Claimed-Uid": UID },
  });
  assert.equal(res.status, 200, `${path} answered ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** Say hello as the ESP32 does, wait for `ready`, send one telemetry frame. */
async function sendTelemetry(frame: Record<string, number>): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no ready frame within 3s")), 3000);
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", uid: UID, listen: "on_wake" })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;
      if (msg["type"] !== "ready") return;
      clearTimeout(timer);
      ws.send(JSON.stringify({ type: "telemetry", ...frame }));
      resolve();
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  // The frame is handled on arrival; give the server a moment, then hang up.
  await new Promise((r) => setTimeout(r, 150));
  ws.close();
}

describe("device alerts, booted", () => {
  before(async () => {
    process.env["SARVAM_API_KEY"] = "test-key-not-used-for-network-calls";
    process.env["PORT"] = String(PORT);
    process.env["DEV_TRUSTED_UID"] = "true";
    process.env["DEVICE_SENSORS_ENABLED"] = "true";
    process.env["DEVICE_ALERTS_ENABLED"] = "true";
    // Open on the first frame out of range, so one frame proves the path.
    process.env["DEVICE_ALERT_SUSTAIN_SECONDS"] = "0";
    const { start } = await import("../src/server.ts");
    handle = start({
      ...fakeProviders(),
      log: (level, msg, extra = {}) => void booted.push({ level, msg, extra }),
    });
  });

  after(() => handle?.shutdown());

  it("says at boot that device alerts are armed", () => {
    const armed = booted.find((l) => l.msg === "device alerts ARMED");
    assert.ok(armed, "no 'device alerts ARMED' line: the judge did not reach the capability");
    assert.equal(
      booted.some((l) => l.msg.startsWith("device alerts NOT registered")),
      false,
    );
  });

  it("labels the readings with the real bands, and opens an alert for one out of range", async () => {
    // SpO₂ 86 is below the band's 90. A pulse of 175 is inside 40–180: in
    // range, which is not the same as fine, and the reason the wire says so.
    await sendTelemetry({ spo2_percent: 86, heart_rate_bpm: 175 });

    const readings = await get("/api/cap/sensors/readings");
    assert.deepEqual(readings["statuses"], {
      heart_rate_bpm: "in_range",
      spo2_percent: "out_of_range",
    });

    const open = await get("/api/cap/device_alerts/open");
    const alerts = open["alerts"] as Array<Record<string, unknown>>;
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.["kind"], "anomaly");
    assert.deepEqual(alerts[0]?.["metrics"], ["spo2_percent"]);
    assert.equal(alerts[0]?.["family_told"], false);
    // Names, never values: these fields and no others.
    assert.deepEqual(Object.keys(alerts[0] ?? {}).sort(), [
      "family_told",
      "id",
      "kind",
      "metrics",
      "observed_at",
      "stage",
    ]);
  });
});
