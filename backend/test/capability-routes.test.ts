/**
 * Capability routes on HTTP: mounted under /api/cap/<name>/, admitted through
 * DeviceAuth before a handler runs, and absent for a capability that did not
 * register (docs/09 step 6.1).
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, describe, it } from "node:test";
import type { CapabilityReport, CapabilityRoute, Principal } from "@sp-i/ai/capabilities/types.ts";
import {
  trustedDeviceAuth,
  type Credentials,
  type DeviceAuth,
} from "../src/composition/device-auth.ts";
import { capabilityRoutes, requestCredentials } from "../src/transport/capability-routes.ts";
import { createRouter } from "../src/transport/http.ts";

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

/** Admits the token "good" as u-owner on dev-1; "down" is the safety service being away. */
function fakeVerified(): DeviceAuth & { seen: Credentials[] } {
  const seen: Credentials[] = [];
  return {
    mode: "verified",
    seen,
    async admit(credentials) {
      seen.push(credentials);
      if (credentials.deviceToken === "good")
        return { ok: true, uid: "u-owner", deviceId: "dev-1" };
      if (credentials.deviceToken === "down") {
        return { ok: false, reason: "auth_unavailable", detail: "test: unreachable" };
      }
      return { ok: false, reason: "unauthorized", detail: "test: no" };
    },
  };
}

/** A route that answers with whoever it was handed and whatever it was sent. */
function echo(method: "GET" | "POST", path = "things"): CapabilityRoute & { calls: number } {
  const route = {
    method,
    path,
    calls: 0,
    async handler(principal: Principal, body: Record<string, unknown>) {
      route.calls++;
      return { ok: true as const, body: { principal, body } };
    },
  };
  return route;
}

function report(name: string, routes: CapabilityRoute[], registered = true): CapabilityReport {
  return { name, registered, tools: [], detail: {}, routes };
}

async function serve(
  reports: CapabilityReport[],
  deviceAuth: DeviceAuth = trustedDeviceAuth(),
): Promise<{ url: string; logged: string[] }> {
  const logged: string[] = [];
  const log = (_level: string, msg: string) => void logged.push(msg);
  const router = createRouter({ cors: "*", log });
  router.mount(capabilityRoutes(reports, { deviceAuth, log }));
  const server = createServer((req, res) => void router.handle(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, logged };
}

describe("capability routes", () => {
  it("mounts a route under /api/cap/<capability>/ and hands it the admitted caller", async () => {
    const { url } = await serve([report("medication", [echo("GET", "schedules")])]);
    const res = await fetch(`${url}/api/cap/medication/schedules`, {
      headers: { "X-Claimed-Uid": "u-anand" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      principal: { uid: "u-anand", deviceId: null },
      body: {},
    });
  });

  it("passes a verified caller's token on, and answers with whose device it is", async () => {
    const auth = fakeVerified();
    const { url } = await serve([report("medication", [echo("GET")])], auth);
    const res = await fetch(`${url}/api/cap/medication/things`, {
      headers: { Authorization: "Bearer good", "X-Claimed-Uid": "u-somebody" },
    });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { principal: Principal };
    assert.deepEqual(out.principal, { uid: "u-owner", deviceId: "dev-1" });
    // Both are handed over; which one counts is DeviceAuth's mode, not ours.
    assert.deepEqual(auth.seen, [{ deviceToken: "good", claimedUid: "u-somebody" }]);
  });

  it("refuses a caller DeviceAuth refuses, before the handler runs", async () => {
    const route = echo("GET");
    const { url, logged } = await serve([report("medication", [route])], fakeVerified());
    for (const headers of [{}, { Authorization: "Bearer bad" }, { "X-Claimed-Uid": "u-anand" }]) {
      const res = await fetch(`${url}/api/cap/medication/things`, { headers });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("www-authenticate"), "Bearer");
      assert.deepEqual(await res.json(), { error: "unauthorized" });
    }
    assert.equal(route.calls, 0);
    assert.equal(logged.filter((m) => m === "capability route refused").length, 3);
  });

  it("says try again later, not no, when the safety service could not be asked", async () => {
    const { url } = await serve([report("medication", [echo("GET")])], fakeVerified());
    const res = await fetch(`${url}/api/cap/medication/things`, {
      headers: { Authorization: "Bearer down" },
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("www-authenticate"), null);
    assert.deepEqual(await res.json(), { error: "auth_unavailable" });
  });

  it("hands a POST its JSON body, and answers a body that is not an object with 400", async () => {
    const route = echo("POST");
    const { url } = await serve([report("medication", [route])]);
    const sent = await fetch(`${url}/api/cap/medication/things`, {
      method: "POST",
      body: JSON.stringify({ paused: true }),
    });
    assert.deepEqual(((await sent.json()) as { body: unknown }).body, { paused: true });

    for (const body of ["not json", "[1,2]", "null"]) {
      const res = await fetch(`${url}/api/cap/medication/things`, { method: "POST", body });
      assert.equal(res.status, 400, body);
      assert.equal(((await res.json()) as { error: string }).error, "invalid_request");
    }
    assert.equal(route.calls, 1);
  });

  it("sends a handler's invalid_request as a 400 with its message", async () => {
    const picky: CapabilityRoute = {
      method: "POST",
      path: "things",
      handler: async () => ({ ok: false, error: "invalid_request", message: "label is required" }),
    };
    const { url } = await serve([report("medication", [picky])]);
    const res = await fetch(`${url}/api/cap/medication/things`, { method: "POST", body: "{}" });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: "invalid_request",
      message: "label is required",
    });
  });

  it("answers a handler that throws with the router's 500", async () => {
    const broken: CapabilityRoute = {
      method: "GET",
      path: "things",
      handler: async () => {
        throw new Error("store went away");
      },
    };
    const { url, logged } = await serve([report("medication", [broken])]);
    const res = await fetch(`${url}/api/cap/medication/things`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "internal_error" });
    assert.ok(logged.includes("http handler failed"));
  });

  it("mounts nothing for a capability that did not register", async () => {
    const { url } = await serve([report("medication", [echo("GET")], false)]);
    const res = await fetch(`${url}/api/cap/medication/things`);
    assert.equal(res.status, 404);
  });

  it("refuses to boot on a path that is not one", () => {
    for (const path of ["/schedules", "Schedules", "a//b", "a/", "../x", "a b", ""]) {
      assert.throws(
        () =>
          capabilityRoutes([report("medication", [echo("GET", path)])], {
            deviceAuth: trustedDeviceAuth(),
            log: () => {},
          }),
        /not one/,
        JSON.stringify(path),
      );
    }
    for (const path of ["schedules", "by-day/today", "v2_items"]) {
      assert.equal(
        capabilityRoutes([report("medication", [echo("GET", path)])], {
          deviceAuth: trustedDeviceAuth(),
          log: () => {},
        }).length,
        1,
      );
    }
  });
});

describe("what an HTTP request presents", () => {
  const req = (headers: Record<string, string>) =>
    ({
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    }) as never;

  it("reads a Bearer token and a claimed uid from headers", () => {
    assert.deepEqual(
      requestCredentials(req({ Authorization: "Bearer t0k", "X-Claimed-Uid": "u-1" })),
      {
        deviceToken: "t0k",
        claimedUid: "u-1",
      },
    );
  });

  it("presents nothing for no headers, another scheme, or an empty uid", () => {
    assert.deepEqual(requestCredentials(req({})), {});
    assert.deepEqual(
      requestCredentials(req({ Authorization: "Basic abc", "X-Claimed-Uid": "" })),
      {},
    );
  });
});
