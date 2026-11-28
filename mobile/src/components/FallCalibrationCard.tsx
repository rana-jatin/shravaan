import { useTheme } from "../theme/ThemeContext";
import { space, typography } from "../theme/theme";
import { useFallCalibration } from "../hooks/useFallCalibration";
import { calibrationCopy } from "../services/fallCalibration";
import { formatClock } from "../services/format";
import { Button, Card, ProgressBar } from "./primitives";

/**
 * Recalibrating the fall detector, beside the fall card (services/fallCalibration.ts).
 *
 * ITS OWN CARD, NOT A ROW OF THE FALL CARD: that card is a button whenever
 * there is a fall on it, and a question with two answers inside a button is
 * two taps nobody can be sure of.
 *
 * A QUESTION ONLY WHEN THERE IS ONE. While watching it is a line and a
 * progress bar; when the service says a higher threshold would stop it
 * flagging this person's everyday movement, it lists those moments and asks.
 * "Keep" is as easy to reach as "yes", and is the one to press when unsure.
 *
 * NOT DRAWN when the fall service runs without `--calibrate`, or the server
 * is from before calibration: there is nothing to say about it.
 */
export function FallCalibrationCard() {
  const { colors } = useTheme();
  const { view, answering, failure, stale, answer } = useFallCalibration();
  if (view === null || view.state === "off") return null;

  const copy = calibrationCopy(view, formatClock);
  const asking = copy.ask !== null;

  // Under the fall card, always: the gap belongs to this card, so a service
  // without calibration leaves none.
  return (
    <div style={{ marginTop: space.x1_5 }}>
      <Card style={asking ? { borderLeft: `3px solid ${colors.accent}` } : undefined}>
        <div role={asking ? "group" : undefined} aria-label={asking ? copy.heading : undefined}>
          <div style={{ ...typography.heading, color: colors.text }}>{copy.heading}</div>

          {stale && (
            <div
              aria-live="polite"
              style={{ ...typography.caption, color: colors.notice, marginTop: space.x1 }}
            >
              The question changed before your answer arrived. Nothing changed; this is the question
              now.
            </div>
          )}

          {copy.lines.map((line) => (
            <div
              key={line}
              style={{ ...typography.body, color: colors.textMuted, marginTop: space.x1 }}
            >
              {line}
            </div>
          ))}

          {copy.progress !== null && (
            <div style={{ marginTop: space.x1_5 }}>
              <ProgressBar
                fraction={copy.progress.fraction}
                label="Movement watched toward the next check"
                valueText={copy.progress.text}
                height={6}
              />
              <div
                style={{ ...typography.caption, color: colors.textMuted, marginTop: space.half }}
              >
                {copy.progress.text}
              </div>
            </div>
          )}

          {copy.ask !== null && (
            <div
              style={{ display: "flex", flexWrap: "wrap", gap: space.x1, marginTop: space.x1_5 }}
            >
              <Button
                variant="accent"
                onPress={() => answer("accept")}
                loading={answering}
                loadingLabel="Sending…"
                hint="Raises the fall detector's threshold. Only if none of the listed moments was a fall."
              >
                {copy.ask.accept}
              </Button>
              <Button
                onPress={() => answer("decline")}
                disabled={answering}
                hint="Keeps the threshold. These moments will not be used to raise it."
              >
                {copy.ask.decline}
              </Button>
            </div>
          )}

          {failure !== null && (
            <div
              role="alert"
              style={{ ...typography.caption, color: colors.notice, marginTop: space.x1 }}
            >
              {failure}
            </div>
          )}

          <div style={{ ...typography.caption, color: colors.textFaint, marginTop: space.x1_5 }}>
            Only the seconds around each flagged moment are kept, on the laptop running the fall
            service, with the wearer's agreement. Only ever raises the threshold, and only when
            someone says yes here.
          </div>
        </div>
      </Card>
    </div>
  );
}
