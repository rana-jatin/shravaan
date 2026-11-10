import { useMemo } from "react";
import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import { Card, EmptyState, SectionLabel, Stat, ValueUnit } from "../components/primitives";
import { DetailScreen } from "../components/DetailScreen";
import { SensorBars, SleepTimeline } from "../components/SensorChart";
import {
  SLEEP_STAGE_LABEL,
  formatClock,
  formatDuration,
  sleepDescriptor,
  spokenDuration,
} from "../services/format";
import type { SensorFeed } from "../hooks/useSensorData";
import type { SleepNight, SleepStage } from "../types/sensors";

/**
 * Last night, in full: the hypnogram, the four figures, and the week around it.
 *
 * THE TIMELINE IS THE POINT OF THIS SCREEN. A total says how long; the band says
 * what the night was shaped like — whether the deep stretches came early, how many
 * times it broke. That is the one thing the card on the dashboard cannot show, and
 * it is why tapping through is worth a screen.
 *
 * A NIGHT WITH NO RECORD IS AN OUTLINE, NOT A ZERO. The weekly chart draws a
 * missing night as an empty slot, because a night the band spent charging is not a
 * night without sleep — and a bar at zero would tell somebody they did not sleep.
 */

const STAGE_ORDER: SleepStage[] = ["awake", "light", "deep", "rem"];

export function SleepDetailScreen({ feed, onBack }: { feed: SensorFeed; onBack: () => void }) {
  const { colors } = useTheme();
  const nights = useMemo(
    () => feed.service.sleepNights(7),
    // Again when sleep comes or goes from the feed: the service's answer
    // depends on it, which the rule cannot see.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feed.service, feed.availability.sleep],
  );
  const night = nights[0] ?? null;

  return (
    <DetailScreen title="Sleep" subtitle="Last night" onBack={onBack}>
      {night === null ? (
        <Card>
          <EmptyState
            title="No sleep data yet"
            body="Wear your band overnight and last night's sleep will appear here."
          />
        </Card>
      ) : (
        <>
          <Card tone="raised" style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
            <span style={{ ...typography.label, color: colors.textMuted }}>Time asleep</span>
            <div style={{ display: "flex", alignItems: "baseline", gap: space.x1_5 }}>
              <ValueUnit value={formatDuration(night.totalMinutes)} size="hero" />
              <span style={{ ...typography.heading, color: colors.textMuted }}>
                {sleepDescriptor(night.quality)}
              </span>
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                ...typography.caption,
                ...numeric,
                color: colors.textMuted,
              }}
            >
              <span>{formatClock(night.bedtimeAt)}</span>
              <span>{formatClock(night.wakeAt)}</span>
            </div>

            <SleepTimeline
              segments={night.segments}
              totalMinutes={night.totalMinutes}
              summary={timelineSummary(night)}
            />

            <div style={{ display: "flex", flexDirection: "column", gap: space.x1 }}>
              {STAGE_ORDER.map((stage) => (
                <StageRow
                  key={stage}
                  stage={stage}
                  minutes={night.stages[stage]}
                  total={night.totalMinutes}
                />
              ))}
            </div>
          </Card>

          <Card>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: space.x2,
              }}
            >
              <Stat label="Bedtime" value={formatClock(night.bedtimeAt)} />
              <Stat label="Wake time" value={formatClock(night.wakeAt)} />
              <Stat label="Total sleep" value={formatDuration(night.totalMinutes)} />
              <Stat label="Awake" value={formatDuration(night.awakeMinutes)} />
            </div>
          </Card>

          <section aria-label="Sleep this week">
            <SectionLabel>This week</SectionLabel>
            <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
              <WeeklySleep nights={nights} />
            </Card>
          </section>

          <p style={{ ...typography.caption, color: colors.textFaint, margin: 0 }}>
            Sleep stages are estimated by the band from movement and heart rate. They describe the
            night it recorded, not a diagnosis.
          </p>
        </>
      )}
    </DetailScreen>
  );
}

function StageRow({
  stage,
  minutes,
  total,
}: {
  stage: SleepStage;
  minutes: number;
  total: number;
}) {
  const { colors } = useTheme();
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "54px 1fr 58px",
        alignItems: "center",
        gap: space.x1,
      }}
    >
      <span style={{ ...typography.caption, color: colors.textMuted }}>
        {SLEEP_STAGE_LABEL[stage]}
      </span>
      <div
        aria-hidden="true"
        style={{ height: 8, borderRadius: radius.pill, background: colors.track }}
      >
        <div
          style={{
            width: `${(minutes / Math.max(1, total)) * 100}%`,
            height: "100%",
            borderRadius: radius.pill,
            background: colors.sleep[stage],
          }}
        />
      </div>
      <span style={{ ...typography.caption, ...numeric, color: colors.text, textAlign: "right" }}>
        {formatDuration(minutes)}
      </span>
    </div>
  );
}

function WeeklySleep({ nights }: { nights: (SleepNight | null)[] }) {
  const { colors } = useTheme();
  // Oldest first, so the week reads left to right like every other chart here.
  const ordered = [...nights].reverse();
  // A night with no record still has a weekday: it is taken from its position in
  // the week rather than from the night, which is the thing that is missing.
  const bars = ordered.map((night, i) => {
    const morning = new Date();
    morning.setHours(0, 0, 0, 0);
    morning.setDate(morning.getDate() - (ordered.length - 1 - i));
    return {
      label: morning.toLocaleDateString([], { weekday: "short" }).slice(0, 1),
      value: night === null ? null : Math.round((night.totalMinutes / 60) * 10) / 10,
    };
  });
  const recorded = ordered.filter((n): n is SleepNight => n !== null);
  const average =
    recorded.length === 0
      ? 0
      : Math.round(recorded.reduce((sum, n) => sum + n.totalMinutes, 0) / recorded.length);
  const missing = ordered.length - recorded.length;

  return (
    <>
      <span style={{ ...typography.label, color: colors.textMuted }}>Hours asleep</span>
      <SensorBars
        bars={bars}
        colour={colors.sleep.deep}
        summary={`Sleep over the last 7 nights. Average ${spokenDuration(average)}.${missing > 0 ? ` ${missing} night${missing === 1 ? "" : "s"} have no record.` : ""}`}
        footnote={
          missing > 0
            ? `${formatDuration(average)} a night on average · outlined nights have no record`
            : `${formatDuration(average)} a night on average`
        }
      />
    </>
  );
}

function timelineSummary(night: SleepNight): string {
  const stages = STAGE_ORDER.map(
    (stage) => `${SLEEP_STAGE_LABEL[stage]} ${spokenDuration(night.stages[stage])}`,
  ).join(", ");
  return `Sleep from ${formatClock(night.bedtimeAt)} to ${formatClock(night.wakeAt)}. ${stages}.`;
}
