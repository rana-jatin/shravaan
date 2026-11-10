import { useMemo, useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { numeric, space, typography } from "../theme/theme";
import {
  Card,
  Chip,
  EmptyState,
  SectionLabel,
  Stat,
  StatRow,
  StatusDot,
  ValueUnit,
} from "../components/primitives";
import { AnimatedNumber } from "../components/motion";
import { DetailScreen } from "../components/DetailScreen";
import { RangeTabs } from "../components/RangeTabs";
import { SensorChart } from "../components/SensorChart";
import { useNow } from "../hooks/useSensorData";
import {
  RANGE_LABEL,
  baselineCopy,
  formatClock,
  isStale,
  relativeTime,
  seriesSummary,
  spokenBaseline,
} from "../services/format";
import type { SensorFeed } from "../hooks/useSensorData";
import type { Range, SamplePoint } from "../types/sensors";

/**
 * Heart rate over a day, a week or a month.
 *
 * THE SHAPE IS THE SAME ONE THE DASHBOARD USES (§28). The current value at the
 * top, set large, with the same "within your usual range" sentence the hero card
 * carries — literally the same `baselineCopy` call, so the two can never
 * disagree about the same two numbers. Then the range switch, the chart, the
 * three figures, and the readings themselves. Nothing here is a different idea
 * of what a metric screen is; it is the dashboard card, opened.
 *
 * THE FIGURES ARE MIN, MAX AND AVERAGE, AND NOTHING ELSE. A resting heart rate,
 * a recovery figure or a zone breakdown all require a model of the person on top
 * of the readings, and this screen does not have one.
 *
 * THE RECENT LIST IS THE THIRD LEVEL, AND ONLY HERE. Individual timestamped
 * readings are the finest grain this product holds. They are worth a tap and
 * they would be noise on a dashboard, which is exactly the progressive
 * disclosure split §7 asks for.
 */

/** How many individual readings to list. Enough to scan, short enough to end. */
const RECENT_COUNT = 8;

export function HeartRateDetailScreen({ feed, onBack }: { feed: SensorFeed; onBack: () => void }) {
  const { colors } = useTheme();
  const [range, setRange] = useState<Range>("today");
  const now = useNow(30_000);

  const bucket = feed.snapshot ? Math.floor(feed.snapshot.timestamp / 60_000) : 0;
  const series = useMemo(
    () => feed.service.series("heartRate", range),
    // Recomputed once a minute; the live value above the chart updates on its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the service's answer changes with the clock, which the rule cannot see
    [feed.service, range, bucket],
  );

  const current = feed.snapshot?.heartRate ?? null;
  const baseline = feed.baselines.heartRate ?? null;
  const comparison = baselineCopy(current, baseline, "bpm");
  const stale = isStale(feed.lastSyncedAt, now);
  const recent = recentReadings(series.points);

  return (
    <DetailScreen title="Heart rate" subtitle={RANGE_LABEL[range]} onBack={onBack}>
      <Card tone="raised" style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
        <span style={{ ...typography.label, color: colors.textMuted }}>Current</span>

        {current === null ? (
          <EmptyState
            title="No recent reading"
            body="Your band is not sending heart rate right now."
          />
        ) : (
          <>
            <ValueUnit value={<AnimatedNumber value={current} />} unit="bpm" size="hero" />
            <Chip
              tone={comparison.tone === "notice" ? "notice" : "live"}
              leading={
                <StatusDot colour={comparison.tone === "notice" ? colors.notice : colors.live} />
              }
            >
              {comparison.text}
            </Chip>
            <span
              style={{ ...typography.caption, color: colors.textFaint }}
              aria-label={`${spokenBaseline(current, baseline, "bpm")}. ${stale ? "Last reading" : "Updated"} ${relativeTime(feed.lastSyncedAt, now)}`}
            >
              {stale ? "Last reading" : "Updated"} {relativeTime(feed.lastSyncedAt, now)}
            </span>
          </>
        )}
      </Card>

      <RangeTabs value={range} onChange={setRange} label="Heart rate time range" />

      <Card style={{ display: "flex", flexDirection: "column", gap: space.x2 }}>
        {series.average === null ? (
          <EmptyState
            title="No readings in this period"
            body="Wear your band to fill this chart in."
          />
        ) : (
          <>
            <SensorChart
              points={series.points}
              unit={series.unit}
              xTicks={series.xTicks}
              gaps={series.gaps}
              summary={seriesSummary("Heart rate", RANGE_LABEL[range], series, series.unit)}
            />
            <StatRow>
              <Stat label="Average" value={`${Math.round(series.average)} bpm`} />
              <Stat label="Lowest" value={`${Math.round(series.min ?? 0)} bpm`} />
              <Stat label="Highest" value={`${Math.round(series.max ?? 0)} bpm`} />
            </StatRow>
          </>
        )}
      </Card>

      {range === "today" && recent.length > 0 && (
        <section aria-label="Recent readings">
          <SectionLabel>Recent readings</SectionLabel>
          <Card style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            {recent.map((point) => (
              <div
                key={point.t}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: space.x1,
                  minHeight: 30,
                  ...typography.body,
                  ...numeric,
                }}
              >
                <span style={{ color: colors.textMuted }}>{formatClock(point.t)}</span>
                <span style={{ color: colors.text }}>{Math.round(point.value ?? 0)} bpm</span>
              </div>
            ))}
          </Card>
        </section>
      )}

      <section aria-label="About these readings">
        <SectionLabel>Reading details</SectionLabel>
        <Card style={{ display: "flex", flexDirection: "column", gap: space.x1 }}>
          <Stat label="Data source" value="Wearable" sub="Optical sensor on the band" />
          <p style={{ ...typography.caption, color: colors.textFaint, margin: 0 }}>
            These are sensor readings, not a medical measurement. Movement, a loose strap and cold
            hands all change what the band records.
          </p>
        </Card>
      </section>
    </DetailScreen>
  );
}

/**
 * The last few readings with a value, newest last.
 *
 * Points with no reading are dropped rather than listed as "—": a list of
 * timestamps is a record of what the sensor saw, and a row saying the sensor saw
 * nothing at 2:15 is not something anybody scans a list for. The gap is already
 * reported where it belongs, shaded on the chart above.
 */
function recentReadings(points: SamplePoint[]): SamplePoint[] {
  return points.filter((point) => point.value !== null).slice(-RECENT_COUNT);
}
