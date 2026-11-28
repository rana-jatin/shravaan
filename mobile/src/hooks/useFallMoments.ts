import { useEffect, useState } from "react";
import { BASE } from "../backend";
import { userId } from "../identity";
import { FALL_MOMENTS_PATH, parseFallMoments, type FallMomentsView } from "../services/fallMoments";

/**
 * This device's falls, each with the seconds around it and why it fired.
 *
 * ASKED FOR WHEN THE SCREEN OPENS, AND AGAIN ONLY WHILE A FALL IS STILL ARRIVING.
 * A fall reaches the server about two seconds after the middle of its window
 * and the five seconds after it take five more, so a screen opened straight
 * from the card can catch one half-drawn. While any is, this asks again every
 * second; once every one is complete it stops, because nothing in a finished
 * moment changes. Nothing polls while the screen is closed.
 *
 * A server from before these moments answers 404, which is its own state: the
 * fix is restarting the server, not checking the network.
 */

export type FallMomentsProblem = "no_route" | "unreachable" | "unreadable";

const WHILE_ARRIVING_MS = 1000;

export function useFallMoments(): {
  view: FallMomentsView | null;
  problem: FallMomentsProblem | null;
} {
  const [view, setView] = useState<FallMomentsView | null>(null);
  const [problem, setProblem] = useState<FallMomentsProblem | null>(null);

  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const ask = async () => {
      let again = false;
      try {
        const res = await fetch(`${BASE}${FALL_MOMENTS_PATH}`, {
          headers: { "X-Claimed-Uid": userId() },
        });
        if (!open) return;
        if (res.status === 404) {
          setProblem("no_route");
        } else if (!res.ok) {
          setProblem("unreachable");
        } else {
          const parsed = parseFallMoments(await res.json(), Date.now());
          if (!open) return;
          if (parsed === null) {
            setProblem("unreadable");
          } else {
            setView(parsed);
            setProblem(null);
            again = parsed.moments.some((m) => !m.complete);
          }
        }
      } catch {
        if (open) setProblem("unreachable");
      }
      if (open && again) timer = setTimeout(() => void ask(), WHILE_ARRIVING_MS);
    };
    void ask();

    return () => {
      open = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, []);

  return { view, problem };
}
