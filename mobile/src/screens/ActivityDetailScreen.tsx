import { useMemo, useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import {
  Card,
  EmptyState,
  MetaFigure,
  ProgressBar,
  SectionLabel,
  ValueUnit,
} from "../components/primitives";
import { AnimatedNumber } from "../components/motion";
import { DetailScreen } from "../components/DetailScreen";
import { RangeTabs } from "../components/RangeTabs";
import { SensorBars } from "../components/SensorChart";
import { RANGE_LABEL, formatCount } from "../services/format";
import type { SensorFeed } from "../hooks/useSensorData";
import type { ActivityDay, Range } from "../types/sensors";

/**
 * Steps by hour, by day, by month.
 *
 * Today is drawn by hour, because the question about today is when somebody
 * walked. A week is drawn by day, because the question about a week is which days
 * they did. Same chart component, two different questions — and the hours that
 * have not happened yet are outlined rather than drawn as zero, since an empty
 * evening and an evening spent sitting still are not the same fact.
 */

export function ActivityDetailScreen({ feed, onBack }: { feed: SensorFeed; onBack: () => void }) {
  const { colors } = useTheme();
  const [range, setRange] = useState<Range>("today");

  const bucket = feed.snapshot ? Math.floor(feed.snapshot.timestamp / 60_000) : 0;
  // Recomputed once a minute: the service's answer changes with the clock, which the rule cannot see.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const view = useMemo(() => feed.service.activity(range), [feed.service, range, bucket]);

  const today = view.today;
  const noDevice = feed.status === "no-device";

  return (
    <DetailScreen title="Activity" subtitle={RANGE_LABEL[range]} onBack={onBack}>
      {noDevice ? (
        <Card>
          <EmptyState
            title="No step data"
            body="Connect a wearable to record steps, distance and active time."
          />
        </Card>
      ) : (
        <>
          <Card tone="raised" style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
            <span style={{ ...typography.label, color: colors.textMuted }}>Today</span>
            <div>
              <ValueUnit
                value={<AnimatedNumber value={today.steps} group />}
                unit="steps"
                size="hero"
              />
              <div style={{ ...typography.body, color: colors.textMuted, marginTop: 2 }}>
                of {formatCount(today.goal)} goal
              </div>
            </div>
            <ProgressBar
              fraction={today.goal === 0 ? 0 : today.steps / today.goal}
              label="Steps towards today's goal"
              valueText={`${formatCount(today.steps)} of ${formatCount(today.goal)} steps`}
              height={9}
              colour={today.steps >= today.goal ? colors.live : colors.accent}
            />
            {/* Estimates, and labelled as such in the row itself rather than in a
                footnote — distance and active time are both modelled from the
                step count, and a figure that looks measured beside one that is
                will be read as measured. */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.x2,
                paddingTop: space.x1_5,
                borderTop: `1px solid ${colors.border}`,
              }}
            >
              <MetaFigure
                label="Distance · estimated"
                value={today.distanceKm.toFixed(1)}
                unit="km"
              />
              <span
                aria-hidden="true"
                style={{
                  width: 1,
                  alignSelf: "stretch",
                  background: colors.border,
                  flex: "0 0 auto",
                }}
              />
              <MetaFigure label="Active · estimated" value={`${today.activeMinutes}`} unit="min" />
            </div>
          </Card>

          <RangeTabs value={range} onChange={setRange} label="Activity time range" />

          <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
            {range === "today" ? (
              <HourlyChart day={today} />
            ) : (
              <DailyChart days={view.days} range={range} />
            )}
          </Card>

          {range === "week" && (
            <section aria-label="Steps by day">
              <SectionLabel>This week</SectionLabel>
              <Card style={{ display: "flex", flexDirection: "column", gap: space.x1 }}>
                {view.days.map((day) => (
                  <DayRow key={day.date} day={day} peak={peakOf(view.days)} />
                ))}
              </Card>
            </section>
          )}
        </>
      )}
    </DetailScreen>
  );
}

function peakOf(days: ActivityDay[]): number {
  return days.reduce((max, day) => Math.max(max, day.steps), 0);
}

function HourlyChart({ day }: { day: ActivityDay }) {
  const { colors } = useTheme();
  const bars = day.hourly.map((value, hour) => ({
    label:
      hour % 6 === 0
        ? `${hour === 0 ? 12 : hour > 12 ? hour - 12 : hour}${hour < 12 ? "a" : "p"}`
        : "",
    value,
  }));
  const recorded = day.hourly.filter((v): v is number => v !== null);
  const busiest = recorded.length > 0 ? Math.max(...recorded) : 0;

  return (
    <>
      <span style={{ ...typography.label, color: colors.textMuted }}>Steps by hour</span>
      <SensorBars
        bars={bars}
        labelEvery={6}
        summary={`Steps by hour today. ${formatCount(day.steps)} steps so far, busiest hour ${formatCount(busiest)} steps. Hours still to come have no reading.`}
        footnote="Outlined bars are hours with no reading yet"
      />
    </>
  );
}

function DailyChart({ days, range }: { days: ActivityDay[]; range: Range }) {
  const { colors } = useTheme();
  const bars = days.map((day) => ({
    label:
      range === "week"
        ? new Date(`${day.date}T00:00`).toLocaleDateString([], { weekday: "short" }).slice(0, 1)
        : "",
    value: day.steps,
  }));
  const average = days.length === 0 ? 0 : days.reduce((sum, d) => sum + d.steps, 0) / days.length;

  return (
    <>
      <span style={{ ...typography.label, color: colors.textMuted }}>Steps by day</span>
      <SensorBars
        bars={bars}
        labelEvery={range === "week" ? 1 : 7}
        highlightLast
        summary={`Steps by day over the ${range === "week" ? "last 7 days" : "last 30 days"}. Average ${formatCount(Math.round(average))} steps a day. Today is the last bar.`}
        footnote={`${formatCount(Math.round(average))} steps a day on average`}
      />
    </>
  );
}

/** The week as rows, which is how the brief draws it and how a list reads best. */
function DayRow({ day, peak }: { day: ActivityDay; peak: number }) {
  const { colors } = useTheme();
  const weekday = new Date(`${day.date}T00:00`).toLocaleDateString([], { weekday: "short" });
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "38px 1fr 62px",
        alignItems: "center",
        gap: space.x1,
        minHeight: 26,
      }}
    >
      <span style={{ ...typography.caption, color: colors.textMuted }}>{weekday}</span>
      <div
        aria-hidden="true"
        style={{ height: 8, borderRadius: radius.pill, background: colors.track }}
      >
        <div
          style={{
            width: `${peak === 0 ? 0 : (day.steps / peak) * 100}%`,
            height: "100%",
            borderRadius: radius.pill,
            background: colors.accent,
          }}
        />
      </div>
      <span style={{ ...typography.caption, ...numeric, color: colors.text, textAlign: "right" }}>
        {formatCount(day.steps)}
      </span>
    </div>
  );
}
