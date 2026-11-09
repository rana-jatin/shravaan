/**
 * The HTTP side of the one port this server listens on: a router, CORS, and
 * the two body helpers every handler needs.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE CHAT HANDLER USED TO BE THE ROUTER. `createServer` handed every request
 * to `chat.handle`, which set the CORS headers, answered `OPTIONS`, returned
 * the 404s and, along the way, dispatched `/api/chat/speak`. So a health check,
 * or any endpoint a capability might want, meant editing chat. Routing is its
 * own job now, and chat is two routes in it (docs/09 step 3.1).
 *
 * DELIBERATELY NOT A FRAMEWORK. A route is an exact method and an exact path,
 * which is everything this server has needed. A framework would be the first
 * runtime dependency a Node package with no build step takes on for
 * something this size. Revisit past about fifteen routes, or the first time
 * a path needs a parameter.
 *
 * WHAT IT KEEPS FROM BEFORE, ON PURPOSE: CORS headers on every response, 404s
 * included; `OPTIONS` on any path answered 204; an unknown path, or a known
 * path asked with the wrong method, is `404 { error: "not_found" }`; and
 * paths match `req.url` exactly, so a query string is a different path.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Log } from "@sp-i/shared/domain/log.ts";

export type HttpMethod = "GET" | "POST";

export type HttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export type HttpRoute = { method: HttpMethod; path: string; handler: HttpHandler };

/**
 * Which browser origins may call this server.
 *
 * `"*"` is what every response has said since the chat endpoint existed. A list
 * echoes the request's `Origin` back only when it is on the list, and says
 * nothing otherwise, which a browser reads as a refusal.
 */
export type CorsPolicy = "*" | readonly string[];

/**
 * The header a caller names itself with on a capability route, believed only
 * under DEV_TRUSTED_UID. Here rather than beside those routes because CORS
 * has to allow it on every response.
 */
export const CLAIMED_UID_HEADER = "X-Claimed-Uid";

/**
 * Content-Type for chat. The other two are a capability route's credentials
 * (transport/capability-routes.ts), which a browser may send only once a
 * preflight has said so.
 */
const ALLOWED_HEADERS = ["Content-Type", "Authorization", CLAIMED_UID_HEADER].join(", ");

/**
 * Whether a request from `origin` is one the policy answers.
 *
 * No `Origin` header is always allowed: only a browser sends one, and CORS is
 * a browser's rule. A device, a script or curl was never subject to it.
 *
 * SHARED WITH THE CHAT WEBSOCKET, which is the reason it is a function. A
 * browser applies CORS to `fetch` and not to a WebSocket handshake, so a socket
 * that did not ask this itself would let any web page do over the socket what
 * the policy refuses over HTTP.
 */
export function originAllowed(cors: CorsPolicy, origin: string | undefined): boolean {
  return cors === "*" || origin === undefined || cors.includes(origin);
}

export type HttpRouter = {
  /** Throws on a method and path that is already mounted: a boot error, not a runtime one. */
  mount(routes: readonly HttpRoute[]): void;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
};

export function createRouter(opts: { cors: CorsPolicy; log: Log }): HttpRouter {
  const routes = new Map<string, HttpHandler>();
  const methods = new Set<HttpMethod>();
  const key = (method: string, path: string) => `${method} ${path}`;

  function cors(req: IncomingMessage, res: ServerResponse): void {
    if (opts.cors === "*") {
      res.setHeader("Access-Control-Allow-Origin", "*");
    } else {
      // The answer depends on who asked, so a cache must not reuse it for
      // somebody else.
      res.setHeader("Vary", "Origin");
      const origin = req.headers.origin;
      if (origin !== undefined && originAllowed(opts.cors, origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
      }
    }
    // In a fixed order, so the header is the same string whatever order the
    // routes were mounted in. With chat's two routes alone it is "POST,
    // OPTIONS", exactly what chat used to send.
    const allowed = (["GET", "POST"] as const).filter((m) => methods.has(m));
    res.setHeader("Access-Control-Allow-Methods", [...allowed, "OPTIONS"].join(", "));
    res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
  }

  return {
    mount(list) {
      for (const route of list) {
        const k = key(route.method, route.path);
        if (routes.has(k)) throw new Error(`HTTP route mounted twice: ${k}`);
        routes.set(k, route.handler);
        methods.add(route.method);
      }
    },

    async handle(req, res) {
      cors(req, res);

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const handler = routes.get(key(req.method ?? "", req.url ?? ""));
      if (!handler) {
        respond(res, 404, { error: "not_found" });
        return;
      }

      // A handler that throws used to be an unhandled rejection, which takes
      // a Node process down. One request failing is not a reason to drop
      // every live conversation with it.
      try {
        await handler(req, res);
      } catch (err) {
        opts.log("error", "http handler failed", {
          method: req.method,
          path: req.url,
          err: err instanceof Error ? err.message : String(err),
        });
        if (!res.headersSent) respond(res, 500, { error: "internal_error" });
        else res.end();
      }
    },
  };
}

export function respond(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * The token in `Authorization: Bearer <token>`, or null for no header, another
 * scheme, or a header that is not one token.
 *
 * On CORS's Allow-Headers since capability routes, which a browser dashboard
 * calls with it. That also lets a browser send it to the chat POST.
 */
export function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  const match = header === undefined ? null : /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

/** The whole body as text, refused once it passes `maxBytes`. */
export function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * The body as a JSON object. Throws an Error whose message is fit to send back
 * in a 400: too large, not JSON, or JSON that is not an object.
 */
export async function readJsonObject(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readBody(req, maxBytes));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}
