/**
 * The device gateway with no socket at all.
 *
 * This is the point of the gateway: everything a device can cause (admission,
 * the session, the registry, every control message) runs here against a
 * connection made of four functions, which is what any transport would hand
 * it. server.test.ts covers the same paths through a real WebSocket; this is
 * the proof that nothing in them needs one.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Motion, ServerToDevice, Telemetry } from "@sp-i/protocol/device.ts";
import type { MotionHandler, MotionSource, TelemetryHandler } from "@sp-i/ai/capabilities/types.ts";
import { loadConfig, type Config } from "@sp-i/shared/config/env.ts";
import { SessionRegistry } from "@sp-i/ai/orchestrator/session-registry.ts";
import { fakeProviders } from "@sp-i/ai/testing/fake-providers.ts";
import {
  trustedDeviceAuth,
  type Admission,
  type DeviceAuth,
} from "../src/composition/device-auth.ts";
import {
  createDeviceGateway,
  type DeviceConnection,
  type DeviceEndpoint,
} from "../src/transport/device-gateway.ts";

function config(): Config {
  const saved = process.env;
  try {
    process.env = { SARVAM_API_KEY: "test-key-never-used-no-sockets-are-opened" };
    return loadConfig();
  } finally {
    process.env = saved;
  }
}

type Recorded = {
  conn: DeviceConnection;
  sent: ServerToDevice[];
  closes: Array<{ code: number | undefined; reason: string | undefined }>;
  /** The connection drops, the way a device hanging up looks to a transport. */
  hangUp(): void;
};

function memoryConnection(): Recorded {
  let open = true;
  const sent: ServerToDevice[] = [];
  const closes: Recorded["closes"] = [];
  return {
    sent,
    closes,
    hangUp: () => {
      open = false;
    },
    conn: {
      sendAudio: () => {},
      sendControl: (msg) => {
        if (open) sent.push(msg);
      },
      close: (code, reason) => {
        open = false;
        closes.push({ code, reason });
      },
      isOpen: () => open,
    },
  };
}

function gateway(
  auth: DeviceAuth = trustedDeviceAuth(),
  telemetry: readonly TelemetryHandler[] = [],
  motion: { handlers?: readonly MotionHandler[]; connectionId?: () => string } = {},
) {
  const sessions = new SessionRegistry();
  const logged: string[] = [];
  const providers = fakeProviders();
  const gw = createDeviceGateway({
    log: (_level, msg) => logged.push(msg),
    deviceAuth: auth,
    sessions,
    session: { cfg: config(), log: () => {}, ...providers },
    telemetry,
    ...(motion.handlers ? { motion: motion.handlers } : {}),
    ...(motion.connectionId ? { connectionId: motion.connectionId } : {}),
  });
  return { gw, sessions, logged, providers };
}

