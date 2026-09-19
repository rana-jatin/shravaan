/**
 * Muhurats: named stretches of the day, cut from sunrise and sunset.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS FILE REPORTS WHAT A PANCHANG PRINTS; IT DOES NOT ADVISE. "Rahu Kalam is
 * 16:56 to 18:29" is a fact about a published almanac, the way a sunrise time
 * is. Whether anyone should delay a journey for it is not this product's call,
 * and the tool built on this says the times without saying what to do.
 *
 * TWO CLOCKS, NEITHER OF THEM FIXED. Daytime (sunrise to sunset) and night-time
 * (sunset to the next sunrise) are each cut into equal parts, so a muhurta is
 * 49 minutes on a September day in Delhi and 46 minutes that night. A table of
 * fixed times ("Rahu Kalam is 16:30 to 18:00 on Sundays") is right twice a year.
 *
 * MEASURED, NOT RECALLED. Every rule below was checked against Drik Panchang for
 * New Delhi and Chennai across all seven weekdays — to the minute, after
 * rounding. Where a rule rests on less than that, its comment says so.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export type Interval = { start: Date; end: Date };

/** The four sun events one Hindu day is built from. */
export type DayFrame = {
  /** The previous evening's sunset — Brahma Muhurta is in the night before. */
  prevSunset: Date;
  sunrise: Date;
  sunset: Date;
  nextSunrise: Date;
  /** 0 = Sunday, by the weekday at sunrise. */
  weekday: number;
};

/** Part `i` (0-based) of `n` equal parts of [from, to). */
function part(from: Date, to: Date, n: number, i: number): Interval {
  const len = (to.getTime() - from.getTime()) / n;
  return {
    start: new Date(from.getTime() + len * i),
    end: new Date(from.getTime() + len * (i + 1)),
  };
}

const dayMuhurta = (f: DayFrame, n: number): Interval => part(f.sunrise, f.sunset, 15, n - 1);
const nightMuhurta = (f: DayFrame, n: number): Interval => part(f.sunset, f.nextSunrise, 15, n - 1);

/** Length of one muhurta of the night BEFORE this day, in ms. */
function prevNightMuhurtaMs(f: DayFrame): number {
  return (f.sunrise.getTime() - f.prevSunset.getTime()) / 15;
}

function nightMuhurtaMs(f: DayFrame): number {
  return (f.nextSunrise.getTime() - f.sunset.getTime()) / 15;
}

// ─── The eighths: Rahu, Yamaganda, Gulika ────────────────────────────────────

/** Which eighth of daytime, 1-based, indexed by weekday from Sunday. */
const RAHU = [8, 2, 7, 5, 6, 4, 3];
const YAMAGANDA = [5, 4, 3, 2, 1, 7, 6];
const GULIKA = [7, 6, 5, 4, 3, 2, 1];

export const rahuKalam = (f: DayFrame): Interval =>
  part(f.sunrise, f.sunset, 8, RAHU[f.weekday]! - 1);
export const yamaganda = (f: DayFrame): Interval =>
  part(f.sunrise, f.sunset, 8, YAMAGANDA[f.weekday]! - 1);
export const gulikaKalam = (f: DayFrame): Interval =>
  part(f.sunrise, f.sunset, 8, GULIKA[f.weekday]! - 1);

// ─── The fifteenths ──────────────────────────────────────────────────────────

/** The 14th muhurta of the night before: it ends one muhurta before sunrise. */
export function brahmaMuhurta(f: DayFrame): Interval {
  const m = prevNightMuhurtaMs(f);
  return {
    start: new Date(f.sunrise.getTime() - 2 * m),
    end: new Date(f.sunrise.getTime() - m),
  };
}

/** From the middle of Brahma Muhurta to sunrise: a muhurta and a half. */
export function pratahSandhya(f: DayFrame): Interval {
  return { start: new Date(f.sunrise.getTime() - 1.5 * prevNightMuhurtaMs(f)), end: f.sunrise };
}

/**
 * The 8th muhurta of the day, straddling local noon. Drik prints none on a
 * Wednesday, and this follows it: Wednesday's 8th muhurta is Dur Muhurtam.
 */
export function abhijit(f: DayFrame): Interval | null {
  return f.weekday === 3 ? null : dayMuhurta(f, 8);
}

/** The 11th muhurta of the day. */
export const vijayaMuhurta = (f: DayFrame): Interval => dayMuhurta(f, 11);

