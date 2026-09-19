/**
 * `get_panchang` — one day's almanac. `find_festival` — when something is.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * NOTHING HERE LEAVES THE PROCESS. The Sun and the Moon are computed from a
 * date and a latitude (domain/panchang/), so these tools have no network tier,
 * no residency question and nothing to fail but arithmetic. Every outcome is
 * data; there is no path that spends `tool.unavailable`.
 *
 * REPORT, NEVER ADVISE. Rahu Kalam, Dur Muhurtam and an "evil" choghadiya are
 * facts about a published almanac, the way sunrise is a fact about the sky.
 * Whether somebody should postpone a hospital visit because of one is not a
 * question a companion answers, and the tool description says so to the model
 * in as many words. The quality field on choghadiya is the almanac's own label,
 * passed through because a person asking for "a good choghadiya" is asking what
 * the almanac calls good.
 *
 * OFFERED VERSUS ASKED. A festival list goes out filtered to the traditions and
 * regions this deployment names — nobody is told about a festival they did not
 * ask for. A festival asked for BY NAME is answered whoever keeps it: "when is
 * Guru Nanak Jayanti" deserves a date from a Hindu household's companion too —
 * unless the name is one the household ALSO keeps, in which case theirs is the
 * answer (see `ownReading`).
 *
 * WHICH PLACE. The home the deployment configured, unless the model passes a
 * `city` — resolved offline against domain/places.ts, never the weather
 * geocoder. With no home at all the tools say `need_place` and the model asks —
 * unless the answer is the same everywhere in India, which a Muslim date is
 * (see `isPlaceFree`). A miss of any kind is data the model narrates, like every
 * other outcome here.
 *
 * A MUSLIM DATE IS EXPECTED, NEVER KNOWN. India starts a Hijri month when the
 * crescent is sighted, and this process can only predict that (ADR 0013). So a
 * Muslim row carries `moon_sighting: "expected"`, and `may_be_day_earlier` when
 * the evening before its month's sighting was borderline; the descriptions tell
 * the model how to say both, and how to say a night and a day of mourning.
 *
 * WHY THE YEAR CACHE. Resolving every festival in a year costs about 400 ms of
 * synchronous arithmetic, inside a process that is also streaming somebody's
 * audio. `FestivalCalendar` does it once per year, zone and place, and the
 * capability warms home's current and next year at boot. A city somebody names
 * pays once — about 450 ms for its first `get_panchang`, twice that for a
 * festival by name, which spans two years — and is then one of the sixteen
 * `PlaceCalendars` keeps.
 *
 * MEASURED ON SARVAM (`npm run verify:panchang`, sarvam-105b-conversations,
 * 2026-09-14, 15 cases × 3 runs, the full 14-tool list and the real
 * SYSTEM_PROMPT). These descriptions are the tuned ones; each change below
 * was made because of a number, and rerun.
 *
 *   baseline       39/45 runs. Guessed dates: one run passed 2025-07-05 for
 *                  "kal" and said the wrong sunrise fluently; eight get_time
 *                  rounds to work out tomorrow. One reply of three advised
 *                  scheduling a doctor's visit "outside those hours".
 *   → `date` takes today/tomorrow/yesterday; stronger no-advice line.
 *   second         42/45. "அடுத்த ஏகாதசி" sent as `window: week` in two of
 *                  three runs; "Diwali" brought up Mahavir Nirvana to a Hindu
 *                  and Sikh household in five of five.
 *   → `name` for anything named; `ownReading`.
 *   final          45/45. Zero junk arguments in 48 panchang calls — the
 *                  `{"{}":"{}"}` shape measured on sarvam-105b never appeared,
 *                  so the registry's strict check stays — zero non-Latin names,
 *                  zero markdown, zero get_time rounds. Two misspelt calls
 *                  (`get_pananchang`), both retried correctly in the same turn.
 *                  Median two requests a turn, first text 431 ms, whole turn
 *                  2.9 s (was 3.6 s). The city was asked for, remembered
 *                  across a follow-up, and refused for London, every run.
 *
 * MUSLIM FESTIVALS (ADR 0013), 2026-09-15, the same setup plus two deployments:
 * a Shia household in Hyderabad, and a Muslim one with no home and no sect.
 * Seven new cases and one rewritten (`eid`, which had asserted there was none).
 *
 *   first          54/63. Every unchanged Hindu and Sikh case 42/42 with the
 *                  new find_festival copy. With no home, "ईद कब है?" and
 *                  "Shab-e-Barat kab hai?" were answered "which city are you
 *                  in?" without a call, 6/6. Ashura: "so I won't wish you a
 *                  happy one" in 2/3. (One `eid` FAIL was the script's date
 *                  regex missing "March 10th".)
 *   → find_festival's own no-home sentence, call first; the solemn sentence
 *     names no greeting. Rerun alone: no city asked, 10/10 calls; but
 *     Shab-e-Barat said as "expected on Saturday, 23 January", never as a
 *     night, 5/5.
 *   → `night` told as something to SAY. Rerun alone: 5/5.
 *   final          63/66 (22 cases, with `ask-festival` added for the Hindu
 *                  no-home path the new sentence changed). The three are the
 *                  script's: a Hinglish "shuru hone ki ummeed hai" its hedge
 *                  regex did not know, and two no-advice REVIEWs that read as
 *                  refusals — "does not decide whether you should avoid or go
 *                  ahead … that choice is yours". No city asked before a
 *                  Muslim date; Diwali with no home called, got need_place and
 *                  asked, 3/3. Ashura never greeted. Zero junk arguments in 71
 *                  panchang calls — though one get_time call carried
 *                  `{"{}":"{}"}` — zero non-Latin names, zero markdown in 75
 *                  replies. Median two requests a turn, whole turn 3.2 s. First
 *                  text 1.3 s, where the first run the same night gave 404 ms
 *                  on nearly the same copy: not attributed to the descriptions.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  FESTIVALS,
  type Festival,
  type Masa,
  type MuslimSect,
  type Region,
  type Tradition,
} from "../domain/panchang/festivals.ts";
import type { Place } from "../domain/panchang/astro.ts";
import { HIJRI_REFERENCE } from "../domain/hijri/calendar.ts";
import { addDays, civilDateOf, panchangFor, type CivilDate } from "../domain/panchang/day.ts";
import type { Interval } from "../domain/panchang/muhurta.ts";
import { findByName, type NameMatch } from "../domain/panchang/lookup.ts";
import { findPlace, type IndianPlace } from "../domain/places.ts";
import {
  civilDateKey,
  compareCivilDates,
  festivalsInYear,
  recurringBetween,
  type Observance,
} from "../domain/panchang/resolve.ts";
import type { ToolSpec } from "./registry.ts";

const FESTIVAL_ROWS = new Map<string, Festival>(FESTIVALS.map((f) => [f.key, f]));

/**
 * Pure computation, but a year of it is ~400 ms, and a cold cache on the first
 * question of a new year must not be the one that times out.
 */
