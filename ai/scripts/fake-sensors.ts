/**
 * A stand-in for the ESP32's sensors: `npm run sensors:fake`.
 *
 * Says hello on the device socket the way esp32/shravaan_s3 does, then sends
 * a `telemetry` every two seconds with MADE-UP readings, so the phone's
 * Health tab (VITE_SENSORS=device) can be looked at with no board on the
 * desk. Every line it prints says "fake", and nothing it sends is anybody's.
 *
 * It says `listen: "on_wake"` and never wakes, so the session it opens sends
 * no audio and the server opens no ASR stream for it. It plays nothing either.
 *
 *   --url=ws://localhost:8080   the server (default)
 *   --uid=shravaan-s3-01        who it says it is: the phone's VITE_UID
 *   --no-finger                 send temperature only, as a sensor with no finger on it
 *
 * Needs a server running DEV_TRUSTED_UID=true and DEVICE_SENSORS_ENABLED=true.
 */

import { WebSocket } from "ws";
import { parseServerMessage, type DeviceToServer, type Telemetry } from "@sp-i/protocol/device.ts";

function flag(name: string): string | null {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (hit === undefined) return null;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "";
}

const url = flag("url") ?? "ws://localhost:8080";
const uid = flag("uid") ?? "shravaan-s3-01";
const noFinger = flag("no-finger") !== null;
const EVERY_MS = 2000;

/** A slow wander, so the chart has a shape. Not a model of anything. */
function reading(tick: number): Telemetry {
  const wave = Math.sin(tick / 15);
  const temperature_c = Math.round((36.5 + 0.2 * Math.sin(tick / 40)) * 100) / 100;
  if (noFinger) return { type: "telemetry", temperature_c };
  const heart_rate_bpm = Math.round(72 + 6 * wave);
  return {
    type: "telemetry",
    heart_rate_bpm,
    spo2_percent: Math.round(97 + Math.sin(tick / 25)),
    pulse_rate_bpm: heart_rate_bpm + (tick % 3) - 1,
    temperature_c,
  };
}

function send(ws: WebSocket, msg: DeviceToServer): void {
  ws.send(JSON.stringify(msg));
}

const ws = new WebSocket(url);
let timer: ReturnType<typeof setInterval> | null = null;

ws.on("open", () => {
  console.log(`fake sensors: connected to ${url}, saying hello as "${uid}"`);
  send(ws, { type: "hello", uid, listen: "on_wake" });
});

ws.on("message", (data: Buffer, isBinary: boolean) => {
  if (isBinary) return;
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString());
  } catch {
    return;
  }
  const parsed = parseServerMessage(raw);
  if (!parsed.ok) return;
  const msg = parsed.message;
  if (msg.type === "ready" && timer === null) {
    console.log("fake sensors: ready; sending a made-up reading every 2 s (Ctrl+C to stop)");
    let tick = 0;
    timer = setInterval(() => {
      const r = reading(tick++);
      send(ws, r);
      console.log("fake sensors ->", JSON.stringify(r));
    }, EVERY_MS);
  }
  if (msg.type === "session_closed") {
    console.error(
      `fake sensors: the server closed the session (${msg.reason}).` +
        (msg.reason === "unauthorized" ? " Is DEV_TRUSTED_UID=true in .env?" : ""),
    );
  }
});

ws.on("close", () => {
  if (timer) clearInterval(timer);
  console.log("fake sensors: disconnected");
  process.exit(0);
});

ws.on("error", (err) => {
  console.error(`fake sensors: cannot reach ${url} (${err.message}). Is \`npm run dev\` running?`);
  process.exit(1);
});
