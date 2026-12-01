import { useTheme } from "../theme/ThemeContext";
import { motion, numeric, space, typography } from "../theme/theme";
import { Chip, PressableCard, StatusDot, ValueUnit, visuallyHidden } from "./primitives";
import { AnimatedNumber } from "./motion";
import { SPARK_MIN_SPAN, Sparkline } from "./Sparkline";
import { ChevronRightIcon } from "./icons";
import { HeartArt } from "./illustrations";
import {
  VITAL_STATUS_COPY,
  baselineCopy,
  dayDescriptor,
  relativeTime,
  spokenBaseline,
  spokenMetric,
} from "../services/format";
import { VitalStatusChip } from "./VitalStatusChip";
import type { Anomaly, ConnectionState, SamplePoint, VitalStatus } from "../types/sensors";

/**
 * The three-second card (brief §1, §3): one reading, where it sits, how old.
 *
 * WHY HEART RATE IS THE ONE. Something has to be the hero or there is no
 * hierarchy, and heart rate earns it on two counts the others do not: it is the
 * only vital on this screen that moves enough over a day to be worth a shape,
 * and it is the one the anomaly comparison is built on. SpO₂ sits at 97–98 all
 * day — set at 44px it would be a very large way of saying nothing changed.
 *
 * WHAT REPLACED WHAT. This card is where `TodayOverviewCard` used to be, and the
 * difference is that the old one was four lines of prose about the readings with
 * no reading on it. A person opening this tab wants a number in the first
 * second; a sentence describing the number is the thing you read second. The
 * sentence survives, underneath, at a size that says so.
 *
 * NO GIANT CIRCULAR GAUGE. The brief rules one out and it is right to: a ring
 * around a heart rate has to be a ring around *something*, and the something is
 * always a band — which is the one thing this client is not allowed to draw
 * (CLAUDE.md: "the anomaly bands live in the Python service and nowhere else").
 * The visual element around the reading is a sparkline of the person's own day,
 * which makes a claim we can actually support. The one verdict on this card is
 * the server's: under DEVICE_ALERTS_ENABLED, `vitalStatus` is its band for the
 * newest heart rate, drawn as a "Safe" or "Unsafe" chip beside the label
 * (docs/adr/0018). Still no ring: the band is named, not drawn.
 *
 * EVERY WORD ON IT IS ABOUT THE RECORD, NOT THE PERSON. "Your readings look
 * steady today" describes what the band wrote down. "You are fine" describes
 * somebody's health, and this app cannot know that — the numbers that matter go
 * to the family who can act on them, in reviewed copy, from the care service.
 */

export function HeroSnapshot({
  heartRate,
  baseline,
  points,
  status,
  lastSyncedAt,
  now,
  anomaly,
  vitalStatus,
  onOpen,
}: {
  /** `null` is no reading. It is never rendered as a zero. */
  heartRate: number | null;
  /** This person's recent average for the same metric — their own baseline. */
  baseline: number | null;
  /** Today's series, for the shape under the number. */
  points: SamplePoint[];
  status: ConnectionState;
  lastSyncedAt: number | null;
  now: number;
  anomaly: Anomaly | null;
  /** The server's band for the newest heart rate. Absent: not judged, and no chip. */
  vitalStatus?: VitalStatus | undefined;
  onOpen: () => void;
}) {
  const { colors } = useTheme();

  const hasReadings = heartRate !== null;
  const shownStatus = hasReadings ? vitalStatus : undefined;
  const descriptor = dayDescriptor(status, hasReadings, anomaly !== null);
  const comparison = baselineCopy(heartRate, baseline, "bpm");
  const deviating = comparison.tone === "notice";

  const freshness =
    status === "no-device"
      ? "Nothing is being recorded"
      : `Last synced ${relativeTime(lastSyncedAt, now)}`;

  const spoken = [
    descriptor,
    spokenMetric("heartRate", heartRate),
    shownStatus === undefined ? "" : VITAL_STATUS_COPY[shownStatus].spoken,
    hasReadings ? spokenBaseline(heartRate, baseline, "bpm") : "",
    freshness,
  ]
    .filter(Boolean)
    .join(". ");

  return (
    <PressableCard
      tone="hero"
      onPress={onOpen}
      label={spoken}
      hint="Opens the heart rate detail screen"
      disabled={!hasReadings}
      style={{ display: "flex", flexDirection: "column", gap: space.x1_5, padding: space.x3 }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: space.x1,
        }}
      >
        <span style={{ ...typography.label, color: colors.accent }}>Your day at a glance</span>
        {hasReadings && (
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
            <ChevronRightIcon size={16} />
          </span>
        )}
      </div>

      {/* The heart beside the sentence is decoration: it beats on its own slow
          rhythm, never the reading's, and stops under reduced motion. */}
      <div style={{ display: "flex", alignItems: "center", gap: space.x1_5 }}>
        <p style={{ ...typography.title, margin: 0, color: colors.text, flex: 1 }}>{descriptor}</p>
        {hasReadings && <HeartArt size={60} />}
      </div>

      {hasReadings ? (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "flex-end",
              justifyContent: "space-between",
              gap: space.x2,
              marginTop: space.half,
            }}
          >
            <div>
              {/*
                The one number on the screen set at 44px, and the only one that
                tweens between readings. `AnimatedNumber` lands exactly on the
                sensor's figure — see `useTween` — so what sits here at rest is
                always what the band reported.
              */}
              <ValueUnit value={<AnimatedNumber value={heartRate} />} unit="bpm" size="hero" />
              <div
                style={{
                  ...typography.body,
                  color: colors.textMuted,
                  marginTop: 2,
                  display: "flex",
                  alignItems: "center",
                  gap: space.x1,
                }}
              >
                Heart rate
                {shownStatus !== undefined && <VitalStatusChip status={shownStatus} />}
              </div>
            </div>

            {/*
              The shape of the day, sized to sit beside the number rather than
              under it. `flex: 1` with a floor keeps it from collapsing on a
              narrow phone and from sprawling on a wide one.
            */}
            <div style={{ flex: "1 1 96px", minWidth: 72, maxWidth: 180, paddingBottom: 6 }}>
              <Sparkline points={points} height={42} minSpan={SPARK_MIN_SPAN.bpm} />
            </div>
          </div>

          <Chip
            tone={deviating ? "notice" : "live"}
            leading={<StatusDot colour={deviating ? colors.notice : colors.live} />}
          >
            {comparison.text}
          </Chip>
        </>
      ) : (
        <p style={{ ...typography.body, margin: 0, color: colors.textMuted, maxWidth: "34ch" }}>
          {status === "no-device"
            ? "Connect a device and its readings will appear here."
            : status === "disconnected"
              ? "Your device is not connected, so nothing new has arrived."
              : "Your device has not sent anything yet today."}
        </p>
      )}

      <div
        style={{
          ...typography.caption,
          ...numeric,
          color: colors.textFaint,
          borderTop: `1px solid ${colors.border}`,
          paddingTop: space.x1_5,
          marginTop: space.half,
          transition: `color ${motion.base}ms linear`,
        }}
      >
        {freshness}
      </div>

      <span style={visuallyHidden}>{spoken}</span>
    </PressableCard>
  );
}
