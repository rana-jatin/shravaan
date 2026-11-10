import { useTheme } from "../theme/ThemeContext";
import { space, typography } from "../theme/theme";
import { Button, Card, StatusDot } from "./primitives";
import { StepsIcon } from "./icons";
import type { ConnectionState } from "../types/sensors";

/**
 * What this phone can and cannot tell the screen, where a band's vitals would be.
 *
 * ONE CARD THAT SAYS IT, RATHER THAN SIX DASHES. A phone has no sensor for heart
 * rate, SpO₂, pulse, temperature or sleep, and a band's dashboard with every one
 * of those showing "—" reads as a band that is still warming up. So with the
 * phone as the source, the vitals are not drawn at all, and this card names
 * what is missing and why (docs/09 step 7.4).
 *
 * THE BUTTON IS THE ONLY PLACE IOS WILL ASK. Safari gives a page motion only
 * after the person allows it, and only from a tap: `onAllow` is that tap.
 */
export function PhoneSensorCard({
  status,
  busy,
  onAllow,
}: {
  status: ConnectionState;
  /** Asking, or starting the sensor. The button reports it and will not refire. */
  busy: boolean;
  onAllow: () => void;
}) {
  const { colors } = useTheme();
  const copy = phoneCopy(status);

  return (
    <Card>
      <div style={{ display: "flex", alignItems: "center", gap: space.x1_5 }}>
        <span
          aria-hidden="true"
          style={{
            width: 38,
            height: 38,
            borderRadius: 12,
            background: colors.cardSunken,
            border: `1px solid ${colors.border}`,
            display: "grid",
            placeItems: "center",
            color: colors.textMuted,
            flex: "0 0 auto",
          }}
        >
          <StepsIcon size={19} />
        </span>

        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: space.half + 2,
              ...typography.heading,
              color: colors.text,
            }}
          >
            {status === "connected" && <StatusDot colour={colors.live} pulse />}
            {copy.title}
          </div>
          <div style={{ ...typography.caption, color: colors.textMuted, marginTop: 2 }}>
            {copy.detail}
          </div>
        </div>

        {copy.action !== null && (
          <Button
            variant="accent"
            onPress={onAllow}
            loading={busy}
            loadingLabel="Asking…"
            label={copy.action}
            hint="Lets this page read the phone's motion sensor to count steps"
          >
            {copy.action}
          </Button>
        )}
      </div>

      <p
        style={{
          ...typography.caption,
          color: colors.textMuted,
          margin: `${space.x1_5}px 0 0`,
          paddingTop: space.x1_5,
          borderTop: `1px solid ${colors.border}`,
        }}
      >
        This phone counts steps from its motion sensor while the app is open. Heart rate, SpO₂,
        pulse, temperature and sleep need a wearable: a phone has no sensor for them.
      </p>
    </Card>
  );
}

function phoneCopy(status: ConnectionState): {
  title: string;
  detail: string;
  action: string | null;
} {
  switch (status) {
    case "connected":
      return {
        title: "Counting steps",
        detail: "From this phone's motion sensor, while the app is open",
        action: null,
      };
    case "syncing":
      return { title: "Starting the motion sensor", detail: "This takes a moment", action: null };
    case "disconnected":
      return {
        title: "Motion sensor paused",
        detail: "Nothing has arrived for a few seconds",
        action: "Try again",
      };
    case "no-device":
      return {
        title: "Motion not available",
        detail: "Allow motion to count steps, if this browser can",
        action: "Allow motion",
      };
  }
}
