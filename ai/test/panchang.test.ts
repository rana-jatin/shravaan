/**
 * The panchang against what was actually printed.
 *
 * EVERY EXPECTED VALUE HERE WAS READ OFF A PUBLISHED CALENDAR, not worked out
 * by hand: Drik Panchang's day pages and festival lists for New Delhi, Chennai,
 * Kochi, Kolkata and Bhubaneswar, Drik's Jain calendar, and the Golden Temple's
 * Nanakshahi calendar for Sikh dates. Muslim dates are the one exception to
 * "printed": they are days India KEPT, read off reports of the moon-sighting
 * announcement or of the day itself, because a printed Islamic calendar is only
 * a prediction (docs/adr/0013-muslim-festivals.md). Read in September 2026. A
 * failure here means this code and a published date disagree, and the published
 * one is what a family will be keeping.
 *
 * Times are compared to within 90 seconds. Drik prints whole minutes, so its
 * 06:05 is anything from 06:04:30 to 06:05:30, and the search here resolves
 * to about a second.
 *
 * The festival cases cost about half a second per city-year, so each is
 * computed once and shared.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FESTIVALS } from "../src/domain/panchang/festivals.ts";
import { addDays, panchangFor, type DayPanchang } from "../src/domain/panchang/day.ts";
import { civilDateKey, festivalsInYear, type Observance } from "../src/domain/panchang/resolve.ts";
import type { Place } from "../src/domain/panchang/astro.ts";
import type { Interval } from "../src/domain/panchang/muhurta.ts";

const IST = "Asia/Kolkata";
const CITIES = {
  delhi: { latitude: 28.635556, longitude: 77.224444, timezone: IST },
  chennai: { latitude: 13.087778, longitude: 80.278333, timezone: IST, elevation: 14 },
  kochi: { latitude: 9.939722, longitude: 76.26, timezone: IST },
  kolkata: { latitude: 22.5697, longitude: 88.3697, timezone: IST },
  bhubaneswar: { latitude: 20.2724, longitude: 85.8338, timezone: IST },
  amritsar: { latitude: 31.634, longitude: 74.8723, timezone: IST },
} satisfies Record<string, Place>;
type City = keyof typeof CITIES;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** "2026-09-13 06:05" in IST, as an instant. */
const at = (local: string): Date => new Date(`${local.replace(" ", "T")}:00+05:30`);

function near(actual: Date | null | undefined, local: string, what: string): void {
  assert.ok(actual, `${what}: missing`);
  const off = Math.abs(actual.getTime() - at(local).getTime()) / 1000;
  assert.ok(off <= 90, `${what}: expected ${local}, got ${actual.toISOString()} (${off}s off)`);
}

function span(actual: Interval | null, from: string, to: string, what: string): void {
  assert.ok(actual, `${what}: missing`);
  near(actual.start, from, `${what} start`);
  near(actual.end, to, `${what} end`);
}

const days = new Map<string, DayPanchang>();
function day(city: City, date: string): DayPanchang {
  const k = `${city} ${date}`;
  let p = days.get(k);
  if (!p) {
    const [year, month, d] = date.split("-").map(Number) as [number, number, number];
    p = panchangFor({ year, month, day: d }, CITIES[city]);
    days.set(k, p);
  }
  return p;
}

const years = new Map<string, Observance[]>();
function festivals(city: City, year: number): Observance[] {
  const k = `${city} ${year}`;
  let list = years.get(k);
  if (!list) {
    list = festivalsInYear(year, CITIES[city]);
    years.set(k, list);
  }
  return list;
}

// ─── One day ─────────────────────────────────────────────────────────────────

