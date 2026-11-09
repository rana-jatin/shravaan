import { useTheme } from "../theme/ThemeContext";
import { motion, numeric, radius, space, typography } from "../theme/theme";
import { EmptyState, PressableCard, ValueUnit, visuallyHidden } from "./primitives";
import { ChevronRightIcon } from "./icons";
import {
  SLEEP_STAGE_LABEL,
  formatClock,
  formatDuration,
  sleepDescriptor,
  spokenDuration,
} from "../services/format";
import { haptics } from "../services/haptics";
import type { SleepNight, SleepStage } from "../types/sensors";

/**
 * Last night, in one card.
 *
 * ONE VISUALISATION, NOT TWO. The card used to carry a stacked proportion bar
 * AND a legend of four dotted rows underneath — the same four numbers drawn
 * twice, in two idioms, in 90px of card. What is here now is the §9 shape: one
 * row per stage, the bar IS the legend, and the duration sits at the end of the
 * row it belongs to. Four rows, four facts, no cross-referencing.
 *
 * THE BARS ARE ONE HUE, FOUR STEPS. Deep, light and REM are shades of the accent
 * and awake is grey — a ramp rather than four colours, so the card reads as one
 * measurement taken at different depths instead of four competing categories. It
 * also survives being read by anyone who does not separate a blue from a green,
 * and every stage is named in words at the head of its own row regardless.
 *
 * "GOOD" IS A DESCRIPTION OF THE RECORD. The word comes from duration and how
 * close bedtime sat to its usual hour — nothing else. It is set at body size
 * beside the duration, deliberately not in a badge: a score in a pill next to a
 * night's sleep reads as a grade somebody passed or failed, and sleep is quite
 * capable of making people anxious without help from us.
 */

/** Deepest first: the order the night is usually asked about. */
const STAGE_ORDER: SleepStage[] = ["deep", "light", "rem", "awake"];

export function SleepCard({ night, onOpen }: { night: SleepNight | null; onOpen: () => void }) {
  const { colors } = useTheme();

  if (night === null) {
    return (
      <PressableCard
        onPress={onOpen}
        label="Sleep, no data yet"
        hint="Opens the sleep detail screen"
      >
        <EmptyState
          title="No sleep data yet"
          body="Wear your connected device overnight to see sleep insights."
        />
      </PressableCard>
    );
  }

  const descriptor = sleepDescriptor(night.quality);
  const spoken = `Sleep, ${spokenDuration(night.totalMinutes)} last night, ${descriptor.toLowerCase()}. Asleep ${formatClock(night.bedtimeAt)}, awake ${formatClock(night.wakeAt)}.`;

  return (
    <PressableCard
      onPress={() => {
        haptics.impact();
        onOpen();
      }}
      label={spoken}
      hint="Opens the sleep detail screen"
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
        <span style={{ ...typography.label, color: colors.textMuted }}>Last night</span>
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

      <div style={{ display: "flex", alignItems: "baseline", gap: space.x1_5 }}>
        <ValueUnit value={formatDuration(night.totalMinutes)} size="display" />
        <span style={{ ...typography.heading, color: colors.textMuted }}>{descriptor}</span>
      </div>

      {/* The night's boundaries, as one line. An arrow between two clock times
          says "from here to here" in less space than two labelled fields, and
          the screen-reader label above spells both out in words. */}
      <div style={{ ...typography.body, ...numeric, color: colors.textMuted }}>
        {formatClock(night.bedtimeAt)} <span aria-hidden="true">→</span> {formatClock(night.wakeAt)}
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: space.half + 2,
          paddingTop: space.x1_5,
          borderTop: `1px solid ${colors.border}`,
        }}
      >
        {STAGE_ORDER.map((stage, i) => (
          <StageRow
            key={stage}
            stage={stage}
            minutes={night.stages[stage]}
            total={night.totalMinutes}
            index={i}
          />
        ))}
      </div>

      <span style={visuallyHidden}>{spoken}</span>
    </PressableCard>
  );
}

/**
 * One stage: its name, its share of the night, and how long that was.
 *
 * The grid columns are fixed rather than `auto` so four rows' bars start and end
 * at the same two x positions — the whole point of stacking them is that their
 * lengths are comparable at a glance, and a ragged left edge destroys that.
 *
 * The width transition is staggered by row so the four bars draw in sequence
 * when the card first appears. It is 40ms apart, which reads as one gesture
 * rather than as four separate animations.
 */
function StageRow({
  stage,
  minutes,
  total,
  index,
}: {
  stage: SleepStage;
  minutes: number;
  total: number;
  index: number;
}) {
  const { colors } = useTheme();
  const share = minutes / Math.max(1, total);

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "46px 1fr 56px",
        alignItems: "center",
        gap: space.x1,
      }}
    >
      <span style={{ ...typography.caption, color: colors.textMuted }}>
        {SLEEP_STAGE_LABEL[stage]}
      </span>
      <span
        aria-hidden="true"
        style={{
          height: 8,
          borderRadius: radius.pill,
          background: colors.track,
          overflow: "hidden",
          display: "block",
        }}
      >
        <span
          style={{
            display: "block",
            // A stage of zero still shows a sliver, so an empty row reads as
            // "almost none of this" rather than as a rendering failure.
            width: `${Math.max(share * 100, minutes > 0 ? 2 : 0)}%`,
            height: "100%",
            borderRadius: radius.pill,
            background: colors.sleep[stage],
            transition: `width ${motion.slow}ms ${motion.standard}`,
            transitionDelay: `${index * 40}ms`,
          }}
        />
      </span>
      <span style={{ ...typography.caption, ...numeric, color: colors.text, textAlign: "right" }}>
        {formatDuration(minutes)}
      </span>
    </div>
  );
}