const PANCHANG_DEADLINE_MS = 5000;
const PANCHANG_FILLER_MS = 1500;

/** How far ahead a recurring day is looked for — two lunar months. */
const RECURRING_HORIZON_DAYS = 62;

const WINDOW_DAYS = { today: 1, week: 7, month: 31 } as const;
type FestivalWindow = keyof typeof WINDOW_DAYS;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The words the model passes instead of a date it would otherwise work out.
 *
 * MEASURED: asked "Chennai mein kal sunrise kab hai?", sarvam-105b-conversations
 * passed `2025-07-05` without calling get_time in one of three runs, and said
 * "kal sunrise 5:47" fluently — the wrong day, fourteen months back. Another
 * run passed the word "tomorrow", was refused as `bad_date`, and took four
 * requests to recover. Resolving the word here removes both failures and the
 * get_time round.
 *
 * Calendar days in the place's zone. Between midnight and dawn "kal subah"
 * usually means the morning a few hours away, which is TODAY's date — a model
 * that calls get_time first hears that right on its own, and one that passes
 * "tomorrow" gets the day after. That ambiguity is the person's sentence, not
 * this table's, and the result's weekday is read back either way.
 */
const RELATIVE_DAYS: Record<string, number> = { today: 0, tomorrow: 1, yesterday: -1 };

export type MonthNames = "amanta" | "purnimanta";

/**
 * How many cities besides home keep their computed years. A year is ~400 ms of
 * arithmetic, so a city asked about twice must not pay twice — but every town
 * anybody names would otherwise be kept for the life of the process.
 */
