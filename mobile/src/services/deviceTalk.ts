/**
 * Tap to talk through the companion device, from the Voice tab.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE VOICE TAB CAN TALK THROUGH TWO THINGS. "This device" is the phone's (or
 * laptop's) own microphone and speaker, on its own call. "Companion device" is
 * the device in the room (the ESP32 in esp32/): the phone does not open a call
 * at all, and a tap asks the server to wake that device's microphone, and a
 * second tap to switch it off again at once
 * (ai/src/capabilities/talk.ts). The device listens, answers on its own
 * speaker, and goes back to sleep after a quiet pause. Nothing it hears comes
 * back here. The server answers "whether", never "what".
 *
 * THE SWITCH IS ONLY OFFERED WHERE IT WORKS. A server without
 * TAP_TO_TALK_ENABLED answers 404, and one that will not admit this phone
 * (DEVICE_TOKEN_SECRET, with no token here) answers 401. Both are "unavailable",
 * and the tab then shows no switch at all rather than one that cannot work.
 * A network failure is different: that one is worth trying again.
 *
 * Admitted the way the sensors route is: `X-Claimed-Uid` under DEV_TRUSTED_UID,
 * so VITE_UID must be the uid the device says hello with.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export const TALK_STATUS_PATH = "/api/cap/talk/status";
export const TALK_WAKE_PATH = "/api/cap/talk/wake";
export const TALK_SLEEP_PATH = "/api/cap/talk/sleep";

export type TalkStatus =
  /** `devices`: how many of this person's devices wait to be woken, and are on. */
  | { available: true; devices: number; listening: boolean }
  /**
   * `not_enabled`: the server does not offer it. `not_admitted`: it does, but
   * not to this phone. `unreachable`: could not ask, and may later.
   */
  | { available: false; reason: "not_enabled" | "not_admitted" | "unreachable" };

/** Why a wake or a stop did not happen. */
export type TalkRefusal = "no_device" | "not_enabled" | "not_admitted" | "unreachable";

export type WakeResult = { woken: true } | { woken: false; reason: TalkRefusal };

/** The stop: the device's microphone goes off now, not after a quiet pause. */
export type SleepResult = { slept: true } | { slept: false; reason: TalkRefusal };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

function refusal(status: number): "not_enabled" | "not_admitted" | "unreachable" {
  if (status === 404) return "not_enabled";
  if (status === 401 || status === 403) return "not_admitted";
  return "unreachable";
}

export type DeviceTalk = {
  status(): Promise<TalkStatus>;
  wake(): Promise<WakeResult>;
  sleep(): Promise<SleepResult>;
};

export function createDeviceTalk(
  httpBase: string,
  uid: () => string,
  fetchImpl: Fetch = (input, init) => fetch(input, init),
): DeviceTalk {
  const headers = () => ({ "X-Claimed-Uid": uid() });

  return {
    async status() {
      let res: Response;
      try {
        res = await fetchImpl(`${httpBase}${TALK_STATUS_PATH}`, { headers: headers() });
      } catch {
        return { available: false, reason: "unreachable" };
      }
      if (!res.ok) return { available: false, reason: refusal(res.status) };
      try {
        const body = (await res.json()) as Record<string, unknown>;
        const devices = typeof body["devices"] === "number" ? body["devices"] : 0;
        return { available: true, devices, listening: body["listening"] === true };
      } catch {
        return { available: false, reason: "unreachable" };
      }
    },

    async wake() {
      const done = await post(TALK_WAKE_PATH, "woken");
      return done === true ? { woken: true } : { woken: false, reason: done };
    },

    async sleep() {
      const done = await post(TALK_SLEEP_PATH, "slept");
      return done === true ? { slept: true } : { slept: false, reason: done };
    },
  };

  /** A POST of `{}`; true when the reply's `field` is true, else why not. */
  async function post(path: string, field: string): Promise<true | TalkRefusal> {
    let res: Response;
    try {
      res = await fetchImpl(`${httpBase}${path}`, {
        method: "POST",
        headers: { ...headers(), "Content-Type": "application/json" },
        body: "{}",
      });
    } catch {
      return "unreachable";
    }
    if (!res.ok) return refusal(res.status);
    try {
      const body = (await res.json()) as Record<string, unknown>;
      return body[field] === true ? true : "no_device";
    } catch {
      return "unreachable";
    }
  }
}