describe("day panchang, New Delhi, Sunday 13 September 2026", () => {
  const p = day("delhi", "2026-09-13");

  it("has Drik's sun and moon times", () => {
    near(p.sunrise, "2026-09-13 06:05", "sunrise");
    near(p.sunset, "2026-09-13 18:29", "sunset");
    near(p.moonrise, "2026-09-13 08:06", "moonrise");
    near(p.moonset, "2026-09-13 19:31", "moonset");
  });

  it("has Drik's five limbs, with their end times", () => {
    assert.equal(p.vara, "ravivara");
    assert.deepEqual(
      p.tithi.map((t) => `${t.paksha} ${t.name}`),
      ["shukla dwitiya", "shukla tritiya"],
    );
    near(p.tithi[0]!.end, "2026-09-13 07:08", "dwitiya end");
    assert.equal(p.nakshatra[0]!.name, "hasta");
    near(p.nakshatra[0]!.end, "2026-09-13 13:07", "hasta end");
    assert.equal(p.nakshatra[1]!.name, "chitra");
    assert.equal(p.yoga[0]!.name, "shukla");
    near(p.yoga[0]!.end, "2026-09-13 13:43", "shukla yoga end");
    assert.equal(p.yoga[1]!.name, "brahma");
    assert.equal(p.karana[0]!.name, "kaulava");
    near(p.karana[0]!.end, "2026-09-13 07:08", "kaulava end");
    assert.equal(p.karana[1]!.name, "taitila");
    near(p.karana[1]!.end, "2026-09-13 19:02", "taitila end");
  });

  it("has Drik's month, samvat and signs", () => {
    assert.deepEqual(p.month, { amanta: "bhadrapada", purnimanta: "bhadrapada", adhika: false });
    assert.deepEqual(p.samvat, {
      vikram: 2083,
      shaka: 1948,
      vikramSamvatsara: "siddharthi",
      shakaSamvatsara: "parabhava",
    });
    assert.equal(p.sunRashi.name, "simha");
    assert.equal(p.moonRashi[0]!.name, "kanya");
    near(p.moonRashi[0]!.end, "2026-09-14 01:26", "moon leaves kanya");
  });

  it("has Drik's muhurats", () => {
    const m = p.muhurat;
    span(m.brahma, "2026-09-13 04:32", "2026-09-13 05:19", "brahma");
    span(m.pratahSandhya, "2026-09-13 04:55", "2026-09-13 06:05", "pratah sandhya");
    span(m.abhijit, "2026-09-13 11:52", "2026-09-13 12:42", "abhijit");
    span(m.vijaya, "2026-09-13 14:21", "2026-09-13 15:10", "vijaya");
    span(m.sayahnaSandhya, "2026-09-13 18:29", "2026-09-13 19:38", "sayahna sandhya");
    span(m.nishita, "2026-09-13 23:54", "2026-09-14 00:40", "nishita");
    span(m.rahuKalam, "2026-09-13 16:56", "2026-09-13 18:29", "rahu");
    span(m.yamaganda, "2026-09-13 12:17", "2026-09-13 13:50", "yamaganda");
    span(m.gulikaKalam, "2026-09-13 15:23", "2026-09-13 16:56", "gulika");
    assert.equal(m.durMuhurtam.length, 1);
    span(m.durMuhurtam[0]!, "2026-09-13 16:50", "2026-09-13 17:39", "dur muhurtam");
  });

  it("has Drik's choghadiya", () => {
    const { day: d, night: n } = p.muhurat.choghadiya;
    assert.deepEqual(
      d.map((s) => s.name),
      ["udveg", "char", "labh", "amrit", "kaal", "shubh", "rog", "udveg"],
    );
    assert.deepEqual(
      n.map((s) => s.name),
      ["shubh", "amrit", "char", "rog", "kaal", "labh", "udveg", "shubh"],
    );
    near(d[3]!.start, "2026-09-13 10:44", "amrit start");
    near(n[4]!.start, "2026-09-14 00:17", "night kaal start");
  });
});