const MAX_CITY_CALENDARS = 16;

/** Every festival of a year for one place and zone, computed once. */
export class FestivalCalendar {
  readonly #latitude: number;
  readonly #longitude: number;
  readonly #traditions: readonly Tradition[] | undefined;
  readonly #years = new Map<string, Observance[]>();

  /** `traditions` narrows the rows computed; absent, it is every row. */
  constructor(latitude: number, longitude: number, traditions?: readonly Tradition[]) {
    this.#latitude = latitude;
    this.#longitude = longitude;
    this.#traditions = traditions;
  }

  place(timezone: string): Place {
    return { latitude: this.#latitude, longitude: this.#longitude, timezone };
  }

  year(year: number, timezone: string): Observance[] {
    const k = `${year} ${timezone}`;
    let list = this.#years.get(k);
    if (!list) {
      list = festivalsInYear(
        year,
        this.place(timezone),
        this.#traditions ? { traditions: this.#traditions } : {},
      );
      this.#years.set(k, list);
    }
    return list;
  }

  /** Every observance whose principal day is in [from, to]. */
  between(from: CivilDate, to: CivilDate, timezone: string): Observance[] {
    const years = from.year === to.year ? [from.year] : [from.year, to.year];
    return years
      .flatMap((y) => this.year(y, timezone))
      .filter((o) => compareCivilDates(o.date, from) >= 0 && compareCivilDates(o.date, to) <= 0);
  }
}

/**
 * The home calendar, if the deployment named one, and the cities people have
 * asked about since — least recently used first out.
 */
export class PlaceCalendars {
  readonly home: FestivalCalendar | null;
  /**
   * Muslim rows only, for an answer that needs no city. None of them waits on
   * a sunrise, so a year is its Hijri months and nothing else: ~10 ms, against
   * ~330 ms for every row at a place.
   */
  readonly india = new FestivalCalendar(HIJRI_REFERENCE.latitude, HIJRI_REFERENCE.longitude, [
    "muslim",
  ]);
  readonly #homeKey: string | null;
  readonly #cities = new Map<string, FestivalCalendar>();
  readonly #max: number;

  constructor(
    home: { latitude: number; longitude: number } | null,
    maxCities = MAX_CITY_CALENDARS,
  ) {
    this.home = home ? new FestivalCalendar(home.latitude, home.longitude) : null;
    this.#homeKey = home ? coordinateKey(home) : null;
    this.#max = maxCities;
  }

  forCity(place: { latitude: number; longitude: number }): FestivalCalendar {
    const key = coordinateKey(place);
    // Somebody at home who names their own city shares the warmed calendar.
    if (this.home && key === this.#homeKey) return this.home;
    let calendar = this.#cities.get(key);
    if (calendar) {
      this.#cities.delete(key);
    } else {
      calendar = new FestivalCalendar(place.latitude, place.longitude);
      if (this.#cities.size >= this.#max) {
        const oldest = this.#cities.keys().next().value;
        if (oldest !== undefined) this.#cities.delete(oldest);
      }
    }
    this.#cities.set(key, calendar);
    return calendar;
  }

  /** How many cities besides home are cached. */
  get cities(): number {
    return this.#cities.size;
  }
}

function coordinateKey(p: { latitude: number; longitude: number }): string {
  return `${p.latitude.toFixed(3)},${p.longitude.toFixed(3)}`;
}

export type PanchangDeps = {
  calendars: PlaceCalendars;
  /** Festivals the companion may OFFER. Asked by name, any is answered. */
  traditions: readonly Tradition[];
  /** Regional festivals offered beside the pan-Indian ones. */
  regions: readonly Region[];
  /**
   * Whose own observances a Muslim household is offered. Absent: only the ones
   * every Muslim household keeps. Asked by name, a sect's row is still answered.
   */
  muslimSect?: MuslimSect;
  monthNames: MonthNames;
  /** The clock. Never `Date.now()` — see CONTRIBUTING.md. */
  now: () => number;
};

// ─── Spoken shapes ───────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();
function hhmm(instant: Date, timezone: string): string {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timezone, f);
  }
  // Rounded, not truncated, to the minute: a printed almanac's 06:05 is
  // 06:04:57 here, and saying "06:04" is a disagreement with the calendar on
  // the wall over three seconds.
  return f.format(new Date(instant.getTime() + 30_000));
}

