import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, radius, space, typography, type ThemeColors } from "../theme/theme";
import { TOUCH_MIN } from "./primitives";
import { useElementWidth } from "./SensorChart";
import { haptics } from "../services/haptics";
import {
  fires,
  magnitude,
  windowCentreS,
  type FallTrial,
  type FallWindowData,
} from "../services/fallWindows";

/**
 * Two 3D pictures of the fall detector's window, on a canvas, turned by a finger.
 *
 * NO 3D LIBRARY, FOR THE SAME REASON THERE IS NO CHART LIBRARY (SensorChart).
 * What is drawn is a hundred points and twenty-eight polylines; a WebGL plotting
 * bundle is ~1.7 MB for that, on a phone, for one screen. A rotation, a
 * perspective divide and a painter's sort are forty lines.
 *
 * "PATH" is the acceleration vector through the chosen window: where the sensor
 * says gravity and motion pointed, sample by sample. A sensor at rest sits on
 * the 1 g sphere whatever its tilt, which is what makes a fall legible here: it
 * drops inside the sphere (free fall), spikes far outside it (impact) and comes
 * back to rest on the sphere somewhere else (lying down). The axes are the
 * sensor's own, x/y/z as SisFall records them; upright puts gravity on −y.
 *
 * "STACK" is every window of the recording as one row, |a| against time inside
 * the window. As the window slides past the impact, the spike walks across the
 * rows on a diagonal, which is the picture of why one impact is seen by four or
 * five windows. Tapping a row chooses that window.
 *
 * STILL UNTIL TOUCHED. No auto-rotation and no easing back: this tab has one
 * moving thing (the live dot) and keeps it that way.
 */

export type View3D = "path" | "stack";

type Angles = { yaw: number; pitch: number };
type P3 = readonly [number, number, number];
type P2 = { x: number; y: number; d: number };

const START: Record<View3D, Angles> = {
  path: { yaw: -0.65, pitch: 0.32 },
  stack: { yaw: -0.72, pitch: 0.5 },
};
/** About 70°: far enough to look down on the stack, never far enough to flip it. */
const PITCH_MAX = 1.22;
/** Radians per pixel of drag. */
const TURN = 0.01;
/** Camera distance, in the scene's own units; nearer exaggerates the perspective. */
const DISTANCE = 6;
/** A tap, not a drag, moves less than this. */
const TAP_PX = 6;
/** Room left round a scene for its labels, in px. */
const PAD = 20;

/**
 * Each scene's bounding sphere, in its own units, and the canvas is fitted to
 * that rather than to what is on screen at the moment. Fitting to the current
 * projection would zoom in and out as the scene turned; a sphere looks the same
 * from every side, so the scene keeps its size under the finger. (The first
 * version used a fixed scale, and the stack's nearest corner fell off the
 * bottom of a phone-sized canvas.)
 */
const BOUND: Record<View3D, number> = {
  // The axes and the sphere reach 1, their labels 1.08.
  path: 1.08,
  // Corners of the stack: x ±1, height −0.5 to 0.5, depth ±STACK.deep.
  stack: Math.hypot(1, 0.5, 0.9),
};
const STACK = { floor: -0.5, height: 1, deep: 0.9 } as const;

function projector(a: Angles, W: number, H: number, bound: number): (p: P3) => P2 {
  const cy = Math.cos(a.yaw);
  const sy = Math.sin(a.yaw);
  const cp = Math.cos(a.pitch);
  const sp = Math.sin(a.pitch);
  // 1.15 stands for the perspective: the nearest point of the sphere is drawn
  // up to that much larger than it would be flat.
  const scale = (Math.min(W, H) / 2 - PAD) / (bound * 1.15);
  return (p) => {
    const x1 = p[0] * cy + p[2] * sy;
    const z1 = -p[0] * sy + p[2] * cy;
    const y2 = p[1] * cp - z1 * sp;
    const z2 = p[1] * sp + z1 * cp;
    const f = DISTANCE / (DISTANCE - z2);
    return { x: W / 2 + x1 * scale * f, y: H / 2 - y2 * scale * f, d: z2 };
  };
}

function rgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full =
    h.length === 3
      ? h
          .split("")
          .map((c) => c + c)
          .join("")
      : h;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** `a` towards `b` by `t`. Both must be hex, which every token used here is. */
function mix(a: string, b: string, t: number): string {
  const A = rgb(a);
  const B = rgb(b);
  return `rgb(${A.map((v, i) => Math.round(v + ((B[i] ?? v) - v) * t)).join(",")})`;
}

function segment(ctx: CanvasRenderingContext2D, a: P2, b: P2) {
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
}

function label(
  ctx: CanvasRenderingContext2D,
  text: string,
  p: P2,
  colour: string,
  dx = 6,
  dy = -6,
) {
  // Kept on the canvas: a corner a label hangs from can turn to the very edge,
  // and half a label ("window 1 · 1") is worse than one moved a few pixels in.
  const width = ctx.measureText(text).width;
  const x = Math.max(4, Math.min(ctx.canvas.clientWidth - width - 4, p.x + dx));
  const y = Math.max(12, Math.min(ctx.canvas.clientHeight - 4, p.y + dy));
  ctx.fillStyle = colour;
  ctx.fillText(text, x, y);
}

function drawPath(
  ctx: CanvasRenderingContext2D,
  P: (p: P3) => P2,
  colors: ThemeColors,
  data: FallWindowData,
  trial: FallTrial,
  index: number,
) {
  const w = trial.windows[index];
  if (w === undefined) return;
  const ax = trial.ax.slice(w.s, w.s + data.win);
  const ay = trial.ay.slice(w.s, w.s + data.win);
  const az = trial.az.slice(w.s, w.s + data.win);
  const maxAbs = Math.max(...ax.map(Math.abs), ...ay.map(Math.abs), ...az.map(Math.abs));
  // The cube's half-width in g: at least 1.25 so the 1 g sphere always fits
  // with room around it, and a whole half-g above the largest component.
  const R = Math.max(1.25, Math.ceil(maxAbs * 2) / 2);
  const at = (x: number, y: number, z: number): P3 => [x / R, y / R, z / R];

  // The 1 g sphere, fainter at the back so it reads as round.
  ctx.lineWidth = 1;
  ctx.strokeStyle = colors.textFaint;
  const ring = (pts: P3[]) => {
    for (let k = 0; k < pts.length - 1; k += 1) {
      const a = P(pts[k] as P3);
      const b = P(pts[k + 1] as P3);
      ctx.globalAlpha = 0.15 + 0.45 * Math.max(0, Math.min(1, ((a.d + b.d) / 2) * R * 0.5 + 0.5));
      segment(ctx, a, b);
    }
  };
  for (const lat of [-60, -30, 0, 30, 60]) {
    const pts: P3[] = [];
    for (let lon = 0; lon <= 360; lon += 10) {
      const a = (lat * Math.PI) / 180;
      const b = (lon * Math.PI) / 180;
      pts.push(at(Math.cos(a) * Math.cos(b), Math.sin(a), Math.cos(a) * Math.sin(b)));
    }
    ring(pts);
  }
  for (let lon = 0; lon < 180; lon += 30) {
    const pts: P3[] = [];
    for (let lat = -90; lat <= 90; lat += 10) {
      const a = (lat * Math.PI) / 180;
      const b = (lon * Math.PI) / 180;
      pts.push(at(Math.cos(a) * Math.cos(b), Math.sin(a), Math.cos(a) * Math.sin(b)));
    }
    ring(pts);
  }
  ctx.globalAlpha = 1;

  // The sensor's axes, in the colours its charts use.
  const axes: [keyof ThemeColors["axes"], P3, P3][] = [
    ["x", [-1, 0, 0], [1, 0, 0]],
    ["y", [0, -1, 0], [0, 1, 0]],
    ["z", [0, 0, -1], [0, 0, 1]],
  ];
  ctx.lineWidth = 1.5;
  for (const [name, from, to] of axes) {
    ctx.strokeStyle = colors.axes[name];
    segment(ctx, P(from), P(to));
    const end = P([to[0] * 1.08, to[1] * 1.08, to[2] * 1.08]);
    label(ctx, `${name} +${R} g`, end, colors.textMuted, 4, 4);
  }

  // Where upright puts gravity. Named in the legend under the canvas, like the
  // start and the end: four labels within a few pixels of each other, which
  // is where they all land on a person standing still, overprinted.
  const up = P(at(0, -1, 0));
  ctx.strokeStyle = colors.textMuted;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(up.x, up.y, 5, 0, Math.PI * 2);
  ctx.stroke();

  // The path itself, strengthening with time: close to the card at the
  // window's start, full text colour at its end. Pale-to-dark on the light
  // theme and dark-to-bright on the dark one, so "later" is always "stronger".
  // Text colour, not the accent: the dark accent is the x axis's blue and the
  // light one sits beside the z axis's green, and the path crossing an axis of
  // nearly its own colour was unreadable.
  ctx.lineWidth = 2.5;
  ctx.lineCap = "round";
  const pts = ax.map((x, k) => P(at(x, ay[k] ?? 0, az[k] ?? 0)));
  for (let k = 0; k < pts.length - 1; k += 1) {
    ctx.strokeStyle = mix(colors.card, colors.text, 0.18 + (0.82 * k) / (pts.length - 2));
    segment(ctx, pts[k] as P2, pts[k + 1] as P2);
  }

  const mag = ax.map((x, k) => Math.hypot(x, ay[k] ?? 0, az[k] ?? 0));
  let peak = 0;
  mag.forEach((v, k) => {
    if (v > (mag[peak] ?? 0)) peak = k;
  });
  const dot = (p: P2 | undefined, fill: string, square = false) => {
    if (p === undefined) return;
    ctx.fillStyle = fill;
    ctx.strokeStyle = colors.card;
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (square) ctx.rect(p.x - 4.5, p.y - 4.5, 9, 9);
    else ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  };
  const first = pts[0];
  const last = pts[pts.length - 1];
  const top = pts[peak];
  dot(first, colors.text);
  dot(last, colors.text, true);
  dot(top, colors.notice);
  if (top) label(ctx, `peak ${(mag[peak] ?? 0).toFixed(1)} g`, top, colors.text, 8, -8);
}