describe("day panchang, other places and seasons", () => {
  it("Chennai, Wednesday 14 January 2026: no Abhijit, moonrise after midnight", () => {
    const p = day("chennai", "2026-01-14");
    near(p.sunrise, "2026-01-14 06:35", "sunrise");
    near(p.sunset, "2026-01-14 18:01", "sunset");
    near(p.moonrise, "2026-01-15 03:38", "moonrise");
    near(p.moonset, "2026-01-14 14:09", "moonset");
    assert.equal(p.tithi[0]!.name, "ekadashi");
    near(p.tithi[0]!.end, "2026-01-14 17:52", "ekadashi end");
    near(p.nakshatra[0]!.end, "2026-01-15 03:03", "anuradha end");
    near(p.yoga[0]!.end, "2026-01-14 19:56", "ganda end");
    assert.deepEqual(p.month, { amanta: "pausha", purnimanta: "magha", adhika: false });
    assert.equal(p.samvat.vikram, 2082);
    assert.equal(p.samvat.shaka, 1947);
    assert.equal(p.samvat.vikramSamvatsara, "kalayukti");
    assert.equal(p.samvat.shakaSamvatsara, "vishvavasu");
    assert.equal(p.muhurat.abhijit, null);
    span(p.muhurat.brahma, "2026-01-14 04:54", "2026-01-14 05:45", "brahma");
    span(p.muhurat.vijaya, "2026-01-14 14:12", "2026-01-14 14:58", "vijaya");
    span(p.muhurat.nishita, "2026-01-14 23:53", "2026-01-15 00:43", "nishita");
    span(p.muhurat.rahuKalam, "2026-01-14 12:18", "2026-01-14 13:44", "rahu");
    span(p.muhurat.durMuhurtam[0]!, "2026-01-14 11:55", "2026-01-14 12:41", "dur muhurtam");
  });

  it("New Delhi, Diwali 2025: the month is named both ways", () => {
    const p = day("delhi", "2025-10-20");
    assert.deepEqual(p.month, { amanta: "ashvin", purnimanta: "kartika", adhika: false });
    near(p.tithi[0]!.end, "2025-10-20 15:44", "chaturdashi end");
    assert.deepEqual(
      p.karana.map((k) => k.name),
      ["shakuni", "chatushpada", "naga"],
    );
    near(p.moonrise, "2025-10-21 06:11", "moonrise");
    span(p.muhurat.sayahnaSandhya, "2025-10-20 17:46", "2025-10-20 19:02", "sayahna");
    span(p.muhurat.durMuhurtam[0]!, "2025-10-20 12:28", "2025-10-20 13:14", "dur muhurtam");
  });

  it("New Delhi, September 2026: Dur Muhurtam and the eighths on every other weekday", () => {
    const cases: [string, [string, string][], string, string, string][] = [
      ["2026-09-15", [["08:34", "09:23"]], "15:21", "09:11", "12:16"], // Tuesday
      [
        "2026-09-17",
        [
          ["10:13", "11:02"],
          ["15:07", "15:57"],
        ],
        "13:48",
        "06:07",
        "09:11",
      ], // Thursday
      [
        "2026-09-18",
        [
          ["08:34", "09:23"],
          ["12:40", "13:29"],
        ],
        "10:43",
        "15:19",
        "07:39",
      ], // Friday
      [
        "2026-09-19",
        [
          ["06:08", "06:57"],
          ["06:57", "07:46"],
        ],
        "09:11",
        "13:46",
        "06:08",
      ], // Saturday
    ];
    for (const [date, durs, rahu, yama, gulika] of cases) {
      const m = day("delhi", date).muhurat;
      durs.forEach(([from, to], i) =>
        span(m.durMuhurtam[i]!, `${date} ${from}`, `${date} ${to}`, `${date} dur ${i}`),
      );
      near(m.rahuKalam.start, `${date} ${rahu}`, `${date} rahu`);
      near(m.yamaganda.start, `${date} ${yama}`, `${date} yamaganda`);
      near(m.gulikaKalam.start, `${date} ${gulika}`, `${date} gulika`);
    }
  });
});

