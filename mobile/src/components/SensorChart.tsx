import { useEffect, useRef, useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, numeric, radius, space, typography } from "../theme/theme";
import { visuallyHidden } from "./primitives";
import type { SamplePoint } from "../types/sensors";

/**
 * The charts, drawn as inline SVG.
 *
 * NO CHART LIBRARY. Two shapes are needed — a line over time and a row of bars —
 * and every library that draws them arrives with an opinion about axes, legends,
 * tooltips and colour that then has to be argued down to the calm treatment this
 * screen wants. Sixty lines of path arithmetic is cheaper than that argument, and
 * it keeps the phone bundle the size it is today.
 *
 * MISSING IS NOT ZERO, AND IT LOOKS DIFFERENT. A gap in the record breaks the
 * line and shades the span it covers. A line that dived to the axis and came back
 * would read as a reading of zero, which for a heart rate is not a gap in the
 * data — it is an emergency that did not happen.
 *
 * THE CURVE CANNOT OVERSHOOT. Control points are clamped to each segment's own
 * range, so the smoothing can never bulge past the values on either side. An
 * unclamped spline through 98, 99, 98 draws a blood oxygen of 99.4%, which is a
 * reading nobody took.
 *
 * EVERY CHART CARRIES ITS OWN SUMMARY. `summary` is what a screen reader gets:
 * the shape of a line is not available to it, so the figures that matter — the
 * range, the average, the fact that part of the day is missing — are given as
 * text rather than implied by the picture.
 *
 * THE LINE CHART IS TOUCHABLE, AND THE BARS ARE NOT. Dragging along the line
 * shows a rule and a tooltip at the nearest reading (§29), because a continuous
 * trace is exactly the picture where "what was it at four o'clock" is the
 * obvious next question and the only alternative is a table. A bar chart is
 * already discrete and already labelled — a tooltip on it would report the
 * figure the bar's own height is there to convey. Different metric, different
 * visualisation, different interaction.
 *
 * THE TOOLTIP SHOWS A READING THAT EXISTS. It snaps to the nearest SAMPLED
 * point rather than interpolating along the path, so the number it prints is one
 * the sensor actually produced; inside a gap it reports that there is no
 * reading, rather than the nearest one on either side.
 */

const AXIS_GUTTER = 30;
const LABEL_GUTTER = 16;
/**
 * Headroom for the top gridline's label. Without it the topmost figure is drawn
 * with its baseline at y=3.5 and the browser clips the glyph against the edge of
 * the SVG — so the highest number on the chart, which is the one somebody looks
 * for, is the one they cannot read.
 */
const TOP_PAD = 10;

export function useElementWidth(fallback = 320): [(node: HTMLDivElement | null) => void, number] {
  const [width, setWidth] = useState(fallback);
  const observer = useRef<ResizeObserver | null>(null);

  useEffect(() => () => observer.current?.disconnect(), []);

  const ref = (node: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (node === null) return;
    // Measured rather than a viewBox with `preserveAspectRatio="none"`: scaling a
    // viewBox stretches the stroke with it, and a 2px line becomes 2px by 5px.
    setWidth(node.clientWidth);
    const next = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(entry.contentRect.width);
    });
    next.observe(node);
    observer.current = next;
  };

  return [ref, width];
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

type Pt = { x: number; y: number };

