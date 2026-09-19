/**
 * One day's panchang for one place.
 *
 * A HINDU DAY RUNS SUNRISE TO SUNRISE. "Today's tithi" is the one in force at
 * sunrise, even if it ends at 07:08 — and Drik Panchang's moonrise for a date is
 * the first one after that date's sunrise, which is why it can print "03:38 AM,
 * Jan 15" for January 14. Everything here is anchored the same way.
 *
 * Every instant is returned as a Date. Turning one into "quarter past six in the
 * evening" belongs to the tool, in the person's timezone and language.
 */

import type { Masa, Paksha } from "./festivals.ts";
import { riseSet, type Place } from "./astro.ts";
import {
  VARAS,
  karanaAt,
  lunarMonthAt,
  moonRashiAt,
  nakshatraAt,
  purnimantaName,
  samvatFor,
  segmentsBetween,
  sunRashiAt,
  tithiAt,
  yogaAt,
  type Samvat,
  type Segment,
  type TithiSegment,
} from "./elements.ts";
import {
  abhijit,
  brahmaMuhurta,
  choghadiya,
  durMuhurtam,
  gulikaKalam,
  nishitaMuhurta,
  pratahSandhya,
  rahuKalam,
  sayahnaSandhya,
  vijayaMuhurta,
  yamaganda,
  type ChoghadiyaSlot,
  type DayFrame,
  type Interval,
} from "./muhurta.ts";
import { wallClockIn, zonedTimeToUtc } from "../../scheduler/timezone.ts";

export type CivilDate = { year: number; month: number; day: number };

export type DayPanchang = {
  date: CivilDate;
  vara: string;
  sunrise: Date;
  sunset: Date;
  /** First moonrise after this day's sunrise and before the next; null if none. */
  moonrise: Date | null;
  moonset: Date | null;
  /** Every tithi, nakshatra, yoga and karana between sunrise and next sunrise. */
  tithi: TithiSegment[];
  nakshatra: Segment[];
  yoga: Segment[];
  karana: Segment[];
  paksha: Paksha;
  month: { amanta: Masa; purnimanta: Masa; adhika: boolean };
  samvat: Samvat;
  sunRashi: Segment;
  moonRashi: Segment[];
  muhurat: {
    brahma: Interval;
    pratahSandhya: Interval;
    abhijit: Interval | null;
    vijaya: Interval;
    sayahnaSandhya: Interval;
    nishita: Interval;
    rahuKalam: Interval;
    yamaganda: Interval;
    gulikaKalam: Interval;
    durMuhurtam: Interval[];
    choghadiya: { day: ChoghadiyaSlot[]; night: ChoghadiyaSlot[] };
  };
};

/** Local midnight at the start of a civil date. */
export function localMidnight(date: CivilDate, timezone: string): Date {
  return zonedTimeToUtc({ ...date, hour: 0, minute: 0 }, timezone);
}

/** The civil date an instant falls on, in a zone. */
export function civilDateOf(instant: Date, timezone: string): CivilDate {
  const { year, month, day } = wallClockIn(instant, timezone);
  return { year, month, day };
}

/** Calendar arithmetic that cannot be fooled by a DST change. */
export function addDays(date: CivilDate, days: number): CivilDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function must(value: Date | null, what: string, date: CivilDate): Date {
  // The Sun rises and sets every day everywhere this product is sold. A null
  // means a polar latitude, which is a configuration error worth a loud one.
  if (!value) throw new Error(`no ${what} on ${date.year}-${date.month}-${date.day}`);
  return value;
}

/** Sun events for a civil date: sunrise, sunset, and what brackets them. */
export function dayFrame(date: CivilDate, place: Place): DayFrame {
  const midnight = localMidnight(date, place.timezone);
  const sunrise = must(riseSet("sun", place, 1, midnight, 1), "sunrise", date);
  const sunset = must(riseSet("sun", place, -1, sunrise, 1), "sunset", date);
  const nextSunrise = must(riseSet("sun", place, 1, sunset, 1), "next sunrise", date);
  const prevSunset = must(
    riseSet("sun", place, -1, localMidnight(addDays(date, -1), place.timezone), 1),
    "previous sunset",
    date,
  );
  return {
    prevSunset,
    sunrise,
    sunset,
    nextSunrise,
    weekday: wallClockIn(sunrise, place.timezone).weekday,
  };
}

function within(instant: Date | null, from: Date, to: Date): Date | null {
  return instant && instant >= from && instant < to ? instant : null;
}

export function panchangFor(date: CivilDate, place: Place): DayPanchang {
  const frame = dayFrame(date, place);
  const { sunrise, sunset, nextSunrise } = frame;

  const tithi = segmentsBetween(tithiAt, sunrise, nextSunrise);
  const paksha = tithi[0]!.paksha;
  const lunar = lunarMonthAt(sunrise);

  return {
    date,
    vara: VARAS[frame.weekday]!,
    sunrise,
    sunset,
    moonrise: within(riseSet("moon", place, 1, sunrise), sunrise, nextSunrise),
    moonset: within(riseSet("moon", place, -1, sunrise), sunrise, nextSunrise),
    tithi,
    nakshatra: segmentsBetween(nakshatraAt, sunrise, nextSunrise),
    yoga: segmentsBetween(yogaAt, sunrise, nextSunrise),
    karana: segmentsBetween(karanaAt, sunrise, nextSunrise),
    paksha,
    month: {
      amanta: lunar.masa,
      purnimanta: purnimantaName(lunar.masa, paksha),
      adhika: lunar.adhika,
    },
    samvat: samvatFor(date.year, date.month, lunar.masa),
    sunRashi: sunRashiAt(sunrise),
    moonRashi: segmentsBetween(moonRashiAt, sunrise, nextSunrise),
    muhurat: {
      brahma: brahmaMuhurta(frame),
      pratahSandhya: pratahSandhya(frame),
      abhijit: abhijit(frame),
      vijaya: vijayaMuhurta(frame),
      sayahnaSandhya: sayahnaSandhya(frame),
      nishita: nishitaMuhurta(frame),
      rahuKalam: rahuKalam(frame),
      yamaganda: yamaganda(frame),
      gulikaKalam: gulikaKalam(frame),
      durMuhurtam: durMuhurtam(frame),
      choghadiya: choghadiya(frame),
    },
  };
}