// ─── Festivals ───────────────────────────────────────────────────────────────

/** [city, date, festival key]. Grouped by where the date was published. */
const GOLDEN: [City, string, string][] = [
  // Drik Panchang, Hindu calendar, New Delhi — every row it lists that this table has.
  ...(
    [
      ["2025-01-14", "makar_sankranti"],
      ["2025-01-14", "pongal"],
      ["2025-02-02", "vasant_panchami"],
      ["2025-02-26", "maha_shivaratri"],
      ["2025-03-13", "holika_dahan"],
      ["2025-03-14", "holi"],
      ["2025-03-30", "ugadi"],
      ["2025-03-30", "gudi_padwa"],
      ["2025-03-30", "chaitra_navratri"],
      ["2025-04-06", "rama_navami"],
      ["2025-04-12", "hanuman_jayanti"],
      ["2025-04-30", "akshaya_tritiya"],
      ["2025-05-26", "vat_savitri_amavasya"],
      ["2025-06-05", "ganga_dussehra"],
      ["2025-06-06", "nirjala_ekadashi"],
      ["2025-06-10", "vat_purnima"],
      ["2025-06-27", "rath_yatra"],
      ["2025-07-06", "devshayani_ekadashi"],
      ["2025-07-10", "guru_purnima"],
      ["2025-07-27", "hariyali_teej"],
      ["2025-07-29", "nag_panchami"],
      ["2025-08-09", "raksha_bandhan"],
      ["2025-08-15", "krishna_janmashtami"],
      ["2025-08-26", "hartalika_teej"],
      ["2025-08-27", "ganesh_chaturthi"],
      ["2025-09-05", "onam"],
      ["2025-09-06", "anant_chaturdashi"],
      ["2025-09-21", "mahalaya_amavasya"],
      ["2025-09-22", "sharad_navratri"],
      ["2025-09-30", "durga_ashtami"],
      ["2025-10-01", "maha_navami"],
      ["2025-10-02", "vijayadashami"],
      ["2025-10-06", "sharad_purnima"],
      ["2025-10-10", "karwa_chauth"],
      ["2025-10-18", "dhanteras"],
      ["2025-10-20", "naraka_chaturdashi"],
      ["2025-10-20", "diwali"],
      ["2025-10-22", "govardhan_puja"],
      ["2025-10-23", "bhai_dooj"],
      ["2025-10-27", "chhath_puja"],
      ["2025-11-01", "prabodhini_ekadashi"],
      ["2025-11-05", "kartik_purnima"],
      ["2025-12-01", "gita_jayanti"],
      ["2025-12-04", "dattatreya_jayanti"],
      ["2026-01-14", "makar_sankranti"],
      ["2026-01-14", "pongal"],
      ["2026-01-23", "vasant_panchami"],
      ["2026-02-15", "maha_shivaratri"],
      ["2026-03-03", "holika_dahan"],
      ["2026-03-04", "holi"],
      ["2026-03-19", "ugadi"],
      ["2026-03-19", "gudi_padwa"],
      ["2026-03-19", "chaitra_navratri"],
      ["2026-03-26", "rama_navami"],
      ["2026-04-02", "hanuman_jayanti"],
      ["2026-04-19", "akshaya_tritiya"],
      ["2026-05-16", "vat_savitri_amavasya"],
      ["2026-05-25", "ganga_dussehra"],
      ["2026-06-25", "nirjala_ekadashi"],
      ["2026-06-29", "vat_purnima"],
      ["2026-07-16", "rath_yatra"],
      ["2026-07-25", "devshayani_ekadashi"],
      ["2026-07-29", "guru_purnima"],
      ["2026-08-15", "hariyali_teej"],
      ["2026-08-17", "nag_panchami"],
      ["2026-08-26", "onam"],
      ["2026-08-28", "raksha_bandhan"],
      ["2026-09-04", "krishna_janmashtami"],
      ["2026-09-14", "hartalika_teej"],
      ["2026-09-14", "ganesh_chaturthi"],
      ["2026-09-25", "anant_chaturdashi"],
      ["2026-10-10", "mahalaya_amavasya"],
      ["2026-10-11", "sharad_navratri"],
      ["2026-10-19", "durga_ashtami"],
      ["2026-10-19", "maha_navami"],
      ["2026-10-20", "vijayadashami"],
      ["2026-10-25", "sharad_purnima"],
      ["2026-10-29", "karwa_chauth"],
      ["2026-11-06", "dhanteras"],
      ["2026-11-08", "naraka_chaturdashi"],
      ["2026-11-08", "diwali"],
      ["2026-11-10", "govardhan_puja"],
      ["2026-11-11", "bhai_dooj"],
      ["2026-11-15", "chhath_puja"],
      ["2026-11-20", "prabodhini_ekadashi"],
      ["2026-11-24", "kartik_purnima"],
      ["2026-12-20", "gita_jayanti"],
      ["2026-12-23", "dattatreya_jayanti"],
    ] as const
  ).map(([date, key]): [City, string, string] => ["delhi", date, key]),

  // Drik Panchang, Tamil calendar, Chennai.
  ["chennai", "2025-02-11", "thaipusam"],
  ["chennai", "2026-02-01", "thaipusam"],
  ["chennai", "2025-04-14", "puthandu"],
  ["chennai", "2026-04-14", "puthandu"],
  ["chennai", "2025-12-04", "karthigai_deepam"],
  ["chennai", "2026-11-24", "karthigai_deepam"],
  ["chennai", "2025-01-10", "vaikuntha_ekadashi"],
  ["chennai", "2025-12-31", "vaikuntha_ekadashi"],
  ["chennai", "2026-12-20", "vaikuntha_ekadashi"],

  // Drik Panchang, Malayalam calendar, Kochi.
  ["kochi", "2025-04-14", "vishu"],
  ["kochi", "2026-04-15", "vishu"],
  ["kochi", "2025-09-05", "onam"],
  ["kochi", "2026-08-26", "onam"],
  ["kochi", "2025-12-03", "karthika_deepam_kerala"],
  ["kochi", "2026-11-24", "karthika_deepam_kerala"],

  // Drik Panchang, Bengali calendar, Kolkata. Durga Puja is keyed on Saptami.
  ["kolkata", "2025-04-15", "pohela_boishakh"],
  ["kolkata", "2026-04-15", "pohela_boishakh"],
  ["kolkata", "2025-09-29", "durga_puja"],
  ["kolkata", "2026-10-18", "durga_puja"],
  ["kolkata", "2025-10-02", "bijoya_dashami"],
  ["kolkata", "2026-10-21", "bijoya_dashami"],
  ["kolkata", "2025-10-20", "kali_puja"],
  ["kolkata", "2026-11-08", "kali_puja"],

  // Drik Panchang, Odia calendar, Bhubaneswar.
  ["bhubaneswar", "2025-04-14", "pana_sankranti"],
  ["bhubaneswar", "2026-04-14", "pana_sankranti"],

  // Drik Panchang, Jain calendar, New Delhi.
  ["delhi", "2025-04-10", "mahavir_janma_kalyanak"],
  ["delhi", "2026-03-31", "mahavir_janma_kalyanak"],
  ["delhi", "2025-04-04", "ayambil_oli_chaitra"],
  ["delhi", "2026-03-25", "ayambil_oli_chaitra"],
  ["delhi", "2025-09-29", "ayambil_oli_ashvin"],
  ["delhi", "2026-10-17", "ayambil_oli_ashvin"],
  ["delhi", "2025-05-07", "mahavir_kevala_jnana"],
  ["delhi", "2026-04-26", "mahavir_kevala_jnana"],
  ["delhi", "2025-08-21", "paryushana"],
  ["delhi", "2026-09-08", "paryushana"],
  ["delhi", "2025-08-28", "samvatsari"],
  ["delhi", "2026-09-15", "samvatsari"],

  // The Golden Temple's Nanakshahi calendar (SGPC), and SGPC dates for 2025.
  ["amritsar", "2025-04-13", "vaisakhi"],
  ["amritsar", "2026-04-14", "vaisakhi"],
  ["amritsar", "2026-06-18", "guru_arjan_dev_shaheedi_purab"],
  ["amritsar", "2026-09-12", "guru_granth_sahib_pehla_prakash_purab"],
  ["amritsar", "2026-11-08", "bandi_chhor_divas"],
  ["amritsar", "2025-11-05", "guru_nanak_gurpurab"],
  ["amritsar", "2026-11-24", "guru_nanak_gurpurab"],
  ["amritsar", "2025-11-25", "guru_tegh_bahadur_shaheedi_purab"],
  ["amritsar", "2026-12-14", "guru_tegh_bahadur_shaheedi_purab"],
  ["amritsar", "2026-12-23", "vadde_sahibzade_shaheedi"],
  ["amritsar", "2026-12-28", "chhote_sahibzade_shaheedi"],
  ["amritsar", "2025-01-06", "guru_gobind_singh_prakash_purab"],
  ["amritsar", "2025-12-27", "guru_gobind_singh_prakash_purab"],

  // Days India kept, from reports of the committees' announcements — the same
  // reports, one URL each, as scripts/hijri-criteria.ts. A Hijri date is the same
  // in every Indian city, so Delhi stands for all of them. Milad-un-Nabi 2025 is
  // not here: India kept 5 September and the rule says the 6th, which is the
  // miss test/hijri.test.ts pins by name.
  ["delhi", "2025-03-02", "ramadan"], // Jama Masjid, Lucknow's Shahi Imam: first roza
  ["delhi", "2026-02-19", "ramadan"], // announced from Jama Masjid Delhi
  ["delhi", "2025-03-31", "eid_ul_fitr"], // sighted in Lucknow, 30 March
  ["delhi", "2026-03-21", "eid_ul_fitr"], // Markazi Chand Committee: thirty rozas
  ["delhi", "2025-06-07", "eid_ul_adha"], // Shahi Imam, Fatehpuri Masjid
  ["delhi", "2026-05-28", "eid_ul_adha"], // DoPT closed Delhi's offices on the 28th
  ["delhi", "2025-06-27", "islamic_new_year"], // Nakhoda committee, Kolkata
  ["delhi", "2026-06-17", "islamic_new_year"], // Markazi Ruyate Hilal Committee New Delhi
  ["delhi", "2025-06-27", "muharram_ashra"], // the same first of Muharram
  ["delhi", "2026-06-17", "muharram_ashra"],
  ["delhi", "2025-07-06", "ashura"], // Nakhoda committee
  ["delhi", "2026-06-26", "ashura"], // Markazi Ruyate Hilal Committee New Delhi
  ["delhi", "2024-09-16", "milad_un_nabi"], // All India Radio: celebrated across the country
];

