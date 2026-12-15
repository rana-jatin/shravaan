import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import { formatClock, relativeTime, type StatusTone } from "../services/format";
import { Card, KeyValueRow, PressableCard, StatusDot, ValueUnit } from "./primitives";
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
 * WHETHER ANYBODY IS NOTIFIED IS SAID IN WORDS, under every state. Without the
 * server's DEVICE_ALERTS_ENABLED, nobody is: a row here is something to look
 * at, the device does not ask the person whether they are all right, and
 * somebody reading this card should not assume either has happened
 * (ai/src/capabilities/fall.ts). With it (`notifies`), a fall opens the alert
 * ladder: the device asks, and the family is emailed if nobody answers
 * (docs/adr/0018). The card says which of the two this server does.
 *
 * QUIET, LIKE THE ANOMALY CARD. A fall in the last hour gets the warm rule down
 * the leading edge and the warm label; older ones are plain rows. No red, no
 * banner, no haptic: a detector this unproven raising its voice on a phone
 * screen would teach whoever holds the phone to ignore it.
 *
 * WITH A FALL ON IT, TAPPING IT OPENS THAT FALL (FallMomentScreen): the
 * seconds around it and why the detector called it one, which is the question
 * a time alone leaves open. With none, there is nothing to open and it is not
 * a button. It used to open a live graph of the last fifteen seconds, which
 * showed the detector working and nothing about a fall.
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
  notifies = false,
  sample = false,
  onOpen,
}: {
  fall: FallReport;
  now: number;
  /** The server alerts on a fall (DEVICE_ALERTS_ENABLED). False: nobody is told. */
  notifies?: boolean;
  /**
   * A made-up fall, for the Health tab's sample readings: labelled "Sample"
   * wherever a real one says "Fall detected", and opening the explainer on
   * SisFall's own recordings rather than a fall screen with nothing behind it.
   */
  sample?: boolean;
  /** Opens the newest fall; only offered when there is one. */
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
      : `${sample ? "Sample. " : ""}Fall detector, ${status.label}, fall detected at ${formatClock(newest.at)}, ${relativeTime(newest.at, now)}`;

  const edge = recent
    ? {
        borderLeft: `3px solid ${colors.notice}`,
        borderTopLeftRadius: radius.lg,
        borderBottomLeftRadius: radius.lg,
      }
    : undefined;

  const body = (
    <>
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
              {sample ? "Sample fall" : "Fall detected"}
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
        {sample ? "Sample, made up to show this card · " : ""}
        {fall.model ?? "SisFall model"} · validated on SisFall recordings, not on this device ·{" "}
        {fallNoticeCopy(notifies)}
      </div>
    </>
  );

  if (newest === undefined) return <Card style={edge}>{body}</Card>;

  return (
    <PressableCard
      onPress={onOpen}
      label={spoken}
      hint={
        sample
          ? "Opens how fall detection works, on SisFall's own recordings"
          : "Opens the newest fall: the motion around it, and why the detector flagged it"
      }
      style={edge}
    >
      {body}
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
        {sample ? "How the detector decides" : "Why it was flagged"}
        <ChevronRightIcon size={12} />
      </div>
    </PressableCard>
  );
}

/**
 * What happens after a fall, in the words both fall screens use. Said under
 * every state, so nobody reading the card has to guess (docs/adr/0018).
 */
export function fallNoticeCopy(notifies: boolean): string {
  return notifies
    ? "after a fall the device asks if everything is all right, and the family is emailed if nobody answers"
    : "nobody is notified of a fall";
}
