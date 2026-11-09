import { useEffect, useRef, useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, radius, space, typography } from "../theme/theme";
import { CheckIcon, RefreshIcon } from "./icons";

/**
 * The floating sync indicator (brief §11): a pill near the header, not a screen.
 *
 * THE POINT IS WHAT IT REPLACES. Swapping the dashboard for a spinner while a
 * sync runs throws away everything already on screen — readings that are still
 * perfectly good, just a minute old — and then throws the layout back at the
 * person a second later. The pill leaves all of it in place and reports the
 * sync from the corner, which is the honest shape of the operation: nothing is
 * unknown, something is being refreshed.
 *
 * IT LEAVES. "Syncing…" while it runs, "Updated just now" for a beat, then gone.
 * A permanent "✓ Updated" badge is a badge nobody reads by the third day, and
 * the header chip already carries the standing answer to "is this current?".
 *
 * ONE LIVE REGION, POLITE. `role="status"` announces the transition once when it
 * settles; it deliberately does not announce every frame, and it is polite
 * rather than assertive because a finished sync should never cut across what a
 * screen reader is in the middle of saying.
 */

type Phase = "idle" | "syncing" | "settled";

/** How long "Updated just now" stays before the pill goes away. */
const SETTLED_MS = 2400;

export function SyncPill({ syncing }: { syncing: boolean }) {
  const { colors, cardShadow } = useTheme();
  const [phase, setPhase] = useState<Phase>("idle");
  const wasSyncing = useRef(false);

  useEffect(() => {
    if (syncing) {
      wasSyncing.current = true;
      setPhase("syncing");
      return;
    }
    // Only show "Updated" after a sync that actually ran. Without this the pill
    // flashes a success message on first mount, before anything has synced.
    if (!wasSyncing.current) return;
    wasSyncing.current = false;
    setPhase("settled");
    const timer = setTimeout(() => setPhase("idle"), SETTLED_MS);
    return () => clearTimeout(timer);
  }, [syncing]);

  const busy = phase === "syncing";

  return (
    <>
      {phase !== "idle" && (
        <div
          aria-hidden="true"
          data-motion="enter"
          style={{
            position: "absolute",
            // Below the header's own content and centred, so it reads as
            // belonging to the screen rather than to any one control in the bar.
            top: `calc(100% - ${space.x1}px)`,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 9,
            display: "inline-flex",
            alignItems: "center",
            gap: space.half + 2,
            ...typography.caption,
            color: busy ? colors.textMuted : colors.live,
            background: colors.cardRaised,
            border: `1px solid ${busy ? colors.border : colors.live}`,
            borderRadius: radius.pill,
            padding: `5px ${space.x1_5}px`,
            boxShadow: cardShadow ?? "0 6px 18px rgba(2, 6, 23, 0.45)",
            whiteSpace: "nowrap",
            animation: `sensor-pill-in ${motion.base}ms ${motion.standard} both`,
          }}
        >
          <span
            style={{
              display: "grid",
              placeItems: "center",
              // Only the icon turns, and only while there is something to turn
              // for. A check mark that spun would be celebrating.
              animation: busy ? `sensor-spin 900ms linear infinite` : undefined,
            }}
          >
            {busy ? <RefreshIcon size={12} /> : <CheckIcon size={12} />}
          </span>
          {busy ? "Syncing…" : "Updated just now"}
        </div>
      )}

      <p
        role="status"
        aria-live="polite"
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          overflow: "hidden",
          clip: "rect(0 0 0 0)",
          whiteSpace: "nowrap",
          margin: -1,
        }}
      >
        {phase === "settled" ? "Sensor data updated" : ""}
      </p>
    </>
  );
}
