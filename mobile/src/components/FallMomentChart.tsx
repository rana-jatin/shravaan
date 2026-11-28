import type { CSSProperties } from "react";
import { useTheme } from "../theme/ThemeContext";
import { numeric, space, typography } from "../theme/theme";
import { useElementWidth } from "./SensorChart";
import { laneOf, REPORT_DELAY_MS, type FallMomentView } from "../services/fallMoments";

/**
 * One fall, the seconds around it: what the device's motion did before, during
 * and after the window the detector flagged.
 *
 * THE SAMPLE CHART'S SHAPE, ON THIS PERSON'S MOTION. Total acceleration on top
 * and every scored window as a bar under the two seconds it covers, as on "How
 * fall detection works", so somebody who has read that screen can read this
 * one. The axis is seconds from the fall, where 0 is the middle of the window
 * it was reported on (the time the fall card shows).
 *
 * THE FLAGGED WINDOW IS SHADED, AND ITS PEAK AND LOWEST POINT ARE MARKED, because
 * those two numbers are the impact and the free fall in the reasons below, and
 * the reader should be able to find them on the line. They are the model's own
 * numbers: the line is its 50 Hz signal (pi/pi_client/fall/detector.py), so the
 * peak marked here is the "peak total acceleration" it measured, not the raw
 * sensor's spike, which is about three times taller.
 *
 * THE DASHED LINE IS WHEN THE DETECTOR SAID SO: half a second after the window
 * ended, once the filter had both sides of it (detector.py `MARGIN_S`).
 *
 * NO PROBABILITY AND NO RED. A window is flagged or not, in amber, as on the
 * fall card; how sure the model was never reaches the phone.
 */

const TICK: CSSProperties = { ...typography.caption, fontSize: 10.5, ...numeric };
const LANES = 5;

function magnitudeTop(peak: number): number {
  return [3, 4, 6, 8, 12].find((top) => peak <= top) ?? 16;
}