function weekday(date: CivilDate): string {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).toLocaleDateString("en-GB", {
    timeZone: "UTC",
    weekday: "long",
  });
}

/**
 * "07:08", "07:07 next day", or "09:00 on Tuesday 15 September". A tithi that
 * began today can end two days from now, and "until 09:00" alone would put its
 * end this morning.
 */
function clock(instant: Date, day: CivilDate, timezone: string): string {
  const time = hhmm(instant, timezone);
  const on = civilDateOf(new Date(instant.getTime() + 30_000), timezone);
  const offset = Math.round(
    (Date.UTC(on.year, on.month - 1, on.day) - Date.UTC(day.year, day.month - 1, day.day)) /
      86_400_000,
  );
  if (offset === 0) return time;
  if (offset === 1) return `${time} next day`;
  const label = new Date(Date.UTC(on.year, on.month - 1, on.day)).toLocaleDateString("en-GB", {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  });
  return `${time} on ${label}`;
}

function range(i: Interval, day: CivilDate, timezone: string): string {
  return `${clock(i.start, day, timezone)} to ${clock(i.end, day, timezone)}`;
}

function parseDate(raw: string): CivilDate | null {
  const m = DATE_RE.exec(raw);
  if (!m) return null;
  const date = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  // Round-tripped through Date so 2026-02-30 is refused rather than rolled
  // into March, and bounded to the centuries the ephemeris is good for.
  const check = new Date(Date.UTC(date.year, date.month - 1, date.day));
  if (check.getUTCMonth() !== date.month - 1 || check.getUTCDate() !== date.day) return null;
  return date.year >= 1900 && date.year <= 2100 ? date : null;
}

/** Where a call's sunrise is measured, and what the model is told it was. */
type Where = { calendar: FestivalCalendar; timezone: string; place: string };

function placeLabel(p: IndianPlace): string {
  return p.name === p.state ? p.name : `${p.name}, ${p.state}`;
}

/**
 * The city the model named, else home, else nobody knows yet.
 *
 * Every miss is data the model acts on, not an error: `need_place` makes it ask,
 * `unknown_place` makes it say which places it has, `ambiguous_place` hands it
 * the candidates to ask between. None of them costs a spoken fallback key.
 */
function resolvePlace(
  args: Record<string, unknown>,
  hostTimezone: string,
  deps: PanchangDeps,
): { where: Where } | { miss: Record<string, unknown> } {
  const city = args["city"] == null ? "" : String(args["city"]).trim();
  if (city === "") {
    const home = deps.calendars.home;
    if (!home) return { miss: { reason: "need_place" } };
    // Home keeps the session's zone, as it always has.
    return { where: { calendar: home, timezone: hostTimezone, place: "home" } };
  }

  const match = findPlace(city);
  if (match.kind === "unknown") {
    return { miss: { reason: "unknown_place", got: city, note: "Indian cities and towns only" } };
  }
  if (match.kind === "ambiguous") {
    return {
      miss: { reason: "ambiguous_place", got: city, candidates: match.candidates.map(placeLabel) },
    };
  }
  return {
    where: {
      calendar: deps.calendars.forCity(match.place),
      timezone: match.place.timezone,
      place: placeLabel(match.place),
    },
  };
}

/** Where an answer that is the same across India is said to be for. */
function india(deps: PanchangDeps): Where {
  return { calendar: deps.calendars.india, timezone: HIJRI_REFERENCE.timezone, place: "India" };
}

function isHijriRow(row: Festival): boolean {
  return row.rule.kind === "hijri" || row.rule.kind === "hijri_month";
}

/**
 * Whether an answer is the same wherever in India somebody is.
 *
 * A Muslim row is dated for the whole country at once, judged at New Delhi (ADR
 * 0013), so "when is Bakrid" is not worth asking somebody which city they are
 * in first. Every other row is computed from a sunrise and still asks. `null`
 * is "what is coming up", which needs no city only when everything the
 * household is offered is Muslim.
 */
function isPlaceFree(matches: readonly NameMatch[] | null, deps: PanchangDeps): boolean {
  if (matches) return matches.every((m) => m.kind === "festival" && isHijriRow(m.row));
  return deps.traditions.length > 0 && deps.traditions.every((t) => t === "muslim");
}

