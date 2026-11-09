/**
 * The router that replaced chat-as-router. Most of what it does is keep what
 * chat used to do on every path: CORS headers, OPTIONS answered, 404s.
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, describe, it } from "node:test";
import { createRouter, respond, type CorsPolicy, type HttpRoute } from "../src/transport/http.ts";

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function serve(
  routes: HttpRoute[],
  cors: CorsPolicy = "*",
): Promise<{ url: string; logged: string[] }> {
  const logged: string[] = [];
  const router = createRouter({ cors, log: (_level, msg) => logged.push(msg) });
  router.mount(routes);
  const server = createServer((req, res) => void router.handle(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, logged };
}

const ok: HttpRoute = {
  method: "POST",
  path: "/api/thing",
  handler: async (_req, res) => respond(res, 200, { ok: true }),
};

describe("http router", () => {
  it("routes an exact method and path", async () => {
    const { url } = await serve([ok]);
    const res = await fetch(`${url}/api/thing`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it("answers an unknown path, a wrong method and a query string with 404, as chat did", async () => {
    const { url } = await serve([ok]);
    for (const [path, method] of [
      ["/nowhere", "POST"],
      ["/api/thing", "GET"],
      ["/api/thing?x=1", "POST"],
    ] as const) {
      const res = await fetch(`${url}${path}`, { method });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.deepEqual(await res.json(), { error: "not_found" });
    }
  });

  it("answers OPTIONS on any path with 204 and the CORS headers", async () => {
    const { url } = await serve([ok]);
    const res = await fetch(`${url}/anything`, { method: "OPTIONS" });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    // With POST routes only, exactly the header chat used to send.
    assert.equal(res.headers.get("access-control-allow-methods"), "POST, OPTIONS");
    // Content-Type for chat; the other two are a capability route's credentials.
    assert.equal(
      res.headers.get("access-control-allow-headers"),
      "Content-Type, Authorization, X-Claimed-Uid",
    );
  });

  it("puts the CORS headers on a 404 too", async () => {
    const { url } = await serve([ok]);
    const res = await fetch(`${url}/nowhere`, { method: "POST" });
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
  });

  it("with an origin list, echoes a listed origin and is silent to any other", async () => {
    const { url } = await serve([ok], ["https://app.example"]);
    const listed = await fetch(`${url}/api/thing`, {
      method: "POST",
      headers: { origin: "https://app.example" },
    });
    assert.equal(listed.headers.get("access-control-allow-origin"), "https://app.example");
    assert.equal(listed.headers.get("vary"), "Origin");

    const other = await fetch(`${url}/api/thing`, {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    assert.equal(other.headers.get("access-control-allow-origin"), null);
  });

  it("refuses to mount the same method and path twice, at boot", () => {
    const router = createRouter({ cors: "*", log: () => {} });
    router.mount([ok]);
    assert.throws(() => router.mount([ok]), /mounted twice: POST \/api\/thing/);
  });

  it("turns a handler that throws into a 500, and logs it, instead of crashing the process", async () => {
    const { url, logged } = await serve([
      {
        method: "GET",
        path: "/boom",
        handler: async () => {
          throw new Error("kaboom");
        },
      },
    ]);
    const res = await fetch(`${url}/boom`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "internal_error" });
    assert.deepEqual(logged, ["http handler failed"]);
  });

  it("lists GET before POST in Allow-Methods once both are mounted", async () => {
    const { url } = await serve([
      ok,
      { method: "GET", path: "/healthz", handler: async (_q, r) => respond(r, 200, {}) },
    ]);
    const res = await fetch(`${url}/healthz`);
    assert.equal(res.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
  });
});
