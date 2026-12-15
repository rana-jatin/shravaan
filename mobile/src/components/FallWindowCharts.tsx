import { useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import { useElementWidth } from "./SensorChart";
import { haptics } from "../services/haptics";
import {
  durationS,
  fires,
  formatSigned,
  LABEL_TEXT,
  magnitude,
  nearestWindow,
  niceTicks,
  reportDelayS,
  windowCentreS,
  windowEndS,
  windowStartS,
  type FallTrial,
  type FallWindowData,
} from "../services/fallWindows";

/**
 * The fall detector's windows, drawn over the recording they were cut from.
 *
 * THREE BANDS, ONE TIME AXIS. Total acceleration on top, every window as a bar
 * across the two seconds it covers, and the model's score for each window at
 * its centre. One axis because the question this chart answers is "where in
 * the recording was each decision made", and three charts with three axes
 * would make the reader line them up by eye.
 *
 * THE BARS ARE STACKED IN FIVE ROWS ONLY TO KEEP THEM APART. A window is 2 s
 * and the step is 0.48 s, so each instant sits under four or five windows; five
 * rows is the fewest that never draws two windows on top of each other. A row
 * means nothing else.
 *
 * NO RED, AND NO PROBABILITY. A window that fires is marked in `notice`, the
 * warm colour FallCard uses for a fall, because the palette has no alarm colour
 * on purpose (theme.ts). The score is drawn as log-odds rather than a
 * percentage: the model is so confident that nearly every probability rounds to
 * 0% or 100%, which would be a row of spikes, and a "99.99%" on a phone reads
 * as a certainty nobody measured outside SisFall (FallCard says the same).
 *
 * DRAGGING PICKS A WINDOW. The chart is a slider over the windows: a finger at
 * a moment selects the window centred nearest it, and the arrow keys step
 * through them. `touch-action: pan-y` so a vertical swipe still scrolls.
 */

const TICK: CSSProperties = { ...typography.caption, fontSize: 10.5, ...numeric };
/** Rows the window bars are stacked in. See the header. */
const LANES = 5;
/** Score axis, in log-odds. Every window of these recordings lies within it. */
const Z_LOW = -25;
const Z_HIGH = 25;

function linePath(xs: number[], ys: number[]): string {
  let d = "";
  for (let k = 0; k < xs.length; k += 1) {
    d += `${k === 0 ? "M" : "L"}${(xs[k] ?? 0).toFixed(1)} ${(ys[k] ?? 0).toFixed(1)}`;
  }
  return d;
}

/** A ceiling for |a| that leaves the peak inside the chart. */
function magnitudeTop(peak: number): number {
  return peak <= 3 ? 3 : peak <= 4 ? 4 : peak <= 6 ? 6 : 8;
}

export function FallTimeline({
  data,
  trial,
  selected,
  onSelect,
}: {
  data: FallWindowData;
  trial: FallTrial;
  selected: number;
  onSelect: (index: number) => void;
}) {
  const { colors } = useTheme();
  const [measure, width] = useElementWidth();
  const hatch = `fall-hatch-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const smv = useMemo(() => magnitude(trial), [trial]);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragging = useRef(false);

  const W = Math.max(260, Math.round(width));
  const m = { l: 34, r: 4 };
  const pw = W - m.l - m.r;
  const H1 = 132;
  const gap = 14;
  const laneH = 7;
  const laneGap = 3;
  const H2 = LANES * laneH + (LANES - 1) * laneGap;
  const H3 = 60;
  const y1 = 38;
  const y2 = y1 + H1 + gap;
  const y3 = y2 + H2 + gap;
  const yA = y3 + H3;
  const H = yA + 18;

  const dur = durationS(data, trial);
  const X = (t: number) => m.l + (t / dur) * pw;
  const top = magnitudeTop(Math.max(...smv));
  const step = top <= 4 ? 1 : 2;
  const Y1 = (v: number) => y1 + H1 - (Math.min(v, top) / top) * H1;
  const Y3 = (z: number) =>
    y3 + H3 - ((Math.max(Z_LOW, Math.min(Z_HIGH, z)) - Z_LOW) / (Z_HIGH - Z_LOW)) * H3;

  const count = trial.windows.length;
  const w = trial.windows[Math.min(selected, count - 1)];
  if (w === undefined) return null;
  const ws = windowStartS(data, w);
  const we = windowEndS(data, w);
  const delay = reportDelayS(data, trial);

  function pick(clientX: number) {
    const svg = svgRef.current;
    if (svg === null) return;
    const r = svg.getBoundingClientRect();
    const px = ((clientX - r.left) / r.width) * W;
    const t = Math.max(0, Math.min(dur, ((px - m.l) / pw) * dur));
    const i = nearestWindow(data, trial, t);
    if (i !== selected) {
      haptics.selection();
      onSelect(i);
    }
  }

  const sampleX = smv.map((_, k) => X(k / data.fs));
  const sampleY = smv.map((v) => Y1(v));
  const centres = trial.windows.map((wi) => X(windowCentreS(data, wi)));
  const scores = trial.windows.map((wi) => Y3(wi.z));

  // Labels above the chart, in three rows so none can land on another.
  const bandText = `Window ${selected + 1} · ${ws.toFixed(2)}–${we.toFixed(2)} s`;
  const bandMid = (X(ws) + X(we)) / 2;
  const bandAnchor = bandMid < m.l + 64 ? "start" : bandMid > W - m.r - 64 ? "end" : "middle";
  const bandX = bandAnchor === "start" ? X(ws) : bandAnchor === "end" ? X(we) : bandMid;
  const reportX = trial.report ? X(trial.report.t_report_s) : 0;
  const reportFlip = reportX + 4 + 96 > W - m.r;

  const xStep = pw / dur >= 40 ? 1 : pw / dur >= 20 ? 2 : 5;
  const xTicks: number[] = [];
  for (let t = 0; t <= dur + 1e-9; t += xStep) xTicks.push(t);

  const label = w.l === 1 ? "contains the impact" : w.l === -1 ? "near the impact" : "no impact";

  return (
    <div>
      <div
        ref={measure}
        role="slider"
        tabIndex={0}
        aria-label="Window"
        aria-valuemin={1}
        aria-valuemax={count}
        aria-valuenow={selected + 1}
        aria-valuetext={`Window ${selected + 1} of ${count}, ${ws.toFixed(2)} to ${we.toFixed(2)} seconds, ${label}, ${fires(w) ? "flagged as a fall" : "not flagged"}`}
        onKeyDown={(event) => {
          const next: Record<string, number> = {
            ArrowLeft: selected - 1,
            ArrowDown: selected - 1,
            ArrowRight: selected + 1,
            ArrowUp: selected + 1,
            Home: 0,
            End: count - 1,
          };
          const target = next[event.key];
          if (target === undefined) return;
          event.preventDefault();
          const clamped = Math.max(0, Math.min(count - 1, target));
          if (clamped !== selected) onSelect(clamped);
        }}
        onPointerDown={(event) => {
          dragging.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          pick(event.clientX);
        }}
        onPointerMove={(event) => {
          if (dragging.current) pick(event.clientX);
        }}
        onPointerUp={() => (dragging.current = false)}
        onPointerCancel={() => (dragging.current = false)}
        style={{
          touchAction: "pan-y",
          userSelect: "none",
          cursor: "ew-resize",
          borderRadius: radius.sm,
          outlineOffset: 4,
        }}
      >
        <svg
          ref={svgRef}
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          aria-hidden="true"
          focusable="false"
          style={{ display: "block", overflow: "visible" }}
        >
          <defs>
            <pattern
              id={hatch}
              width={4}
              height={4}
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width={4} height={4} fill={colors.card} />
              <line x1={0} y1={0} x2={0} y2={4} stroke={colors.textFaint} strokeWidth={1.6} />
            </pattern>
          </defs>

          {/* Total acceleration, with the two levels two of the features count against. */}
          {Array.from({ length: top / step + 1 }, (_, i) => i * step).map((v) => (
            <g key={`a${v}`}>
              <line
                x1={m.l}
                x2={W - m.r}
                y1={Y1(v)}
                y2={Y1(v)}
                stroke={v === 0 ? colors.borderStrong : colors.border}
              />
              <text
                x={m.l - 6}
                y={Y1(v) + 3.5}
                textAnchor="end"
                fill={colors.textFaint}
                style={TICK}
              >
                {v === top ? `${v} g` : v}
              </text>
            </g>
          ))}
          <rect x={X(ws)} y={y1} width={X(we) - X(ws)} height={yA - y1} fill={colors.accentSoft} />
          {/* The impact's name above its line, the free fall's below its own,
              as FallMomentChart does: above, the free fall's name sat on the
              trace, which runs near 1 g for most of every window (review,
              2026-12-15). */}
          {(
            [
              [2, "2 g · impact", -4],
              [0.6, "0.6 g · free fall", 11],
            ] as const
          ).map(([v, text, dy]) => (
            <g key={text}>
              <line
                x1={m.l}
                x2={W - m.r}
                y1={Y1(v)}
                y2={Y1(v)}
                stroke={colors.borderStrong}
                strokeDasharray="2 3"
              />
              {W >= 360 && (
                <text
                  x={W - m.r - 2}
                  y={Y1(v) + dy}
                  textAnchor="end"
                  fill={colors.textFaint}
                  stroke={colors.card}
                  strokeWidth={3}
                  paintOrder="stroke"
                  style={TICK}
                >
                  {text}
                </text>
              )}
            </g>
          ))}
          <path
            d={linePath(sampleX, sampleY)}
            fill="none"
            stroke={colors.text}
            strokeWidth={1.5}
            strokeLinejoin="round"
          />
          {[ws, we].map((t) => (
            <line
              key={t}
              x1={X(t)}
              x2={X(t)}
              y1={y1}
              y2={yA}
              stroke={colors.accent}
              strokeWidth={1.5}
            />
          ))}
          <text
            x={bandX}
            y={11}
            textAnchor={bandAnchor}
            fill={colors.accent}
            style={{ ...typography.label, fontSize: 11.5, ...numeric }}
          >
            {bandText}
          </text>

          {trial.impact !== null && (
            <g>
              <line
                x1={X(trial.impact / data.fs)}
                x2={X(trial.impact / data.fs)}
                y1={y1 - 12}
                y2={yA}
                stroke={colors.textMuted}
              />
              <text
                x={X(trial.impact / data.fs) - 4}
                y={y1 - 5}
                textAnchor="end"
                fill={colors.textMuted}
                style={{ ...typography.caption, fontSize: 11 }}
              >
                impact
              </text>
            </g>
          )}
          {trial.report !== null && delay !== null && (
            <g>
              <line
                x1={reportX}
                x2={reportX}
                y1={y1 - (reportFlip ? 22 : 12)}
                y2={yA}
                stroke={colors.notice}
                strokeWidth={1.5}
              />
              <text
                x={reportFlip ? reportX - 4 : reportX + 4}
                y={reportFlip ? y1 - 16 : y1 - 5}
                textAnchor={reportFlip ? "end" : "start"}
                fill={colors.notice}
                style={{ ...typography.label, fontSize: 11, ...numeric }}
              >
                detected +{delay.toFixed(2)} s
              </text>
            </g>
          )}

          {/* Every window over the two seconds it covers. */}
          {trial.windows.map((wi, i) => {
            const x0 = X(windowStartS(data, wi)) + 1;
            const x1 = X(windowEndS(data, wi)) - 1;
            const isSelected = i === selected;
            return (
              <rect
                key={wi.s}
                x={x0}
                y={y2 + (i % LANES) * (laneH + laneGap)}
                width={Math.max(2, x1 - x0)}
                height={laneH}
                rx={2}
                fill={
                  isSelected
                    ? colors.text
                    : wi.l === 1
                      ? colors.accent
                      : wi.l === -1
                        ? `url(#${hatch})`
                        : colors.borderStrong
                }
                stroke={!isSelected && wi.l === -1 ? colors.borderStrong : "none"}
              />
            );
          })}

          {/* The score of each window, at its centre, against the threshold. */}
          {[-20, 0, 20].map((z) => (
            <g key={`z${z}`}>
              <line
                x1={m.l}
                x2={W - m.r}
                y1={Y3(z)}
                y2={Y3(z)}
                stroke={z === 0 ? colors.borderStrong : colors.border}
              />
              <text
                x={m.l - 6}
                y={Y3(z) + 3.5}
                textAnchor="end"
                fill={colors.textFaint}
                style={TICK}
              >
                {z > 0 ? `+${z}` : formatSigned(z)}
              </text>
            </g>
          ))}
          <line
            x1={m.l}
            x2={W - m.r}
            y1={Y3(data.threshold_logit)}
            y2={Y3(data.threshold_logit)}
            stroke={colors.notice}
          />
          <path
            d={linePath(centres, scores)}
            fill="none"
            stroke={colors.textFaint}
            strokeWidth={1.5}
            strokeLinejoin="round"
          />
          {trial.windows.map((wi, i) => (
            <circle
              key={wi.s}
              cx={centres[i]}
              cy={scores[i]}
              r={fires(wi) ? 4 : 3}
              fill={fires(wi) ? colors.notice : colors.textFaint}
              stroke={colors.card}
              strokeWidth={1.5}
            />
          ))}
          <circle
            cx={centres[selected]}
            cy={scores[selected]}
            r={7}
            fill="none"
            stroke={colors.text}
            strokeWidth={1.75}
          />
          <text
            x={W - m.r - 2}
            y={Y3(data.threshold_logit) - 4}
            textAnchor="end"
            fill={colors.notice}
            stroke={colors.card}
            strokeWidth={3}
            paintOrder="stroke"
            style={TICK}
          >
            threshold
          </text>

          {xTicks.map((t, j) => (
            <text
              key={t}
              x={X(t)}
              y={yA + 14}
              textAnchor={t === 0 ? "start" : X(t) > W - m.r - 14 ? "end" : "middle"}
              fill={colors.textFaint}
              style={TICK}
            >
              {j === xTicks.length - 1 ? `${t} s` : t}
            </text>
          ))}
        </svg>
      </div>

      <TimelineLegend hatchColour={colors.textFaint} />
    </div>
  );
}