type StackRow = { index: number; pts: P2[] };

function drawStack(
  ctx: CanvasRenderingContext2D,
  P: (p: P3) => P2,
  colors: ThemeColors,
  data: FallWindowData,
  trial: FallTrial,
  selected: number,
  smv: number[],
): StackRow[] {
  const count = trial.windows.length;
  const peak = Math.max(...smv);
  const { floor, height, deep } = STACK;
  const depthOf = (i: number) => (count === 1 ? 0 : -deep + (2 * deep * i) / (count - 1));
  const xOf = (k: number) => -1 + (2 * k) / (data.win - 1);

  // The floor, with a line every half second of window time.
  ctx.lineWidth = 1;
  ctx.strokeStyle = colors.border;
  for (const x of [-1, -0.5, 0, 0.5, 1]) segment(ctx, P([x, floor, -deep]), P([x, floor, deep]));
  for (const z of [-deep, deep]) segment(ctx, P([-1, floor, z]), P([1, floor, z]));
  ctx.strokeStyle = colors.borderStrong;
  segment(ctx, P([-1, floor, -deep]), P([-1, floor + height, -deep]));
  label(ctx, `${peak.toFixed(1)} g`, P([-1, floor + height, -deep]), colors.textMuted, 4, 0);

  const rows = trial.windows.map((w, i) => {
    const z = depthOf(i);
    const pts: P2[] = [];
    for (let k = 0; k < data.win; k += 1) {
      pts.push(P([xOf(k), floor + ((smv[w.s + k] ?? 0) / peak) * height, z]));
    }
    return { index: i, pts, base: [P([1, floor, z]), P([-1, floor, z])], d: P([0, floor, z]).d };
  });

  // Painter's order: farthest row first, each one hiding what is behind it.
  for (const row of [...rows].sort((a, b) => a.d - b.d)) {
    const w = trial.windows[row.index];
    if (w === undefined) continue;
    ctx.beginPath();
    row.pts.forEach((p, k) => (k === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    for (const b of row.base) ctx.lineTo(b.x, b.y);
    ctx.closePath();
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = colors.card;
    ctx.fill();
    ctx.globalAlpha = 1;
    const isSelected = row.index === selected;
    ctx.strokeStyle = isSelected ? colors.accent : fires(w) ? colors.notice : colors.textFaint;
    ctx.lineWidth = isSelected ? 2.6 : fires(w) ? 2 : 1.1;
    ctx.beginPath();
    row.pts.forEach((p, k) => (k === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.stroke();
  }

  const firstW = trial.windows[0];
  const lastW = trial.windows[count - 1];
  // Rows are named at the far end of their time axis; "time in window" runs
  // along the front edge from its start, so the two never meet.
  if (firstW && lastW) {
    label(
      ctx,
      `window 1 · ${windowCentreS(data, firstW).toFixed(1)} s`,
      P([1, floor, -deep]),
      colors.textMuted,
      6,
      12,
    );
    label(
      ctx,
      `window ${count} · ${windowCentreS(data, lastW).toFixed(1)} s`,
      P([1, floor, deep]),
      colors.textMuted,
      6,
      14,
    );
  }
  label(ctx, "time in window →", P([-1, floor, deep]), colors.textMuted, -4, 16);
  return rows.map(({ index, pts }) => ({ index, pts }));
}

export function Window3D({
  view,
  data,
  trial,
  selected,
  onSelect,
}: {
  view: View3D;
  data: FallWindowData;
  trial: FallTrial;
  selected: number;
  onSelect: (index: number) => void;
}) {
  const { colors } = useTheme();
  const [measure, width] = useElementWidth();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [angles, setAngles] = useState<Angles>(START[view]);
  const drag = useRef<{ x: number; y: number; from: Angles; moved: boolean } | null>(null);
  const rows = useRef<StackRow[]>([]);
  const smv = useMemo(() => magnitude(trial), [trial]);

  const W = Math.max(240, Math.round(width));
  // The path is a sphere and wants a square; the stack is wider than it is tall.
  const H = view === "path" ? Math.min(W, 380) : W < 420 ? 320 : 360;

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    el.width = Math.round(W * dpr);
    el.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.font = `500 11px ${getComputedStyle(el).fontFamily}`;
    ctx.lineJoin = "round";
    const P = projector(angles, W, H, BOUND[view]);
    if (view === "path") {
      drawPath(ctx, P, colors, data, trial, selected);
      rows.current = [];
    } else {
      rows.current = drawStack(ctx, P, colors, data, trial, selected, smv);
    }
  }, [W, H, angles, colors, data, trial, selected, view, smv]);

  function tap(clientX: number, clientY: number) {
    const el = canvas.current;
    if (!el || rows.current.length === 0) return;
    const r = el.getBoundingClientRect();
    const x = ((clientX - r.left) / r.width) * W;
    const y = ((clientY - r.top) / r.height) * H;
    let best = -1;
    let bestD = Infinity;
    for (const row of rows.current) {
      for (const p of row.pts) {
        const d = (p.x - x) ** 2 + (p.y - y) ** 2;
        if (d < bestD) {
          bestD = d;
          best = row.index;
        }
      }
    }
    if (best >= 0 && bestD < 28 ** 2 && best !== selected) {
      haptics.selection();
      onSelect(best);
    }
  }

  const summary =
    view === "path"
      ? "Three-dimensional path of the acceleration vector through the chosen window, around a sphere of 1 g. Drag, or use the arrow keys, to turn it."
      : `Every window of the recording as one row of total acceleration, ${trial.windows.length} rows. Drag, or use the arrow keys, to turn it; tap a row to choose that window.`;

  return (
    <div ref={measure}>
      <canvas
        ref={canvas}
        role="img"
        tabIndex={0}
        aria-label={summary}
        onKeyDown={(event) => {
          const step = 0.15;
          const turns: Record<string, Partial<Angles>> = {
            ArrowLeft: { yaw: angles.yaw - step },
            ArrowRight: { yaw: angles.yaw + step },
            ArrowUp: { pitch: Math.min(PITCH_MAX, angles.pitch + step) },
            ArrowDown: { pitch: Math.max(-PITCH_MAX, angles.pitch - step) },
          };
          const turn = turns[event.key];
          if (turn === undefined) return;
          event.preventDefault();
          setAngles({ ...angles, ...turn });
        }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, y: event.clientY, from: angles, moved: false };
        }}
        onPointerMove={(event) => {
          const d = drag.current;
          if (d === null) return;
          const dx = event.clientX - d.x;
          const dy = event.clientY - d.y;
          if (Math.hypot(dx, dy) > TAP_PX) d.moved = true;
          if (!d.moved) return;
          setAngles({
            yaw: d.from.yaw + dx * TURN,
            pitch: Math.max(-PITCH_MAX, Math.min(PITCH_MAX, d.from.pitch + dy * TURN)),
          });
        }}
        onPointerUp={(event) => {
          const d = drag.current;
          drag.current = null;
          if (d !== null && !d.moved && view === "stack") tap(event.clientX, event.clientY);
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        style={{
          display: "block",
          width: W,
          height: H,
          touchAction: "none",
          cursor: "grab",
          borderRadius: radius.md,
          background: colors.cardSunken,
        }}
      />
      <Legend view={view} />
    </div>
  );
}

/** What the marks on the canvas are, in HTML so it can wrap and be read aloud. */
function Legend({ view }: { view: View3D }) {
  const { colors } = useTheme();
  const item = { display: "inline-flex", alignItems: "center", gap: 6 } as const;
  const mark = (style: CSSProperties) => (
    <span aria-hidden="true" style={{ display: "inline-block", flex: "0 0 auto", ...style }} />
  );
  const line = (colour: string, thick = 2) =>
    mark({ width: 14, height: thick, borderRadius: 1, background: colour });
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
      {view === "path" ? (
        <>
          <span style={item}>
            {mark({
              width: 22,
              height: 3,
              borderRadius: 2,
              background: `linear-gradient(90deg, ${colors.border}, ${colors.text})`,
            })}
            Path, start to end
          </span>
          <span style={item}>
            {mark({ width: 9, height: 9, borderRadius: radius.pill, background: colors.text })}
            Start
          </span>
          <span style={item}>
            {mark({ width: 9, height: 9, background: colors.text })}
            End
          </span>
          <span style={item}>
            {mark({ width: 9, height: 9, borderRadius: radius.pill, background: colors.notice })}
            Peak
          </span>
          <span style={item}>
            {mark({
              width: 9,
              height: 9,
              borderRadius: radius.pill,
              boxShadow: `inset 0 0 0 1.5px ${colors.textMuted}`,
            })}
            Upright: y = −1 g
          </span>
          <span style={item}>
            {line(colors.axes.x)}x{line(colors.axes.y)}y{line(colors.axes.z)}z
          </span>
        </>
      ) : (
        <>
          <span style={item}>
            {line(colors.accent, 3)}
            Chosen window
          </span>
          <span style={item}>
            {line(colors.notice, 3)}
            Flagged as a fall
          </span>
          <span style={item}>
            {line(colors.textFaint)}
            Not flagged
          </span>
        </>
      )}
    </div>
  );
}

/** Path or stack. A tablist, like RangeTabs, for the same reasons it gives. */
export function ViewTabs({ value, onChange }: { value: View3D; onChange: (view: View3D) => void }) {
  const { colors } = useTheme();
  const options: [View3D, string][] = [
    ["path", "Acceleration path"],
    ["stack", "Every window"],
  ];
  return (
    <div
      role="tablist"
      aria-label="3D view"
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
        gap: 3,
        padding: 3,
        background: colors.cardSunken,
        border: `1px solid ${colors.border}`,
        borderRadius: radius.pill,
      }}
    >
      {options.map(([option, text]) => {
        const selected = option === value;
        return (
          <button
            key={option}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => {
              if (!selected) haptics.selection();
              onChange(option);
            }}
            style={{
              ...typography.label,
              minHeight: TOUCH_MIN - 10,
              padding: `${space.x1}px 0`,
              border: "none",
              borderRadius: radius.pill,
              background: selected ? colors.accent : "transparent",
              color: selected ? colors.accentInk : colors.textMuted,
              cursor: "pointer",
              transition: `background-color ${motion.fast}ms ${motion.standard}, color ${motion.fast}ms ${motion.standard}`,
            }}
          >
            {text}
          </button>
        );
      })}
    </div>
  );
}