describe("festival dates against published calendars", () => {
  it("reproduces every golden date", () => {
    const misses: string[] = [];
    for (const [city, date, key] of GOLDEN) {
      const got = festivals(city, Number(date.slice(0, 4)))
        .filter((o) => o.key === key)
        .map((o) => civilDateKey(o.date));
      if (!got.includes(date)) misses.push(`${key} in ${city}: published ${date}, got ${got}`);
    }
    assert.deepEqual(misses, []);
  });

  it("pins every row that is not marked verify to at least one published date", () => {
    // The promise in festivals.ts's header, enforced: a row loses `verify`
    // by gaining a golden date here, and in no other way.
    const pinned = new Set(GOLDEN.map(([, , key]) => key));
    const unpinned = FESTIVALS.filter((f) => !f.verify && !pinned.has(f.key)).map((f) => f.key);
    assert.deepEqual(unpinned, []);
  });

  it("keeps Ganga Dussehra in 2026's adhika month and Nirjala Ekadashi out of it", () => {
    const list = festivals("delhi", 2026);
    const dates = (key: string) =>
      list.filter((o) => o.key === key).map((o) => civilDateKey(o.date));
    assert.deepEqual(dates("ganga_dussehra"), ["2026-05-25"]);
    assert.deepEqual(dates("nirjala_ekadashi"), ["2026-06-25"]);
  });

  it("filters by tradition, so nobody hears a festival they did not ask for", () => {
    const sikh = festivalsInYear(2026, CITIES.amritsar, { traditions: ["sikh"] });
    assert.ok(sikh.length > 0);
    for (const o of sikh) assert.ok(o.traditions.includes("sikh"), o.key);
    assert.ok(!sikh.some((o) => o.key === "karwa_chauth"));
  });

  it("carries verify through, so an unchecked date cannot pass as settled", () => {
    const rishabh = festivals("delhi", 2026).find((o) => o.key === "rishabhdev_janma_kalyanak");
    assert.ok(rishabh?.verify);
  });

  it("reports a multi-day observance with its first and last day", () => {
    const pongal = festivals("chennai", 2026).find((o) => o.key === "pongal");
    assert.equal(civilDateKey(pongal!.firstDay!), "2026-01-13");
    assert.equal(civilDateKey(pongal!.lastDay!), "2026-01-16");
  });
});

