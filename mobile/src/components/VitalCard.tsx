import { useTheme } from "../theme/ThemeContext";
import { numeric, space, typography } from "../theme/theme";
import { Card, PressableCard, ValueUnit, visuallyHidden } from "./primitives";
import { AnimatedNumber } from "./motion";
import { SPARK_MIN_SPAN, Sparkline } from "./Sparkline";
import { DropletIcon, HeartIcon, ThermometerIcon, WaveIcon } from "./icons";
import {
  METRIC_LABEL,
  VITAL_STATUS_COPY,
  baselineCopy,
  spokenBaseline,
  spokenMetric,
} from "../services/format";
import { VitalStatusChip } from "./VitalStatusChip";
import type { MetricId, SamplePoint, VitalStatus } from "../types/sensors";

/**
 * One supporting vital: what it is, what it reads, and how that sits against
 * this person's own recent readings.
 *
 * THESE ARE NOT THE HEADLINE ANY MORE. Heart rate moved to `HeroSnapshot` at
 * 44px, and what is left here is corroboration — SpO₂ and pulse, at a size that
 * says "these agree with the number above" rather than competing with it. That
 * is the §5 argument: four identical cards give the eye nothing to rank, so
 * three quarters of the screen arrives at once and none of it wins.
 *
 * FOUR LINES, ALWAYS THE SAME FOUR. Name, value, shape, comparison — in that
 * order, at the same sizes, on every metric.
 *
 * THE COMPARISON IS A SENTENCE, NOT AN ARROW. "Within your usual range", not
 * "↑ 3". An arrow by itself invites the reader to supply the comparison, and
 * they will supply the wrong one — usually a clinical band, which is exactly the
 * thing this client does not hold (CLAUDE.md: the bands live in the Python
 * service and nowhere else). `baselineCopy` is where that wording is decided,
 * once, for the whole screen.
 *
 * NO STATUS COLOUR ON THE NUMBER. A deviating reading gets a border and a line
 * of text; the figure itself stays in the ordinary text colour. Tinting a number
 * amber is a verdict.
 *
 * THE ONE VERDICT IS THE SERVER'S, AND IT IS A CHIP (docs/adr/0018). Under the
 * server's DEVICE_ALERTS_ENABLED, `status` is its anomaly band for the newest
 * reading, drawn as "Safe" or "Unsafe" at the end of the name row. The number
 * still stays in the ordinary text colour; the chip is the verdict, named.
 */

const ICONS: Record<MetricId, React.ComponentType<{ size?: number }>> = {
  heartRate: HeartIcon,
  spo2: DropletIcon,
  pulseRate: WaveIcon,
  temperature: ThermometerIcon,
};

export function VitalCard({
  metric,
  value,
  unit,
  baseline,
  points = [],
  deviating = false,
  unavailableNote = "Waiting for the sensor",
  status,
  onOpen,
}: {
  metric: MetricId;
  /** `null` is "no reading", and renders as a dash. It is never shown as 0. */
  value: number | null;
  unit: string;
  /** This person's recent average for the same metric. */
  baseline: number | null;
  /** Today's series, for the sparkline. Empty draws nothing rather than a flat line. */
  points?: SamplePoint[];
  /** Sits outside this person's recent pattern — a border, not an alarm. */
  deviating?: boolean;
  /** Why there is no value. "Waiting" is wrong when nothing is paired. */
  unavailableNote?: string;
  /** The server's band for the newest reading. Absent: not judged, and no chip. */
  status?: VitalStatus | undefined;
  onOpen?: () => void;
}) {
  const { colors } = useTheme();
  const Icon = ICONS[metric];
  const label = METRIC_LABEL[metric];
  const decimals = unit === "°C" ? 1 : 0;

  // The short form ("23 bpm above usual"): a half-width card cannot hold the
  // full sentence on one line, and two cards side by side at different heights
  // because one of them wrapped is a layout accident the reader has to absorb.
  // The spoken label below still carries the full phrasing.
  const comparison =
    value === null ? unavailableNote : baselineCopy(value, baseline, unit, "short").text;

  // A status is shown only beside a value: a dash labelled "Safe" would be a
  // verdict about a reading nobody has.
  const shownStatus = value === null ? undefined : status;

  const spoken = [
    spokenMetric(metric, value === null ? null : Number(value.toFixed(decimals))),
    shownStatus === undefined ? null : VITAL_STATUS_COPY[shownStatus].spoken,
    value === null ? unavailableNote : spokenBaseline(value, baseline, unit),
  ]
    .filter(Boolean)
    .join(", ");

  const body = (
    <div style={{ display: "flex", flexDirection: "column", gap: space.x1, height: "100%" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.half + 2,
          color: colors.textMuted,
        }}
      >
        <Icon size={14} />
        <span style={{ ...typography.label, color: colors.textMuted }}>{label}</span>
        {shownStatus !== undefined && (
          <span style={{ marginLeft: "auto" }}>
            <VitalStatusChip status={shownStatus} />
          </span>
        )}
      </div>

      <ValueUnit
        value={<AnimatedNumber value={value} decimals={decimals} />}
        unit={value === null ? undefined : unit}
      />

      {/* The shape, where there is one. A metric with no series gets the space
          back rather than a placeholder rule that would read as a flat reading. */}
      {value !== null && points.length > 1 && (
        <div style={{ marginTop: "auto", paddingTop: space.half }}>
          <Sparkline
            points={points}
            height={24}
            filled={false}
            minSpan={SPARK_MIN_SPAN[unit] ?? 0}
          />
        </div>
      )}

      <div
        style={{
          ...typography.caption,
          ...numeric,
          color: deviating ? colors.notice : colors.textMuted,
          marginTop: value !== null && points.length > 1 ? 0 : "auto",
        }}
      >
        {comparison}
      </div>
      <span style={visuallyHidden}>{spoken}</span>
    </div>
  );

  const style = {
    display: "flex",
    flexDirection: "column" as const,
    minHeight: 132,
  };

  if (onOpen === undefined) {
    return (
      <Card style={style} tone={deviating ? "notice" : "default"}>
        <div aria-label={spoken} role="group" style={{ height: "100%" }}>
          {body}
        </div>
      </Card>
    );
  }

  return (
    <PressableCard
      onPress={onOpen}
      label={spoken}
      hint={`Opens the ${label.toLowerCase()} detail screen`}
      style={style}
      tone={deviating ? "notice" : "default"}
    >
      {body}
    </PressableCard>
  );
}