/** Admission is async; give it a few turns of the event loop. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

function hello(endpoint: DeviceEndpoint, fields: Record<string, unknown> = {}): void {
  endpoint.text(JSON.stringify({ type: "hello", uid: "u-gw", ...fields }));
}

describe("device gateway", () => {
  it("opens a session on hello, says ready, and registers it", async () => {
    const { gw, sessions } = gateway();
    const c = memoryConnection();
    const ep = gw.attach(c.conn);
    hello(ep);
    await settle();

    assert.equal(c.sent[0]?.type, "ready");
    assert.equal(sessions.reach("u-gw")?.sid, c.sent[0]?.type === "ready" ? c.sent[0].sid : null);
    ep.closed();
  });

  it("opens one session for two hellos, because admission takes a hop", async () => {
    const { gw } = gateway();
    const c = memoryConnection();
    const ep = gw.attach(c.conn);
    hello(ep);
    hello(ep);
    await settle();
    assert.deepEqual(c.sent.filter((m) => m.type === "ready").length, 1);
    ep.closed();
  });

  it("refuses a device the way the socket always did: session_closed, then 1008", async () => {
    const refusing: DeviceAuth = {
      mode: "verified",
      admit: async (): Promise<Admission> => ({
        ok: false,
        reason: "unauthorized",
        detail: "no device_token in hello",
      }),
    };
    const { gw, sessions, logged } = gateway(refusing);
    const c = memoryConnection();
    hello(gw.attach(c.conn));
    await settle();

    assert.deepEqual(c.sent, [{ type: "session_closed", reason: "unauthorized" }]);
    assert.deepEqual(c.closes, [{ code: 1008, reason: "unauthorized" }]);
    assert.equal(sessions.size, 0);
    assert.ok(logged.includes("device refused"));
  });

  it("says try-again-later (1013) when the safety service did not answer", async () => {
    const down: DeviceAuth = {
      mode: "verified",
      admit: async () => ({ ok: false, reason: "auth_unavailable", detail: "503" }),
    };
    const { gw } = gateway(down);
    const c = memoryConnection();
    hello(gw.attach(c.conn));
    await settle();
    assert.equal(c.closes[0]?.code, 1013);
  });

  it("opens nothing for a device that hung up while it was being admitted", async () => {
    let release: (a: Admission) => void = () => {};
    const slow: DeviceAuth = {
      mode: "verified",
      admit: () => new Promise<Admission>((r) => (release = r)),
    };
    const { gw, sessions } = gateway(slow);
    const c = memoryConnection();
    hello(gw.attach(c.conn));
    c.hangUp();
    release({ ok: true, uid: "u-gw", deviceId: "d1" });
    await settle();
    assert.deepEqual(c.sent, []);
    assert.equal(sessions.size, 0);
  });

  it("warns about a frame that is not JSON and drops one it does not understand", async () => {
    const { gw, logged } = gateway();
    const c = memoryConnection();
    const ep = gw.attach(c.conn);
    ep.text("this is not json");
    ep.text(JSON.stringify({ type: "selfie" }));
    ep.text(JSON.stringify({ type: "voice_enrolment", status: "nonsense" }));
    await settle();
    assert.deepEqual(logged, ["device sent non-JSON control frame"]);
    assert.deepEqual(c.sent, []);
    assert.deepEqual(c.closes, []);
  });

  it("drops audio before hello, and hands it to the session's ASR after", async () => {
    const { gw, providers } = gateway();
    const c = memoryConnection();
    const ep = gw.attach(c.conn);
    ep.audio(Buffer.from([1, 2]));
    assert.equal(providers.asrs.length, 0, "no session, no ASR");

    hello(ep);
    await settle();
    const asr = providers.asrs[0];
    assert.ok(asr, "a device that streams all day opens its ASR at once");
    asr.open();
    ep.audio(Buffer.from([3, 4]));
    assert.ok(asr.sent.some((b) => b.equals(Buffer.from([3, 4]))));
    ep.closed();
  });

  it("takes the session out of the registry when the connection ends", async () => {
    const { gw, sessions } = gateway();
    const c = memoryConnection();
    const ep = gw.attach(c.conn);
    hello(ep);
    await settle();
    assert.equal(sessions.size, 1);
    ep.closed();
    assert.equal(sessions.size, 0);
  });

  it("files telemetry under the admitted person, and drops it before a hello", async () => {
    const got: Array<{ uid: string; reading: Telemetry }> = [];
    const { gw } = gateway(trustedDeviceAuth(), [(uid, reading) => got.push({ uid, reading })]);
    const c = memoryConnection();
    const ep = gw.attach(c.conn);
    const reading = JSON.stringify({ type: "telemetry", heart_rate_bpm: 72 });

    ep.text(reading);
    assert.deepEqual(got, []);

    hello(ep);
    await settle();
    ep.text(reading);
    assert.deepEqual(got, [{ uid: "u-gw", reading: { type: "telemetry", heart_rate_bpm: 72 } }]);
    ep.closed();
  });

  it("costs a reading, not the connection, when a telemetry handler throws", async () => {
    const { gw, logged } = gateway(trustedDeviceAuth(), [
      () => {
        throw new Error("boom");
      },
    ]);
    const c = memoryConnection();
    const ep = gw.attach(c.conn);
    hello(ep);
    await settle();
    ep.text(JSON.stringify({ type: "telemetry", temperature_c: 36.5 }));
    assert.ok(logged.includes("telemetry handler failed"));
    assert.deepEqual(c.closes, []);
    ep.closed();
  });

  it("files motion under the admitted person and its own connection, and never before a hello", async () => {
    const got: Array<{ from: MotionSource; batch: Motion }> = [];
    let n = 0;
    const { gw } = gateway(trustedDeviceAuth(), [], {
      handlers: [(from, batch) => got.push({ from, batch })],
      connectionId: () => `conn-${++n}`,
    });
    const batch = { type: "motion" as const, seq: 0, hz: 200, frames: "AAD4AAAAAAAAAAAA" };

    const first = gw.attach(memoryConnection().conn);
    first.text(JSON.stringify(batch));
    assert.deepEqual(got, [], "before admission there is nobody to file it under");
    hello(first);
    await settle();
    first.text(JSON.stringify(batch));
    first.text(JSON.stringify({ ...batch, frames: "AAD4" })); // not a whole frame: dropped

    // The same person again on a second connection is a second stream, so
    // its frames are never read as following on from the first's.
    const second = gw.attach(memoryConnection().conn);
    hello(second);
    await settle();
    second.text(JSON.stringify({ ...batch, seq: 50 }));

    assert.deepEqual(got, [
      { from: { uid: "u-gw", connection: "conn-1" }, batch },
      { from: { uid: "u-gw", connection: "conn-2" }, batch: { ...batch, seq: 50 } },
    ]);
    first.closed();
    second.closed();
  });

  it("costs a batch, not the connection, when a motion handler throws", async () => {
    const { gw, logged } = gateway(trustedDeviceAuth(), [], {
      handlers: [
        () => {
          throw new Error("boom");
        },
      ],
    });
    const c = memoryConnection();
    const ep = gw.attach(c.conn);
    hello(ep);
    await settle();
    ep.text(JSON.stringify({ type: "motion", seq: 0, hz: 200, frames: "AAD4AAAAAAAAAAAA" }));
    assert.ok(logged.includes("motion handler failed"));
    assert.deepEqual(c.closes, []);
    ep.closed();
  });
});
