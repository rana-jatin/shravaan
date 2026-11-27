import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import { formatClock, relativeTime, type StatusTone } from "../services/format";
import { KeyValueRow, PressableCard, StatusDot, ValueUnit } from "./primitives";
import { ChevronRightIcon } from "./icons";
import type { FallDetectorState, FallReport } from "../types/sensors";

/**
 * What the fall detector decided about the device's motion: whether it is
 * watching, and the falls it reported in the last day, each with its time.
 *
 * THE MODEL'S VERDICT, NOT THIS APP'S. Every other card on this screen reports
 * a measurement; this one reports a classifier's decision, and says whose:
 * the SisFall model, validated on SisFall's recordings and not on this device.
 * Its probability is not shown. A fall is a fall at the model's threshold, and
 * "97%" next to it would read as a confidence nobody has measured here.
 *
 * NOBODY IS NOTIFIED, and the card says so in words, under every state. A row
 * here is something to look at. It does not page anyone, the device does not
 * ask the person whether they are all right, and somebody reading this card
 * should not assume either has happened (ai/src/capabilities/fall.ts).
 *
 * QUIET, LIKE THE ANOMALY CARD. A fall in the last hour gets the warm rule down
 * the leading edge and the warm label; older ones are plain rows. No red, no
 * banner, no haptic: a detector this unproven raising its voice on a phone
 * screen would teach whoever holds the phone to ignore it.
 *
 * TAPPING IT OPENS THE LIVE GRAPH (FallLiveScreen): the motion the detector is
 * reading and its decision on each window, which is the question a list of
 * times cannot answer, "is it actually hearing the device?".
 */

const RECENT_MS = 60 * 60_000;
/** Earlier falls listed under the newest; the rest are counted. */
const LIST_MAX = 5;

export const FALL_STATE_COPY: Record<FallDetectorState, { label: string; tone: StatusTone }> = {
  watching: { label: "Watching", tone: "live" },
  starting: { label: "Starting", tone: "muted" },
  not_answering: { label: "Detector not running", tone: "notice" },
  refused: { label: "Detector refused this device", tone: "notice" },
  no_motion: { label: "No motion from the device", tone: "muted" },
};

export function FallCard({
  fall,
  now,
  onOpen,
}: {
  fall: FallReport;
  now: number;
  onOpen: () => void;
}) {
  const { colors } = useTheme();
  const status = FALL_STATE_COPY[fall.state];
  const toneColour =
    status.tone === "live"
      ? colors.live
      : status.tone === "notice"
        ? colors.notice
        : colors.textFaint;
  const [newest, ...earlier] = fall.falls;
  const recent = newest !== undefined && now - newest.at < RECENT_MS;

  const spoken =
    newest === undefined
      ? `Fall detector, ${status.label}, no falls detected in the last 24 hours`
      : `Fall detector, ${status.label}, fall detected at ${formatClock(newest.at)}, ${relativeTime(newest.at, now)}`;

  return (
    <PressableCard
      onPress={onOpen}
      label={spoken}
      hint="Opens the live graph of the motion the detector is reading"
      style={
        recent
          ? {
              borderLeft: `3px solid ${colors.notice}`,
              borderTopLeftRadius: radius.lg,
              borderBottomLeftRadius: radius.lg,
            }
          : undefined
      }
    >
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: space.x1,
        }}
      >
        <div style={{ ...typography.heading, color: colors.text }}>Fall detector</div>
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            ...typography.caption,
            color: status.tone === "muted" ? colors.textMuted : toneColour,
          }}
        >
          <StatusDot colour={toneColour} pulse={fall.state === "watching"} />
          {status.label}
        </div>
      </div>

      {/* Polite, so a screen reader hears a new fall when it lands without
          being interrupted mid-sentence. */}
      <div aria-live="polite" style={{ marginTop: space.x1_5 }}>
        {newest === undefined ? (
          <div style={{ ...typography.body, color: colors.textMuted }}>
            No falls detected in the last 24 hours
          </div>
        ) : (
          <>
            <span style={{ ...typography.label, color: recent ? colors.notice : colors.textMuted }}>
              Fall detected
            </span>
            <ValueUnit value={formatClock(newest.at)} unit={relativeTime(newest.at, now)} />
          </>
        )}
      </div>

      {earlier.length > 0 && (
        <div style={{ marginTop: space.x1, ...numeric }}>
          <div style={{ ...typography.caption, color: colors.textMuted }}>Earlier</div>
          {earlier.slice(0, LIST_MAX).map((f) => (
            <KeyValueRow key={f.at} label={formatClock(f.at)} value={relativeTime(f.at, now)} />
          ))}
          {earlier.length > LIST_MAX && (
            <div style={{ ...typography.caption, color: colors.textMuted }}>
              and {earlier.length - LIST_MAX} more
            </div>
          )}
        </div>
      )}

      <div style={{ ...typography.caption, color: colors.textMuted, marginTop: space.x1_5 }}>
        {fall.model ?? "SisFall model"} · validated on SisFall recordings, not on this device ·
        nobody is notified of a fall
      </div>
      <div
        style={{
          ...typography.label,
          color: colors.accent,
          display: "inline-flex",
          alignItems: "center",
          gap: 3,
          marginTop: space.x1,
        }}
      >
        Live graph
        <ChevronRightIcon size={12} />
      </div>
    </PressableCard>
  );
}
