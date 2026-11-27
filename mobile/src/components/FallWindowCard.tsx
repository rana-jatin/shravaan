import { useTheme } from "../theme/ThemeContext";
import { radius, space, typography } from "../theme/theme";
import { PressableCard, ValueUnit } from "./primitives";
import { ChevronRightIcon } from "./icons";
import { FallWindowPreview } from "./FallWindowCharts";
import { useFallWindows } from "../hooks/useFallWindows";
import { reportDelayS } from "../services/fallWindows";

/**
 * The overview's door to "how fall detection works": one figure, one picture,
 * and the screen behind it.
 *
 * LAST ON THE OVERVIEW, ON PURPOSE. Everything above it is this person's own
 * reading. This is an explanation drawn from somebody else's recordings, so it
 * sits below the trends, says in its caption whose recordings they are, and
 * keeps the detail (Level 3 in the dashboard's terms) behind a tap.
 *
 * The picture appears when its chunk has loaded and holds its height until
 * then, so the card does not grow under a thumb.
 */
export function FallWindowCard({ onOpen }: { onOpen: () => void }) {
  const { colors } = useTheme();
  const { data, failed } = useFallWindows();
  const trial = data?.trials.find((t) => t.report !== null) ?? data?.trials[0];
  const delay = data && trial ? reportDelayS(data, trial) : null;
  const seconds = data ? data.win / data.fs : 2;

  return (
    <PressableCard
      onPress={onOpen}
      label={`How fall detection works: the detector reads ${seconds} seconds of motion at a time`}
      hint="Opens charts of sample falls from the SisFall dataset, window by window"
      style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: space.x1,
        }}
      >
        <span style={{ ...typography.heading, color: colors.text }}>The detector's window</span>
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
          <ChevronRightIcon size={12} />
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "baseline", gap: space.x1_5 }}>
        <ValueUnit value={String(seconds)} unit="s" size="display" />
        <span style={{ ...typography.heading, color: colors.textMuted }}>of motion at a time</span>
      </div>

      {data && trial ? (
        <FallWindowPreview data={data} trial={trial} />
      ) : (
        <div
          aria-hidden="true"
          style={{
            // FallWindowPreview's own height, so nothing moves when it lands.
            height: 98,
            borderRadius: radius.sm,
            background: failed ? colors.cardSunken : colors.skeleton,
          }}
        />
      )}

      <span style={{ ...typography.caption, color: colors.textMuted }}>
        {delay !== null
          ? `A sample fall from the SisFall dataset, not your reading. The shaded window is the one that caught it, ${delay.toFixed(2)} s after impact.`
          : "Sample falls from the SisFall dataset, not your readings."}
      </span>
    </PressableCard>
  );
}
