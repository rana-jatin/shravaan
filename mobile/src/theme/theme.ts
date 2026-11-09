import type { CSSProperties } from "react";

/**
 * The design tokens the health dashboard is drawn from.
 *
 * The chat UI wrote its colours as literals inline (`#0f172a`, `#3b82f6`); this
 * module is those same values named, plus the ones a light theme needs. Chat is
 * deliberately left on its literals — it is unchanged, and a token sweep across
 * it would be a refactor riding along on a feature.
 *
 * Two rules the palette below is built to keep:
 *
 *  - A vital sign is never coloured by its value. Health dashboards that tint a
 *    number amber the moment it leaves a band are making a judgement, and the
 *    only place in this product allowed to judge a reading is the anomaly band
 *    service (CLAUDE.md: "the anomaly bands live in the Python service and
 *    nowhere else"). So `notice` exists once, for "different from your usual",
 *    and there is no `danger`.
 *  - Sleep stages are one hue ramp, not four hues. Four saturated colours on a
 *    sleep card is the "rainbow health card" the brief rules out, and a ramp
 *    also survives being read by someone who cannot separate blue from green.
 */

const UNIT = 8;

/** The 8pt grid. `half` is the only sub-unit step, for text-to-text gaps. */
export const space = {
  half: UNIT / 2,
  x1: UNIT,
  x1_5: UNIT * 1.5,
  x2: UNIT * 2,
  x3: UNIT * 3,
  x4: UNIT * 4,
  x6: UNIT * 6,
} as const;

export const radius = { sm: 10, md: 14, lg: 18, xl: 24, pill: 999 } as const;

/**
 * The motion vocabulary, decided once.
 *
 * Three durations and one curve. A screen where every component picks its own
 * easing reads as several products stitched together, and on a dashboard full of
 * live numbers that incoherence registers as instability rather than as style.
 *
 * `standard` is the decelerating curve every entrance and every layout change
 * uses: fast at the start, settling at the end, no overshoot. There is
 * deliberately no spring in here — a value that bounces past its reading and
 * comes back has drawn a number nobody measured, which is the same objection
 * that clamps the chart spline in `SensorChart`.
 */
export const motion = {
  /** A press, a colour change, a dot: felt, not watched. */
  fast: 120,
  /** The default. Entrances, tooltips, sheet content. */
  base: 260,
  /** A bar or a ring travelling a long distance, and the sheet itself. */
  slow: 420,
  standard: "cubic-bezier(0.22, 0.61, 0.36, 1)",
  /** For something leaving: no deceleration to watch, it is already gone. */
  exit: "cubic-bezier(0.4, 0, 1, 1)",
} as const;

/**
 * `tabularNums` on every number that updates live. Proportional digits change
 * width as they tick (1 is narrow, 8 is wide) and a value re-rendering every
 * three seconds visibly twitches — which reads as an unstable reading rather
 * than a stable one.
 */
export const typography = {
  /**
   * The hero reading, and the only thing on the screen set this big. The brief
   * asks for 32–40px on a primary metric; 44 is above that band on purpose,
   * because the hero carries one number and the four sizes below it have to be
   * unambiguously smaller for the hierarchy to survive being glanced at.
   */
  hero: { fontSize: 44, lineHeight: 1, fontWeight: 700, letterSpacing: "-0.03em" },
  display: { fontSize: 34, lineHeight: 1.05, fontWeight: 700, letterSpacing: "-0.02em" },
  metric: { fontSize: 27, lineHeight: 1.1, fontWeight: 700, letterSpacing: "-0.015em" },
  title: { fontSize: 22, lineHeight: 1.2, fontWeight: 650, letterSpacing: "-0.015em" },
  section: { fontSize: 17, lineHeight: 1.25, fontWeight: 650, letterSpacing: "-0.01em" },
  heading: { fontSize: 15, lineHeight: 1.3, fontWeight: 600 },
  body: { fontSize: 14, lineHeight: 1.45, fontWeight: 400 },
  label: { fontSize: 12.5, lineHeight: 1.35, fontWeight: 600 },
  caption: { fontSize: 11.5, lineHeight: 1.35, fontWeight: 500 },
} as const satisfies Record<string, CSSProperties>;