function Swatch({ style }: { style: CSSProperties }) {
  return (
    <span
      aria-hidden="true"
      style={{ width: 14, height: 7, borderRadius: 2, display: "inline-block", ...style }}
    />
  );
}

function TimelineLegend({ hatchColour }: { hatchColour: string }) {
  const { colors } = useTheme();
  const item: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 6 };
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: `${space.half}px ${space.x2}px`,
        marginTop: space.x1,
        ...typography.caption,
        color: colors.textMuted,
      }}
    >
      <span style={item}>
        <Swatch style={{ background: colors.text }} />
        Chosen window
      </span>
      <span style={item}>
        <Swatch style={{ background: colors.accent }} />
        {LABEL_TEXT["1"]}
      </span>
      <span style={item}>
        <Swatch
          style={{
            background: `repeating-linear-gradient(45deg, ${hatchColour} 0 1.5px, transparent 1.5px 4px)`,
            boxShadow: `inset 0 0 0 1px ${colors.borderStrong}`,
          }}
        />
        {LABEL_TEXT["-1"]}
      </span>
      <span style={item}>
        <Swatch style={{ background: colors.borderStrong }} />
        {LABEL_TEXT["0"]}
      </span>
      <span style={item}>
        <span
          aria-hidden="true"
          style={{
            width: 8,
            height: 8,
            borderRadius: radius.pill,
            background: colors.notice,
            display: "inline-block",
          }}
        />
        Score over the threshold: flagged as a fall
      </span>
    </div>
  );
}

