import { useCallback, useEffect, useRef, useState } from "react";
import { BASE } from "../backend";
import { userId } from "../identity";
import {
  FALL_CALIBRATION_PATH,
  parseFallCalibration,
  type CalibrationView,
} from "../services/fallCalibration";

/**
 * Where recalibrating the fall detector stands, and the answer to it.
 *
 * ASKED EVERY FIVE SECONDS WHILE THE HEALTH TAB IS OPEN. A round takes fifteen
 * minutes to record and seconds to check, so faster would only be traffic.
 * Nothing polls while the tab is closed.
 *
 * AN ANSWER NAMES THE THRESHOLD IT WAS SHOWN. A screen left open across a
 * second question would otherwise accept a number nobody read; the server
 * refuses that and hands back the question as it stands, which replaces the
 * card, with `stale` set so the card can say why it changed under a tap.
 */

const POLL_MS = 5000;

export type CalibrationAnswer = "accept" | "decline";

export function useFallCalibration(): {
  view: CalibrationView | null;
  /** True while an answer is on its way. */
  answering: boolean;
  /** The answer did not land, and why, in words. */
  failure: string | null;
  /** The question changed before the answer arrived. */
  stale: boolean;
  answer: (decision: CalibrationAnswer) => void;
} {
  const [view, setView] = useState<CalibrationView | null>(null);
  const [answering, setAnswering] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const viewRef = useRef<CalibrationView | null>(null);
  viewRef.current = view;
  const open = useRef(true);

  const take = useCallback((body: unknown) => {
    const parsed = parseFallCalibration(body, Date.now());
    if (open.current) setView(parsed);
    return parsed;
  }, []);

  useEffect(() => {
    open.current = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ask = async () => {
      try {
        const res = await fetch(`${BASE}${FALL_CALIBRATION_PATH}`, {
          headers: { "X-Claimed-Uid": userId() },
        });
        // A server from before calibration has no route: the same as off.
        if (res.status === 404) {
          if (open.current) setView({ state: "off" });
        } else if (res.ok) {
          take(await res.json());
        }
        // Any other failure keeps what was last shown; the fall card already
        // says when the detector itself is not answering.
      } catch {
        // As above.
      }
      if (open.current) timer = setTimeout(() => void ask(), POLL_MS);
    };
    void ask();
    return () => {
      open.current = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [take]);

  const answer = useCallback(
    (decision: CalibrationAnswer) => {
      const current = viewRef.current;
      if (current === null || current.state !== "ready" || current.proposal === null) return;
      setAnswering(true);
      setFailure(null);
      setStale(false);
      void (async () => {
        try {
          const res = await fetch(`${BASE}${FALL_CALIBRATION_PATH}`, {
            method: "POST",
            headers: { "X-Claimed-Uid": userId(), "content-type": "application/json" },
            body: JSON.stringify({ decision, threshold: current.proposal?.threshold }),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as Record<string, unknown>;
          take(body);
          if (body["decided"] === false && open.current) setStale(true);
        } catch (err) {
          if (open.current) {
            setFailure(
              `The answer did not reach the server (${err instanceof Error ? err.message : String(err)}). Nothing changed.`,
            );
          }
        } finally {
          if (open.current) setAnswering(false);
        }
      })();
    },
    [take],
  );

  return { view, answering, failure, stale, answer };
}
