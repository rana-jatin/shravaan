import { useTheme } from "../theme/ThemeContext";
import type { SamplePoint } from "../types/sensors";

/**
 * The shape of a metric, at the size of a line of text.
 *
 * WHAT A SPARKLINE IS FOR, AND WHAT IT IS NOT. It answers one question — has
 * this been drifting or holding — and it answers it without being read. So it
 * has no axes, no gridlines, no labels and no tooltip: every one of those is an
 * invitation to interrogate a picture 28 pixels tall, and the answer to that
 * interrogation is a tap away on the detail screen, drawn properly by
 * `SensorChart`. The brief's rule ("do not turn every card into a full chart")
 * is the same rule.
 *
 * IT STRETCHES, BUT THE STROKE DOES NOT. The viewBox is a fixed 100×H scaled to
 * whatever width the card gives it, which is how this avoids the ResizeObserver
 * `SensorChart` needs. `vector-effect="non-scaling-stroke"` is what makes that
 * safe: without it a 2px line in a box stretched 3.4× horizontally is drawn 2px
 * tall and 6.8px wide, and the sparkline looks like it was smeared.
 *
 * A GAP IS STILL NOT A ZERO. Same rule as the full chart, and it matters more
 * here because there is no axis to give the dive away: a run of readings either
 * side of a hole is drawn as two lines, not as one line through the floor.
 *
 * IT IS `aria-hidden`. Not an oversight — the card that holds it already states
 * the value and the comparison in text, and "chart" announced between them is
 * noise. Where a line is the only carrier of something (the detail screens),
 * `SensorChart` carries a written summary instead.
 *
 * `minSpan` IS THE MOST IMPORTANT PROP HERE, AND IT IS THERE FOR HONESTY.
 * Auto-scaling to the data's own range is what every sparkline does, and on a
 * vital sign it lies. Blood oxygen spends the day between 97 and 99; normalised
 * to itself, that two-point drift is drawn as a full-height sawtooth, and the
 * card reports violent instability in a reading that did not move. So each
 * metric declares the smallest span worth drawing at full height, and anything
 * quieter than that is drawn proportionally flatter. The line then means the
 * same thing on every card: how much this moved, against a fixed idea of "much".
 */

/**
 * The window a metric has to cross before its line fills the box, in that
 * metric's own units. Chosen as roughly a day's ordinary variation: a heart rate
 * that wanders 20bpm has genuinely had a day, a SpO₂ that moves 4 points has,
 * and 1°C of skin temperature has. Below that the line flattens toward the
 * middle, which is the shape of "nothing happened".
 */
export const SPARK_MIN_SPAN: Record<string, number> = {
  bpm: 20,
  "%": 4,
  "°C": 1,
};

const VIEW_W = 100;

function pathOf(run: { x: number; y: number }[]): string {
  const first = run[0];
  if (first === undefined) return "";
  if (run.length === 1) {
    // A single reading has no shape. Draw a short level tick so the card is not
    // left with an empty slot that reads as a rendering failure.
    return `M ${(first.x - 4).toFixed(2)} ${first.y.toFixed(2)} L ${(first.x + 4).toFixed(2)} ${first.y.toFixed(2)}`;
  }
  return run.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(" ");
}

export function Sparkline({
  points,
  height = 34,
  colour,
  filled = true,
  minSpan = 0,
}: {
  points: SamplePoint[];
  height?: number;
  colour?: string;
  /** The wash under the line. Off for the compact cards, where it muddies. */
  filled?: boolean;
  /** The smallest range drawn at full height. See the note above — it matters. */
  minSpan?: number;
}) {
  const { colors } = useTheme();
  const line = colour ?? colors.accent;

  const values = points.map((p) => p.value).filter((v): v is number => v !== null);
  if (values.length === 0 || points.length < 2) {
    // Nothing to draw. A flat rule would imply a steady reading, so the space is
    // simply left empty and the card's own "no reading" copy speaks for it.
    return <div aria-hidden="true" style={{ height }} />;
  }

  const seenLow = Math.min(...values);
  const seenHigh = Math.max(...values);
  // The drawn window is at least `minSpan` wide and centred on the readings, so
  // a metric that barely moved is drawn barely moving. A dead-flat series would
  // otherwise divide by zero and end up pinned to the top of the box; centred in
  // its own window it sits mid-height, which is what "unchanged" looks like.
  const seen = seenHigh - seenLow;
  const span = Math.max(seen, minSpan, 1e-6);
  const middle = (seenHigh + seenLow) / 2;
  const low = middle - span / 2;
  // 2px of breathing room top and bottom keeps the stroke's own width from
  // being clipped against the edge of the box at the peak and the trough.
  const pad = 2;
  const usable = height - pad * 2;

  const stepX = VIEW_W / Math.max(1, points.length - 1);
  const y = (value: number) => pad + (1 - (value - low) / span) * usable;

  const runs: { x: number; y: number }[][] = [];
  let run: { x: number; y: number }[] = [];
  points.forEach((point, i) => {
    if (point.value === null) {
      if (run.length > 0) runs.push(run);
      run = [];
      return;
    }
    run.push({ x: i * stepX, y: y(point.value) });
  });
  if (run.length > 0) runs.push(run);

  const lastRun = runs[runs.length - 1];
  const tip = lastRun?.[lastRun.length - 1];

  return (
    <div aria-hidden="true" style={{ position: "relative", height, width: "100%" }}>
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 ${VIEW_W} ${height}`}
        preserveAspectRatio="none"
        focusable="false"
        style={{ display: "block", overflow: "visible" }}
      >
        {filled &&
          runs.map((r, i) => {
            const start = r[0];
            const end = r[r.length - 1];
            if (start === undefined || end === undefined || r.length < 2) return null;
            return (
              <path
                key={`f-${i}`}
                d={`${pathOf(r)} L ${end.x.toFixed(2)} ${height} L ${start.x.toFixed(2)} ${height} Z`}
                fill={line}
                opacity={0.1}
              />
            );
          })}

        {runs.map((r, i) => (
          <path
            key={i}
            d={pathOf(r)}
            fill="none"
            stroke={line}
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>

      {/*
        The newest reading, marked — the one point on here worth finding, and on
        a line this small the end of the stroke alone is easy to lose against the
        card edge.

        It is an HTML dot over the SVG rather than a `<circle>` inside it,
        because the viewBox is stretched horizontally and a circle drawn in
        viewBox units would come out an ellipse whose width depends on how wide
        the card happens to be. `non-scaling-stroke` fixes a stroke, not a
        geometry. Percent positioning sidesteps the whole problem and needs no
        measurement.
      */}
      {tip !== undefined && (
        <span
          style={{
            position: "absolute",
            left: `${tip.x}%`,
            top: tip.y,
            width: 6,
            height: 6,
            marginLeft: -3,
            marginTop: -3,
            borderRadius: 999,
            background: line,
            boxShadow: `0 0 0 2px ${colors.card}`,
          }}
        />
      )}
    </div>
  );
}
