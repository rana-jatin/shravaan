/**
 * From a festival's rule to the civil date it is kept on, for one place.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE HARD PART IS NOT THE ASTRONOMY. Finding when Bhadrapada Shukla Chaturthi
 * begins and ends is a search. Deciding which DAY is Ganesh Chaturthi when that
 * tithi touches two middays, or none, is a rule from the dharmashastra, and
 * printed calendars do not always apply the same one. So the choice is written
 * down in one function, `pickDay`, and tested against Drik Panchang's published
 * dates for two whole years — not reasoned about festival by festival.
 *
 * WHEN A TITHI TOUCHES ITS WINDOW ON TWO DAYS the first day where it fills the
 * whole window wins; if it fills neither, the FIRST day wins. Not the day with
 * more of it: Akshaya Tritiya 2026 has 90 minutes of forenoon on the 19th and 97
 * on the 20th, and Drik keeps the 19th. When it touches no window at all (a
 * kshaya tithi, born and gone between two of them) the day it began on is used.
 * For an instant — sunrise, moonrise — the first day it holds that instant wins.
 *
 * With that rule and the per-festival flags in festivals.ts, all 88 pan-Indian
 * Hindu dates Drik published for New Delhi in 2025 and 2026 are reproduced. No
 * rule here looks at an eclipse. 2026's Holika Dahan fell beside one and was
 * argued over in print (2 March or 3 March); the Bhadra rule alone lands on
 * Drik's 3 March, but a year where an eclipse is the deciding reason would not.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  FESTIVALS,
  HIJRI_MONTHS,
  RASHIS,
  type Festival,
  type HijriMonthRule,
  type HijriRule,
  type Kaal,
  type LunarRule,
  type Nakshatra,
  type Recurring,
  type Rule,
  type SolarDayRule,
  type SolarTithiRule,
  type Tradition,
} from "./festivals.ts";
import { hijriMonthStart, hijriMonthsBetween, type HijriMonthStart } from "../hijri/calendar.ts";
import { elongation, findCrossing, riseSet, sunSidereal, type Place } from "./astro.ts";
import {
  karanaAt,
  lunarMonthAt,
  nakshatraAt,
  segmentsBetween,
  type LunarMonth,
} from "./elements.ts";
import {
  aparahna,
  arunodaya,
  madhyahna,
  nishitaMuhurta,
  pradosh,
  purvahna,
  type DayFrame,
  type Interval,
} from "./muhurta.ts";
import { addDays, civilDateOf, dayFrame, localMidnight, type CivilDate } from "./day.ts";

export type Observance = {
  key: string;
  traditions: readonly Tradition[];
  /** The principal day. */
  date: CivilDate;
  /** Present when the observance runs longer than a day. */
  firstDay?: CivilDate;
  lastDay?: CivilDate;
  /** Carried through so a caller cannot present an unchecked rule as settled. */
  verify?: string;
  /**
   * A Hijri row: the day India is expected to keep, confirmed by the sighting
   * that begins its month. `mayBeDayEarlier` when the evening before that
   * sighting was borderline. See domain/hijri/calendar.ts.
   */
  moonSighting?: { mayBeDayEarlier: boolean };
};

const DAY_MS = 86_400_000;

type Hit = { date: CivilDate; cover: number; full: boolean; preferred: boolean };

