/**
 * The five limbs — tithi, nakshatra, yoga, karana, vara — and the lunar month.
 *
 * Every limb is one angle cut into equal pieces, so one function finds any of
 * them: which piece the angle is in at an instant, and when that piece began
 * and ends. The names are tokens, never translated values; the model says them
 * in the turn's language, as it does a trivia answer.
 *
 * Verified against Drik Panchang (New Delhi, Chennai; 2025-10-20, 2026-01-14,
 * 2026-09-13): every tithi, nakshatra, yoga and karana end time within one
 * minute. See test/panchang.test.ts.
 */

import { MASAS, NAKSHATRAS, RASHIS, type Masa, type Paksha, type Tithi } from "./festivals.ts";
import { elongation, findCrossing, moonSidereal, sunSidereal, yogaAngle } from "./astro.ts";

export type Segment<Name extends string = string> = {
  /** 0-based position in the cycle. */
  index: number;
  name: Name;
  start: Date;
  end: Date;
};

export const TITHI_NAMES = [
  "pratipada",
  "dwitiya",
  "tritiya",
  "chaturthi",
  "panchami",
  "shashthi",
  "saptami",
  "ashtami",
  "navami",
  "dashami",
  "ekadashi",
  "dwadashi",
  "trayodashi",
  "chaturdashi",
] as const;

export const YOGAS = [
  "vishkambha",
  "priti",
  "ayushman",
  "saubhagya",
  "shobhana",
  "atiganda",
  "sukarma",
  "dhriti",
  "shula",
  "ganda",
  "vriddhi",
  "dhruva",
  "vyaghata",
  "harshana",
  "vajra",
  "siddhi",
  "vyatipata",
  "variyana",
  "parigha",
  "shiva",
  "siddha",
  "sadhya",
  "shubha",
  "shukla",
  "brahma",
  "indra",
  "vaidhriti",
] as const;

/** The seven that repeat through the month, in order. */
const MOVABLE_KARANAS = ["bava", "balava", "kaulava", "taitila", "garaja", "vanija", "vishti"];

/** Sunday first, matching `Date#getDay`. */
export const VARAS = [
  "ravivara",
  "somavara",
  "mangalavara",
  "budhavara",
  "guruvara",
  "shukravara",
  "shanivara",
] as const;

const NAKSHATRA_SPAN = 360 / 27;

/**
 * Longest any one piece can last, for bounding the search. A tithi runs 19–26
 * hours, a nakshatra up to about 27, a karana half a tithi, a rashi of the Moon
 * two and a half days; the Sun spends up to 31.5 days in a sign.
 */
const MAX_DAYS = { tithi: 1.5, nakshatra: 1.5, yoga: 1.5, karana: 1, moonRashi: 3, sunRashi: 33 };

function segmentAt(
  angle: (instant: Date) => number,
  span: number,
  count: number,
  instant: Date,
  maxDays: number,
  stepDays: number,
): { index: number; start: Date; end: Date } {
  const index = Math.floor(angle(instant) / span) % count;
  const start = findCrossing(angle, index * span, instant, -1, maxDays, stepDays);
  const end = findCrossing(angle, ((index + 1) * span) % 360, instant, 1, maxDays, stepDays);
  // Both searches are bounded well past the longest piece, so a null here is a
  // bug in the bounds rather than something a caller can handle.
  if (!start || !end) throw new Error(`panchang segment search failed at ${instant.toISOString()}`);
  return { index, start, end };
}

export type TithiSegment = Segment & { paksha: Paksha; tithi: Tithi };

/** 0–14 Shukla (14 is Purnima), 15–29 Krishna (29 is Amavasya). */
export function tithiAt(instant: Date): TithiSegment {
  const s = segmentAt(elongation, 12, 30, instant, MAX_DAYS.tithi, 0.25);
  const paksha: Paksha = s.index < 15 ? "shukla" : "krishna";
  const n = (s.index % 15) + 1;
  const name = n === 15 ? (paksha === "shukla" ? "purnima" : "amavasya") : TITHI_NAMES[n - 1]!;
  return { ...s, name, paksha, tithi: n as Tithi };
}

export function nakshatraAt(instant: Date): Segment {
  const s = segmentAt(moonSidereal, NAKSHATRA_SPAN, 27, instant, MAX_DAYS.nakshatra, 0.25);
  return { ...s, name: NAKSHATRAS[s.index]! };
}

export function yogaAt(instant: Date): Segment {
  const s = segmentAt(yogaAngle, NAKSHATRA_SPAN, 27, instant, MAX_DAYS.yoga, 0.25);
  return { ...s, name: YOGAS[s.index]! };
}

/**
 * Sixty half-tithis. The first half of Shukla Pratipada is Kimstughna; the
 * seven movable karanas then repeat eight times; the last three halves of the
 * month are Shakuni, Chatushpada and Naga.
 */
export function karanaAt(instant: Date): Segment {
  const s = segmentAt(elongation, 6, 60, instant, MAX_DAYS.karana, 0.125);
  let name: string;
  if (s.index === 0) name = "kimstughna";
  else if (s.index <= 56) name = MOVABLE_KARANAS[(s.index - 1) % 7]!;
  else name = ["shakuni", "chatushpada", "naga"][s.index - 57]!;
  return { ...s, name };
}