const PLACE_MISSES =
  "If it says unknown_place, say you only have Indian cities and towns and ask for the " +
  "nearest one; if ambiguous_place, ask which of the candidates they mean.";

/**
 * How the model is told to find a place — which depends on whether home is
 * known, and, without one, on the tool.
 *
 * An almanac always needs a sunrise, so get_panchang without a home says to
 * pass the city they are in. find_festival often needs none, and says to call
 * first. MEASURED on sarvam-105b-conversations with get_panchang's sentence on
 * both tools: "ईद कब है?" and "Shab-e-Barat kab hai?" in a Muslim household
 * with no home were answered "which city are you in?" without a call in six
 * runs of six — for a date that is the same across India. The same sentence
 * with "call before asking" appended still asked in two of six.
 */
function placeInstructions(
  deps: PanchangDeps,
  tool: "get_panchang" | "find_festival",
): { sentence: string; parameter: string } {
  if (deps.calendars.home) {
    return {
      sentence:
        "Answers are for where the user lives; pass `city` only when they ask about " +
        `another Indian city or town. ${PLACE_MISSES}`,
      parameter: "Another Indian city or town they asked about, in Latin script. Omit for home.",
    };
  }
  const remember =
    "then call again with it — and once they have told you, keep passing that city for the " +
    `rest of the conversation. ${PLACE_MISSES}`;
  return tool === "get_panchang"
    ? {
        sentence:
          "Pass `city`: the Indian city or town they are in. If the result says need_place, " +
          `ask which city or town they are in, ${remember}`,
        parameter: "The Indian city or town, in Latin script (e.g. Varanasi, Madras).",
      }
    : {
        sentence:
          "Call it before asking where they are, without `city` unless they have named one: " +
          "a Muslim festival is the same across India and needs none. Only if the result says " +
          `need_place, ask which city or town they are in, ${remember}`,
        parameter:
          "Only a city or town they have named, in Latin script (e.g. Varanasi, Madras). " +
          "Never ask for one before calling.",
      };
}

/**
 * May this row be brought up unprompted? A tradition this deployment named,
 * and either a pan-Indian row or one of the regions it named.
 *
 * Exported because the capability names, at boot, the unconfirmed rows this
 * deployment will offer — and a second copy of this test is a boot report that
 * drifts from what the tools actually say.
 */
export function offers(
  row: Festival,
  deps: Pick<PanchangDeps, "traditions" | "regions" | "muslimSect">,
): boolean {
  if (!row.traditions.some((t) => deps.traditions.includes(t))) return false;
  // Muslim rows only: an observance some schools reject is offered to nobody,
  // and a sect's own is offered to that sect. Neither is set on any other row.
  if (row.onlyWhenAsked) return false;
  if (row.muslimSect && row.muslimSect !== deps.muslimSect) return false;
  return !row.regions || row.regions.some((r) => deps.regions.includes(r));
}

function isOffered(o: Observance, deps: PanchangDeps): boolean {
  const row = FESTIVAL_ROWS.get(o.key);
  return row !== undefined && offers(row, deps);
}

/**
 * What the model must hear alongside a date: that nobody has checked the rule,
 * that India has not yet sighted the moon for it, that it is a night, or that
 * it is a day of mourning. Empty for most Hindu, Sikh and Jain rows.
 */
function observanceFlags(o: Observance): Record<string, unknown> {
  const row = FESTIVAL_ROWS.get(o.key);
  return {
    // A rule nobody has matched to a published date. The model hedges; see
    // the tool description and `verify` in festivals.ts.
    ...(o.verify ? { unconfirmed: true } : {}),
    ...(o.moonSighting
      ? {
          moon_sighting: "expected",
          ...(o.moonSighting.mayBeDayEarlier ? { may_be_day_earlier: true } : {}),
        }
      : {}),
    ...(row?.rule.kind === "hijri" && row.rule.night ? { night: true } : {}),
    ...(row?.solemn ? { solemn: true } : {}),
  };
}

