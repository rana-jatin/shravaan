/**
 * Who a device on the socket is, and whether to believe it.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE HELLO USED TO BE BELIEVED. `{ type: "hello", uid }` opened a session as
 * that uid, and nothing checked it — so anything that could reach the port
 * could be anybody: hear their reminders, read back their blood pressure,
 * change what the device calls them. `docs/08-follow-ups.md` §2 had it as the
 * seam's weakest joint, and said the fix was for pairing to establish the
 * mapping. Pairing already does: it sets `devices.owner_id` on the safety
 * service and hands the device a signed token naming itself.
 *
 * So admission is two checks, and both are needed:
 *
 *   1. The token. Verified HERE, under the same secret the safety service
 *      signs with (`domain/device-token.ts`). A forged, expired or
 *      person-typed token is refused without a network hop.
 *   2. The owner. The token names a DEVICE, and whose device it is lives in
 *      the safety service's database and changes — revoked, re-paired — long
 *      before a year-long token runs out. One GET per connection
 *      (`ElderguardClient.resolveDevice`), and its answer IS the uid.
 *
 * `hello.uid` is not consulted once a token is required. A device that sends
 * one that disagrees is logged, not refused: the token is the truth, and a
 * stale `--uid` on a Pi is a config mistake, not an attack.
 *
 * FAIL CLOSED WHEN THE SAFETY SERVICE IS DOWN. Every other call to it degrades
 * — "I cannot keep that reading" — because a person should still be able to
 * talk. This one cannot: not knowing who is on the socket and opening a
 * session anyway is the hole this file closes. The device is told
 * `auth_unavailable` rather than `unauthorized`, so it can tell "try again
 * shortly" from "you are not a device we know".
 *
 * THERE IS NO HALF-OPEN MODE — verify a token when present, believe the uid
 * when not. That mode is the old hole with extra steps, because an attacker
 * simply leaves the token out. It is one or the other, chosen at boot.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Config } from "@sp-i/shared/config/env.ts";
import { nodeFetch, type HttpFetch } from "@sp-i/shared/providers/http.ts";
import { verifyDeviceToken } from "@sp-i/ai/domain/device-token.ts";
import { isHttpUrl } from "@sp-i/ai/domain/url.ts";
import { ElderguardClient, type DeviceDirectory } from "@sp-i/ai/providers/elderguard.ts";
import type { Log } from "./types.ts";

export type Admission =
  | { ok: true; uid: string; deviceId: string | null }
  | {
      ok: false;
      /** What the device is told, on `session_closed`. */
      reason: "unauthorized" | "auth_unavailable";
      /** What the log is told. Never sent to the device. */
      detail: string;
    };

export type DeviceAuth = {
  readonly mode: "verified" | "trusted";
  /** Never rejects: every failure is an `Admission` with `ok: false`. */
  admit(hello: Record<string, unknown>): Promise<Admission>;
};

/**
 * The safety service's own minimum (`jwt_secret_key` in its config), so a
 * secret it would refuse to start with is refused here too.
 */
const MIN_SECRET_LENGTH = 32;

/** DEV_TRUSTED_UID: the hello's own word, exactly as before this file existed. */
export function trustedDeviceAuth(): DeviceAuth {
  return {
    mode: "trusted",
    admit: async (hello) => ({
      ok: true,
      uid: String(hello["uid"] ?? "anonymous"),
      deviceId: null,
    }),
  };
}

export function verifiedDeviceAuth(opts: {
  secret: string;
  directory: DeviceDirectory;
  /** Unix seconds. Injected so a test can stand either side of `exp`. */
  now?: () => number;
}): DeviceAuth {
  const now = opts.now ?? (() => Date.now() / 1000);
  return {
    mode: "verified",
    async admit(hello) {
      const token = hello["device_token"];
      if (typeof token !== "string" || token === "") {
        return refuse("unauthorized", "no device_token in hello");
      }

      const check = verifyDeviceToken(token, opts.secret, now());
      if (!check.ok) return refuse("unauthorized", `token ${check.reason}`);

      let owner;
      try {
        owner = await opts.directory.resolveDevice(check.deviceId);
      } catch (err) {
        return refuse(
          "auth_unavailable",
          `safety service did not answer: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!owner.found) return refuse("unauthorized", `device ${check.deviceId}: ${owner.detail}`);

      return { ok: true, uid: owner.uid, deviceId: check.deviceId };
    },
  };
}

function refuse(reason: "unauthorized" | "auth_unavailable", detail: string): Admission {
  return { ok: false, reason, detail };
}

/**
 * Which of the two, decided once at boot — and a refusal to boot when the
 * answer is neither, rather than a server that starts and turns every device
 * away. The error names the variable, so the fix is in the message.
 */
export function buildDeviceAuth(cfg: Config, log: Log, fetch: HttpFetch = nodeFetch()): DeviceAuth {
  const { tokenSecret, trustHelloUid } = cfg.deviceAuth;

  if (tokenSecret && trustHelloUid) {
    throw new Error(
      "DEVICE_TOKEN_SECRET and DEV_TRUSTED_UID=true are both set. They are the two ways a " +
        "device is admitted, not a pair — unset DEV_TRUSTED_UID to require device tokens.",
    );
  }

  if (trustHelloUid) {
    log("warn", "device auth OFF — any device may claim any uid", {
      DEV_TRUSTED_UID: true,
      effect: "hello.uid is believed as sent; whoever reaches this port can be anybody",
      note: "for local work only — set DEVICE_TOKEN_SECRET anywhere a real person's data lives",
    });
    return trustedDeviceAuth();
  }

  if (!tokenSecret) {
    throw new Error(
      "DEVICE_TOKEN_SECRET is required: every device's hello must carry the token the safety " +
        "service issued it at pairing, and this is JWT_SECRET_KEY from that service. For local " +
        "work with no safety service, set DEV_TRUSTED_UID=true instead.",
    );
  }
  if (tokenSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `DEVICE_TOKEN_SECRET must be at least ${MIN_SECRET_LENGTH} characters — the safety ` +
        "service refuses a shorter JWT_SECRET_KEY, so this cannot be the same secret.",
    );
  }

  const { apiBase, apiKey, timeoutMs } = cfg.vitals;
  if (!apiBase || !apiKey) {
    throw new Error(
      "DEVICE_TOKEN_SECRET needs VITALS_API_BASE and VITALS_API_KEY: a device token names a " +
        "device, and only the safety service knows whose it is.",
    );
  }
  if (!isHttpUrl(apiBase)) {
    throw new Error(
      `VITALS_API_BASE is not an http(s) URL, so no device can be admitted. Got "${apiBase}".`,
    );
  }

  log("info", "device auth", {
    mode: "verified",
    token: "HS256, type=device, checked here",
    owner: "resolved per connection by the safety service",
    when_unreachable: "connection refused with auth_unavailable",
  });
  return verifiedDeviceAuth({
    secret: tokenSecret,
    directory: new ElderguardClient({ apiBase, apiKey, fetch, timeoutMs }),
  });
}
