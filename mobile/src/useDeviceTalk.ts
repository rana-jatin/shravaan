import { useCallback, useEffect, useState } from "react";
import { BASE } from "./backend";
import { userId } from "./identity";
import { createDeviceTalk, type TalkRefusal, type TalkStatus } from "./services/deviceTalk";

/**
 * The Voice tab's view of the companion device: is the server offering tap to
 * talk, is a device on, is it listening. See services/deviceTalk.ts.
 *
 * Asked once on mount whatever is chosen, because that answer decides whether
 * the tab shows the switch at all. Asked every POLL_MS while the companion is
 * the one being talked through, because "listening" also ends on the server's
 * schedule (a quiet pause), not only on anything this tab does.
 */

const talk = createDeviceTalk(BASE, userId);

const POLL_MS = 1500;

const WAKE_PROBLEM: Record<TalkRefusal, string> = {
  no_device: "The companion device isn’t connected. Check it’s on, and on the same Wi-Fi.",
  not_enabled: "This server doesn’t offer talking through the companion device.",
  not_admitted: "This server doesn’t offer talking through the companion device.",
  unreachable: "Couldn’t reach the server. Check the connection, then try again.",
};

/**
 * A stop that did not land. "No device" is not a problem here: a device that
 * has gone away is not listening either, which is all a stop wanted.
 */
const SLEEP_PROBLEM: Record<TalkRefusal, string | null> = {
  no_device: null,
  not_enabled: WAKE_PROBLEM.not_enabled,
  not_admitted: WAKE_PROBLEM.not_admitted,
  unreachable:
    "Couldn’t reach the server, so the companion device may still be listening. Try again.",
};

export type DeviceTalkHook = {
  /** `null` until the first answer. */
  status: TalkStatus | null;
  /** A wake or a stop is on its way. */
  busy: boolean;
  /** What went wrong with the last tap, in words for the screen. */
  problem: string | null;
  wake: () => void;
  /** The stop: its microphone goes off now. */
  sleep: () => void;
};

export function useDeviceTalk(active: boolean): DeviceTalkHook {
  const [status, setStatus] = useState<TalkStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const ask = () =>
      void talk.status().then((s) => {
        if (live) setStatus(s);
      });
    ask();
    if (!active) {
      return () => {
        live = false;
      };
    }
    const timer = window.setInterval(ask, POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [active]);

  const wake = useCallback(() => {
    setBusy(true);
    setProblem(null);
    void talk.wake().then(async (result) => {
      if (!result.woken) setProblem(WAKE_PROBLEM[result.reason]);
      // Straight away rather than at the next poll, so "Listening" appears
      // with the tap and not up to a second and a half after it.
      setStatus(await talk.status());
      setBusy(false);
    });
  }, []);

  const sleep = useCallback(() => {
    setBusy(true);
    setProblem(null);
    void talk.sleep().then(async (result) => {
      if (!result.slept) setProblem(SLEEP_PROBLEM[result.reason]);
      setStatus(await talk.status());
      setBusy(false);
    });
  }, []);

  return { status, busy, problem, wake, sleep };
}
