import type { ReactNode } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, radius, space, typography } from "../theme/theme";
import { TOUCH_MIN, usePressState } from "./primitives";
import { ChevronLeftIcon } from "./icons";

/**
 * The frame every detail screen sits in: back, title, subtitle, then content.
 *
 * ONE SHELL, SO FOUR SCREENS CANNOT DRIFT. The brief asks for the same shape at
 * every metric — current value, chart, min/max/average, range switch — and the
 * fastest way to lose that consistency is four screens each drawing their own
 * header. The back target is 44px and labelled with where it goes ("Back to
 * health overview"), not just "Back", because a screen reader user arriving at a
 * bare "button, Back" has to guess what they are leaving.
 *
 * IT IS A CONTINUATION, NOT A DIFFERENT PRODUCT (§28). Same title scale as the
 * dashboard header's compact state, same 16px gutter, same card geometry, same
 * 8pt rhythm — so arriving here reads as the screen going deeper rather than as
 * a modal opening on top of it. The push transition that brings it in is applied
 * by the route in `HealthDashboardScreen`, which is the only place that knows a
 * navigation happened.
 */

export function DetailScreen({
  title,
  subtitle,
  onBack,
  children,
}: {
  title: string;
  subtitle: string;
  onBack: () => void;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const { pressed, handlers } = usePressState();

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.x1,
          padding: `calc(${space.x1_5}px + env(safe-area-inset-top, 0px)) ${space.x2}px ${space.x1_5}px`,
          borderBottom: `1px solid ${colors.border}`,
          background: colors.background,
        }}
      >
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to health overview"
          {...handlers}
          style={{
            width: TOUCH_MIN,
            height: TOUCH_MIN,
            marginLeft: -space.x1_5,
            flex: "0 0 auto",
            display: "grid",
            placeItems: "center",
            background: pressed ? colors.cardPressed : "transparent",
            border: "none",
            borderRadius: radius.pill,
            color: colors.text,
            cursor: "pointer",
            transition: `background-color ${motion.fast}ms ${motion.standard}`,
          }}
        >
          <ChevronLeftIcon size={21} />
        </button>
        <div style={{ minWidth: 0 }}>
          <h1 style={{ ...typography.section, margin: 0, color: colors.text }}>{title}</h1>
          <p style={{ ...typography.caption, margin: "1px 0 0", color: colors.textMuted }}>
            {subtitle}
          </p>
        </div>
      </header>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          overscrollBehaviorY: "contain",
          padding: space.x2,
          paddingBottom: space.x4,
          display: "flex",
          flexDirection: "column",
          gap: space.x2,
        }}
      >
        {children}
      </div>
    </div>
  );
}
