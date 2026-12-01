/**
 * Device transport smoke test.
 *
 * Proves the device <-> server protocol handshake works. Does NOT exercise the
 * Sarvam providers: the server boots on the fakes in ai/src/testing, so no
 * test here opens a socket to anybody but the server under test. Before
 * `start()` took overrides, every run reached Sarvam's TTS endpoint with a
 * dummy key and was answered 403.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import { fakeProviders } from "@sp-i/ai/testing/fake-providers.ts";
import type { ServerHandle } from "../src/server.ts";

const PORT = 18099;
let handle: ServerHandle;
/** What the first server said at boot. */
const booted: Array<{ level: string; msg: string; extra: Record<string, unknown> }> = [];

describe("device transport", () => {
  before(async () => {
    // Required by loadConfig, and now honestly never sent anywhere.
    process.env["SARVAM_API_KEY"] = "test-key-not-used-for-network-calls";
    process.env["PORT"] = String(PORT);
    // The protocol, not admission — that is the suite below. These devices
    // say who they are and are believed, as every device was before tokens.
    process.env["DEV_TRUSTED_UID"] = "true";
    const { start } = await import("../src/server.ts");
    handle = start({
      ...fakeProviders(),
      log: (level, msg, extra = {}) => void booted.push({ level, msg, extra }),
    });
  });

  after(() => {
    // Must stop the memory worker as well, or its poll loop keeps the test
    // process alive forever.
    handle?.shutdown();
  });

  it("accepts a device and returns a session id", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);

    const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no ready frame within 3s")), 3000);
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", uid: "u-test" })));
      ws.on("message", (d) => {
        const msg = JSON.parse(d.toString()) as Record<string, unknown>;
        if (msg["type"] === "ready") {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      ws.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });

    assert.equal(ready["type"], "ready");
    assert.equal(typeof ready["sid"], "string");
    ws.close();
  });

  it("ignores malformed control frames instead of crashing", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    await new Promise<void>((r) => ws.on("open", () => r()));
    ws.send("this is not json");
    // Survival is the assertion: a bad frame from a device must not take the
    // server down for every other session.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.close();
  });

  it("takes a device that verifies voices, and its reports, before and after hello", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    await new Promise<void>((r) => ws.on("open", () => r()));
    // Before hello there is no session to give them to; after it, a report
    // nobody asked for and a malformed one must both be survivable.
    ws.send(JSON.stringify({ type: "voice_enrolment", status: "done", takes: 3 }));
    ws.send(JSON.stringify({ type: "voice_forgotten", existed: true }));
    const ready = new Promise<void>((r) =>
      ws.on("message", (d) => {
        if ((JSON.parse(d.toString()) as Record<string, unknown>)["type"] === "ready") r();
      }),
    );
    ws.send(
      JSON.stringify({
        type: "hello",
        uid: "u-voice",
        listen: "on_wake",
        voice_id: { enrolled: false, phrase: "Hey Shravaan" },
      }),
    );
    await ready;
    for (const m of [
      { type: "voice_enrolment", status: "take", n: 1, of: 3 },
      { type: "voice_enrolment", status: "nonsense" },
      { type: "voice_enrolment" },
      { type: "voice_forgotten" },
      { type: "wake", trigger: "wake_word", phrase: "hey-shravaan", voice: { match: "yes" } },
    ]) {
      ws.send(JSON.stringify(m));
    }
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.close();
  });

  it("is the device socket on /device, and on any path nobody else claimed", async () => {
    // Every existing client connects to `/`; the named path is new. Both must
    // open a session, or a Pi in somebody's house stops working on upgrade.
    for (const path of ["/device", "/", "/anything?x=1"]) {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`);
      const type = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ready on ${path}`)), 3000);
        ws.on("open", () => ws.send(JSON.stringify({ type: "hello", uid: "u-path" })));
        ws.on("message", (d) => {
          clearTimeout(timer);
          resolve((JSON.parse(d.toString()) as Record<string, unknown>)["type"]);
        });
      });
      assert.equal(type, "ready", path);
      ws.close();
    }
  });

  it("serves the typed chat on /chat rather than opening a device session there", async () => {
    // GROQ is off in this suite, so the answer is chat_disabled: what matters
    // is that /chat reached the chat service and not the device gateway.
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/chat`);
    await new Promise<void>((r) => ws.on("open", () => r()));
    const answer = await new Promise<Record<string, unknown>>((resolve) => {
      ws.on("message", (d) => resolve(JSON.parse(d.toString()) as Record<string, unknown>));
      ws.send(JSON.stringify({ type: "chat", id: "m-1", message: "hello" }));
    });
    assert.equal(answer["type"], "error");
    assert.equal(answer["code"], "chat_disabled");
    ws.close();
  });

  it("answers liveness and readiness on the same port, saying nothing about anybody", async () => {
    const live = await fetch(`http://127.0.0.1:${PORT}/healthz`);
    assert.equal(live.status, 200);
    assert.deepEqual(await live.json(), { status: "ok" });

    const ready = await fetch(`http://127.0.0.1:${PORT}/readyz`);
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), {
      status: "ready",
      degraded: { store: false, mem_writes_buffering: false },
    });
  });

  it("says at boot that it is one replica, and what a second would not share", () => {
    // docs/09 F15: discovered at boot, not when a second replica's reminders
    // go unsaid. An info line here, with no REDIS_URL to suggest otherwise.
    const line = booted.find((l) => l.msg === "single replica only");
    assert.ok(line, booted.map((l) => l.msg).join(", "));
    assert.equal(line.level, "info");
    assert.ok((line.extra["in_process"] as string[]).includes("live sessions"));
  });

  it("says at boot whether a Bulbul outage has a second voice, and it is off by default", () => {
    const line = booted.find((l) => l.msg === "tts failover" && "enabled" in l.extra);
    assert.ok(line, booted.map((l) => l.msg).join(", "));
    assert.equal(line.extra["enabled"], false);
    assert.deepEqual(line.extra["redundant_languages"], []);
  });

  it("refuses to boot with a standby voice Deepgram does not have", async () => {
    // Checked while the flag is still off: turning it on during an outage must
    // not be the moment the typo is found.
    const { start } = await import("../src/server.ts");
    const { loadConfig } = await import("@sp-i/shared/config/env.ts");
    const cfg = loadConfig();
    assert.throws(
      () =>
        start({
          ...fakeProviders(),
          cfg: { ...cfg, ttsFailover: { ...cfg.ttsFailover, languages: ["ml-IN"] } },
          log: () => {},
        }),
      /no voice for "ml-IN"/,
    );
  });

  it("refuses to boot with an ASR failover language Deepgram cannot hear", async () => {
    const { start } = await import("../src/server.ts");
    const { loadConfig } = await import("@sp-i/shared/config/env.ts");
    const cfg = loadConfig();
    assert.throws(
      () =>
        start({
          ...fakeProviders(),
          cfg: { ...cfg, asrFailover: { ...cfg.asrFailover, languages: ["ur-IN"] } },
          log: () => {},
        }),
      /cannot hear "ur-IN"/,
    );
  });

  it("has no ops event stream without OPERATOR_TOKEN, rather than an open one", async () => {
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/events`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => {
        ws.close();
        resolve(101);
      });
    });
    assert.equal(status, 404);
  });

  it("has no route for a capability this deployment did not configure", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/cap/medication/schedules`, {
      headers: { "X-Claimed-Uid": "u-test" },
    });
    assert.equal(res.status, 404);
  });
});