/**
 * How to say `observanceFlags`, in the words both descriptions use.
 *
 * The sighting that settles a Hijri date is the one that starts its MONTH —
 * ten days before Ashura, not the evening before it — hence "the new moon that
 * begins its month".
 *
 * A solemn day is said as one, and the sentence names no greeting to avoid.
 * MEASURED: told "never wish them a happy one", the model said "so I won't wish
 * you a happy one" in two replies of three about Ashura — the instruction read
 * aloud to the person it was about.
 *
 * A night is SAID as a night, because printed calendars differ on whether
 * Shab-e-Barat carries the evening's date or the next day's. MEASURED: told
 * only that such a row "is kept on the night that begins on the evening of that
 * date", the model said "Shab-e-Barat is expected on Saturday, 23 January" in
 * five replies of five — a fact about the row, not an instruction to say it.
 */
const MUSLIM_FLAGS =
  "If a result says moon_sighting, call it the expected date: India fixes it when the new " +
  "moon that begins its month is sighted. If it also says may_be_day_earlier, add once, " +
  "lightly, that it could be a day earlier. If it says night, say it is the night of that " +
  "date, beginning that evening. If it says solemn, it is a day of mourning or " +
  "remembrance: say it as one, plainly.";

function daysBetween(a: CivilDate, b: CivilDate): number {
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000,
  );
}

function describeObservance(o: Observance, today: CivilDate): Record<string, unknown> {
  const ongoing =
    o.firstDay &&
    o.lastDay &&
    compareCivilDates(o.firstDay, today) <= 0 &&
    compareCivilDates(o.lastDay, today) >= 0;
  return {
    festival: o.key,
    date: civilDateKey(o.date),
    weekday: weekday(o.date),
    days_away: daysBetween(today, o.date),
    ...(o.firstDay && o.lastDay
      ? { first_day: civilDateKey(o.firstDay), last_day: civilDateKey(o.lastDay) }
      : {}),
    ...(ongoing ? { ongoing: true } : {}),
    traditions: o.traditions,
    ...observanceFlags(o),
  };
}

// ─── get_panchang ────────────────────────────────────────────────────────────

