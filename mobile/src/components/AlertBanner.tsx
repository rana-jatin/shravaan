import { useTheme } from "../theme/ThemeContext";
import { space, typography } from "../theme/theme";
import { Card, StatusDot } from "./primitives";
import { deviceAlertCopy } from "../services/format";
import type { DeviceAlert } from "../types/sensors";

/**
 * The alerts the server is still asking about: a possible fall, or a reading
 * that stayed outside its band (docs/adr/0018).
 *
 * WHAT IT SAYS, AND WHAT IT DOES NOT. What happened, when, and how far the
 * ladder has got: about to ask, asked, asked twice, family emailed. It does
 * not repeat the number (the card below has it), and it says "possible fall",
 * because the model is not validated on this device and the device is asking
 * precisely because it might be wrong.
 *
 * AT THE TOP, AND ONLY WHILE OPEN. The ladder closes when the person answers
 * or after its last rung, and then the banner goes with it. A `notice` card
 * like the anomaly card's, not a new alarm colour: the theme has none, on
 * purpose, and this is the one place the screen raises its voice at all.
 * `role="status"` so a screen reader hears it arrive without being
 * interrupted mid-sentence.
 */
export function AlertBanner({ alerts, now }: { alerts: DeviceAlert[]; now: number }) {
  const { colors } = useTheme();
  if (alerts.length === 0) return null;

  return (
    <Card tone="notice" style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
      <div role="status" aria-live="polite" style={{ display: "contents" }}>
        {alerts.map((alert) => {
          const copy = deviceAlertCopy(alert, now);
          return (
            <div key={alert.id} style={{ display: "flex", gap: space.x1, alignItems: "baseline" }}>
              <StatusDot colour={colors.notice} />
              <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                <span style={{ ...typography.heading, color: colors.notice }}>{copy.title}</span>
                <span style={{ ...typography.caption, color: colors.text }}>{copy.detail}</span>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
