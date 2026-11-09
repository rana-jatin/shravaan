import { useTheme } from "../theme/ThemeContext";
import { numeric, space, typography } from "../theme/theme";
import { Card } from "./primitives";
import type { Trend } from "../types/sensors";

/**
 * How the last week compares with the one before it.
 *
 * A DIRECTION IS NOT A VERDICT. Fewer steps than last week is not "worse" and a
 * lower resting heart rate is not "better" — either can be a holiday, a cold, or
 * a week spent on a train. So the arrow is neutral in colour (the same muted grey
 * as the text) and the sentence says what changed, not whether that is good.
 * Colouring a down arrow green is the moment a dashboard starts grading somebody.
 *
 * The figures come from the dataset rather than from copy: `Trend#note` is
 * computed by the feed, so a trend that says "12% more than last week" is one
 * that actually is.
 */

export function TrendCard({ trend }: { trend: Trend }) {
  const { colors } = useTheme();
  const arrow = trend.direction === "up" ? "↑" : trend.direction === "down" ? "↓" : "→";

  return (
    <Card style={{ display: "flex", flexDirection: "column", gap: space.half, minHeight: 92 }}>
      <span style={{ ...typography.caption, color: colors.textMuted }}>{trend.label}</span>
      <span style={{ ...typography.heading, ...numeric, color: colors.text }}>{trend.value}</span>
      <span
        style={{
          ...typography.caption,
          ...numeric,
          color: colors.textFaint,
          display: "flex",
          gap: 4,
        }}
      >
        <span aria-hidden="true">{arrow}</span>
        {trend.note}
      </span>
    </Card>
  );
}

export function TrendGrid({ trends }: { trends: Trend[] }) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
        gap: space.x1_5,
      }}
    >
      {trends.map((trend) => (
        <TrendCard key={trend.id} trend={trend} />
      ))}
    </div>
  );
}
