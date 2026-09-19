/**
 * The day a Hijri month begins in India — predicted, never known.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A PREDICTION, ALWAYS. India's months begin when a committee announces the
 * crescent, on the evening it is seen or after thirty days. That evening is in
 * the future whenever anybody asks, so no answer from here is a fact about the
 * calendar, however many past months it matches. The tools say "expected".
 *
 * THE RULE, AND WHAT IT WAS MEASURED ON. A month begins on the day after the
 * first evening, from its new moon onward, when the crescent at New Delhi is
 * Odeh zone A (crescent.ts). That reproduced 19 of the 20 months India kept
 * from March 2023 to August 2026. The one miss, Rabi al-Awwal 1447, was a zone-B
 * evening at Delhi on which Hyderabad, with a zone-A sky, saw the crescent.
 * test/hijri.test.ts pins all twenty; docs/adr/0013-muslim-festivals.md has the
 * alternatives and why New Delhi rather than the best sky in the country.
 *
 * ZONE B IS WHERE INDIA SPLITS. Of five zone-B evenings at Delhi, India
 * accepted the crescent on one and not on four. So when the evening before the
 * predicted one was zone B, `mayBeDayEarlier` says so — and with it all twenty
 * measured months fall inside what is said. It is not rare: 305 of the 1,211
 * months from 1400 to 1500 AH carry it, about one in four.
 *
 * EACH MONTH FROM ITS OWN NEW MOON. Nothing is chained from the month before,
 * so a miss in Rabi al-Awwal is not also a miss in every month after it. That
 * could in principle give a 28- or 31-day month, which India never keeps; over
 * 1400–1500 AH it gives 569 months of 29 days, 642 of 30 and none else, and
 * test/hijri.test.ts holds it to that. Every first day there is two or three
 * days after the new moon's date in India.
 *
 * NUMBERED BY COUNTING NEW MOONS from the one that opened Muharram 1446 (5 July
 * 2024, 22:57 UTC). A lunation strays from the mean by well under a day, and a
 * miscount would need half a month.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { SearchMoonPhase } from "astronomy-engine";

import type { Place } from "../panchang/astro.ts";
import { addDays, civilDateOf, type CivilDate } from "../panchang/day.ts";
import { crescentOnEvening, odehZone } from "./crescent.ts";

/**
 * Where India's crescent is judged. The coordinates test/panchang.test.ts uses
 * for New Delhi, at the city's elevation — the place ADR 0013 measured.
 */
export const HIJRI_REFERENCE: Place = {
  latitude: 28.635556,
  longitude: 77.224444,
  timezone: "Asia/Kolkata",
  elevation: 216,
};

export type HijriMonthStart = {
  /** Hijri year, e.g. 1448. */
  year: number;
  /** 1 is Muharram, 9 Ramadan, 12 Dhu al-Hijjah. */
  month: number;
  /** The new moon that opens it. */
  newMoon: Date;
  /** The predicted first day, in India. */
  first: CivilDate;
  /** The evening before the deciding one was zone B: India may begin a day earlier. */
  mayBeDayEarlier: boolean;
};

const SYNODIC_DAYS = 29.530588853;
const DAY_MS = 86_400_000;
const MUHARRAM_1446_NEW_MOON = Date.UTC(2024, 6, 5, 22, 57);
const MUHARRAM_1446_INDEX = 1446 * 12;

/** Zone A came one or two evenings after the new moon's date in every month measured. */
const MAX_EVENINGS = 5;

const indexOf = (year: number, month: number): number => year * 12 + (month - 1);

function newMoonFor(index: number): Date {
  const approx = MUHARRAM_1446_NEW_MOON + (index - MUHARRAM_1446_INDEX) * SYNODIC_DAYS * DAY_MS;
  const found = SearchMoonPhase(0, new Date(approx - 5 * DAY_MS), 10);
  if (!found) throw new Error(`new moon search failed near ${new Date(approx).toISOString()}`);
  return found.date;
}

function startFor(index: number): HijriMonthStart {
  const newMoon = newMoonFor(index);
  const place = HIJRI_REFERENCE;
  let evening = civilDateOf(newMoon, place.timezone);
  let before: ReturnType<typeof odehZone> = null;
  for (let i = 0; i < MAX_EVENINGS; i++) {
    const zone = odehZone(crescentOnEvening(evening, place, newMoon).v);
    if (zone === "A") {
      return {
        year: Math.floor(index / 12),
        month: (index % 12) + 1,
        newMoon,
        first: addDays(evening, 1),
        mayBeDayEarlier: before === "B",
      };
    }
    before = zone;
    evening = addDays(evening, 1);
  }
  throw new Error(`no zone-A crescent within ${MAX_EVENINGS} evenings of ${newMoon.toISOString()}`);
}

/** When Hijri month `month` (1–12) of `year` is expected to begin in India. */
export function hijriMonthStart(year: number, month: number): HijriMonthStart {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`no Hijri month ${year}/${month}`);
  }
  return startFor(indexOf(year, month));
}

/** Every Hijri month expected to begin in [from, to], in order. */
export function hijriMonthsBetween(from: CivilDate, to: CivilDate): HijriMonthStart[] {
  const utc = (d: CivilDate) => Date.UTC(d.year, d.month - 1, d.day);
  const index = (ms: number) =>
    MUHARRAM_1446_INDEX + (ms - MUHARRAM_1446_NEW_MOON) / (SYNODIC_DAYS * DAY_MS);
  const out: HijriMonthStart[] = [];
  // One lunation of margin either side: a month's first day trails its new
  // moon by up to three days, and a true new moon strays from the mean by hours.
  for (let i = Math.floor(index(utc(from))) - 1; i <= Math.ceil(index(utc(to))) + 1; i++) {
    const start = startFor(i);
    const day = utc(start.first);
    if (day >= utc(from) && day <= utc(to)) out.push(start);
  }
  return out;
}