describe("Muslim observances", () => {
  const delhi2026 = festivals("delhi", 2026);
  const find = (key: string) => {
    const o = delhi2026.find((x) => x.key === key);
    assert.ok(o, key);
    return o;
  };

  it("marks every Muslim date as awaiting the moon, and no other date", () => {
    for (const o of delhi2026) {
      assert.equal(Boolean(o.moonSighting), o.traditions.includes("muslim"), o.key);
    }
    // Dhu al-Hijjah 1447 was decided after a zone-B evening at Delhi.
    assert.deepEqual(find("eid_ul_adha").moonSighting, { mayBeDayEarlier: true });
    assert.deepEqual(find("eid_ul_fitr").moonSighting, { mayBeDayEarlier: false });
  });

  it("keeps Ramadan from the first roza to the day before Eid", () => {
    // 2026: first roza 19 February, thirty rozas, Eid on 21 March.
    const ramadan = find("ramadan");
    assert.equal(civilDateKey(ramadan.firstDay!), "2026-02-19");
    assert.equal(civilDateKey(ramadan.lastDay!), "2026-03-20");
    assert.equal(
      civilDateKey(addDays(ramadan.lastDay!, 1)),
      civilDateKey(find("eid_ul_fitr").date),
    );
  });

  it("dates a night by the evening that opens it", () => {
    // The 27th night of Ramadan is the evening of the 26th day.
    const ramadan = find("ramadan");
    assert.equal(civilDateKey(find("shab_e_qadr").date), civilDateKey(addDays(ramadan.date, 25)));
  });

  it("is the same in every city, because India keeps one Hijri calendar", () => {
    const chennai = festivals("chennai", 2026).filter((o) => o.traditions.includes("muslim"));
    const delhi = delhi2026.filter((o) => o.traditions.includes("muslim"));
    assert.deepEqual(
      chennai.map((o) => `${o.key} ${civilDateKey(o.date)}`),
      delhi.map((o) => `${o.key} ${civilDateKey(o.date)}`),
    );
  });

  it("gives Bakrid its three days of qurbani and the Shia Ashra its ten", () => {
    const bakrid = find("eid_ul_adha");
    assert.equal(civilDateKey(bakrid.lastDay!), "2026-05-30");
    const ashra = find("muharram_ashra");
    assert.equal(civilDateKey(ashra.lastDay!), civilDateKey(find("ashura").date));
  });
});