export function moonRashiAt(instant: Date): Segment {
  const s = segmentAt(moonSidereal, 30, 12, instant, MAX_DAYS.moonRashi, 0.25);
  return { ...s, name: RASHIS[s.index]! };
}

export function sunRashiAt(instant: Date): Segment {
  const s = segmentAt(sunSidereal, 30, 12, instant, MAX_DAYS.sunRashi, 1);
  return { ...s, name: RASHIS[s.index]! };
}

/**
 * Every piece of one limb that overlaps [from, to), in order — "Dwitiya until
 * 07:08, then Tritiya" is two segments.
 */
export function segmentsBetween<T extends Segment>(
  at: (instant: Date) => T,
  from: Date,
  to: Date,
): T[] {
  const out: T[] = [];
  let cursor = from;
  while (cursor < to) {
    const s = at(cursor);
    out.push(s);
    // A second past the boundary lands safely inside the next piece; the
    // search resolves boundaries to under a second.
    cursor = new Date(s.end.getTime() + 1000);
  }
  return out;
}

export type LunarMonth = {
  /** Amanta: runs new moon to new moon. */
  masa: Masa;
  adhika: boolean;
  start: Date;
  end: Date;
};

/**
 * The lunar month an instant falls in.
 *
 * Named by the sign the Sun is in at the new moon that opens it: Sun in Meena
 * opens Chaitra, in Mesha opens Vaishakha, and so on. If the Sun is still in
 * the same sign at the NEXT new moon, no sankranti happened inside the month
 * and it is adhika — it takes the name of the month after it, which is then
 * the nija month of the same name.
 *
 * Kshaya months (two sankrantis in one lunar month) are not modelled. The last
 * was in 1983 and the next is not expected until 2124.
 */
export function lunarMonthAt(instant: Date): LunarMonth {
  const start = findCrossing(elongation, 0, instant, -1, 31, 1);
  const end = findCrossing(elongation, 0, instant, 1, 31, 1);
  if (!start || !end) throw new Error(`new moon search failed at ${instant.toISOString()}`);
  const openingSign = Math.floor(sunSidereal(start) / 30);
  const closingSign = Math.floor(sunSidereal(end) / 30);
  return {
    masa: MASAS[(openingSign + 1) % 12]!,
    adhika: openingSign === closingSign,
    start,
    end,
  };
}

/**
 * The name North India gives the same fortnight. Only the Krishna paksha
 * differs: purnimanta months end at the full moon, so its dark fortnight
 * belongs to the month that follows.
 */
export function purnimantaName(masa: Masa, paksha: Paksha): Masa {
  if (paksha === "shukla") return masa;
  return MASAS[(MASAS.indexOf(masa) + 1) % 12]!;
}

/** The 60-year Jovian cycle, in its usual order. */
export const SAMVATSARAS = [
  "prabhava",
  "vibhava",
  "shukla",
  "pramoda",
  "prajapati",
  "angirasa",
  "shrimukha",
  "bhava",
  "yuva",
  "dhatri",
  "ishvara",
  "bahudhanya",
  "pramathi",
  "vikrama",
  "vrisha",
  "chitrabhanu",
  "subhanu",
  "tarana",
  "parthiva",
  "vyaya",
  "sarvajit",
  "sarvadhari",
  "virodhi",
  "vikrita",
  "khara",
  "nandana",
  "vijaya",
  "jaya",
  "manmatha",
  "durmukhi",
  "hevilambi",
  "vilambi",
  "vikari",
  "sharvari",
  "plava",
  "shubhakrit",
  "shobhakrit",
  "krodhi",
  "vishvavasu",
  "parabhava",
  "plavanga",
  "kilaka",
  "saumya",
  "sadharana",
  "virodhikrit",
  "paridhavi",
  "pramadi",
  "ananda",
  "rakshasa",
  "nala",
  "pingala",
  "kalayukti",
  "siddharthi",
  "raudra",
  "durmati",
  "dundubhi",
  "rudhirodgari",
  "raktakshi",
  "krodhana",
  "akshaya",
] as const;

export type Samvat = {
  vikram: number;
  shaka: number;
  /** As North India counts it, by the Vikram year. */
  vikramSamvatsara: string;
  /** As South India counts it, by the Shaka year. */
  shakaSamvatsara: string;
};

/**
 * Both eras turn over at Chaitra Shukla Pratipada. Pausha, Magha and Phalguna
 * falling early in a Gregorian year still belong to the year before.
 *
 * The name offsets were checked against Drik Panchang: Shaka 1947 is
 * Vishvavasu and Vikram 2082 is Kalayukti; Shaka 1948 is Parabhava and Vikram
 * 2083 is Siddharthi.
 */
export function samvatFor(gregorianYear: number, gregorianMonth: number, masa: Masa): Samvat {
  const lateMonth = MASAS.indexOf(masa) >= MASAS.indexOf("pausha");
  const shaka = gregorianYear - (gregorianMonth <= 4 && lateMonth ? 79 : 78);
  const vikram = shaka + 135;
  return {
    vikram,
    shaka,
    vikramSamvatsara: SAMVATSARAS[(vikram + 9) % 60]!,
    shakaSamvatsara: SAMVATSARAS[(shaka + 11) % 60]!,
  };
}
