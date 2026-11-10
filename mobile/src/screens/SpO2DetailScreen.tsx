import { useMemo, useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { space, typography } from "../theme/theme";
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
  isStale,
  relativeTime,
  seriesSummary,
} from "../services/format";
import type { SensorFeed } from "../hooks/useSensorData";
import type { Range } from "../types/sensors";

/**
 * Blood oxygen over a day, a week or a month.
 *
 * SpO2 is the reading on this screen most likely to be misread, and the design
 * answers that in two places rather than one. The band's own accuracy limits are
 * stated under the chart — a wrist reading moves with how tight the strap is and
 * how cold the hand is, and a number that arrives without that caveat invites
 * somebody to act on a two-point dip. And the range is shown as "today's range",
 * the span the sensor recorded, never as a band with a pass mark: the phrase
 * "normal range" on a vital sign is a clinical claim, and this client holds no
 * clinical bands to back one.
 */

export function SpO2DetailScreen({ feed, onBack }: { feed: SensorFeed; onBack: () => void }) {
  const { colors } = useTheme();
  const [range, setRange] = useState<Range>("today");
  const now = useNow(30_000);

  const bucket = feed.snapshot ? Math.floor(feed.snapshot.timestamp / 60_000) : 0;
  // Recomputed once a minute: the service's answer changes with the clock, which the rule cannot see.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const series = useMemo(() => feed.service.series("spo2", range), [feed.service, range, bucket]);

  const current = feed.snapshot?.spo2 ?? null;
  const comparison = baselineCopy(current, feed.baselines.spo2 ?? null, "%");
  const stale = isStale(feed.lastSyncedAt, now);
  const rangeText =
    series.min === null || series.max === null
      ? "—"
      : `${Math.round(series.min)}% – ${Math.round(series.max)}%`;

  return (
    <DetailScreen title="Blood oxygen" subtitle={`SpO₂ · ${RANGE_LABEL[range]}`} onBack={onBack}>
      <Card tone="raised" style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
        <span style={{ ...typography.label, color: colors.textMuted }}>Current</span>

        {current === null ? (
          <EmptyState title="No recent reading" body="Your band is not sending SpO₂ right now." />
        ) : (
          <>
            <ValueUnit value={<AnimatedNumber value={current} />} unit="%" size="hero" />
            <Chip
              tone={comparison.tone === "notice" ? "notice" : "live"}
              leading={
                <StatusDot colour={comparison.tone === "notice" ? colors.notice : colors.live} />
              }
            >
              {comparison.text}
            </Chip>
            <span style={{ ...typography.caption, color: colors.textFaint }}>
              {stale ? "Last reading" : "Updated"} {relativeTime(feed.lastSyncedAt, now)}
            </span>
          </>
        )}
      </Card>

      <RangeTabs value={range} onChange={setRange} label="Blood oxygen time range" />

      <Card style={{ display: "flex", flexDirection: "column", gap: space.x2 }}>
        {series.average === null ? (
          <EmptyState
            title="No readings in this period"
            body="Wear your band to fill this chart in."
          />
        ) : (
          <>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: space.x1_5,
              }}
            >
              <Stat
                label={range === "today" ? "Today's range" : "Range"}
                value={rangeText}
                sub="What the sensor recorded"
              />
              <Stat label="Average" value={`${Math.round(series.average)}%`} />
            </div>

            <SensorChart
              points={series.points}
              unit={series.unit}
              xTicks={series.xTicks}
              gaps={series.gaps}
              summary={seriesSummary("Blood oxygen", RANGE_LABEL[range], series, series.unit)}
            />

            <StatRow>
              <Stat label="Lowest" value={`${Math.round(series.min ?? 0)}%`} />
              <Stat label="Average" value={`${Math.round(series.average)}%`} />
              <Stat label="Highest" value={`${Math.round(series.max ?? 0)}%`} />
            </StatRow>
          </>
        )}
      </Card>

      <section aria-label="About these readings">
        <SectionLabel>Reading details</SectionLabel>
        <Card style={{ display: "flex", flexDirection: "column", gap: space.x1 }}>
          <Stat label="Data source" value="Wearable" sub="Optical sensor on the band" />
          <p style={{ ...typography.caption, color: colors.textFaint, margin: 0 }}>
            These are sensor readings from a wrist-worn band, not a clinical measurement. A loose
            strap, a cold hand or movement will change them.
          </p>
        </Card>
      </section>
    </DetailScreen>
  );
}
