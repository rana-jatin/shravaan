import type { CSSProperties } from "react";

/**
 * The design tokens every tab is drawn from — chat, voice and health alike.
 *
 * WARM, LIGHT AND LARGE. The 2026 redesign kept every rule below and changed
 * the materials: a warmer paper (#F8F7F2), a deep teal that carries words and a
 * brighter one that only decorates, three soft tints (mint, peach, lavender) to
 * tell kinds of card apart, 18px body text and a 52px touch floor.
 *
 * CALM AND LIGHT BY DEFAULT. The app opened on a near-black navy for its first
 * versions; it now opens on a warm off-white with white cards, soft charcoal
 * text and one muted teal accent. The people this is for are often older and
 * reading in daylight, and a dark screen full of saturated blue read as a
 * developer tool rather than a companion. Dark is still here, opt-in from the
 * health tab's ⋮ menu, for the evening.
 *
 * Text is never pure black and the background never pure white: both ends of
 * the scale are pulled in a little, which keeps body text well above 4.5:1
 * while taking the glare out of a full white page.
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
  x5: UNIT * 5,
  x6: UNIT * 6,
} as const;

/**
 * Rounder than a dashboard's usual 8–12px. Soft corners are most of what makes a
 * card read as friendly rather than as a form field, and at the larger type
 * sizes below a tight corner looks pinched.
 */
export const radius = { sm: 12, md: 16, lg: 22, xl: 28, pill: 999 } as const;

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
/**
 * IN REM, SO THE PHONE'S OWN TEXT SIZE WINS. 1rem is 16px at the browser's
 * default, and somebody who has turned their text size up has told every page
 * what they need; px would ignore them. Layout (padding, touch targets, chart
 * geometry) stays in px, so larger text wraps rather than overlapping.
 */
export const typography = {
  /**
   * The hero reading, and the only thing on the screen set this big. It has to
   * stay unambiguously larger than `display` and `metric` for the hierarchy to
   * survive being glanced at.
   */
  hero: { fontSize: "3.375rem", lineHeight: 1, fontWeight: 700, letterSpacing: "-0.03em" },
  display: { fontSize: "2.25rem", lineHeight: 1.05, fontWeight: 700, letterSpacing: "-0.02em" },
  metric: { fontSize: "1.875rem", lineHeight: 1.1, fontWeight: 700, letterSpacing: "-0.015em" },
  title: { fontSize: "1.5625rem", lineHeight: 1.22, fontWeight: 700, letterSpacing: "-0.015em" },
  section: { fontSize: "1.3125rem", lineHeight: 1.25, fontWeight: 700, letterSpacing: "-0.01em" },
  heading: { fontSize: "1.125rem", lineHeight: 1.35, fontWeight: 650 },
  /**
   * 18px, not the 14 a dashboard usually runs at. The people this is for often
   * read with glasses, at arm's length, in daylight, and the brief's floor for
   * body text is 18. Everything below it is for short secondary lines only.
   */
  body: { fontSize: "1.125rem", lineHeight: 1.5, fontWeight: 400 },
  label: { fontSize: "1rem", lineHeight: 1.35, fontWeight: 650 },
  /** The smallest text in the app: timestamps, footnotes. Never a sentence somebody needs. */
  caption: { fontSize: "0.9375rem", lineHeight: 1.4, fontWeight: 500 },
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
  /**
   * The brand teal at its brightest. DECORATION ONLY: it carries white text at
   * about 3.8:1, under the 4.5 body text needs, so anything with words on or in
   * it uses `accent` (the deep teal) instead. Gradients, the orb, illustrations.
   */
  primary: string;
  /**
   * Three soft tints, one per kind of thing, so a card can be told apart from
   * its neighbour without a saturated colour: mint for the companion and the
   * heart, peach for movement, lavender for night. A tint is never a judgement
   * of a reading: `notice` is still the only colour that means anything.
   */
  mint: string;
  mintInk: string;
  peach: string;
  peachInk: string;
  lavender: string;
  lavenderInk: string;
  sleep: { deep: string; light: string; rem: string; awake: string };
  /**
   * The three axes of a motion sensor, on the fall detector's charts. Three
   * hues because x, y and z are three things, not one thing at three strengths,
   * and the same three mark the axes of the 3D view so a line in the chart can
   * be found in the cube. Identity only: an axis is never coloured by what it
   * read. Blue, orange and aqua, in that order, are a set that stays apart for
   * the common colour-vision deficiencies on both surfaces; the charts still
   * name each line, because aqua on white is under 3:1.
   */
  axes: { x: string; y: string; z: string };
};