/**
 * x, y and z over one window, with a finger-probe that reads out the sample
 * under it. The readout replaces the legend while a finger is down, so the
 * chart never grows or jumps when somebody touches it.
 */
export function AxisChart({
  title,
  unit,
  decimals,
  series,
  startS,
  fs,
}: {
  title: string;
  unit: string;
  decimals: number;
  series: readonly [number[], number[], number[]];
  startS: number;
  fs: number;
}) {
  const { colors } = useTheme();
  const [measure, width] = useElementWidth();
  const [probe, setProbe] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const W = Math.max(240, Math.round(width));
  const H = 112;
  const m = { l: 34, r: 4, t: 6, b: 18 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const all = [...series[0], ...series[1], ...series[2]];
  const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all), 4);
  const low = ticks[0] ?? -1;
  const high = ticks[ticks.length - 1] ?? 1;
  const n = series[0].length;
  const X = (k: number) => m.l + (k / Math.max(1, n - 1)) * pw;
  const Y = (v: number) => m.t + ph - ((v - low) / (high - low || 1)) * ph;
  const lineColours = [colors.axes.x, colors.axes.y, colors.axes.z];
  const names = ["x", "y", "z"];

  function at(clientX: number) {
    const svg = svgRef.current;
    if (svg === null) return;
    const r = svg.getBoundingClientRect();
    const px = ((clientX - r.left) / r.width) * W;
    setProbe(Math.max(0, Math.min(n - 1, Math.round(((px - m.l) / pw) * (n - 1)))));
  }

  const summary = names
    .map((a, j) => {
      const s = series[j];
      if (s === undefined || s.length === 0) return "";
      return `${a} from ${formatSigned(Math.min(...s), decimals)} to ${formatSigned(Math.max(...s), decimals)} ${unit}`;
    })
    .join(", ");

  return (
    <figure style={{ margin: 0 }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: space.x1,
          minHeight: 18,
          ...typography.caption,
          ...numeric,
        }}
      >
        <span style={{ ...typography.label, color: colors.text }}>{title}</span>
        <span style={{ display: "inline-flex", gap: space.x1_5, color: colors.textMuted }}>
          {probe !== null && (
            <span style={{ color: colors.text }}>{(startS + probe / fs).toFixed(2)} s</span>
          )}
          {names.map((a, j) => (
            <span key={a} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <span
                aria-hidden="true"
                style={{ width: 10, height: 2, background: lineColours[j], borderRadius: 1 }}
              />
              {probe === null ? a : `${a} ${formatSigned(series[j]?.[probe] ?? 0, decimals)}`}
            </span>
          ))}
        </span>
      </div>
      <div
        ref={measure}
        role="img"
        aria-label={`${title} over the window: ${summary}`}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          at(event.clientX);
        }}
        onPointerMove={(event) => {
          if (event.buttons !== 0 || event.pointerType === "mouse") at(event.clientX);
        }}
        onPointerUp={(event) => {
          if (event.pointerType !== "mouse") setProbe(null);
        }}
        onPointerLeave={() => setProbe(null)}
        onPointerCancel={() => setProbe(null)}
        style={{ touchAction: "pan-y", userSelect: "none" }}
      >
        <svg
          ref={svgRef}
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          aria-hidden="true"
          focusable="false"
          style={{ display: "block" }}
        >
          {ticks.map((v) => (
            <g key={v}>
              <line
                x1={m.l}
                x2={W - m.r}
                y1={Y(v)}
                y2={Y(v)}
                stroke={v === 0 ? colors.borderStrong : colors.border}
              />
              <text
                x={m.l - 6}
                y={Y(v) + 3.5}
                textAnchor="end"
                fill={colors.textFaint}
                style={TICK}
              >
                {formatSigned(v, Math.abs(high - low) < 4 ? 1 : 0)}
              </text>
            </g>
          ))}
          {[0, 0.5, 1, 1.5, 2].map((s) => {
            const k = Math.min(n - 1, Math.round(s * fs));
            return (
              <text
                key={s}
                x={X(k)}
                y={H - 4}
                textAnchor={s === 0 ? "start" : s === 2 ? "end" : "middle"}
                fill={colors.textFaint}
                style={TICK}
              >
                {s === 0 ? `${startS.toFixed(2)} s` : `+${s}`}
              </text>
            );
          })}
          {series.map((s, j) => (
            <path
              key={names[j]}
              d={linePath(
                s.map((_, k) => X(k)),
                s.map((v) => Y(v)),
              )}
              fill="none"
              stroke={lineColours[j]}
              strokeWidth={1.75}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {probe !== null && (
            <g>
              <line
                x1={X(probe)}
                x2={X(probe)}
                y1={m.t}
                y2={m.t + ph}
                stroke={colors.borderStrong}
              />
              {series.map((s, j) => (
                <circle
                  key={names[j]}
                  cx={X(probe)}
                  cy={Y(s[probe] ?? 0)}
                  r={4}
                  fill={lineColours[j]}
                  stroke={colors.card}
                  strokeWidth={2}
                />
              ))}
            </g>
          )}
        </svg>
      </div>
    </figure>
  );
}

/**
 * The overview's picture of the idea: one sample fall, the window that caught
 * it, and the windows around it. Not interactive and hidden from screen
 * readers; the card it sits in says what it shows in words.
 */
export function FallWindowPreview({ data, trial }: { data: FallWindowData; trial: FallTrial }) {
  const { colors } = useTheme();
  const [measure, width] = useElementWidth();
  const smv = useMemo(() => magnitude(trial), [trial]);
  const W = Math.max(220, Math.round(width));
  const H1 = 62;
  const laneH = 4;
  const laneGap = 2;
  const yL = H1 + 8;
  const H = yL + LANES * laneH + (LANES - 1) * laneGap;

  const impactS = (trial.impact ?? smv.indexOf(Math.max(...smv))) / data.fs;
  const from = Math.max(0, impactS - 4.5);
  const to = Math.min(durationS(data, trial), from + 8);
  const X = (t: number) => ((t - from) / (to - from)) * W;
  const top = magnitudeTop(Math.max(...smv));
  const Y = (v: number) => H1 - (Math.min(v, top) / top) * (H1 - 4);
  const k0 = Math.floor(from * data.fs);
  const k1 = Math.ceil(to * data.fs);
  const ks = Array.from({ length: k1 - k0 }, (_, i) => k0 + i).filter((k) => k < smv.length);
  const reported = trial.windows.find((w) => w.s === trial.report?.s);

  return (
    <div ref={measure} aria-hidden="true">
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        focusable="false"
        style={{ display: "block" }}
      >
        <defs>
          <clipPath id="fall-preview-clip">
            <rect x={0} y={0} width={W} height={H} />
          </clipPath>
        </defs>
        <g clipPath="url(#fall-preview-clip)">
          <line x1={0} x2={W} y1={Y(0)} y2={Y(0)} stroke={colors.borderStrong} />
          <line x1={0} x2={W} y1={Y(1)} y2={Y(1)} stroke={colors.border} />
          {reported !== undefined && (
            <g>
              <rect
                x={X(windowStartS(data, reported))}
                y={0}
                width={X(windowEndS(data, reported)) - X(windowStartS(data, reported))}
                height={H}
                fill={colors.accentSoft}
              />
              {[windowStartS(data, reported), windowEndS(data, reported)].map((t) => (
                <line
                  key={t}
                  x1={X(t)}
                  x2={X(t)}
                  y1={0}
                  y2={H}
                  stroke={colors.accent}
                  strokeWidth={1.5}
                />
              ))}
            </g>
          )}
          <path
            d={linePath(
              ks.map((k) => X(k / data.fs)),
              ks.map((k) => Y(smv[k] ?? 0)),
            )}
            fill="none"
            stroke={colors.text}
            strokeWidth={1.4}
            strokeLinejoin="round"
          />
          {trial.windows.map((w, i) => {
            const x0 = X(windowStartS(data, w)) + 1;
            const x1 = X(windowEndS(data, w)) - 1;
            if (x1 < 0 || x0 > W) return null;
            return (
              <rect
                key={w.s}
                x={x0}
                y={yL + (i % LANES) * (laneH + laneGap)}
                width={Math.max(2, x1 - x0)}
                height={laneH}
                rx={1.5}
                fill={
                  w === reported ? colors.accent : fires(w) ? colors.notice : colors.borderStrong
                }
              />
            );
          })}
        </g>
      </svg>
    </div>
  );
}