/** From sunset, a muhurta and a half of the night. */
export function sayahnaSandhya(f: DayFrame): Interval {
  return { start: f.sunset, end: new Date(f.sunset.getTime() + 1.5 * nightMuhurtaMs(f)) };
}

/** The 8th muhurta of the night, around local midnight. */
export const nishitaMuhurta = (f: DayFrame): Interval => nightMuhurta(f, 8);

/**
 * Dur Muhurtam, by weekday. Day muhurtas are positive, night muhurtas negative.
 *
 * Every daytime entry was matched against Drik. Tuesday's night entry (the 7th
 * of the night) is the one rule seen on Drik only without a date attached to
 * it; it is the classical table's value.
 */
const DUR_MUHURTAM: readonly (readonly number[])[] = [
  [14], // Sunday
  [9, 12], // Monday
  [4, -7], // Tuesday
  [8], // Wednesday
  [6, 12], // Thursday
  [4, 9], // Friday
  [1, 2], // Saturday
];

export function durMuhurtam(f: DayFrame): Interval[] {
  return DUR_MUHURTAM[f.weekday]!.map((n) => (n > 0 ? dayMuhurta(f, n) : nightMuhurta(f, -n)));
}

// ─── Choghadiya ──────────────────────────────────────────────────────────────

/**
 * The seven, in the order the day sequence walks them. Each is ruled by a
 * planet, and the order is the planetary-hour order: Sun, Venus, Mercury,
 * Moon, Saturn, Jupiter, Mars.
 */
const CHOGHADIYA = [
  { name: "udveg", quality: "bad" },
  { name: "char", quality: "neutral" },
  { name: "labh", quality: "good" },
  { name: "amrit", quality: "good" },
  { name: "kaal", quality: "bad" },
  { name: "shubh", quality: "good" },
  { name: "rog", quality: "bad" },
] as const;

/** Where the day's sequence starts, by weekday: its own planet. */
const DAY_START = [0, 3, 6, 2, 5, 1, 4];

export type ChoghadiyaSlot = Interval & {
  name: (typeof CHOGHADIYA)[number]["name"];
  quality: (typeof CHOGHADIYA)[number]["quality"];
};

/**
 * Eight slots from sunrise, eight from sunset. By day each slot steps one place
 * along the order; by night it steps back two, and the night begins five places
 * on from the day. Sunday is Udveg, Char, Labh, Amrit, Kaal, Shubh, Rog, Udveg
 * by day and Shubh, Amrit, Char, Rog, Kaal, Labh, Udveg, Shubh by night — both
 * matched against Drik.
 */
export function choghadiya(f: DayFrame): { day: ChoghadiyaSlot[]; night: ChoghadiyaSlot[] } {
  const dayStart = DAY_START[f.weekday]!;
  const nightStart = (dayStart + 5) % 7;
  const slots = (from: Date, to: Date, first: number, step: number): ChoghadiyaSlot[] =>
    Array.from({ length: 8 }, (_, i) => ({
      ...part(from, to, 8, i),
      ...CHOGHADIYA[(((first + step * i) % 7) + 7) % 7]!,
    }));
  return {
    day: slots(f.sunrise, f.sunset, dayStart, 1),
    night: slots(f.sunset, f.nextSunrise, nightStart, -2),
  };
}

// ─── The windows festivals are judged in ─────────────────────────────────────

/** Daytime in five equal parts: pratah, sangava, madhyahna, aparahna, sayahna. */
export const madhyahna = (f: DayFrame): Interval => part(f.sunrise, f.sunset, 5, 2);
export const aparahna = (f: DayFrame): Interval => part(f.sunrise, f.sunset, 5, 3);

/** Sunrise to midday — the forenoon a morning puja is timed in. */
export const purvahna = (f: DayFrame): Interval => part(f.sunrise, f.sunset, 2, 0);

/**
 * Three muhurtas of the night from sunset. Drik's Diwali 2025 Pradosh Kaal for
 * New Delhi was 17:46 to 20:18 — 152 minutes, which is a fifth of that night
 * and not the fixed 144 minutes often quoted.
 */
export function pradosh(f: DayFrame): Interval {
  return { start: f.sunset, end: new Date(f.sunset.getTime() + 3 * nightMuhurtaMs(f)) };
}

/** Two muhurtas of the night before sunrise — about 96 minutes. */
export function arunodaya(f: DayFrame): Interval {
  return { start: new Date(f.sunrise.getTime() - 2 * prevNightMuhurtaMs(f)), end: f.sunrise };
}