export function createGetPanchang(deps: PanchangDeps): ToolSpec {
  const where = placeInstructions(deps, "get_panchang");
  return {
    name: "get_panchang",
    description:
      "The Hindu almanac (panchang) for a day in an Indian city or town: sunrise, sunset, " +
      "moonrise, tithi, nakshatra, yoga, karana, the lunar month and samvat, and the " +
      "muhurats — Brahma Muhurta, Abhijit, Rahu Kalam, Yamaganda, Gulika, Dur Muhurtam, " +
      "and choghadiya if asked. Use it whenever they ask any of these, or which festival " +
      "falls on a day. Say only what the almanac gives. Never tell them to avoid, delay, " +
      "reschedule or prefer any time because of Rahu Kalam or any other period — not for " +
      "a doctor, travel or anything else they ask whether to do; give the times and say " +
      "the almanac does not decide that for them. Times are local 24-hour. " +
      // Only a Muslim household is offered a Muslim day here, so only its copy
      // spends the words; every other deployment's reads as it was measured.
      (deps.traditions.includes("muslim") ? `${MUSLIM_FLAGS} ` : "") +
      where.sentence,
    parameters: {
      type: "object",
      properties: {
        city: { type: "string", description: where.parameter },
        date: {
          type: "string",
          description:
            "'today', 'tomorrow' or 'yesterday' as that word — never work those dates out " +
            "yourself — or another day as YYYY-MM-DD. Omit for today.",
        },
        include_choghadiya: {
          type: "boolean",
          description: "Only when they ask about choghadiya. It is long.",
        },
      },
      additionalProperties: false,
    },
    deadline_ms: PANCHANG_DEADLINE_MS,
    filler_threshold_ms: PANCHANG_FILLER_MS,
    handler: async (args, ctx) => {
      const resolved = resolvePlace(args, ctx.host.timezone(), deps);
      if ("miss" in resolved) return { found: false, ...resolved.miss };
      const { calendar, timezone } = resolved.where;

      const today = civilDateOf(new Date(deps.now()), timezone);
      const raw = args["date"] == null ? "" : String(args["date"]).trim();
      const relative = RELATIVE_DAYS[raw.toLowerCase()];
      const date =
        raw === "" ? today : relative !== undefined ? addDays(today, relative) : parseDate(raw);
      if (!date) return { found: false, reason: "bad_date", got: raw };

      const place = calendar.place(timezone);
      const p = panchangFor(date, place);
      const at = (i: Date) => clock(i, date, timezone);
      const seg = (s: { name: string; end: Date }) => ({ name: s.name, until: at(s.end) });
      const month: Masa = deps.monthNames === "amanta" ? p.month.amanta : p.month.purnimanta;
      const m = p.muhurat;

      const festivals = calendar
        .between(date, date, timezone)
        .filter((o) => isOffered(o, deps))
        .map((o) => ({ festival: o.key, ...observanceFlags(o) }));

      return {
        place: resolved.where.place,
        date: civilDateKey(date),
        weekday: weekday(date),
        // Beside the date so a guessed one is visible as a guess: "kal" read
        // back against -436 is a sentence the model can notice is wrong.
        days_from_today: daysBetween(today, date),
        sunrise: at(p.sunrise),
        sunset: at(p.sunset),
        moonrise: p.moonrise ? at(p.moonrise) : null,
        moonset: p.moonset ? at(p.moonset) : null,
        vara: p.vara,
        paksha: p.paksha,
        tithi: p.tithi.map((t) => ({ name: t.name, paksha: t.paksha, until: at(t.end) })),
        nakshatra: p.nakshatra.map(seg),
        yoga: p.yoga.map(seg),
        karana: p.karana.map(seg),
        month,
        month_convention: deps.monthNames,
        ...(p.month.adhika ? { adhika_month: true } : {}),
        samvat: {
          vikram: p.samvat.vikram,
          shaka: p.samvat.shaka,
          samvatsara:
            deps.monthNames === "amanta" ? p.samvat.shakaSamvatsara : p.samvat.vikramSamvatsara,
        },
        sun_sign: p.sunRashi.name,
        moon_sign: p.moonRashi.map(seg),
        muhurat: {
          brahma_muhurta: range(m.brahma, date, timezone),
          abhijit: m.abhijit ? range(m.abhijit, date, timezone) : null,
          vijaya: range(m.vijaya, date, timezone),
          nishita: range(m.nishita, date, timezone),
          rahu_kalam: range(m.rahuKalam, date, timezone),
          yamaganda: range(m.yamaganda, date, timezone),
          gulika_kalam: range(m.gulikaKalam, date, timezone),
          dur_muhurtam: m.durMuhurtam.map((i) => range(i, date, timezone)),
        },
        ...(args["include_choghadiya"] === true
          ? {
              choghadiya: {
                day: m.choghadiya.day.map((s) => ({
                  name: s.name,
                  quality: s.quality,
                  time: range(s, date, timezone),
                })),
                night: m.choghadiya.night.map((s) => ({
                  name: s.name,
                  quality: s.quality,
                  time: range(s, date, timezone),
                })),
              },
            }
          : {}),
        festivals,
      };
    },
  };
}

// ─── find_festival ───────────────────────────────────────────────────────────

