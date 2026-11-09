import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTheme } from "../theme/ThemeContext";
import { space, typography } from "../theme/theme";
import { visuallyHidden } from "./primitives";

/**
 * Pull down to sync.
 *
 * WHY THE LISTENERS ARE ATTACHED BY HAND. React registers `touchmove` at the root
 * as a passive listener, and a passive listener cannot call `preventDefault` — so
 * an `onTouchMove` prop can read the gesture but cannot stop the browser from
 * scrolling during it, and the content fights the pull. These go on through
 * `addEventListener` with `{ passive: false }` for that one reason.
 *
 * THE PULL IS DAMPED, NOT LINEAR. 45% of the finger's travel, capped: a
 * one-to-one pull lets somebody drag the whole dashboard off the bottom of the
 * screen, and the damping is what makes the sheet feel attached to something.
 *
 * TOUCH ONLY, SO THERE IS A SECOND WAY IN. There is no pull gesture with a mouse,
 * which would leave a desktop browser unable to sync at all — hence "Sync now" in
 * the header menu and in the device sheet. Two affordances for one action,
 * because one of them does not exist on half the devices this is opened on.
 *
 * THE SHEET NO LONGER HOLDS A GAP OPEN WHILE THE SYNC RUNS. It used to, so the
 * indicator was not a flash between two frames of layout — but the indicator now
 * lives in `SyncPill`, floating under the header, and it needs no gap. So the
 * only thing that moves the content is the finger, and a sync started from the
 * menu does not shove the dashboard down by 34px (§17: live updates must not
 * cause layout jumps).
 *
 * IT ALSO OWNS SCROLL POSITION (§16). `onScroll` drives the header's compressed
 * state, and `restoreTo` puts the dashboard back where it was after a detail
 * screen closes — the overview unmounts while a detail is open, so without this
 * every trip into a chart and back returns to the top of the page.
 */

const THRESHOLD = 64;
const MAX_PULL = 96;
const DAMPING = 0.45;

export function PullToRefresh({
  onRefresh,
  refreshing,
  onScroll,
  restoreTo = 0,
  children,
}: {
  onRefresh: () => void;
  refreshing: boolean;
  /** Reported on every scroll frame, for the header's compressed state. */
  onScroll?: (scrollTop: number) => void;
  /** Where to put the scroller on mount. */
  restoreTo?: number;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const scroller = useRef<HTMLDivElement>(null);
  const [pull, setPull] = useState(0);
  const [settling, setSettling] = useState(false);

  // Layout effect rather than effect: the restore has to happen before the
  // browser paints, or the dashboard is visibly at the top for one frame and
  // then jumps to where it was.
  useLayoutEffect(() => {
    if (restoreTo > 0 && scroller.current !== null) scroller.current.scrollTop = restoreTo;
    // Deliberately mount-only. Re-running it on every change of `restoreTo`
    // would fight the person's own scrolling, since `restoreTo` is fed by the
    // very position this writes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const node = scroller.current;
    if (node === null) return;

    let startY: number | null = null;
    let travelled = 0;

    function onStart(event: TouchEvent) {
      // Only from the top. A pull that begins mid-scroll is a scroll.
      if (node === null || node.scrollTop > 0) return;
      startY = event.touches[0]?.clientY ?? null;
      travelled = 0;
      setSettling(false);
    }

    function onMove(event: TouchEvent) {
      if (startY === null || node === null) return;
      const y = event.touches[0]?.clientY;
      if (y === undefined) return;
      const delta = y - startY;
      if (delta <= 0) {
        // Upward again: hand the gesture back to the scroller.
        travelled = 0;
        setPull(0);
        startY = null;
        return;
      }
      if (node.scrollTop > 0) return;
      event.preventDefault();
      travelled = Math.min(MAX_PULL, delta * DAMPING);
      setPull(travelled);
    }

    function onEnd() {
      if (startY === null) return;
      startY = null;
      setSettling(true);
      if (travelled >= THRESHOLD) {
        onRefresh();
      }
      setPull(0);
      travelled = 0;
    }

    node.addEventListener("touchstart", onStart, { passive: true });
    node.addEventListener("touchmove", onMove, { passive: false });
    node.addEventListener("touchend", onEnd, { passive: true });
    node.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      node.removeEventListener("touchstart", onStart);
      node.removeEventListener("touchmove", onMove);
      node.removeEventListener("touchend", onEnd);
      node.removeEventListener("touchcancel", onEnd);
    };
  }, [onRefresh]);

  // Only the finger moves the content. The sync itself is reported by the pill
  // under the header, which costs no layout.
  const offset = pull;
  const label = pull >= THRESHOLD ? "Release to sync" : "Pull to sync";

  return (
    <div
      ref={scroller}
      onScroll={(event) => onScroll?.(event.currentTarget.scrollTop)}
      style={{
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        overscrollBehaviorY: "contain",
        WebkitOverflowScrolling: "touch",
      }}
    >
      <div
        aria-hidden={offset === 0}
        style={{
          height: offset,
          display: "grid",
          placeItems: "center",
          overflow: "hidden",
          ...typography.caption,
          color: colors.textMuted,
          opacity: offset > 12 ? 1 : 0,
          transition: settling ? "height 220ms ease, opacity 160ms ease" : undefined,
        }}
      >
        {label}
      </div>
      <div style={{ paddingBottom: space.x3 }}>{children}</div>
      {/* Announced once, rather than on every frame of the gesture. */}
      <p role="status" style={visuallyHidden}>
        {refreshing ? "Syncing sensor data" : ""}
      </p>
    </div>
  );
}
