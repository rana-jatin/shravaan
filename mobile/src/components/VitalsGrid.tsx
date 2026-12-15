import { useTheme } from "../theme/ThemeContext";
import { space } from "../theme/theme";
import { Card, Chip, MetaFigure, SectionLabel, StatusDot } from "./primitives";
import { DropletIcon } from "./icons";
import { VitalCard } from "./VitalCard";
import { VITAL_STATUS_COPY, livelinessCopy, relativeTime } from "../services/format";
import type {
  ConnectionState,
  MetricId,
  SamplePoint,
  SensorSnapshot,
  VitalStatus,
} from "../types/sensors";

/**
 * The vitals block: the readings that corroborate the hero.
 *
 * WHAT IS AND IS NOT IN HERE. Heart rate is not — it is the hero, at the top of
 * the screen, at 44px. Printing it again 200px later would be the same mistake
 * the old device card made in reverse: two elements competing to answer the same
 * question in one glance. What is here is SpO₂ and pulse, side by side and
 * equal, because they genuinely are equal: neither moves much over a day and
 * neither is the thing somebody opened the tab for.
 *
 * TWO COLUMNS, FIXED. `auto-fit` would give a wide screen three or four, and a
 * row of four vitals at 90px apiece is a monitor readout — the two-column grid
 * keeps each value big enough to read from arm's length, which is the size that
 * matters for the people this product is for.
 *
 * THE STRIP UNDERNEATH IS LEVEL 2 (brief §2), AND IT IS DELIBERATELY NOT CARDS.
 * Today's heart-rate range, skin temperature, when the last reading landed:
 * context for the numbers above, worth a line each and not a surface each.
 * Giving them cards is how a dashboard ends up with eleven identical tiles and
 * no hierarchy at all. One sunken row, three figures, dividers between.
 */

const UNITS: Record<MetricId, string> = {
  heartRate: "bpm",
  spo2: "%",
  pulseRate: "bpm",
  temperature: "°C",
};

/**
 * Why a card has no value. "Waiting for the sensor" describes a band that is
 * trying, which is true of one still warming up and false of one that is not
 * connected at all — and a card that says the wrong one of those is a card that
 * tells somebody to keep waiting for a reading that is not coming.
 */
const UNAVAILABLE_NOTE: Record<ConnectionState, string> = {
  connected: "Waiting for the sensor",
  syncing: "Waiting for the sensor",
  disconnected: "Nothing since it disconnected",
  "no-device": "No device connected",
};

export function VitalsGrid({
  snapshot,
  baselines,
  seriesToday,
  heartRateRange,
  status,
  lastSyncedAt,
  now,
  hasTemperature,
  anomalyMetric,
  statuses = {},
  onOpenMetric,
}: {
  /** `null` when no device is paired: every card shows a dash, never a zero. */
  snapshot: SensorSnapshot | null;
  /** Each metric's recent average — this person's own baseline. */
  baselines: Partial<Record<MetricId, number>>;
  /** Today's points per metric, for the sparklines. */
  seriesToday: Partial<Record<MetricId, SamplePoint[]>>;
  /** Today's lowest and highest heart rate, for the supporting strip. */
  heartRateRange: { min: number | null; max: number | null };
  status: ConnectionState;
  lastSyncedAt: number | null;
  now: number;
  hasTemperature: boolean;
  anomalyMetric: MetricId | null;
  /** The server's band per newest reading (docs/adr/0018). Empty: nothing labelled. */
  statuses?: Partial<Record<MetricId, VitalStatus>> | undefined;
  onOpenMetric: (metric: MetricId) => void;
}) {
  const { colors } = useTheme();
  const live = livelinessCopy(status, lastSyncedAt, now);

  function valueOf(metric: MetricId): number | null {
    if (snapshot === null) return null;
    switch (metric) {
      case "heartRate":
        return snapshot.heartRate;
      case "spo2":
        return snapshot.spo2;
      case "pulseRate":
        return snapshot.pulseRate;
      case "temperature":
        return snapshot.temperature ?? null;
    }
  }

  const hrRange =
    heartRateRange.min === null || heartRateRange.max === null
      ? null
      : `${Math.round(heartRateRange.min)}–${Math.round(heartRateRange.max)}`;
  const temperature = valueOf("temperature");

  return (
    <section aria-label="Current vitals">
      <SectionLabel
        icon={<DropletIcon size={20} />}
        tint="mint"
        right={
          <Chip
            tone={live.tone === "live" ? "live" : "muted"}
            leading={
              <StatusDot
                colour={live.tone === "live" ? colors.live : colors.textFaint}
                pulse={live.tone === "live"}
              />
            }
          >
            {live.label}
          </Chip>
        }
      >
        Vitals
      </SectionLabel>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
          gap: space.x1_5,
        }}
      >
        {/* Blood oxygen has a day of readings behind it and a screen worth
            opening. Pulse reads as corroboration of the heart rate above, and a
            detail screen for it would be a second copy of the same shape — so
            it is shown and not opened. */}
        <VitalCard
          metric="spo2"
          value={valueOf("spo2")}
          unit={UNITS.spo2}
          baseline={baselines.spo2 ?? null}
          points={seriesToday.spo2 ?? []}
          deviating={anomalyMetric === "spo2"}
          unavailableNote={UNAVAILABLE_NOTE[status]}
          status={statuses.spo2}
          onOpen={() => onOpenMetric("spo2")}
        />
        <VitalCard
          metric="pulseRate"
          value={valueOf("pulseRate")}
          unit={UNITS.pulseRate}
          baseline={baselines.pulseRate ?? null}
          points={seriesToday.pulseRate ?? []}
          deviating={anomalyMetric === "pulseRate"}
          unavailableNote={UNAVAILABLE_NOTE[status]}
          status={statuses.pulseRate}
        />
      </div>

      <Card
        tone="sunken"
        style={{
          marginTop: space.x1_5,
          padding: `${space.x1_5}px ${space.x2}px`,
          display: "flex",
          alignItems: "center",
          gap: space.x2,
        }}
      >
        <MetaFigure
          label="Today's range"
          value={hrRange}
          unit={hrRange === null ? undefined : "bpm"}
        />
        {hasTemperature && (
          <>
            <Divider />
            <MetaFigure
              // A strip figure has no room for a chip, so the band's word goes
              // in its label (docs/adr/0018), and only beside a value.
              label={
                temperature !== null && statuses.temperature !== undefined
                  ? `Skin temp · ${VITAL_STATUS_COPY[statuses.temperature].label}`
                  : "Skin temp"
              }
              value={temperature === null ? null : temperature.toFixed(1)}
              unit={temperature === null ? undefined : "°C"}
            />
          </>
        )}
        <Divider />
        <MetaFigure
          label="Last reading"
          value={status === "no-device" ? null : relativeTime(lastSyncedAt, now)}
        />
      </Card>
    </section>
  );
}

/** The only thing separating two supporting figures. Not a border, not a card. */
function Divider() {
  const { colors } = useTheme();
  return (
    <span
      aria-hidden="true"
      style={{ width: 1, alignSelf: "stretch", background: colors.border, flex: "0 0 auto" }}
    />
  );
}
