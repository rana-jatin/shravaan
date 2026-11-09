import { useTheme } from "../theme/ThemeContext";
import { radius, space } from "../theme/theme";
import { Card, visuallyHidden } from "./primitives";

/**
 * What the dashboard looks like before the feed has answered.
 *
 * IT IS THE LAYOUT, NOT A LOADING SCREEN (brief §12). Every block below matches
 * the height and position of the real thing that lands in its place — the hero
 * at 44px of number and a sparkline beside it, two vital tiles, a supporting
 * strip, activity, sleep. So the readings appear where the grey blocks were and
 * the page does not resettle around them. A card that grows by 40px on arrival
 * is worse than a card that was empty, and both are much worse than three lines
 * of the word "Loading".
 *
 * THE SHEEN IS SLOW AND LOW-CONTRAST ON PURPOSE. 1.6s, and a sheen colour one
 * step off the block colour: this is a state you see for under a second, and a
 * fast bright shimmer across nine blocks at once is the flashing §17 rules out.
 *
 * ONE ANNOUNCEMENT, NOT NINE. `aria-busy` on the container plus a single
 * live-region line. A screen reader should hear "loading your readings" once,
 * and the blocks themselves are silent.
 */

export function SkeletonBlock({
  width,
  height,
  round = radius.sm,
}: {
  width: number | string;
  height: number;
  round?: number;
}) {
  const { colors } = useTheme();
  return (
    <div
      style={{
        width,
        height,
        borderRadius: round,
        background: `linear-gradient(90deg, ${colors.skeleton} 25%, ${colors.skeletonSheen} 50%, ${colors.skeleton} 75%)`,
        backgroundSize: "220% 100%",
        animation: "sensor-sheen 1.6s ease-in-out infinite",
      }}
    />
  );
}

/** Stands in for a `SectionLabel`: one 17px heading, same 12px of gap under it. */
function SectionLabelSkeleton({ width = 74 }: { width?: number }) {
  return (
    <div style={{ marginBottom: space.x1_5 }}>
      <SkeletonBlock width={width} height={17} />
    </div>
  );
}

function VitalCardSkeleton() {
  return (
    <Card style={{ display: "flex", flexDirection: "column", gap: space.x1, minHeight: 132 }}>
      <SkeletonBlock width={62} height={12} />
      <SkeletonBlock width={88} height={27} />
      <div style={{ marginTop: "auto" }}>
        <SkeletonBlock width="100%" height={24} />
      </div>
      <SkeletonBlock width={104} height={11} />
    </Card>
  );
}

export function SensorSkeleton() {
  return (
    <div aria-busy="true" style={{ display: "flex", flexDirection: "column", gap: space.x3 }}>
      <p role="status" style={visuallyHidden}>
        Loading your readings
      </p>

      {/* The hero: label, headline, the big figure with its sparkline, a chip,
          and the synced line under a rule. */}
      <Card
        tone="raised"
        style={{ display: "flex", flexDirection: "column", gap: space.x1_5, padding: space.x3 }}
      >
        <SkeletonBlock width={128} height={12} />
        <SkeletonBlock width="66%" height={22} />
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            gap: space.x2,
            marginTop: space.half,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: space.half }}>
            <SkeletonBlock width={118} height={44} />
            <SkeletonBlock width={68} height={14} />
          </div>
          <div style={{ flex: "1 1 96px", maxWidth: 180, paddingBottom: 6 }}>
            <SkeletonBlock width="100%" height={42} />
          </div>
        </div>
        <SkeletonBlock width={168} height={26} round={radius.pill} />
        <SkeletonBlock width={128} height={11} />
      </Card>

      <div>
        <SectionLabelSkeleton width={54} />
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
            gap: space.x1_5,
          }}
        >
          <VitalCardSkeleton />
          <VitalCardSkeleton />
        </div>
        <Card
          tone="sunken"
          style={{
            marginTop: space.x1_5,
            padding: `${space.x1_5}px ${space.x2}px`,
            display: "flex",
            gap: space.x2,
          }}
        >
          <SkeletonBlock width="32%" height={32} />
          <SkeletonBlock width="32%" height={32} />
          <SkeletonBlock width="32%" height={32} />
        </Card>
      </div>

      <div>
        <SectionLabelSkeleton width={68} />
        <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5, minHeight: 190 }}>
          <SkeletonBlock width={82} height={12} />
          <SkeletonBlock width={148} height={34} />
          <SkeletonBlock width="100%" height={9} round={radius.pill} />
          <SkeletonBlock width={186} height={11} />
          <div style={{ display: "flex", gap: space.x2, marginTop: space.half }}>
            <SkeletonBlock width="46%" height={32} />
            <SkeletonBlock width="46%" height={32} />
          </div>
        </Card>
      </div>

      <div>
        <SectionLabelSkeleton width={48} />
        <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5, minHeight: 214 }}>
          <SkeletonBlock width={72} height={12} />
          <SkeletonBlock width={132} height={34} />
          <SkeletonBlock width={148} height={14} />
          {[0, 1, 2, 3].map((row) => (
            <SkeletonBlock key={row} width="100%" height={10} round={radius.pill} />
          ))}
        </Card>
      </div>
    </div>
  );
}