/** Catmull-Rom through the points, as cubics, with the overshoot clamped away. */
function smoothPath(pts: Pt[]): string {
  const first = pts[0];
  if (first === undefined) return "";
  if (pts.length === 1) return `M ${first.x} ${first.y} L ${first.x} ${first.y}`;

  let d = `M ${first.x} ${first.y}`;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    if (p1 === undefined || p2 === undefined) continue;
    const p0 = pts[i - 1] ?? p1;
    const p3 = pts[i + 2] ?? p2;
    const tension = 0.2;
    const low = Math.min(p1.y, p2.y);
    const high = Math.max(p1.y, p2.y);
    const c1 = {
      x: p1.x + (p2.x - p0.x) * tension,
      y: clamp(p1.y + (p2.y - p0.y) * tension, low, high),
    };
    const c2 = {
      x: p2.x - (p3.x - p1.x) * tension,
      y: clamp(p2.y - (p3.y - p1.y) * tension, low, high),
    };
    d += ` C ${c1.x.toFixed(2)} ${c1.y.toFixed(2)}, ${c2.x.toFixed(2)} ${c2.y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

/** Split at the holes: one path per run of readings. */
function runsOf(points: SamplePoint[]): SamplePoint[][] {
  const runs: SamplePoint[][] = [];
  let run: SamplePoint[] = [];
  for (const point of points) {
    if (point.value === null) {
      if (run.length > 0) runs.push(run);
      run = [];
    } else {
      run.push(point);
    }
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

/** Three gridlines at rounded values that contain the data. */
function niceDomain(min: number, max: number, unit: string): [number, number] {
  if (min === max) return [min - 1, max + 1];
  const padding = Math.max((max - min) * 0.18, unit === "°C" ? 0.2 : unit === "%" ? 0.8 : 3);
  const step = unit === "°C" ? 0.2 : unit === "%" ? 1 : 10;
  const low = Math.floor((min - padding) / step) * step;
  const high = Math.ceil((max + padding) / step) * step;
  return [low, high];
}

function formatTick(value: number, unit: string): string {
  return unit === "°C" ? value.toFixed(1) : `${Math.round(value)}`;
}

/**
 * When a tooltip point happened, at the precision the window justifies.
 *
 * A day of readings wants a clock time; a month of daily means wants a date, and
 * printing "12:00 AM" against a whole day's average would be claiming a
 * precision the point does not have.
 */
function pointLabel(t: number, spanMs: number): string {
  const date = new Date(t);
  if (spanMs > 2 * 24 * 3_600_000) {
    return date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
  }
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function SensorChart({
  points,
  unit,
  summary,
  xTicks,
  gaps,
  height = 168,
  colour,
  footnote,
}: {
  points: SamplePoint[];
  unit: string;
  /** What a screen reader is told instead of the picture. */
  summary: string;
  xTicks: { at: number; label: string }[];
  gaps: { from: number; to: number }[];
  height?: number;
  colour?: string;
  footnote?: string;
}) {
  const { colors, cardShadow } = useTheme();
  const [ref, width] = useElementWidth();
  const line = colour ?? colors.accent;
  /** Which sample the finger is nearest. `null` means nothing is being probed. */
  const [active, setActive] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);

  const values = points.map((p) => p.value).filter((v): v is number => v !== null);
  const times = points.map((p) => p.t);
  const plotWidth = Math.max(40, width - AXIS_GUTTER);
  const plotHeight = Math.max(40, height - LABEL_GUTTER - TOP_PAD);
  const floor = TOP_PAD + plotHeight;

  const hasData = values.length > 0 && times.length > 1;
  const [low, high] = hasData ? niceDomain(Math.min(...values), Math.max(...values), unit) : [0, 1];
  const tMin = times[0] ?? 0;
  const tMax = times[times.length - 1] ?? 1;

  const x = (t: number) => AXIS_GUTTER + ((t - tMin) / Math.max(1, tMax - tMin)) * plotWidth;
  const y = (value: number) => floor - ((value - low) / Math.max(1e-6, high - low)) * plotHeight;

  const gridValues = [high, (high + low) / 2, low];
  const runs = runsOf(points).map((run) => run.map((p) => ({ x: x(p.t), y: y(p.value ?? 0) })));
  const lastReading = [...points].reverse().find((p) => p.value !== null);

  const activePoint = active === null ? undefined : points[active];
  const span = tMax - tMin;

  /**
   * Nearest sample to the finger, by index rather than by distance along the
   * path. Snapping to a sample is what keeps the tooltip honest: the value it
   * prints is one the sensor produced, not a point read off a smoothed curve
   * between two of them.
   */
  function probe(clientX: number) {
    const box = plot.current?.getBoundingClientRect();
    if (box === undefined || !hasData) return;
    const local = clientX - box.left - AXIS_GUTTER;
    const ratio = clamp(local / Math.max(1, plotWidth), 0, 1);
    setActive(Math.round(ratio * (points.length - 1)));
  }

  return (
    <figure style={{ margin: 0 }} ref={ref}>
      <div
        ref={plot}
        role="img"
        aria-label={summary}
        // Pointer events rather than touch: this has to work under a finger and
        // under a mouse, and `touch-action: none` is what stops the browser
        // claiming the horizontal drag as a scroll before we see it.
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          probe(event.clientX);
        }}
        onPointerMove={(event) => {
          if (event.buttons === 0 && event.pointerType !== "touch") return;
          probe(event.clientX);
        }}
        onPointerUp={() => setActive(null)}
        onPointerCancel={() => setActive(null)}
        onPointerLeave={() => setActive(null)}
        style={{
          position: "relative",
          touchAction: "pan-y",
          cursor: hasData ? "crosshair" : "default",
        }}
      >
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          aria-hidden="true"
          focusable="false"
        >
          <defs>
            <linearGradient id="sensor-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={line} stopOpacity={0.18} />
              <stop offset="100%" stopColor={line} stopOpacity={0} />
            </linearGradient>
          </defs>

          {gridValues.map((value, i) => (
            <g key={i}>
              <line
                x1={AXIS_GUTTER}
                x2={width}
                y1={y(value)}
                y2={y(value)}
                stroke={colors.border}
                strokeWidth={1}
              />
              <text
                x={0}
                y={y(value) + 3.5}
                fill={colors.textFaint}
                style={{ ...typography.caption, fontVariantNumeric: "tabular-nums" }}
              >
                {hasData ? formatTick(value, unit) : ""}
              </text>
            </g>
          ))}

          {/* The holes in the record, shaded before the line is drawn over them. */}
          {hasData &&
            gaps.map((gap, i) => (
              <rect
                key={i}
                x={x(gap.from)}
                width={Math.max(2, x(gap.to) - x(gap.from))}
                height={plotHeight}
                y={TOP_PAD}
                fill={colors.textFaint}
                opacity={0.09}
              />
            ))}

          {hasData &&
            runs.map((run, i) => {
              const start = run[0];
              const end = run[run.length - 1];
              if (start === undefined || end === undefined) return null;
              const path = smoothPath(run);
              return (
                <g key={i}>
                  {run.length > 1 && (
                    <path
                      d={`${path} L ${end.x} ${floor} L ${start.x} ${floor} Z`}
                      fill="url(#sensor-fill)"
                    />
                  )}
                  <path
                    d={path}
                    fill="none"
                    stroke={line}
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}

          {hasData && lastReading?.value != null && (
            <circle cx={x(lastReading.t)} cy={y(lastReading.value)} r={3.5} fill={line} />
          )}

          {xTicks.map((tick, i) => (
            <text
              key={i}
              x={x(tick.at)}
              y={height - 3}
              fill={colors.textFaint}
              textAnchor="middle"
              style={typography.caption}
            >
              {tick.label}
            </text>
          ))}

          {/* The probe: a rule at the sampled time, and a bead on the line where
              there is a reading. Inside a gap the rule still lands — the tooltip
              then says there is nothing there, which is the useful answer. */}
          {activePoint !== undefined && (
            <>
              <line
                x1={x(activePoint.t)}
                x2={x(activePoint.t)}
                y1={TOP_PAD}
                y2={floor}
                stroke={colors.borderStrong}
                strokeWidth={1}
              />
              {activePoint.value !== null && (
                <circle
                  cx={x(activePoint.t)}
                  cy={y(activePoint.value)}
                  r={4}
                  fill={line}
                  stroke={colors.card}
                  strokeWidth={2}
                />
              )}
            </>
          )}
        </svg>

        {/*
          The tooltip, in HTML rather than SVG text so it can carry the card's
          own border, radius and shadow without re-implementing them as shapes.
          It is clamped inside the plot so a reading at either end of the window
          does not push it off the edge of the card, and it sits above the line
          rather than under the finger.
        */}
        {activePoint !== undefined && (
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              left: clamp(
                x(activePoint.t),
                AXIS_GUTTER + 32,
                Math.max(AXIS_GUTTER + 32, width - 36),
              ),
              top: 0,
              transform: "translateX(-50%)",
              pointerEvents: "none",
              background: colors.cardRaised,
              border: `1px solid ${colors.borderStrong}`,
              borderRadius: radius.sm,
              padding: `4px ${space.x1}px`,
              boxShadow: cardShadow ?? "0 6px 18px rgba(2, 6, 23, 0.45)",
              whiteSpace: "nowrap",
              textAlign: "center",
              animation: `sensor-fade-in ${motion.fast}ms linear both`,
            }}
          >
            <div style={{ ...typography.caption, color: colors.textMuted }}>
              {pointLabel(activePoint.t, span)}
            </div>
            <div style={{ ...typography.label, ...numeric, color: colors.text }}>
              {activePoint.value === null
                ? "No reading"
                : `${formatTick(activePoint.value, unit)}${unit === "%" ? "%" : ` ${unit}`}`}
            </div>
          </div>
        )}
      </div>
      <figcaption style={{ ...typography.caption, color: colors.textFaint, marginTop: space.half }}>
        {gaps.length > 0
          ? (footnote ?? "Shaded spans have no reading")
          : (footnote ?? "Touch the chart to read a point")}
        <span style={visuallyHidden}>{summary}</span>
      </figcaption>
    </figure>
  );
}

/**
 * Bars, for counts rather than readings: steps by hour, steps by day. A bar for a
 * period with no record is drawn as an outline, so "we did not measure" and "you
 * did not move" are not the same picture.
 */
export function SensorBars({
  bars,
  summary,
  height = 148,
  colour,
  labelEvery = 1,
  highlightLast = false,
  footnote,
}: {
  bars: { label: string; value: number | null }[];
  summary: string;
  height?: number;
  colour?: string;
  /** Show every nth label — 24 hourly bars cannot carry 24 legible labels. */
  labelEvery?: number;
  highlightLast?: boolean;
  footnote?: string;
}) {
  const { colors } = useTheme();
  const [ref, width] = useElementWidth();
  const fill = colour ?? colors.accent;

  const values = bars.map((b) => b.value).filter((v): v is number => v !== null);
  const peak = values.length > 0 ? Math.max(...values) : 0;
  const plotHeight = Math.max(30, height - LABEL_GUTTER);
  const slot = bars.length > 0 ? width / bars.length : width;
  const barWidth = Math.max(3, Math.min(22, slot * 0.6));

  return (
    <figure style={{ margin: 0 }} ref={ref}>
      <div role="img" aria-label={summary}>
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          aria-hidden="true"
          focusable="false"
        >
          {bars.map((bar, i) => {
            const cx = slot * i + slot / 2;
            const isLast = i === bars.length - 1;
            const barColour = highlightLast && !isLast ? colors.track : fill;
            if (bar.value === null) {
              return (
                <rect
                  key={i}
                  x={cx - barWidth / 2}
                  y={plotHeight - 10}
                  width={barWidth}
                  height={10}
                  rx={3}
                  fill="none"
                  stroke={colors.borderStrong}
                  strokeWidth={1}
                  strokeDasharray="2 2"
                />
              );
            }
            const scaled = peak === 0 ? 0 : (bar.value / peak) * (plotHeight - 4);
            // Nothing recorded for the period draws nothing. A 2px stub at zero
            // reads as a third state next to the outline, and there are only two.
            if (scaled < 0.5) return null;
            const h = Math.max(2, scaled);
            return (
              <rect
                key={i}
                x={cx - barWidth / 2}
                y={plotHeight - h}
                width={barWidth}
                height={h}
                rx={Math.min(4, barWidth / 2)}
                fill={barColour}
              />
            );
          })}
          <line
            x1={0}
            x2={width}
            y1={plotHeight}
            y2={plotHeight}
            stroke={colors.border}
            strokeWidth={1}
          />
          {bars.map((bar, i) =>
            i % labelEvery === 0 ? (
              <text
                key={`l-${i}`}
                x={slot * i + slot / 2}
                y={height - 3}
                fill={colors.textFaint}
                textAnchor="middle"
                style={typography.caption}
              >
                {bar.label}
              </text>
            ) : null,
          )}
        </svg>
      </div>
      {footnote !== undefined && (
        <figcaption
          style={{ ...typography.caption, color: colors.textFaint, marginTop: space.half }}
        >
          {footnote}
        </figcaption>
      )}
      <span style={visuallyHidden}>{summary}</span>
    </figure>
  );
}

/** A sleep night as one horizontal band: the hypnogram, stage by stage. */
export function SleepTimeline({
  segments,
  totalMinutes,
  summary,
  height = 34,
}: {
  segments: { stage: "awake" | "light" | "deep" | "rem"; from: number; to: number }[];
  totalMinutes: number;
  summary: string;
  height?: number;
}) {
  const { colors } = useTheme();
  return (
    <div
      role="img"
      aria-label={summary}
      style={{
        display: "flex",
        height,
        borderRadius: radius.sm,
        overflow: "hidden",
        background: colors.track,
      }}
    >
      {segments.map((segment, i) => (
        <div
          key={i}
          style={{
            width: `${((segment.to - segment.from) / Math.max(1, totalMinutes)) * 100}%`,
            background: colors.sleep[segment.stage],
          }}
        />
      ))}
    </div>
  );
}