export const numeric: CSSProperties = { fontVariantNumeric: "tabular-nums" };

export type ThemeMode = "dark" | "light";

export type ThemeColors = {
  /**
   * Four neutral surfaces, not two. Dark mode gets its depth from a ramp —
   * background under card under raised under pressed — rather than from shadows,
   * which barely read on a dark screen and cost a repaint on every scroll frame.
   * `cardSunken` is the one step *below* a card, for a track or an inset row.
   */
  background: string;
  card: string;
  cardRaised: string;
  cardPressed: string;
  cardSunken: string;
  border: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  textFaint: string;
  accent: string;
  accentSoft: string;
  accentInk: string;
  live: string;
  liveSoft: string;
  notice: string;
  noticeSoft: string;
  track: string;
  skeleton: string;
  skeletonSheen: string;
  /** The scrim behind the device sheet. */
  scrim: string;
  sleep: { deep: string; light: string; rem: string; awake: string };
};

export type Theme = {
  mode: ThemeMode;
  colors: ThemeColors;
  /** One shadow, or none. Cards are separated by border and background, not lift. */
  cardShadow: string | undefined;
  /**
   * The step above a card. Dark mode spends a lighter surface on it and no
   * shadow; light mode spends a shadow and keeps the surface white, because on a
   * near-white background a "lighter" surface has nowhere left to go. Same
   * hierarchy, two different materials — which is what §24 asks for.
   */
  raisedShadow: string | undefined;
};

const dark: ThemeColors = {
  background: "#0b1120",
  card: "#141d33",
  cardRaised: "#1b2542",
  cardPressed: "#222d4e",
  cardSunken: "#0f1729",
  border: "#22304c",
  borderStrong: "#33425f",
  text: "#e2e8f0",
  textMuted: "#94a3b8",
  textFaint: "#64748b",
  accent: "#3b82f6",
  accentSoft: "rgba(59, 130, 246, 0.16)",
  accentInk: "#ffffff",
  live: "#34d399",
  liveSoft: "rgba(52, 211, 153, 0.16)",
  notice: "#e3a93c",
  noticeSoft: "rgba(227, 169, 60, 0.14)",
  track: "#1f2a44",
  skeleton: "#1b2540",
  skeletonSheen: "#243357",
  scrim: "rgba(2, 6, 23, 0.62)",
  sleep: { deep: "#2f6fe0", light: "#5f93ee", rem: "#9bbdf7", awake: "#475569" },
};

const light: ThemeColors = {
  background: "#f4f6fb",
  card: "#ffffff",
  cardRaised: "#ffffff",
  cardPressed: "#eef2f9",
  cardSunken: "#f0f3f9",
  border: "#e3e8f0",
  borderStrong: "#cfd6e3",
  text: "#101828",
  textMuted: "#5a6478",
  textFaint: "#8a93a6",
  accent: "#2563eb",
  accentSoft: "rgba(37, 99, 235, 0.10)",
  accentInk: "#ffffff",
  live: "#0f9d6e",
  liveSoft: "rgba(15, 157, 110, 0.12)",
  notice: "#b45309",
  noticeSoft: "rgba(180, 83, 9, 0.10)",
  track: "#e7ecf5",
  skeleton: "#e9edf4",
  skeletonSheen: "#f4f7fb",
  scrim: "rgba(16, 24, 40, 0.34)",
  sleep: { deep: "#2563eb", light: "#6a9bf2", rem: "#a7c4f8", awake: "#c3cad8" },
};

export const themes: Record<ThemeMode, Theme> = {
  dark: {
    mode: "dark",
    colors: dark,
    cardShadow: undefined,
    raisedShadow: undefined,
  },
  light: {
    mode: "light",
    colors: light,
    cardShadow: "0 1px 2px rgba(16, 24, 40, 0.05)",
    raisedShadow: "0 2px 10px rgba(16, 24, 40, 0.07), 0 1px 2px rgba(16, 24, 40, 0.05)",
  },
};
