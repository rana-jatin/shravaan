import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import { PressableCard, ValueUnit } from "./primitives";
import { ChevronRightIcon } from "./icons";
import { METRIC_LABEL, spokenMetric } from "../services/format";
import { haptics } from "../services/haptics";
import type { Anomaly } from "../types/sensors";

/**
 * A reading that sits outside this person's own recent pattern.
 *
 * THIS IS A SENSOR CARD, NOT A DIAGNOSIS. It says where the number sits relative
 * to the same number last week, and it stops there. "Higher than your recent
 * average" is a fact about two figures; "dangerous heart rate" is a clinical
 * claim, and the only thing in this system allowed anywhere near one is the
 * anomaly-band service on the care side — which talks to the family, in reviewed
 * copy, not to a card in a phone UI.
 *
 * THE STYLING IS DELIBERATELY QUIET (§14). A warm rule down the leading edge, a
 * warm label, the figure in the ordinary text colour. No red, no icon shouting,
 * no full-width banner, and none of the words the brief bans — there is no
 * DANGER, no CRITICAL, and nothing that could be read as one. Somebody who
 * climbed a staircase before opening the app should not meet a warning screen;
 * they should meet a card that says what the band saw and offers the chart that
 * explains it.
 *
 * THE ACCENT IS AN EDGE, NOT A FILL. A tinted card among plain ones is a card
 * that draws the eye before it is read, which for a reading that is merely
 * *different* is a false promise about how much it matters. A 3px rule is
 * enough to find and not enough to alarm — and the colour is never alone: the
 * metric is named, the delta is spelled out, and the direction is in the words.
 */

export function AnomalyCard({ anomaly, onOpen }: { anomaly: Anomaly; onOpen: () => void }) {
  const { colors } = useTheme();
  const label = METRIC_LABEL[anomaly.metric];

  return (
    <PressableCard
      onPress={() => {
        haptics.impact();
        onOpen();
      }}
      label={`${spokenMetric(anomaly.metric, anomaly.value)}. ${anomaly.headline}.`}
      hint={`Opens the ${label.toLowerCase()} detail screen`}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.x1,
        // The leading edge, drawn as a border rather than a child so it runs the
        // full height of the card whatever the copy does to it.
        borderLeft: `3px solid ${colors.notice}`,
        borderTopLeftRadius: radius.lg,
        borderBottomLeftRadius: radius.lg,
      }}
    >
      <span style={{ ...typography.label, color: colors.notice }}>{label}</span>

      <ValueUnit value={`${anomaly.value}`} unit={anomaly.unit} />

      <div>
        <div style={{ ...typography.heading, color: colors.text }}>{anomaly.headline}</div>
        <div style={{ ...typography.caption, ...numeric, color: colors.textMuted, marginTop: 2 }}>
          {anomaly.detail}
        </div>
      </div>

      <span
        style={{
          ...typography.label,
          color: colors.accent,
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        View details
        <ChevronRightIcon size={13} />
      </span>
    </PressableCard>
  );
}