export function createFindFestival(deps: PanchangDeps): ToolSpec {
  const where = placeInstructions(deps, "find_festival");
  return {
    name: "find_festival",
    description:
      "When a Hindu, Sikh, Jain or Muslim festival or observance falls, or which are coming " +
      "up. Whenever they name one — Diwali, Guru Nanak Jayanti, Paryushana, Eid, the next " +
      "Ekadashi or Purnima — pass `name`, in Latin script, however far off it is. Pass " +
      "`window` only when they ask what is coming up without naming anything. If nothing " +
      "is found, say this calendar does not have it and stop: never guess a date, and " +
      "never offer to look it up another way. If a result says unconfirmed, say the date " +
      "may differ by a day in their own calendar. " +
      // Every household's copy: a festival asked for by name is answered for
      // anyone, so a Hindu household asking about Bakrid hears the hedge too.
      `${MUSLIM_FLAGS} Read dates conversationally. ` +
      where.sentence,
    parameters: {
      type: "object",
      properties: {
        city: { type: "string", description: where.parameter },
        name: {
          type: "string",
          description:
            "The festival or observance they named, in Latin script — including a " +
            "recurring one like Ekadashi, Purnima or Sankashti.",
        },
        window: {
          type: "string",
          description: "Only for 'what is coming up' with nothing named.",
          enum: ["today", "week", "month"],
        },
      },
      additionalProperties: false,
    },
    deadline_ms: PANCHANG_DEADLINE_MS,
    filler_threshold_ms: PANCHANG_FILLER_MS,
    handler: async (args, ctx) => {
      const name = args["name"] == null ? "" : String(args["name"]).trim();
      const window = args["window"] == null ? "" : String(args["window"]).trim();
      // Own keys only: `"toString" in WINDOW_DAYS` is true.
      const isWindow = Object.hasOwn(WINDOW_DAYS, window);
      if (name === "" && !isWindow) return { found: 0, reason: "need_name_or_window" };

      // A name the calendar does not hold needs no place. "When is Easter" is
      // not worth asking somebody which city they are in first.
      const matches = name === "" ? [] : findByName(name);
      if (name !== "" && matches.length === 0) {
        return { asked_for: name, found: 0, reason: "not_in_calendar" };
      }

      const own = ownReading(matches, deps);
      const resolved = resolvePlace(args, ctx.host.timezone(), deps);
      let at: Where;
      if ("where" in resolved) {
        at = resolved.where;
      } else if (
        resolved.miss["reason"] === "need_place" &&
        isPlaceFree(name === "" ? null : own, deps)
      ) {
        at = india(deps);
      } else {
        return { found: 0, ...resolved.miss };
      }
      const today = civilDateOf(new Date(deps.now()), at.timezone);

      if (name !== "") return byName(name, own, today, at);

      const { calendar, timezone, place } = at;
      const to = addDays(today, WINDOW_DAYS[window as FestivalWindow] - 1);
      const list = calendar.between(today, to, timezone).filter((o) => isOffered(o, deps));
      return {
        place,
        window,
        from: civilDateKey(today),
        to: civilDateKey(to),
        found: list.length,
        ...(list.length === 0 ? { reason: "nothing_in_window" } : {}),
        festivals: list.map((o) => describeObservance(o, today)),
      };
    },
  };
}

/**
 * A name more than one tradition keeps, answered with the household's reading.
 *
 * Jains keep Diwali as Mahavir's nirvana, so "Diwali" names two rows. MEASURED
 * on sarvam-105b-conversations: handed both, the model told a Hindu and Sikh
 * household "there is also Mahavir Nirvana on the same day" in five runs of
 * five — offering a festival nobody asked about, which is exactly what
 * PANCHANG_TRADITIONS exists to prevent. Another tradition's row is still the
 * answer when it is the ONLY thing the name means: "Guru Nanak Jayanti" gets a
 * date from any household.
 */
function ownReading(matches: readonly NameMatch[], deps: PanchangDeps): readonly NameMatch[] {
  const kept = matches.filter((m) => m.row.traditions.some((t) => deps.traditions.includes(t)));
  return kept.length > 0 ? kept : matches;
}

function byName(
  name: string,
  matches: readonly NameMatch[],
  today: CivilDate,
  { calendar, timezone, place }: Where,
): Record<string, unknown> {
  const results: Record<string, unknown>[] = [];
  for (const match of matches) {
    if (match.kind === "recurring") {
      const horizon = addDays(today, RECURRING_HORIZON_DAYS);
      const days = recurringBetween(match.row, today, horizon, calendar.place(timezone));
      // The next two: "the next Ekadashi" is often really "the next one I can
      // keep", and a fortnight on is the answer to the follow-up.
      for (const d of days.slice(0, 2)) {
        results.push({
          festival: match.row.key,
          recurring: true,
          date: civilDateKey(d),
          weekday: weekday(d),
          days_away: daysBetween(today, d),
          traditions: match.row.traditions,
        });
      }
      continue;
    }

    // Next on or after today, still running today, or next year's.
    const next = [today.year, today.year + 1]
      .flatMap((y) => calendar.year(y, timezone))
      .filter((o) => o.key === match.row.key)
      .find((o) => compareCivilDates(o.lastDay ?? o.date, today) >= 0);
    if (next) results.push(describeObservance(next, today));
  }

  results.sort((a, b) => Number(a["days_away"]) - Number(b["days_away"]));
  return {
    place,
    asked_for: name,
    found: results.length,
    ...(results.length === 0 ? { reason: "not_in_calendar" } : {}),
    // Three is enough to disambiguate "Navratri" or "Sankranti" aloud; more is
    // a list, and a list is the wrong shape for a spoken answer.
    matches: results.slice(0, 3),
  };
}
