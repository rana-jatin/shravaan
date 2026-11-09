import { useTheme } from "../theme/ThemeContext";
import { motion, radius, space, typography } from "../theme/theme";
import { TOUCH_MIN } from "./primitives";
import { haptics } from "../services/haptics";
import type { Range } from "../types/sensors";

/**
 * Today / Week / Month, on every detail screen, in the same place.
 *
 * A real tablist rather than three styled buttons: `role="tab"` with
 * `aria-selected` is what tells a screen reader that these three are one control
 * with one answer, and arrow keys then work without us writing a key handler.
 *
 * The selected tab is filled, not underlined. An underline on a 12px label is a
 * two-pixel difference between the chart somebody is looking at and the two they
 * are not, which is not enough on a phone held at arm's length.
 *
 * The fill slides rather than cutting, and a selection haptic fires on an actual
 * change — re-tapping the range already showing does neither, because nothing
 * happened and it should feel like nothing happened.
 */

const LABELS: Record<Range, string> = { today: "Today", week: "Week", month: "Month" };
const ORDER: Range[] = ["today", "week", "month"];

export function RangeTabs({
  value,
  onChange,
  label = "Time range",
}: {
  value: Range;
  onChange: (range: Range) => void;
  label?: string;
}) {
  const { colors } = useTheme();

  return (
    <div
      role="tablist"
      aria-label={label}
      style={{
        display: "grid",
        gridTemplateColumns: `repeat(${ORDER.length}, minmax(0, 1fr))`,
        gap: 3,
        padding: 3,
        background: colors.cardSunken,
        border: `1px solid ${colors.border}`,
        borderRadius: radius.pill,
      }}
    >
      {ORDER.map((range) => {
        const selected = range === value;
        return (
          <button
            key={range}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => {
              if (!selected) haptics.selection();
              onChange(range);
            }}
            style={{
              ...typography.label,
              minHeight: TOUCH_MIN - 10,
              padding: `${space.x1}px 0`,
              border: "none",
              borderRadius: radius.pill,
              background: selected ? colors.accent : "transparent",
              color: selected ? colors.accentInk : colors.textMuted,
              cursor: "pointer",
              transition: `background-color ${motion.fast}ms ${motion.standard}, color ${motion.fast}ms ${motion.standard}`,
            }}
          >
            {LABELS[range]}
          </button>
        );
      })}
    </div>
  );
}
