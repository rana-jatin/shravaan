/**
 * `GET /healthz` and `GET /readyz`, for whatever runs this process.
 *
 * The voice server had neither. docker-compose gave the safety service a
 * healthcheck and the companion none, so `depends_on` could wait for that
 * service and nothing could wait for this one (docs/09 step 3.3).
 *
 * LIVENESS IS "THE EVENT LOOP ANSWERS". Nothing deeper: restarting a process
 * because Redis is down would drop every live conversation to fix something a
 * restart cannot fix.
 *
 * READINESS IS "STILL TAKING CONVERSATIONS", which is false only once shutdown
 * has begun. A store behind an open breaker, or `mem:writes` buffering, is a
 * degraded state the companion is built to talk through (ADR 0008), so both
 * are reported and neither makes the server unready. A load balancer that
 * drained this replica on a Redis blip would turn a shallow companion into an
 * absent one.
 *
 * UNAUTHENTICATED, SO IT SAYS NOTHING ABOUT ANYBODY: no session count, no uid,
 * nothing a stranger on the port could learn a household from.
 */

import type { BreakerState } from "@sp-i/ai/domain/circuit-breaker.ts";
import { respond, type HttpRoute } from "./http.ts";

export type HealthDeps = {
  memory: () => { store: BreakerState; memWritesBuffering: boolean };
  shuttingDown: () => boolean;
};

export function healthRoutes(deps: HealthDeps): HttpRoute[] {
  return [
    {
      method: "GET",
      path: "/healthz",
      handler: async (_req, res) => respond(res, 200, { status: "ok" }),
    },
    {
      method: "GET",
      path: "/readyz",
      handler: async (_req, res) => {
        if (deps.shuttingDown()) {
          respond(res, 503, { status: "shutting_down" });
          return;
        }
        const memory = deps.memory();
        respond(res, 200, {
          status: "ready",
          degraded: {
            store: memory.store !== "closed",
            mem_writes_buffering: memory.memWritesBuffering,
          },
        });
      },
    },
  ];
}