const key = (d: CivilDate): string =>
  `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;

const compare = (a: CivilDate, b: CivilDate): number => key(a).localeCompare(key(b));

/** One resolution pass. Caches sun events, which every rule asks for repeatedly. */
class Resolver {
  readonly #place: Place;
  readonly #frames = new Map<string, DayFrame>();
  readonly #resolved = new Map<string, CivilDate[]>();
  #months: LunarMonth[] | null = null;
  readonly #year: number;

  constructor(year: number, place: Place) {
    this.#year = year;
    this.#place = place;
  }

  frame(d: CivilDate): DayFrame {
    const k = key(d);
    let f = this.#frames.get(k);
    if (!f) {
      f = dayFrame(d, this.#place);
      this.#frames.set(k, f);
    }
    return f;
  }

  /** The Hindu day (sunrise to sunrise) an instant belongs to. */
  hinduDayOf(instant: Date): CivilDate {
    const d = civilDateOf(instant, this.#place.timezone);
    return instant < this.frame(d).sunrise ? addDays(d, -1) : d;
  }

  /** Every lunar month overlapping the year, with a margin either side. */
  months(): LunarMonth[] {
    if (this.#months) return this.#months;
    const out: LunarMonth[] = [];
    let cursor = new Date(Date.UTC(this.#year - 1, 10, 15));
    const stop = new Date(Date.UTC(this.#year + 1, 1, 15));
    while (cursor < stop) {
      const m = lunarMonthAt(cursor);
      out.push(m);
      // A day past the new moon is safely inside the next month.
      cursor = new Date(m.end.getTime() + DAY_MS);
    }
    this.#months = out;
    return out;
  }

  window(f: DayFrame, kaal: Kaal): Interval | Date | null {
    switch (kaal) {
      case "sunrise":
        return f.sunrise;
      case "moonrise": {
        const rise = riseSet("moon", this.#place, 1, f.sunrise);
        return rise && rise < f.nextSunrise ? rise : null;
      }
      case "arunodaya":
        return arunodaya(f);
      case "purvahna":
        return purvahna(f);
      case "madhyahna":
        return madhyahna(f);
      case "aparahna":
        return aparahna(f);
      case "pradosh":
        return pradosh(f);
      case "nishita":
        return nishitaMuhurta(f);
    }
  }

  /**
   * Every day on which `spans` touch that day's `kaal`, with how much of it.
   * `spans` is usually one tithi, or one tithi with Bhadra cut out of it.
   */
  hits(spans: Interval[], kaal: Kaal, prefer?: (window: Interval | Date) => boolean): Hit[] {
    const tz = this.#place.timezone;
    const first = addDays(civilDateOf(spans[0]!.start, tz), -1);
    const last = addDays(civilDateOf(spans[spans.length - 1]!.end, tz), 1);
    const out: Hit[] = [];

    for (let d = first; compare(d, last) <= 0; d = addDays(d, 1)) {
      const w = this.window(this.frame(d), kaal);
      if (!w) continue;
      let cover = 0;
      let full = false;
      for (const s of spans) {
        if (w instanceof Date) {
          if (w >= s.start && w < s.end) [cover, full] = [1, true];
          continue;
        }
        const overlap =
          Math.min(s.end.getTime(), w.end.getTime()) -
          Math.max(s.start.getTime(), w.start.getTime());
        if (overlap > 0) cover += overlap;
        if (s.start <= w.start && s.end >= w.end) full = true;
      }
      if (cover > 0) out.push({ date: d, cover, full, preferred: prefer ? prefer(w) : false });
    }
    return out;
  }

  /** The rule in the file header, applied to a set of hits. Null for no hits. */
  choose(hits: Hit[]): CivilDate | null {
    if (hits.length === 0) return null;
    const pool = hits.some((h) => h.preferred) ? hits.filter((h) => h.preferred) : hits;
    const fulls = pool.filter((h) => h.full);
    if (fulls.length >= 1) return fulls[0]!.date;
    return pool[0]!.date;
  }

  /** The day a tithi [start, end) is kept on, judged at `kaal`. */
  pickDay(
    start: Date,
    end: Date,
    kaal: Kaal,
    prefer?: (window: Interval | Date) => boolean,
  ): CivilDate {
    const chosen = this.choose(this.hits([{ start, end }], kaal, prefer));
    if (chosen) return chosen;
    // Not in force at moonrise on either day: Karwa Chauth 2025 is kept on the
    // day the Chaturthi held at sunrise (10 October), which is Drik's answer.
    if (kaal === "moonrise") return this.pickDay(start, end, "sunrise", prefer);
    return this.hinduDayOf(start);
  }

  /** See `LunarRule.bhadra`. */
  withBhadra(start: Date, end: Date, rule: LunarRule): CivilDate {
    const vishti = segmentsBetween(karanaAt, start, end).filter((k) => k.name === "vishti");
    const free: Interval[] = [];
    let cursor = start;
    for (const v of vishti) {
      if (v.start > cursor) free.push({ start: cursor, end: v.start });
      if (v.end > cursor) cursor = v.end;
    }
    if (cursor < end) free.push({ start: cursor, end });

    const kaals: Kaal[] = rule.bhadra === "next_morning" ? [rule.kaal, "pradosh"] : [rule.kaal];
    for (const kaal of kaals) {
      const chosen = free.length > 0 ? this.choose(this.hits(free, kaal)) : null;
      if (chosen) return chosen;
    }

    // Bhadra covered every window the tithi reached.
    const firstDay = this.pickDay(start, end, rule.kaal);
    const bhadraEnd = vishti.length > 0 ? vishti[vishti.length - 1]!.end : start;
    if (rule.bhadra === "after_bhadra") {
      const midnight = localMidnight(addDays(firstDay, 1), this.#place.timezone);
      if (bhadraEnd <= midnight) return firstDay;
    }
    const next = addDays(firstDay, 1);
    const f = this.frame(next);
    const threeMuhurtas = ((f.sunset.getTime() - f.sunrise.getTime()) / 15) * 3;
    return end.getTime() - f.sunrise.getTime() >= threeMuhurtas ? next : firstDay;
  }

  /** See `LunarRule.parana`. `index` is the Ekadashi's 0-based tithi index. */
  withParana(day: CivilDate, start: Date, index: number): CivilDate {
    const previous = addDays(day, -1);
    if (compare(this.hinduDayOf(start), previous) !== 0) return day;
    const dwadashiEnd = findCrossing(elongation, ((index + 2) * 12) % 360, start, 1, 3, 0.25);
    const breakFast = this.frame(addDays(day, 1)).sunrise;
    return dwadashiEnd && dwadashiEnd < breakFast ? previous : day;
  }

  /** The month a rule should be read in, honouring `keptInAdhika`. */
  monthsFor(festival: Festival, rule: LunarRule): LunarMonth[] {
    return this.months().filter((m) => {
      if (m.masa !== rule.masa) return false;
      if (!m.adhika) {
        // A festival kept in the adhika month is not kept again in the nija one.
        const hadAdhika = this.months().some(
          (o) =>
            o.adhika && o.masa === m.masa && Math.abs(o.end.getTime() - m.start.getTime()) < DAY_MS,
        );
        return !(festival.keptInAdhika && hadAdhika);
      }
      return festival.keptInAdhika === true;
    });
  }

  lunar(festival: Festival, rule: LunarRule): CivilDate[] {
    const index = rule.paksha === "shukla" ? rule.tithi - 1 : 14 + rule.tithi;
    return this.monthsFor(festival, rule).map((m) => {
      const start =
        index === 0 ? m.start : findCrossing(elongation, index * 12, m.start, 1, 31, 0.5)!;
      const end =
        index === 29 ? m.end : findCrossing(elongation, (index + 1) * 12, m.start, 1, 31, 0.5)!;
      if (rule.bhadra) return this.withBhadra(start, end, rule);
      const wanted = rule.nakshatra;
      const prefer = wanted ? (w: Interval | Date) => this.nakshatraDuring(wanted, w) : undefined;
      const day = this.pickDay(start, end, rule.kaal, prefer);
      return rule.parana ? this.withParana(day, start, index) : day;
    });
  }

  /**
   * Does the nakshatra touch the window? Checking both ends is enough: every
   * window here is under a day and a nakshatra lasts at least nineteen hours,
   * so none can sit wholly inside one.
   */
  nakshatraDuring(wanted: Nakshatra, w: Interval | Date): boolean {
    if (w instanceof Date) return nakshatraAt(w).name === wanted;
    return (
      nakshatraAt(w.start).name === wanted ||
      nakshatraAt(new Date(w.end.getTime() - 1)).name === wanted
    );
  }

  /** Sankranti instant for a sign in this year. */
  ingress(rashiIndex: number, year = this.#year): Date {
    // Makara ingress is about 14 January; each sign after it about 30.44 days on.
    const approx = Date.UTC(year, 0, 14) + ((rashiIndex - 9 + 12) % 12) * 30.44 * DAY_MS;
    const found = findCrossing(
      sunSidereal,
      rashiIndex * 30,
      new Date(approx - 10 * DAY_MS),
      1,
      20,
      1,
    );
    if (!found) throw new Error(`sankranti search failed: ${RASHIS[rashiIndex]} ${year}`);
    return found;
  }

  /**
   * A tithi kept inside a solar month rather than a lunar one. Resolved from
   * the tithi's own interval, not by testing each day's sunrise — a tithi that
   * never holds a sunrise is still kept somewhere, and testing sunrises alone
   * lost Vaikuntha Ekadashi on 31 December 2025 entirely.
   */
  solarTithi(rule: SolarTithiRule): CivilDate[] {
    const index = rule.paksha === "shukla" ? rule.tithi - 1 : 14 + rule.tithi;
    const r = RASHIS.indexOf(rule.month);
    const solarMonths = [this.#year - 1, this.#year].map((y) => this.solarMonth(r, y, rule.day));
    const out: CivilDate[] = [];

    for (const m of this.months()) {
      const start =
        index === 0 ? m.start : findCrossing(elongation, index * 12, m.start, 1, 31, 0.5)!;
      const end =
        index === 29 ? m.end : findCrossing(elongation, (index + 1) * 12, m.start, 1, 31, 0.5)!;

      let day: CivilDate;
      if (rule.vaishnava) {
        // The first day whose arunodaya begins after the previous tithi ended.
        day = civilDateOf(start, this.#place.timezone);
        while (arunodaya(this.frame(day)).start < start) day = addDays(day, 1);
      } else {
        day = this.pickDay(start, end, rule.kaal);
      }

      const inMonth = solarMonths.some(
        ([first, next]) => compare(first, day) <= 0 && compare(day, next) < 0,
      );
      if (inMonth) out.push(day);
    }
    return out;
  }

  /** The civil day a solar month begins on, by a region's rule. */
  solarDay(instant: Date, rule: SolarDayRule): CivilDate {
    const h = this.hinduDayOf(instant);
    const f = this.frame(h);
    switch (rule) {
      case "sankranti_day":
        return h;
      case "civil_day":
        return civilDateOf(instant, this.#place.timezone);
      case "first_sunrise_after":
        return addDays(h, 1);
      case "before_sunset":
        return instant < f.sunset ? h : addDays(h, 1);
      case "before_madhyahna_end":
        return instant < madhyahna(f).end ? h : addDays(h, 1);
      case "next_day_before_midnight": {
        const civil = civilDateOf(instant, this.#place.timezone);
        return compare(civil, h) === 0 ? addDays(h, 1) : addDays(h, 2);
      }
    }
  }

  /**
   * A solar month as [first day, first day of the next). `year` is the year of
   * its ingress, counted the way `ingress` counts — Dhanu's is in December, so
   * the month after it begins in the following January.
   */
  solarMonth(rashiIndex: number, year: number, rule: SolarDayRule): [CivilDate, CivilDate] {
    const nextIndex = (rashiIndex + 1) % 12;
    const nextYear = nextIndex === 9 ? year + 1 : year;
    return [
      this.solarDay(this.ingress(rashiIndex, year), rule),
      this.solarDay(this.ingress(nextIndex, nextYear), rule),
    ];
  }

  resolveRule(festival: Festival, rule: Rule): CivilDate[] {
    switch (rule.kind) {
      case "lunar":
        return this.lunar(festival, rule);
      case "sankranti": {
        const r = RASHIS.indexOf(rule.rashi);
        return [this.solarDay(this.ingress(r), rule.day)];
      }
      case "solar_date":
        // The previous year's month too: a December month reaches into January.
        return [this.#year - 1, this.#year].map((y) => {
          const [first] = this.solarMonth(RASHIS.indexOf(rule.month), y, rule.day);
          return addDays(first, rule.date - 1);
        });
      case "solar_nakshatra": {
        const out: CivilDate[] = [];
        for (const y of [this.#year - 1, this.#year]) {
          const [first, next] = this.solarMonth(RASHIS.indexOf(rule.month), y, rule.day);
          for (let d = first; compare(d, next) < 0; d = addDays(d, 1)) {
            const w = this.window(this.frame(d), rule.kaal);
            if (!w || !this.nakshatraDuring(rule.nakshatra, w)) continue;
            // A nakshatra can last past a second sunrise; that is one
            // occurrence, kept on its first day, not two festivals.
            const previous = out[out.length - 1];
            if (previous && compare(addDays(previous, 1), d) === 0) continue;
            out.push(d);
          }
        }
        return out;
      }
      case "solar_tithi":
        return this.solarTithi(rule);
      case "relative": {
        const target = FESTIVALS.find((f) => f.key === rule.to);
        if (!target) throw new Error(`relative rule points at unknown festival ${rule.to}`);
        return this.resolve(target).map((d) => addDays(d, rule.days));
      }
      case "hijri":
      case "hijri_month":
        // Not a question for one place. festivalsInYear resolves these rows
        // with hijriInYear, and test/festivals.test.ts keeps relative rules off them.
        throw new Error(`${festival.key} is a Hijri row and has no per-place date`);
    }
  }

  resolve(festival: Festival): CivilDate[] {
    const cached = this.#resolved.get(festival.key);
    if (cached) return cached;
    const dates = this.resolveRule(festival, festival.rule);
    this.#resolved.set(festival.key, dates);
    return dates;
  }
}

/** Every festival kept in a Gregorian year, in date order, for one place. */
export function festivalsInYear(
  year: number,
  place: Place,
  options: { traditions?: readonly Tradition[] } = {},
): Observance[] {
  const resolver = new Resolver(year, place);
  const wanted = options.traditions;
  const out: Observance[] = [];
  // Worked out once and shared by every Muslim row. MEASURED: per row, the same
  // fourteen months cost ~115 ms of a place's year; once, ~10 ms.
  let hijriMonths: HijriMonthStart[] | null = null;

  for (const festival of FESTIVALS) {
    if (wanted && !festival.traditions.some((t) => wanted.includes(t))) continue;
    if (festival.rule.kind === "hijri" || festival.rule.kind === "hijri_month") {
      // A month that begins on 2 December can hold its 30th on the 31st; one
      // that begins before December cannot reach January.
      hijriMonths ??= hijriMonthsBetween(
        { year: year - 1, month: 12, day: 1 },
        { year, month: 12, day: 31 },
      );
      out.push(...hijriInYear(festival, festival.rule, year, hijriMonths));
      continue;
    }
    for (const date of resolver.resolve(festival)) {
      if (date.year !== year) continue;
      out.push({
        key: festival.key,
        traditions: festival.traditions,
        date,
        ...(festival.span
          ? {
              firstDay: addDays(date, -festival.span.daysBefore),
              lastDay: addDays(date, festival.span.daysAfter),
            }
          : {}),
        ...(festival.verify ? { verify: festival.verify } : {}),
      });
    }
  }
  return out.sort((a, b) => compare(a.date, b.date) || a.key.localeCompare(b.key));
}

/**
 * A Hijri row's days in a Gregorian year.
 *
 * The same for every place, which is why this is not a Resolver method: India
 * keeps one Hijri calendar, judged at New Delhi (domain/hijri/calendar.ts, ADR
 * 0013), and a household in Chennai is not a day off from one in Delhi.
 */
function hijriInYear(
  festival: Festival,
  rule: HijriRule | HijriMonthRule,
  year: number,
  months: readonly HijriMonthStart[],
): Observance[] {
  const month = HIJRI_MONTHS.indexOf(rule.month) + 1;
  const out: Observance[] = [];
  for (const [i, start] of months.entries()) {
    if (start.month !== month) continue;
    let date: CivilDate;
    let bounds: { firstDay: CivilDate; lastDay: CivilDate } | null = null;
    if (rule.kind === "hijri_month") {
      // `months` is consecutive, so the next entry is the next month — unless
      // this is the last one in the window.
      const next =
        months[i + 1] ??
        (start.month === 12
          ? hijriMonthStart(start.year + 1, 1)
          : hijriMonthStart(start.year, start.month + 1));
      date = start.first;
      bounds = { firstDay: start.first, lastDay: addDays(next.first, -1) };
    } else {
      date = addDays(start.first, rule.day - 1 - (rule.night ? 1 : 0));
      if (festival.span) {
        bounds = {
          firstDay: addDays(date, -festival.span.daysBefore),
          lastDay: addDays(date, festival.span.daysAfter),
        };
      }
    }
    if (date.year !== year) continue;
    out.push({
      key: festival.key,
      traditions: festival.traditions,
      date,
      ...(bounds ?? {}),
      ...(festival.verify ? { verify: festival.verify } : {}),
      moonSighting: { mayBeDayEarlier: start.mayBeDayEarlier },
    });
  }
  return out;
}

/**
 * Every day a recurring observance is kept in [from, to], for one place.
 *
 * Adhika months are included on purpose: an Ekadashi in Adhika Jyeshtha is
 * still an Ekadashi (Padmini Ekadashi, 27 May 2026), and a fortnightly fast
 * does not skip a month because the calendar inserted one.
 *
 * Meant for a window of weeks, not years — the lunar months it walks are the
 * ones around `from`'s year.
 */
export function recurringBetween(
  recurring: Recurring,
  from: CivilDate,
  to: CivilDate,
  place: Place,
): CivilDate[] {
  const resolver = new Resolver(from.year, place);
  const rule = recurring.rule;
  const out: CivilDate[] = [];

  if (rule.kind === "every_sankranti") {
    for (const y of [from.year, from.year + 1]) {
      for (let r = 0; r < 12; r++) out.push(resolver.solarDay(resolver.ingress(r, y), rule.day));
    }
  } else {
    const pakshas = rule.paksha ? [rule.paksha] : (["shukla", "krishna"] as const);
    for (const m of resolver.months()) {
      for (const paksha of pakshas) {
        for (const tithi of rule.tithis) {
          const index = paksha === "shukla" ? tithi - 1 : 14 + tithi;
          const start =
            index === 0 ? m.start : findCrossing(elongation, index * 12, m.start, 1, 31, 0.5)!;
          const end =
            index === 29 ? m.end : findCrossing(elongation, (index + 1) * 12, m.start, 1, 31, 0.5)!;
          const day = resolver.pickDay(start, end, rule.kaal);
          out.push(rule.parana ? resolver.withParana(day, start, index) : day);
        }
      }
    }
  }

  const unique = new Map(out.map((d) => [key(d), d]));
  return [...unique.values()]
    .filter((d) => compare(d, from) >= 0 && compare(d, to) <= 0)
    .sort(compare);
}

export const civilDateKey = key;
export const compareCivilDates = compare;
