/**
 * The process itself: storage, the port, logging, CORS, where it is hosted,
 * and who may connect to it (devices and the operator).
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { isLogLevel, LOG_LEVELS, type LogLevel } from "../../domain/log.ts";
import { opt, num } from "../read.ts";

/**
 * LOG_LEVEL, or null when unset. Null writes every line, which is what an
 * unset LOG_LEVEL has always done. A value that is not a level is refused here
 * rather than read as "everything": somebody who set it meant to filter.
 */
function logLevel(): LogLevel | null {
  const v = process.env["LOG_LEVEL"]?.trim().toLowerCase();
  if (!v) return null;
  if (!isLogLevel(v)) {
    throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}. Got "${v}".`);
  }
  return v;
}

/**
 * CORS_ALLOWED_ORIGINS: "*" when unset, which is what every HTTP response has
 * said since the chat endpoint existed. Otherwise a comma-separated list of
 * origins, each checked here, so a typo (a trailing slash, a path) fails the
 * boot rather than silently refusing every browser.
 */
function corsOrigins(): "*" | string[] {
  const raw = (process.env["CORS_ALLOWED_ORIGINS"] ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "");
  if (raw.length === 0 || raw.includes("*")) return "*";
  for (const o of raw) {
    let origin: string | null = null;
    try {
      origin = new URL(o).origin;
    } catch {
      // fall through to the error below
    }
    if (origin !== o) {
      throw new Error(
        `CORS_ALLOWED_ORIGINS entries must be bare origins like https://app.example.com. Got "${o}".`,
      );
    }
  }
  return raw;
}

export function serverSection() {
  return {
    /**
     * Working memory. Unset means an in-process store — fine for a single
     * instance and for development, useless across restarts or replicas.
     * A store outage is survivable by design: the session continues stateless
     * and marks itself degraded.
     */
    redisUrl: process.env["REDIS_URL"]?.trim() || null,
    /**
     * Pre-rendered apology audio for a Bulbul outage. Generated ahead of time by
     * `npm run render:holding` — you cannot render it during the outage it exists
     * for. See src/audio/holding-audio.ts
     */
    // Relative to backend/'s cwd, which is where `npm run dev` launches the
    // server from — the clips themselves live in ai/assets/holding.
    holdingAudioDir: opt("HOLDING_AUDIO_DIR", "../ai/assets/holding"),
    /**
     * Bounded in-process buffer for `mem:writes` when the stream is unreachable.
     * Overflow drops the oldest low-priority event and counts it — the decision
     * docs/02-data-contracts.md section 6 left open, resolved in ADR 0008.
     */
    memWriteBufferCapacity: num("MEM_WRITE_BUFFER", 500),
    port: num("PORT", 8080),
    /** Lines below this are not written. Null (unset) writes all of them. */
    logLevel: logLevel(),
    /** Browser origins the HTTP endpoints answer. See transport/http.ts. */
    corsOrigins: corsOrigins(),

    /**
     * Where this process runs, when the platform says: Railway sets
     * RAILWAY_REPLICA_REGION on every deployment. Read for the boot log only.
     * Every byte of somebody's voice passes through this process on its way to
     * Sarvam, so "India-resident" is only as true as the host — and Railway has
     * no India region (docs/05 Q14, hosting).
     */
    railwayRegion: process.env["RAILWAY_REPLICA_REGION"]?.trim() || null,

    /**
     * Who a device on the WebSocket is allowed to say it is.
     *
     * A `hello` used to carry a bare `uid` and be believed, so anything that
     * could reach the port could open a conversation as anybody — read back
     * their readings, change their settings, answer their reminders. Now a
     * device presents the token the safety service issued it at pairing, and
     * the uid is whoever owns that device, as the safety service says.
     *
     * NOT VALIDATED HERE, because only the server accepts devices and a script
     * that renders holding audio has no business needing a JWT secret. The
     * server checks it at boot, before it opens anything — see
     * backend/src/composition/device-auth.ts — and refuses to start with
     * neither of these set rather than guessing which one you meant.
     */
    deviceAuth: {
      /**
       * Must equal JWT_SECRET_KEY on the safety service. Not trimmed: that
       * service reads its secret as written, and a trailing space trimmed on
       * one side only is a signature that never matches.
       */
      tokenSecret: process.env["DEVICE_TOKEN_SECRET"]?.trim()
        ? process.env["DEVICE_TOKEN_SECRET"]
        : null,
      /**
       * Believe `hello.uid` with no token, as every device did before. For
       * local work only — the laptop client, a fresh clone, the test suite —
       * and named after the safety service's DEV_TRUSTED_IDENTITY, which is
       * the same decision on the other side.
       */
      trustHelloUid: opt("DEV_TRUSTED_UID", "false") === "true",
    },

    /**
     * Whoever runs this deployment, as opposed to whoever talks to a device.
     *
     * The ops event stream (`/events`) shows every live session and every
     * reminder's progress for every person, so it cannot be admitted by a
     * device token, which only ever names one person's device. Unset, there
     * is no stream: the path answers 404. The length is checked by the server
     * at boot (backend/src/composition/operator-auth.ts), like the device
     * secret is.
     */
    operator: {
      token: process.env["OPERATOR_TOKEN"]?.trim() || null,
    },
  };
}
