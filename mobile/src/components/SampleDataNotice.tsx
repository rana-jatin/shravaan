import { useTheme } from "../theme/ThemeContext";
import { radius, space, typography } from "../theme/theme";
import { InfoIcon } from "./icons";
import { Button, IconBadge } from "./primitives";

/**
 * "These are sample readings", at the top of the dashboard whenever the feed
 * is the mock (`feed.scripted`).
 *
 * THE MOCK IS THE DEFAULT BUILD, and before this the screen said "Device
 * connected" over a heart rate nobody had. Somebody shown this app — a
 * relative, a reviewer, the person it is for — had no way to tell the numbers
 * were made up, and a made-up heart rate read as a real one is exactly what
 * the brief rules out. So it is said in words, on the screen, every visit, and
 * it cannot be dismissed: a notice that can be closed is gone the one time it
 * mattered.
 *
 * Lavender, not the notice colour: this is not a problem with anybody's
 * readings, it is a fact about where these came from.
 *
 * When somebody chose the samples themselves — a real feed with nothing
 * connected, from the device card — `onLeave` is the way back to it, here on
 * the notice, so the button that leaves the samples sits with the words that
 * say they are samples.
 */
export function SampleDataNotice({ onLeave }: { onLeave?: (() => void) | undefined } = {}) {
  const { colors } = useTheme();
  return (
    <div
      role="note"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: space.x1_5,
        padding: space.x2,
        borderRadius: radius.lg,
        background: colors.lavender,
        border: `1px solid ${colors.border}`,
      }}
    >
      <IconBadge tint="lavender" size={36}>
        <InfoIcon size={22} />
      </IconBadge>
      <div style={{ minWidth: 0 }}>
        <div style={{ ...typography.heading, color: colors.text }}>Sample readings</div>
        <p
          style={{
            ...typography.label,
            fontWeight: 500,
            color: colors.textMuted,
            margin: "2px 0 0",
          }}
        >
          No device is connected to this app, so the numbers below are made up to show how this page
          works. They are not anybody’s measurements.
        </p>
        {onLeave && (
          <div style={{ marginTop: space.x1_5 }}>
            <Button
              onPress={onLeave}
              label="Hide sample readings"
              hint="Goes back to this app's own readings, which are empty until a device is connected"
            >
              Hide samples
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
