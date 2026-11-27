/**
 * Tap to talk, from the phone: wake the person's companion device.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A DEVICE THAT SAYS `listen: "on_wake"` holds its microphone until something
 * wakes it: its own wake word or button, or a reminder, which opens the ear for
 * the answer. This adds one more thing that can, for a device with no wake word
 * of its own (the ESP32 in esp32/): a tap on the phone's Voice tab.
 *
 *   POST /api/cap/talk/wake    every session of the admitted person whose
 *                              device waits to be woken opens its ear, exactly
 *                              as `wake` on the device socket would. The device
 *                              streams on the `listen` that follows, and goes
 *                              back to sleep on its own after LISTEN_IDLE_MS of
 *                              quiet, like any other wake.
 *   POST /api/cap/talk/sleep   the stop: every such session closes its ear now,
 *                              mid-sentence if need be, and the device stops
 *                              streaming on the `sleep` that follows. Also sent
 *                              when the phone switches back to its own call.
 *   GET  /api/cap/talk/status  how many such devices are on, and whether any is
 *                              listening now, so the phone can say so.
 *
 * WHAT A CALLER GETS BACK IS WHETHER, NEVER WHAT. What the person says goes into
 * their own conversation and is answered on the device's own speaker. Neither
 * route returns a word of it, so a caller that can open the ear still cannot
 * listen through it.
 *
 * THE STOP DOES NOT WAIT FOR A GAP. It did, at first: the session closes the ear
 * itself after a quiet pause, and a stop was left out so as not to cut anybody
 * off. But a microphone that somebody turned off and that stays on for another
 * ten seconds is the wrong way round. Stop is now immediate (Session#sleep). It
 * is not a mute: a reminder can still open the ear, so that a dose is answered.
 *
 * A DEVICE THAT STREAMS ALL DAY IS LEFT ALONE. It is never asleep, so there is
 * nothing to wake, and the phone's own call (the Voice tab in "This device"
 * mode) is one of those. Counting it would tell the phone a companion device is
 * on when the only thing on is the phone.
 *
 * OFF BY DEFAULT (TAP_TO_TALK_ENABLED), because it lets an HTTP caller open a
 * microphone in somebody's home. Both routes are admitted like the device
 * socket: under DEVICE_TOKEN_SECRET only that person's device token, and under
 * DEV_TRUSTED_UID anybody who can reach the port and names the uid. A phone has
 * no token (docs/09 5.2), so in practice it is a DEV_TRUSTED_UID feature, like
 * the sensors route.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { LiveSession } from "../orchestrator/session-registry.ts";
import type { Capability, CapabilityReport } from "./types.ts";

export const TALK_CAPABILITY = "talk";

/** The wake trigger these show up as in the session's log. */
export const PHONE_TAP_TRIGGER = "phone_tap";

function wakeable(sessions: LiveSession[]): LiveSession[] {
  return sessions.filter((s) => s.wakesOnDemand && !s.closed);
}

export const talkCapability: Capability = {
  name: TALK_CAPABILITY,

  isConfigured: (cfg) => cfg.listening.tapToTalk,

  register(_registry, { sessions }): CapabilityReport {
    return {
      name: TALK_CAPABILITY,
      registered: true,
      tools: [],
      detail: { tap_to_talk: "the phone may wake, and stop, a device that waits to be woken" },
      routes: [
        {
          method: "GET",
          path: "status",
          handler: async (principal) => {
            const devices = wakeable(sessions.forUser(principal.uid));
            return {
              ok: true,
              body: { devices: devices.length, listening: devices.some((s) => s.listening) },
            };
          },
        },
        {
          method: "POST",
          path: "wake",
          // A domain outcome, not an error: nothing to wake is an ordinary state
          // of somebody's evening, the device switched off or out of range.
          handler: async (principal) => {
            const devices = wakeable(sessions.forUser(principal.uid));
            if (devices.length === 0) {
              return { ok: true, body: { woken: false, reason: "no_device" } };
            }
            for (const session of devices) session.wake(PHONE_TAP_TRIGGER);
            return { ok: true, body: { woken: true, devices: devices.length } };
          },
        },
        {
          method: "POST",
          path: "sleep",
          // Every waiting device, listening or not: a stop that arrives as a
          // wake lands is still a stop. Asleep already, it does nothing.
          handler: async (principal) => {
            const devices = wakeable(sessions.forUser(principal.uid));
            if (devices.length === 0) {
              return { ok: true, body: { slept: false, reason: "no_device" } };
            }
            for (const session of devices) session.sleep(PHONE_TAP_TRIGGER);
            return { ok: true, body: { slept: true, devices: devices.length } };
          },
        },
      ],
    };
  },
};