/**
 * Admission, end to end: a real server, a real `ElderguardClient`, and a
 * stand-in for the safety service on loopback that answers the one question
 * admission asks — whose device is this — plus the context fetch that proves
 * which uid the session actually opened as.
 */
describe("device admission", () => {
  const AUTH_PORT = 18098;
  const SECRET = "server-test-secret-at-least-32-characters";
  const KEY = "server-test-companion-key";
  const DEVICE = "0b6f5c3e-1d2a-4b8c-9e7f-a1b2c3d4e5f6";
  const REVOKED = "9c8b7a6f-5e4d-4c3b-8a29-18f7e6d5c4b3";
  const OWNER = "5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d";
  const OPERATOR = "server-test-operator-token-at-least-32-chars";

  let authHandle: ServerHandle;
  let safety: Server;
  let safetyDown = false;
  const seen: string[] = [];
  /** The companion's alert stream, held open by the server under test. */
  const streams: ServerResponse[] = [];

  function mint(claims: Record<string, unknown>, secret = SECRET): string {
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const signed = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
    return `${signed}.${createHmac("sha256", secret).update(signed).digest("base64url")}`;
  }
  const exp = () => Math.floor(Date.now() / 1000) + 3600;
  const deviceToken = (sub = DEVICE) => mint({ sub, type: "device", exp: exp() });

  /** Connects, says hello, and reports how the server answered. */
  async function hello(fields: Record<string, unknown>): Promise<{
    frames: Record<string, unknown>[];
    closeCode: number | null;
  }> {
    const ws = new WebSocket(`ws://127.0.0.1:${AUTH_PORT}`);
    const frames: Record<string, unknown>[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString()) as Record<string, unknown>));
    await new Promise<void>((r) => ws.on("open", () => r()));
    ws.send(JSON.stringify({ type: "hello", listen: "on_wake", ...fields }));
    const closeCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 1500);
      ws.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    if (ws.readyState === WebSocket.OPEN) ws.close();
    return { frames, closeCode };
  }

  before(async () => {
    safety = createServer((req, res) => {
      const url = req.url ?? "";
      seen.push(url);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers["x-companion-key"] !== KEY) return json(401, { detail: "key" });
      if (url.startsWith("/api/v1/companion/devices/")) {
        if (safetyDown) return json(503, { detail: "down" });
        const id = decodeURIComponent(url.slice("/api/v1/companion/devices/".length));
        if (id === DEVICE) return json(200, { device_id: DEVICE, uid: OWNER });
        if (id === REVOKED) return json(404, { detail: "Device is revoked" });
        return json(404, { detail: "No such device" });
      }
      if (url === "/api/v1/companion/alerts") return json(200, []);
      if (url === "/api/v1/companion/alerts/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: ready\ndata: {}\n\n");
        streams.push(res);
        return;
      }
      return json(404, { detail: "No such user" });
    });
    await new Promise<void>((r) => safety.listen(0, "127.0.0.1", () => r()));

    process.env["PORT"] = String(AUTH_PORT);
    delete process.env["DEV_TRUSTED_UID"];
    process.env["DEVICE_TOKEN_SECRET"] = SECRET;
    process.env["VITALS_API_BASE"] =
      `http://127.0.0.1:${(safety.address() as AddressInfo).port}/api/v1`;
    process.env["VITALS_API_KEY"] = KEY;
    // For its capability route, which is admitted the way a device is.
    process.env["MEDICATION_ENABLED"] = "true";
    process.env["OPERATOR_TOKEN"] = OPERATOR;
    const { start } = await import("../src/server.ts");
    authHandle = start(fakeProviders());
  });

  after(() => {
    authHandle?.shutdown();
    for (const stream of streams) stream.end();
    safety?.close();
    for (const k of [
      "DEVICE_TOKEN_SECRET",
      "VITALS_API_BASE",
      "VITALS_API_KEY",
      "MEDICATION_ENABLED",
      "OPERATOR_TOKEN",
    ]) {
      delete process.env[k];
    }
  });

  it("opens the session as the device's owner, not as the uid the hello claims", async () => {
    seen.length = 0;
    const { frames, closeCode } = await hello({
      device_token: deviceToken(),
      uid: "somebody-else-entirely",
    });
    assert.equal(closeCode, null, "an admitted device stays connected");
    assert.equal(frames[0]?.["type"], "ready");
    // The session asked the safety service who it is talking to. That question
    // names the owner, and the claimed uid appears nowhere.
    assert.ok(seen.includes(`/api/v1/companion/context/${OWNER}`), seen.join(", "));
    assert.ok(!seen.some((u) => u.includes("somebody-else-entirely")), seen.join(", "));
  });

  it("holds the safety service's alert stream, and polls when it opens", async () => {
    // Connected at all means the key was sent: the fake refuses without it.
    // The ring on `ready` is a poll, so the feed is read at boot rather than
    // thirty seconds in.
    for (let i = 0; i < 300 && streams.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(streams.length, 1, "the server never opened the alert stream");
    for (let i = 0; i < 300 && !seen.includes("/api/v1/companion/alerts"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(seen.includes("/api/v1/companion/alerts"), seen.join(", "));
  });

  it("serves a capability's route to a device's token, as that device's owner", async () => {
    const url = `http://127.0.0.1:${AUTH_PORT}/api/cap/medication/schedules`;

    // A claimed uid is not a credential here, any more than it is on the socket.
    const claimed = await fetch(url, { headers: { "X-Claimed-Uid": OWNER } });
    assert.equal(claimed.status, 401);
    const revoked = await fetch(url, {
      headers: { Authorization: `Bearer ${deviceToken(REVOKED)}` },
    });
    assert.equal(revoked.status, 401);

    const res = await fetch(url, { headers: { Authorization: `Bearer ${deviceToken()}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { schedules: [] });
  });

  it("shows an operator the capabilities, then a device's session as it opens", async () => {
    const watcher = new WebSocket(`ws://127.0.0.1:${AUTH_PORT}/events`);
    const frames: Record<string, unknown>[] = [];
    watcher.on("message", (d) => frames.push(JSON.parse(d.toString()) as Record<string, unknown>));
    await new Promise<void>((r) => watcher.on("open", () => r()));
    watcher.send(JSON.stringify({ type: "subscribe", token: OPERATOR }));

    const until = async (what: string, ok: () => boolean) => {
      for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(ok(), what);
    };
    await until("a snapshot", () => frames.length > 0);
    const snapshot = frames[0]!;
    assert.equal(snapshot["type"], "snapshot");
    const caps = snapshot["capabilities"] as Array<{ name: string; routes: string[] }>;
    assert.deepEqual(caps.find((c) => c.name === "medication")?.routes, [
      "GET /api/cap/medication/schedules",
    ]);

    const { closeCode } = await hello({ device_token: deviceToken() });
    assert.equal(closeCode, null);
    await until("session_opened", () =>
      frames.some((f) => (f["event"] as { type?: string } | undefined)?.type === "session_opened"),
    );
    const opened = frames.find(
      (f) => (f["event"] as { type?: string } | undefined)?.type === "session_opened",
    )!["event"] as Record<string, unknown>;
    // The owner, as admission decided: the stream says what the server did.
    assert.equal(opened["uid"], OWNER);
    watcher.close();
  });

  it("refuses a hello with no token, and says so before closing", async () => {
    const { frames, closeCode } = await hello({ uid: OWNER });
    assert.deepEqual(frames, [{ type: "session_closed", reason: "unauthorized" }]);
    assert.equal(closeCode, 1008);
  });

  for (const [what, token] of [
    [
      "signed with another secret",
      () => mint({ sub: DEVICE, type: "device", exp: exp() }, "x".repeat(40)),
    ],
    ["that has expired", () => mint({ sub: DEVICE, type: "device", exp: 1_000_000 })],
    ["that is a caregiver's session", () => mint({ sub: OWNER, type: "user", exp: exp() })],
    ["for a revoked device", () => deviceToken(REVOKED)],
    ["for a device the service has never heard of", () => deviceToken("unknown-device")],
  ] as const) {
    it(`refuses a token ${what}`, async () => {
      const { frames, closeCode } = await hello({ device_token: token() });
      assert.deepEqual(frames, [{ type: "session_closed", reason: "unauthorized" }]);
      assert.equal(closeCode, 1008);
    });
  }

  it("refuses rather than guesses when the safety service cannot answer", async () => {
    safetyDown = true;
    try {
      const { frames, closeCode } = await hello({ device_token: deviceToken() });
      assert.deepEqual(frames, [{ type: "session_closed", reason: "auth_unavailable" }]);
      assert.equal(closeCode, 1013);
    } finally {
      safetyDown = false;
    }
  });

  it("opens one session for two hellos sent before the first is admitted", async () => {
    seen.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${AUTH_PORT}`);
    const types: unknown[] = [];
    ws.on("message", (d) =>
      types.push((JSON.parse(d.toString()) as Record<string, unknown>)["type"]),
    );
    await new Promise<void>((r) => ws.on("open", () => r()));
    const frame = JSON.stringify({ type: "hello", listen: "on_wake", device_token: deviceToken() });
    ws.send(frame);
    ws.send(frame);
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(
      types.filter((t) => t === "ready"),
      ["ready"],
    );
    assert.equal(seen.filter((u) => u.startsWith("/api/v1/companion/devices/")).length, 1);
    ws.close();
  });
});
