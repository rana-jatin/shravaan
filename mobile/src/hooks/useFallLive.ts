import { useEffect, useState } from "react";
import { BASE } from "../backend";
import { userId } from "../identity";
import { FALL_LIVE_PATH, parseFallLive, type FallLiveView } from "../services/fallLive";

/**
 * The live graph's data, asked for once a second while the screen is open.
 *
 * ONLY WHILE IT IS LOOKED AT. The poll starts when the live screen mounts and
 * stops when it closes, and skips a beat while the page is hidden, so the
 * overview never pays for a graph nobody has opened. Once a second because the
 * detector scores a window every 0.48 s and the device sends every 0.25 s:
 * faster would redraw the same picture, slower would let a flagged window sit
 * unseen for longer than it takes to read the screen.
 *
 * A server from before the live graph answers 404, which is its own state: the
 * fix is restarting the server, not checking the network.
 */

export type FallLiveProblem = "no_route" | "unreachable" | "unreadable";

const EVERY_MS = 1000;

async function fetchLive(): Promise<Response> {
  return fetch(`${BASE}${FALL_LIVE_PATH}`, { headers: { "X-Claimed-Uid": userId() } });
}

export function useFallLive(): { view: FallLiveView | null; problem: FallLiveProblem | null } {
  const [view, setView] = useState<FallLiveView | null>(null);
  const [problem, setProblem] = useState<FallLiveProblem | null>(null);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      if (!document.hidden) {
        try {
          const res = await fetchLive();
          if (!live) return;
          if (res.status === 404) {
            setProblem("no_route");
          } else if (!res.ok) {
            setProblem("unreachable");
          } else {
            const parsed = parseFallLive(await res.json(), Date.now());
            if (!live) return;
            if (parsed === null) {
              setProblem("unreadable");
            } else {
              setView(parsed);
              setProblem(null);
            }
          }
        } catch {
          // The last picture stays up, marked stale by the screen, rather than
          // the graph vanishing every time one request fails.
          if (live) setProblem("unreachable");
        }
      }
      if (live) timer = setTimeout(() => void tick(), EVERY_MS);
    };
    void tick();

    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, []);

  return { view, problem };
}
