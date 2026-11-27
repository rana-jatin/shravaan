import { useEffect } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, numeric, radius, space, typography } from "../theme/theme";
import { EmptyState, MetaFigure, PressableCard, ProgressBar, ValueUnit } from "./primitives";
import { AnimatedNumber, useOneShot } from "./motion";
import { CheckIcon, ChevronRightIcon } from "./icons";
import { formatCount } from "../services/format";
import { haptics } from "../services/haptics";
import type { ActivityDay } from "../types/sensors";

/**
 * Steps, and the two figures that come free with them.
 *
 * STEPS ARE THE HEADLINE AND CALORIES ARE NOT THERE AT ALL. A step count is
 * measured; an energy figure is modelled from a step count, a guessed weight and
 * a guessed stride, and putting it beside a measurement in the same type size
 * invites it to be read as one. Distance is the same estimate — it is shown, in
 * the small row at the bottom, where an estimate belongs.
 *
 * THE BAR IS THE ONE PLACE A NUMBER MAY ENCOURAGE. Progress towards a goal
 * somebody chose is not a verdict on their health, which is why it gets a fill
 * and a percentage while every vital on this screen gets neither.
 *
 * THE GOAL, REACHED, IS MARKED ONCE (brief §8). A ring expands out of the bar,
 * once, on the crossing — not on every render at or above the goal, or a day
 * spent over 8,000 steps would pulse all evening. `useOneShot` is what holds
 * that distinction, and the same edge fires the one success haptic on this
 * screen. No confetti: the brief rules it out and it would be the only thing on
 * the dashboard louder than the readings.
 */

export function ActivityCard({
  day,
  available,
  countsSteps,
  onOpen,
}: {
  day: ActivityDay | null;
  available: boolean;
  /**
   * False for a device with no step counter, which is connected and still has
   * no steps to show. The empty card then says that, not "connect".
   */
  countsSteps?: boolean;
  onOpen: () => void;
}) {
  const { colors } = useTheme();

  const reached = day !== null && day.goal > 0 && day.steps >= day.goal;
  const celebrating = useOneShot(reached);

  // The haptic rides the same edge as the ring, so a goal crossed while the
  // screen is open is felt once and a goal already met when it opened is not
  // felt at all. A passive step tick must never buzz (§18).
  useEffect(() => {
    if (celebrating) haptics.success();
  }, [celebrating]);

  if (!available || day === null) {
    return (
      <PressableCard
        onPress={onOpen}
        label="Activity, no step data yet"
        hint="Opens the activity detail screen"
      >
        <EmptyState
          title="No step data yet"
          body={
            countsSteps === false
              ? "This device does not count steps."
              : "Connect your wearable to see today's steps, distance and active time."
          }
        />
      </PressableCard>
    );
  }

  const fraction = day.goal === 0 ? 0 : day.steps / day.goal;
  const percent = Math.round(fraction * 100);
  const remaining = Math.max(0, day.goal - day.steps);

  return (
    <PressableCard
      onPress={() => {
        haptics.impact();
        onOpen();
      }}
      label={`Activity, ${formatCount(day.steps)} steps today, ${percent} percent of a ${formatCount(day.goal)} step goal`}
      hint="Opens the activity detail screen"
      style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: space.x1,
        }}
      >
        <span style={{ ...typography.label, color: colors.textMuted }}>Steps today</span>
        <span
          style={{
            ...typography.label,
            color: colors.accent,
            display: "inline-flex",
            alignItems: "center",
            gap: 3,
          }}
        >
          Details
          <ChevronRightIcon size={12} />
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "flex-end", gap: space.x1_5 }}>
        <ValueUnit value={<AnimatedNumber value={day.steps} group />} size="display" />
        {reached && (
          <span
            style={{
              ...typography.label,
              color: colors.live,
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              paddingBottom: 5,
            }}
          >
            <CheckIcon size={13} />
            Daily goal reached
          </span>
        )}
      </div>

      {/* The bar, and the ring that leaves it when the goal is crossed. The ring
          is `position: absolute` over the track so it cannot change the card's
          height while it plays — a success animation that reflows the page is
          worse than none. */}
      <div style={{ position: "relative" }}>
        <ProgressBar
          fraction={fraction}
          label="Steps towards today's goal"
          valueText={`${formatCount(day.steps)} of ${formatCount(day.goal)} steps`}
          height={9}
          colour={reached ? colors.live : colors.accent}
        />
        {celebrating && (
          <span
            aria-hidden="true"
            style={{
              position: "absolute",
              inset: -2,
              borderRadius: radius.pill,
              border: `2px solid ${colors.live}`,
              animation: `sensor-goal-ring ${motion.slow}ms ${motion.standard} both`,
            }}
          />
        )}
      </div>

      <div style={{ ...typography.caption, ...numeric, color: colors.textMuted }}>
        {reached
          ? `${formatCount(day.steps - day.goal)} steps past your ${formatCount(day.goal)} goal`
          : `${percent}% of your goal · ${formatCount(remaining)} steps to go`}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.x2,
          paddingTop: space.x1_5,
          borderTop: `1px solid ${colors.border}`,
        }}
      >
        <MetaFigure label="Distance · estimated" value={day.distanceKm.toFixed(1)} unit="km" />
        <span
          aria-hidden="true"
          style={{ width: 1, alignSelf: "stretch", background: colors.border, flex: "0 0 auto" }}
        />
        <MetaFigure label="Active · estimated" value={`${day.activeMinutes}`} unit="min" />
      </div>
    </PressableCard>
  );
}