export function FallMomentChart({
  moment,
  beforeMs,
  afterMs,
}: {
  moment: FallMomentView;
  beforeMs: number;
  afterMs: number;
}) {
  const { colors } = useTheme();
  const [measure, width] = useElementWidth();

  const W = Math.max(260, Math.round(width));
  const m = { l: 34, r: 8 };
  const pw = W - m.l - m.r;
  const H1 = 150;
  const gap = 14;
  const laneH = 7;
  const laneGap = 3;
  const H2 = LANES * laneH + (LANES - 1) * laneGap;
  const y1 = 30;
  const y2 = y1 + H1 + gap;
  const yA = y2 + H2;
  const H = yA + 20;

  const span = beforeMs + afterMs;
  const X = (t: number) =>
    m.l + ((Math.min(afterMs, Math.max(-beforeMs, t)) + beforeMs) / span) * pw;
  // A batch that straddles the edge brings a few values from outside the span;
  // drawn, they would pile up on the axis.
  const shown = moment.trace.filter((p) => p.t >= -beforeMs && p.t <= afterMs);
  const values = shown.flatMap((p) => (p.a === null ? [] : [p.a]));
  const top = magnitudeTop(values.length > 0 ? Math.max(...values) : 1);
  const step = top <= 4 ? 1 : top <= 8 ? 2 : 4;
  const Y = (v: number) => y1 + H1 - (Math.min(v, top) / top) * H1;

  // One path, lifted at every break.
  let d = "";
  let pen = false;
  for (const p of shown) {
    if (p.a === null) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${X(p.t).toFixed(1)} ${Y(p.a).toFixed(1)}`;
    pen = true;
  }

  const win = moment.window;
  const inWindow = win
    ? shown.filter((p) => p.a !== null && p.t >= win.start && p.t <= win.end)
    : [];
  const peak = inWindow.reduce<(typeof inWindow)[number] | null>(
    (best, p) => (best === null || (p.a ?? 0) > (best.a ?? 0) ? p : best),
    null,
  );
  const low = inWindow.reduce<(typeof inWindow)[number] | null>(
    (best, p) => (best === null || (p.a ?? 0) < (best.a ?? 0) ? p : best),
    null,
  );
  const reportedAt = win ? win.end + REPORT_DELAY_MS : null;
  const lastT = shown[shown.length - 1]?.t ?? -beforeMs;
  const flagged = moment.windows.filter((w) => w.fire).length;

  const summary =
    shown.length === 0
      ? "No motion was kept around this fall."
      : `Total acceleration from ${beforeMs / 1000} seconds before the fall to ${afterMs / 1000} after. ${moment.windows.length} windows scored, ${flagged} flagged as a fall.` +
        (peak?.a != null
          ? ` In the window it was reported on, the peak was ${peak.a.toFixed(2)} g`
          : "") +
        (low?.a != null ? ` and the lowest ${low.a.toFixed(2)} g.` : "");

  const ticks: number[] = [];
  for (let s = -Math.floor(beforeMs / 2000) * 2; s * 1000 <= afterMs; s += 2) ticks.push(s);

  // Labels kept inside the plot: a peak near the right edge is labelled to its left.
  const labelX = (x: number) => Math.min(W - m.r - 2, Math.max(m.l + 2, x));
  const anchor = (x: number): "start" | "middle" | "end" =>
    x > W - m.r - 30 ? "end" : x < m.l + 30 ? "start" : "middle";

  return (
    <div>
      <div ref={measure} role="img" aria-label={summary}>
        <svg
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          aria-hidden="true"
          focusable="false"
          style={{ display: "block" }}
        >
          {/* The window the fall was reported on, behind everything. */}
          {win && (
            <g>
              <rect
                x={X(win.start)}
                y={y1 - 6}
                width={Math.max(0, X(win.end) - X(win.start))}
                height={H1 + 6}
                rx={4}
                fill={colors.noticeSoft}
              />
              <text
                x={X(win.start) + 4}
                y={y1 - 10}
                fill={colors.textMuted}
                style={{ ...typography.caption, fontSize: 11 }}
              >
                flagged window
              </text>
            </g>
          )}

          {!moment.complete && lastT < afterMs && (
            <g>
              <rect
                x={X(lastT)}
                y={y1}
                width={Math.max(0, X(afterMs) - X(lastT))}
                height={H1}
                fill={colors.cardSunken}
              />
              <text
                x={X(afterMs) - 4}
                y={y1 + 14}
                textAnchor="end"
                fill={colors.textFaint}
                style={TICK}
              >
                still arriving
              </text>
            </g>
          )}

          {Array.from({ length: top / step + 1 }, (_, i) => i * step).map((v) => (
            <g key={`a${v}`}>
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
                {v === top ? `${v} g` : v}
              </text>
            </g>
          ))}
          {/* Named at the right, where somebody lying still draws a flat line
              at 1 g: the impact's name above its line, the free fall's below
              its own, so neither sits on that line. */}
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
                y1={Y(v)}
                y2={Y(v)}
                stroke={colors.borderStrong}
                strokeDasharray="2 3"
              />
              {W >= 300 && (
                <text
                  x={W - m.r - 4}
                  y={Y(v) + dy}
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

          {reportedAt !== null && reportedAt <= afterMs && (
            <g>
              <line
                x1={X(reportedAt)}
                x2={X(reportedAt)}
                y1={y1 - 6}
                y2={yA}
                stroke={colors.textMuted}
                strokeDasharray="3 3"
              />
              {/* In the gap above the bars: the band's own label is above the
                  plot, half a second to the left, and at phone width the two
                  overprinted there. */}
              <text
                x={X(reportedAt) + 4}
                y={y2 - 3}
                fill={colors.textMuted}
                stroke={colors.card}
                strokeWidth={3}
                paintOrder="stroke"
                style={TICK}
              >
                reported
              </text>
            </g>
          )}

          <path d={d} fill="none" stroke={colors.text} strokeWidth={1.5} strokeLinejoin="round" />

          {peak?.a != null && (
            <g>
              <circle
                cx={X(peak.t)}
                cy={Y(peak.a)}
                r={4}
                fill={colors.text}
                stroke={colors.card}
                strokeWidth={2}
              />
              <text
                x={labelX(X(peak.t))}
                y={Math.max(y1 + 10, Y(peak.a) - 8)}
                textAnchor={anchor(X(peak.t))}
                fill={colors.text}
                stroke={colors.card}
                strokeWidth={3}
                paintOrder="stroke"
                style={{ ...typography.label, fontSize: 11.5, ...numeric }}
              >
                {peak.a.toFixed(2)} g
              </text>
            </g>
          )}
          {low?.a != null && low !== peak && (
            <g>
              <circle
                cx={X(low.t)}
                cy={Y(low.a)}
                r={4}
                fill={colors.text}
                stroke={colors.card}
                strokeWidth={2}
              />
              <text
                x={labelX(X(low.t))}
                y={Math.min(y1 + H1 - 4, Y(low.a) + 16)}
                textAnchor={anchor(X(low.t))}
                fill={colors.text}
                stroke={colors.card}
                strokeWidth={3}
                paintOrder="stroke"
                style={{ ...typography.label, fontSize: 11.5, ...numeric }}
              >
                {low.a.toFixed(2)} g
              </text>
            </g>
          )}

          {moment.windows.map((w) => {
            const x0 = Math.max(m.l, X(w.start) + 1);
            const x1 = Math.min(W - m.r, X(w.end) - 1);
            if (x1 <= x0) return null;
            const reported = win !== null && w.start === win.start;
            return (
              <rect
                key={w.start}
                x={x0}
                y={y2 + laneOf(w, LANES) * (laneH + laneGap)}
                width={x1 - x0}
                height={laneH}
                rx={2}
                fill={w.fire ? colors.notice : colors.borderStrong}
                stroke={reported ? colors.text : "none"}
                strokeWidth={1.25}
              />
            );
          })}

          {ticks.map((s) => (
            <text
              key={s}
              x={X(s * 1000)}
              y={yA + 15}
              textAnchor={s * 1000 <= -beforeMs ? "start" : s * 1000 >= afterMs ? "end" : "middle"}
              fill={colors.textFaint}
              style={TICK}
            >
              {s === 0 ? "0" : `${s > 0 ? "+" : "−"}${Math.abs(s)} s`}
            </text>
          ))}
        </svg>
      </div>
      <Legend />
    </div>
  );
}

function Legend() {
  const { colors } = useTheme();
  const item: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 6 };
  const swatch = (style: CSSProperties) => (
    <span
      aria-hidden="true"
      style={{ width: 14, height: 7, borderRadius: 2, display: "inline-block", ...style }}
    />
  );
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
        {swatch({ background: colors.notice })}
        Window flagged as a fall
      </span>
      <span style={item}>
        {swatch({ background: colors.borderStrong })}
        Not flagged
      </span>
      <span style={item}>
        {swatch({ background: colors.notice, boxShadow: `inset 0 0 0 1.25px ${colors.text}` })}
        The one it was reported on
      </span>
      <span style={item}>
        <span
          aria-hidden="true"
          style={{ width: 0, height: 12, borderLeft: `1.5px dashed ${colors.textMuted}` }}
        />
        When it was reported
      </span>
    </div>
  );
}
