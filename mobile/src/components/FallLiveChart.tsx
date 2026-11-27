import type { CSSProperties } from "react";
import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import { useElementWidth } from "./SensorChart";
import { laneOf, type FallLiveView } from "../services/fallLive";

/**
 * The fall detector working on this device, the last fifteen seconds of it.
 *
 * THE SAMPLE CHART'S SHAPE, ON A MOVING AXIS. Total acceleration on top and
 * every window as a bar under the two seconds it covers, as on "How fall
 * detection works", so somebody who has read that screen can read this one.
 * The axis is "seconds ago" with now at the right edge, and the picture steps
 * left once a second as new readings arrive; it is redrawn, not animated.
 *
 * NO SCORE LANE, UNLIKE THE SAMPLE CHART. The sample screen shows SisFall's
 * recordings scored by a model that never saw the volunteer, which is the
 * model being explained. Here it is this person, and what reaches the phone is
 * the detector's decision per window (flagged or not), never how sure it was
 * (ai/src/capabilities/fall.ts). Amber is a flagged window, as on the fall
 * card; there is no red.
 *
 * THE GAP AT THE RIGHT IS THE DETECTOR WAITING, NOT LAG. A window is scored
 * only once half a second past its end has arrived (detector.py `MARGIN_S`), so
 * the newest bar always ends short of now. That stretch is shaded and named in
 * the legend, so it reads as the rule it is rather than as the graph stalling.
 */

const TICK: CSSProperties = { ...typography.caption, fontSize: 10.5, ...numeric };
const LANES = 5;

function magnitudeTop(peak: number): number {
  return peak <= 3 ? 3 : peak <= 4 ? 4 : peak <= 6 ? 6 : 8;
}

export function FallLiveChart({ view }: { view: FallLiveView }) {
  const { colors } = useTheme();
  const [measure, width] = useElementWidth();

  const W = Math.max(260, Math.round(width));
  const m = { l: 34, r: 6 };
  const pw = W - m.l - m.r;
  const H1 = 140;
  const gap = 14;
  const laneH = 7;
  const laneGap = 3;
  const H2 = LANES * laneH + (LANES - 1) * laneGap;
  const y1 = 22;
  const y2 = y1 + H1 + gap;
  const yA = y2 + H2;
  const H = yA + 20;

  const right = view.at;
  const left = right - view.spanMs;
  const X = (t: number) => m.l + ((t - left) / view.spanMs) * pw;
  const shown = view.trace.filter((p) => p.t >= left);
  const values = shown.flatMap((p) => (p.a === null ? [] : [p.a]));
  const top = magnitudeTop(values.length > 0 ? Math.max(...values) : 1);
  const step = top <= 4 ? 1 : 2;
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

  const windows = view.windows.filter((w) => w.end >= left);
  const newest = windows[windows.length - 1];
  const scoredTo = newest ? Math.max(left, newest.end) : null;
  const falls = view.falls.filter((t) => t >= left);
  const flagged = windows.filter((w) => w.fire).length;
  const peak = values.length > 0 ? Math.max(...values) : null;

  const summary =
    shown.length === 0
      ? "No motion from the device in the last fifteen seconds."
      : `Last ${Math.round(view.spanMs / 1000)} seconds: ${windows.length} windows scored, ${flagged} flagged as a fall${falls.length > 0 ? `, ${falls.length} fall reported` : ""}; highest total acceleration ${peak?.toFixed(1)} g.`;

  const secondsTicks = [-15, -10, -5, 0].filter((s) => s * 1000 >= -view.spanMs);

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
          {[
            [2, "2 g · impact"],
            [0.6, "0.6 g · free fall"],
          ].map(([v, text]) => (
            <g key={String(text)}>
              <line
                x1={m.l}
                x2={W - m.r}
                y1={Y(Number(v))}
                y2={Y(Number(v))}
                stroke={colors.borderStrong}
                strokeDasharray="2 3"
              />
              {W >= 360 && (
                <text
                  x={m.l + 4}
                  y={Y(Number(v)) - 4}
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

          {/* Not scored yet: from the newest window's end to now. */}
          {scoredTo !== null && (
            <rect
              x={X(scoredTo)}
              y={y2 - 3}
              width={Math.max(0, X(right) - X(scoredTo))}
              height={H2 + 6}
              rx={3}
              fill={colors.cardSunken}
            />
          )}

          {falls.map((t) => (
            <g key={t}>
              <line
                x1={X(t)}
                x2={X(t)}
                y1={y1 - 8}
                y2={yA}
                stroke={colors.notice}
                strokeWidth={1.5}
              />
              <text
                x={X(t) - 4}
                y={y1 - 10}
                textAnchor={X(t) < m.l + 40 ? "start" : "end"}
                fill={colors.notice}
                style={{ ...typography.label, fontSize: 11 }}
              >
                fall
              </text>
            </g>
          ))}

          <path d={d} fill="none" stroke={colors.text} strokeWidth={1.5} strokeLinejoin="round" />

          {windows.map((w) => {
            const x0 = Math.max(m.l, X(w.start) + 1);
            const x1 = X(w.end) - 1;
            if (x1 <= x0) return null;
            return (
              <rect
                key={w.start}
                x={x0}
                y={y2 + laneOf(w, LANES) * (laneH + laneGap)}
                width={x1 - x0}
                height={laneH}
                rx={2}
                fill={w.fire ? colors.notice : colors.borderStrong}
                stroke={w === newest ? colors.text : "none"}
                strokeWidth={1.25}
              />
            );
          })}

          {secondsTicks.map((s) => (
            <text
              key={s}
              x={X(right + s * 1000)}
              y={yA + 15}
              textAnchor={s === 0 ? "end" : "middle"}
              fill={colors.textFaint}
              style={TICK}
            >
              {s === 0 ? "now" : `${Math.abs(s)} s ago`}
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
        Flagged as a fall
      </span>
      <span style={item}>
        {swatch({ background: colors.borderStrong })}
        Not flagged
      </span>
      <span style={item}>
        {swatch({
          background: colors.borderStrong,
          boxShadow: `inset 0 0 0 1.25px ${colors.text}`,
        })}
        Newest window
      </span>
      <span style={item}>
        {swatch({
          background: colors.cardSunken,
          boxShadow: `inset 0 0 0 1px ${colors.border}`,
          borderRadius: radius.sm / 3,
        })}
        Not scored yet: waits 0.5 s past each window
      </span>
    </div>
  );
}