export type Theme = {
  mode: ThemeMode;
  colors: ThemeColors;
  /** Gradients, as CSS `background` values. Text on each clears 4.5:1 at its lightest stop. */
  gradients: {
    /** The primary button and the person's own chat bubble. White text. */
    primary: string;
    /** The hero card: barely a gradient, mint into the card. */
    hero: string;
    /** A soft light at the top of a page, behind the voice orb and the chat welcome. */
    glow: string;
  };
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

/**
 * The evening palette. Not the old navy, and not the light theme inverted: a
 * warm green-charcoal, so the screen still reads as the same companion with the
 * lights down rather than as a developer tool. The teal is lifted until it is
 * readable on the dark card, and the ink on it goes dark to match.
 */
const dark: ThemeColors = {
  background: "#121715",
  card: "#1b2220",
  cardRaised: "#222b28",
  cardPressed: "#2b3532",
  cardSunken: "#161c1a",
  border: "#2b3532",
  borderStrong: "#3d4945",
  text: "#eef1ec",
  textMuted: "#b9c2bd",
  textFaint: "#9aa5a0",
  accent: "#7cc9be",
  accentSoft: "rgba(124, 201, 190, 0.15)",
  accentInk: "#0d2421",
  live: "#86d19f",
  liveSoft: "rgba(134, 209, 159, 0.14)",
  notice: "#eab877",
  noticeSoft: "rgba(234, 184, 119, 0.13)",
  track: "#26302d",
  skeleton: "#212a27",
  skeletonSheen: "#2b3633",
  scrim: "rgba(5, 9, 8, 0.66)",
  primary: "#5fb0a6",
  mint: "rgba(124, 201, 190, 0.13)",
  mintInk: "#8fd6cb",
  peach: "rgba(240, 170, 130, 0.13)",
  peachInk: "#f0b896",
  lavender: "rgba(170, 155, 235, 0.15)",
  lavenderInk: "#c4b8f5",
  sleep: { deep: "#8c86e6", light: "#aaa5ef", rem: "#cfcbf7", awake: "#46504c" },
  axes: { x: "#5c9ff0", y: "#ef7e4c", z: "#33c08f" },
};

/**
 * The default. A warm paper background, white cards, and a teal accent that
 * carries white text at 5:1. `live` is a yellower green than the accent so the
 * "Live" dot never reads as a button, and the sleep ramp is lavender — still one
 * hue, still distinguishable without colour vision, and the colour people
 * already associate with night.
 */
const light: ThemeColors = {
  background: "#f8f7f2",
  card: "#ffffff",
  cardRaised: "#ffffff",
  cardPressed: "#eff0ea",
  cardSunken: "#f1f1ea",
  border: "#e7e6de",
  borderStrong: "#d3d3c8",
  // The brief's #273532, and secondary text DARKER than its #73817B: that grey
  // is 3.8:1 on this background, under the 4.5 body text needs. Same hue,
  // pulled down to 5.9:1, and the faintest step still clears 4.5.
  text: "#273532",
  textMuted: "#56635e",
  textFaint: "#66726d",
  // The deep teal, because this is the one that carries words: 6.2:1 under
  // white text. The brighter #438F87 is `primary`, for decoration.
  accent: "#286b66",
  accentSoft: "#e5f3ed",
  accentInk: "#ffffff",
  live: "#2f7d4f",
  liveSoft: "rgba(47, 125, 79, 0.10)",
  notice: "#985611",
  noticeSoft: "#f9e9df",
  track: "#ebeae2",
  skeleton: "#ecebe4",
  skeletonSheen: "#f7f6f1",
  scrim: "rgba(39, 53, 50, 0.32)",
  primary: "#438f87",
  mint: "#e5f3ed",
  mintInk: "#286b66",
  peach: "#f9e9df",
  peachInk: "#985a2f",
  lavender: "#eee9fa",
  lavenderInk: "#5b4c98",
  sleep: { deep: "#5b52b0", light: "#8c84d6", rem: "#bdb7ec", awake: "#dcd9cf" },
  axes: { x: "#2a78d6", y: "#eb6834", z: "#1baf7a" },
};

export const themes: Record<ThemeMode, Theme> = {
  dark: {
    mode: "dark",
    colors: dark,
    gradients: {
      primary: "linear-gradient(135deg, #7cc9be 0%, #5fb0a6 100%)",
      hero: "linear-gradient(160deg, #23302c 0%, #1d2522 60%)",
      glow: "radial-gradient(120% 60% at 50% 0%, rgba(124, 201, 190, 0.10) 0%, rgba(18, 23, 21, 0) 70%)",
    },
    cardShadow: undefined,
    raisedShadow: "0 10px 30px rgba(0, 0, 0, 0.28)",
  },
  light: {
    mode: "light",
    colors: light,
    gradients: {
      // Both stops carry white text above 4.5:1 (4.7 and 7.6).
      primary: "linear-gradient(135deg, #357f78 0%, #22605b 100%)",
      hero: "linear-gradient(160deg, #e5f3ed 0%, #f6fbf8 55%, #ffffff 100%)",
      glow: "radial-gradient(120% 60% at 50% 0%, rgba(67, 143, 135, 0.13) 0%, rgba(248, 247, 242, 0) 70%)",
    },
    // Warm, wide and faint: a card on paper, not a panel on a screen.
    cardShadow: "0 1px 2px rgba(39, 53, 50, 0.04), 0 6px 18px rgba(39, 53, 50, 0.05)",
    raisedShadow: "0 2px 6px rgba(39, 53, 50, 0.05), 0 14px 36px rgba(40, 107, 102, 0.10)",
  },
};
