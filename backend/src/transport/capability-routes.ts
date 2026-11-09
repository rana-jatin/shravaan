/**
 * Capability routes, on HTTP: `/api/cap/<capability>/<path>`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A CAPABILITY COULD ADD TOOLS, A SCHEDULE HANDLER AND AN ESCALATION LADDER,
 * AND NOTHING A SCREEN COULD READ. Medication could not show the reminders it
 * holds to the dashboard without somebody editing server.ts for it (docs/09
 * F6). Now a capability returns `routes` on its report, and this file is what
 * every one of them goes through on the way in.
 *
 * WHAT THIS FILE DOES FOR EVERY ROUTE, SO NO HANDLER DOES IT:
 *
 *   1. Who is calling. The same `DeviceAuth` the device socket and chat use,
 *      so a route believes exactly what a device hello would (rule 3: there
 *      are no anonymous capability routes). A refusal answers 401, or 503
 *      when the safety service could not be asked, and the handler never runs.
 *   2. The body: `{}` for a GET, a JSON object for a POST, or a 400.
 *   3. The reply: 200 with the handler's body, 400 for `invalid_request`.
 *
 * A capability that is not configured has no report, so its paths are the
 * router's ordinary 404, the same rule that keeps an unconfigured tool from
 * being described to the user.
 *
 * CREDENTIALS COME FROM HEADERS ONLY, so a GET and a POST present them the
 * same way: `Authorization: Bearer <device token>`, and under DEV_TRUSTED_UID
 * `X-Claimed-Uid: <uid>`. Neither is read from a query string, which ends up
 * in access logs.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { IncomingMessage } from "node:http";
import type { Log } from "@sp-i/shared/domain/log.ts";
import type { CapabilityReport } from "@sp-i/ai/capabilities/types.ts";
import type { Credentials, DeviceAuth } from "../composition/device-auth.ts";
import {
  bearerToken,
  CLAIMED_UID_HEADER,
  readJsonObject,
  respond,
  type HttpRoute,
} from "./http.ts";

export const CAPABILITY_ROUTE_PREFIX = "/api/cap";

/** Read-only screens and small settings. A capability needing more says so. */
const MAX_BODY_BYTES = 64 * 1024;

/** Lowercase words joined by `-` or `_`, in segments joined by `/`. */
const ROUTE_PATH = /^[a-z0-9]+(?:[-_][a-z0-9]+)*(?:\/[a-z0-9]+(?:[-_][a-z0-9]+)*)*$/;

/** What an HTTP request presents, in DeviceAuth's terms. */
export function requestCredentials(req: IncomingMessage): Credentials {
  const token = bearerToken(req);
  const claimed = req.headers[CLAIMED_UID_HEADER.toLowerCase()];
  return {
    ...(token === null ? {} : { deviceToken: token }),
    ...(typeof claimed === "string" && claimed !== "" ? { claimedUid: claimed } : {}),
  };
}

/**
 * Every route of every registered capability, ready to mount.
 *
 * Throws on a path that is not one, which is a boot error: a path is written
 * in a capability's source, not read from config.
 */
export function capabilityRoutes(
  reports: readonly CapabilityReport[],
  deps: { deviceAuth: DeviceAuth; log: Log },
): HttpRoute[] {
  const { deviceAuth, log } = deps;
  const mounted: HttpRoute[] = [];

  for (const report of reports) {
    if (!report.registered) continue;
    for (const route of report.routes ?? []) {
      if (!ROUTE_PATH.test(route.path)) {
        throw new Error(
          `capability ${report.name} has a route path that is not one: "${route.path}" ` +
            "(lowercase words, digits, - and _, joined by /, with no leading slash)",
        );
      }
      const path = `${CAPABILITY_ROUTE_PREFIX}/${report.name}/${route.path}`;

      mounted.push({
        method: route.method,
        path,
        handler: async (req, res) => {
          const who = await deviceAuth.admit(requestCredentials(req));
          if (!who.ok) {
            log("warn", "capability route refused", {
              path,
              reason: who.reason,
              detail: who.detail,
            });
            if (who.reason === "unauthorized") res.setHeader("WWW-Authenticate", "Bearer");
            respond(res, who.reason === "auth_unavailable" ? 503 : 401, { error: who.reason });
            return;
          }

          let body: Record<string, unknown> = {};
          if (route.method === "POST") {
            try {
              body = await readJsonObject(req, MAX_BODY_BYTES);
            } catch (err) {
              respond(res, 400, {
                error: "invalid_request",
                message: err instanceof Error ? err.message : "unreadable body",
              });
              return;
            }
          }

          const reply = await route.handler({ uid: who.uid, deviceId: who.deviceId }, body);
          if (reply.ok) respond(res, 200, reply.body);
          else respond(res, 400, { error: reply.error, message: reply.message });
        },
      });
    }
  }

  return mounted;
}
