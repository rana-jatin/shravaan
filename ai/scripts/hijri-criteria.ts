/**
 * Which crescent-visibility rule, judged at New Delhi's sunset, reproduces the
 * Hijri month starts India actually kept? The measurement behind ADR 0013.
 *
 *   cd ai && node --experimental-strip-types scripts/hijri-criteria.ts
 *   cd ai && node --experimental-strip-types scripts/hijri-criteria.ts --verbose
 *
 * No network, no key. The geometry is the product's own (src/domain/hijri/), so
 * the rule the ADR chose and the rule `hijriMonthStart` runs cannot drift apart;
 * the other criteria are scored on the same numbers. test/hijri.test.ts pins the
 * product's twenty answers.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * EVERY `start` IS A DATE INDIA KEPT, NOT ONE ANYBODY PREDICTED. Each row was
 * read off a news report of a moon-sighting committee's announcement, or of the
 * day itself being observed, in September 2026 — never off a printed Islamic
 * calendar, which is somebody else's prediction and would only teach this code
 * to agree with it.
 *
 * A REPORT IS AN EVENING, AND WHERE IT WAS MADE. "Sighted, month begins on the
 * 20th" means the crescent was seen on the evening of the 19th; "not sighted,
 * Eid on the 11th" means the 29th evening was the 9th and the month ran to
 * thirty days. Those two deductions are the only ones made. A report names a
 * place only when the article does, and Indian committees accept testimony from
 * anywhere in the country — so a Hyderabad committee's sighting is judged at
 * Hyderabad, and a report that names nowhere is judged at Delhi.
 *
 * The deployment decision this serves is a single reference point, New Delhi,
 * for every Indian household. The per-city judging is here to explain the
 * misses, not to choose a place.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { SearchMoonPhase } from "astronomy-engine";

import { HIJRI_REFERENCE, hijriMonthStart } from "../src/domain/hijri/calendar.ts";
import {
  crescentOnEvening,
  odehZone,
  yallopQ,
  type Crescent,
} from "../src/domain/hijri/crescent.ts";
import type { Place } from "../src/domain/panchang/astro.ts";
import { addDays, type CivilDate } from "../src/domain/panchang/day.ts";

const VERBOSE = process.argv.includes("--verbose");

const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;

const city = (latitude: number, longitude: number, elevation: number): Place => ({
  latitude,
  longitude,
  timezone: "Asia/Kolkata",
  elevation,
});

const PLACES = {
  delhi: HIJRI_REFERENCE,
  lucknow: city(26.8467, 80.9462, 123),
  kolkata: city(22.5697, 88.3697, 9),
  mumbai: city(19.076, 72.8777, 14),
  hyderabad: city(17.385, 78.4867, 505),
  ponnani: city(10.7677, 75.9259, 5),
  srinagar: city(34.0837, 74.7973, 1585),
  kargil: city(34.5539, 76.1349, 2676),
} satisfies Record<string, Place>;
type City = keyof typeof PLACES;

type Report = { evening: string; seen: boolean; at?: City };
type Month = {
  label: string;
  year: number;
  month: number;
  start: string;
  reports: readonly Report[];
  sources: readonly string[];
};

const MONTHS: readonly Month[] = [
  {
    label: "Ramadan 1444",
    year: 1444,
    month: 9,
    start: "2023-03-24",
    reports: [{ evening: "2023-03-22", seen: false, at: "lucknow" }],
    // Markazi Chand Committee, Lucknow: not sighted 22 March, first fast 24 March.
    sources: [
      "https://www.khaleejtimes.com/ramadan/india-announces-ramadan-to-start-on-march-24-crescent-moon-not-sighted-in-country",
    ],
  },
  {
    label: "Shawwal 1444",
    year: 1444,
    month: 10,
    start: "2023-04-22",
    reports: [{ evening: "2023-04-21", seen: true }],
    sources: [
      "https://www.oneindia.com/india/eid-ul-fitr-2023-moon-sighting-india-live-india-all-set-to-celebrate-eid-updates-on-chand-raat-sh-3550709.html",
    ],
  },
  {
    label: "Dhu al-Hijjah 1444",
    year: 1444,
    month: 12,
    start: "2023-06-20",
    reports: [{ evening: "2023-06-19", seen: true }],
    sources: [
      "https://www.latestly.com/socially/lifestyle/festivals-events/bakrid-2023-date-in-india-eid-ul-adha-to-be-celebrated-on-june-29-as-dhul-hijjah-moon-sighted-5212940.html",
    ],
  },
  {
    label: "Muharram 1445",
    year: 1445,
    month: 1,
    start: "2023-07-20",
    reports: [],
    // Ashura observed across the country on 29 July.
    sources: ["https://www.newsonair.gov.in/tag/muharram-being-observed-across-country"],
  },
  {
    label: "Rabi al-Awwal 1445",
    year: 1445,
    month: 3,
    start: "2023-09-17",
    reports: [],
    // Milad-un-Nabi celebrated across the country on Thursday 28 September.
    sources: [
      "https://www.newsonair.gov.in/eid-milad-un-nabi-birthday-of-prophet-hazrat-muhammad-celebrated-in-various-parts-of-country",
    ],
  },
  {
    label: "Ramadan 1445",
    year: 1445,
    month: 9,
    start: "2024-03-12",
    reports: [{ evening: "2024-03-11", seen: true }],
    sources: [
      "https://ummid.com/news/2024/march/11-03-2024/ramadan-2024-moon-report-from-india-pakistan-bangladesh-live.html",
    ],
  },
  {
    label: "Shawwal 1445",
    year: 1445,
    month: 10,
    start: "2024-04-11",
    reports: [
      // Shahi Imam, Jama Masjid Delhi: not sighted in the country, Eid 11 April.
      { evening: "2024-04-09", seen: false, at: "delhi" },
      // Kerala Hilal Committee at Ponnani, and Kargil: sighted, Eid there 10 April.
      { evening: "2024-04-09", seen: true, at: "ponnani" },
      { evening: "2024-04-09", seen: true, at: "kargil" },
    ],
    sources: [
      "https://www.greaterkashmir.com/gk-top-news/moon-not-sighted-in-india-eid-ul-fitr-on-april-11-shahi-imam-jama-masjid-delhi/",
      "https://www.wionews.com/india-news/eid-al-fitr-2024-moon-sighted-in-kashmir-kerala-but-most-indian-muslims-to-celebrate-festival-on-april-11-709553",
    ],
  },
  {
    label: "Dhu al-Hijjah 1445",
    year: 1445,
    month: 12,
    start: "2024-06-08",
    reports: [{ evening: "2024-06-07", seen: true }],
    sources: [
      "https://www.latestly.com/lifestyle/festivals-events/bakra-eid-2024-moon-sighting-in-india-live-news-updates-on-bakrid-dhul-hijjah-crescent-eid-al-adha-date-6020833.html",
    ],
  },
  {
    label: "Muharram 1446",
    year: 1446,
    month: 1,
    start: "2024-07-08",
    // Masjid-e-Nakhoda Markazi Rooyat-e-Hilal Committee, Kolkata.
    reports: [{ evening: "2024-07-06", seen: false, at: "kolkata" }],
    sources: [
      "https://www.indiatvnews.com/lifestyle/news/muharram-2024-islamic-new-year-to-begin-from-july-8-in-india-after-moon-not-sighted-on-friday-2024-07-06-940598",
    ],
  },
  {
    label: "Rabi al-Awwal 1446",
    year: 1446,
    month: 3,
    start: "2024-09-05",
    reports: [],
    // Milad-un-Nabi celebrated across the country on 16 September.
    sources: ["https://www.newsonair.gov.in/eid-e-milad-un-nabi-celebrated-across-india"],
  },
  {
    label: "Ramadan 1446",
    year: 1446,
    month: 9,
    start: "2025-03-02",
    reports: [
      // Markazi Chand Committee, Lucknow.
      { evening: "2025-02-28", seen: false, at: "lucknow" },
      { evening: "2025-03-01", seen: true },
    ],
    sources: [
      "https://www.dnaindia.com/lifestyle/report-ramadan-2025-crescent-moon-not-sighted-today-in-india-first-roza-to-be-observed-on-3135945",
      "https://www.republicworld.com/india/ramadan-mubarak-2025-crescent-moon-sighted-in-india-first-roza-tomorrow",
    ],
  },
  {
    label: "Shawwal 1446",
    year: 1446,
    month: 10,
    start: "2025-03-31",
    reports: [{ evening: "2025-03-30", seen: true, at: "lucknow" }],
    sources: [
      "https://newsonair.gov.in/crescent-moon-for-eid-ul-fitr-sighted-in-india-confirming-celebrations-for-march-31",
    ],
  },
  {
    label: "Dhu al-Hijjah 1446",
    year: 1446,
    month: 12,
    start: "2025-05-29",
    // Shahi Imam, Fatehpuri Masjid: "clearly visible from the mosque premises".
    reports: [{ evening: "2025-05-28", seen: true, at: "delhi" }],
    sources: [
      "https://www.indiatvnews.com/news/india/crescent-moon-sighted-eid-al-adha-2025-to-be-celebrated-in-india-on-june-7-2025-05-28-992295",
    ],
  },
  {
    label: "Muharram 1447",
    year: 1447,
    month: 1,
    start: "2025-06-27",
    reports: [{ evening: "2025-06-26", seen: true, at: "kolkata" }],
    sources: [
      "https://www.indiatvnews.com/news/india/muharram-2025-islamic-new-year-to-begin-from-june-27-after-moon-sighting-in-india-masjid-e-nakhoda-markazi-rooyat-e-hilal-committee-2025-06-26-996416",
    ],
  },
  {
    label: "Rabi al-Awwal 1447",
    year: 1447,
    month: 3,
    start: "2025-08-25",
    // Majlis Ulama-e-Deccan, Hyderabad. Milad-un-Nabi kept on 5 September.
    reports: [{ evening: "2025-08-24", seen: true, at: "hyderabad" }],
    sources: [
      "https://www.oneindia.com/india/eid-e-milad-2025-rabi-ul-awwal-moon-sighted-milad-un-nabi-on-sept-5-011-7839749.html",
      "https://www.indiatvnews.com/lifestyle/events/eid-e-milad-un-nabi-2025-when-is-it-september-5-or-6-know-correct-date-significance-and-rituals-2025-09-04-1006633",
    ],
  },
  {
    label: "Ramadan 1447",
    year: 1447,
    month: 9,
    start: "2026-02-19",
    reports: [{ evening: "2026-02-18", seen: true }],
    sources: [
      "https://www.newsx.com/india/ramadan-calendar-2026-first-roza-tommorw-check-iftar-and-sehri-time-on-february-19-crescent-moon-sighted-in-delhi-hyderabad-lucknow-ramadan-2026-timetable-india-169110/amp/",
    ],
  },
  {
    label: "Shawwal 1447",
    year: 1447,
    month: 10,
    start: "2026-03-21",
    // Markazi Chand Committee, Firangi Mahal, Lucknow.
    reports: [{ evening: "2026-03-19", seen: false, at: "lucknow" }],
    sources: [
      "https://www.indiatvnews.com/lifestyle/spirituality/eid-ul-fitr-2026-india-date-eid-ul-fitr-2026-india-moon-sighting-chand-raat-2026-india-eid-2026-india-date-confirmed-2026-03-19-1034389",
    ],
  },
  {
    label: "Dhu al-Hijjah 1447",
    year: 1447,
    month: 12,
    start: "2026-05-19",
    reports: [
      { evening: "2026-05-17", seen: false },
      // "Kashmir is likely to celebrate ... on May 27, after local clerics
      // reportedly confirmed the sighting." DoPT closed Delhi on the 28th.
      { evening: "2026-05-17", seen: true, at: "srinagar" },
    ],
    sources: [
      "https://www.latestly.com/lifestyle/festivals-events/bakrid-2026-moon-sighting-update-crescent-not-sighted-eid-ul-azha-on-may-28-in-india-7434367.html",
      "https://www.goodreturns.in/news/eid-al-adha-2026-date-is-bakrid-on-may-27-or-may-28-centre-revises-holiday-after-moon-sighting-con-1510577.html",
    ],
  },
  {
    label: "Muharram 1448",
    year: 1448,
    month: 1,
    start: "2026-06-17",
    // Markazi Ruyate Hilal Committee New Delhi confirmed; sighted "in different parts of India".
    reports: [{ evening: "2026-06-16", seen: true }],
    sources: [
      "https://ummid.com/news/2026/6/16/live-muharram-1448-moon-sighting-in-india-bangladesh-today.html",
    ],
  },
  {
    label: "Rabi al-Awwal 1448",
    year: 1448,
    month: 3,
    start: "2026-08-15",
    // Sadar Majlis Ulama-e-Deccan, Hyderabad; cloudy there.
    reports: [{ evening: "2026-08-13", seen: false, at: "hyderabad" }],
    sources: [
      "https://www.siasat.com/moon-not-sighted-rabi-ul-awwal-to-begin-on-aug-15-in-hyderabad-3524275/",
    ],
  },
];

// ─── Dates ───────────────────────────────────────────────────────────────────

function parseDay(s: string): number {
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
}

const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const civilKey = (d: CivilDate): string => dayKey(Date.UTC(d.year, d.month - 1, d.day));

/** The civil date in India an instant falls on, as a UTC-midnight timestamp. */
function istDay(instant: Date): number {
  const local = new Date(instant.getTime() + IST_MS);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
}

const civil = (ms: number): CivilDate => {
  const d = new Date(ms);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
};

// ─── One evening's crescent ──────────────────────────────────────────────────

/** The product's geometry (domain/hijri/crescent.ts), plus Yallop's q to compare. */
type Evening = Crescent & { day: number; q: number | null };

function evening(day: number, conjunction: Date, at: City): Evening {
  const c = crescentOnEvening(civil(day), PLACES[at], conjunction);
  return { ...c, day, q: yallopQ(c) };
}

const lag = (e: Evening): number => e.lagMinutes ?? -Infinity;

const yallopZone = (q: number | null): string =>
  q === null
    ? "-"
    : q > 0.216
      ? "A"
      : q > -0.014
        ? "B"
        : q > -0.16
          ? "C"
          : q > -0.232
            ? "D"
            : q > -0.293
              ? "E"
              : "F";

const zone = (v: number | null): string => odehZone(v) ?? "-";

// ─── The rules under test ────────────────────────────────────────────────────

const RULES: Record<string, (e: Evening) => boolean> = {
  "Odeh A (V >= 5.65)": (e) => odehZone(e.v) === "A",
  "Odeh A-B (V >= 2)": (e) => odehZone(e.v) === "A" || odehZone(e.v) === "B",
  "Yallop A-B (q > -0.014)": (e) => e.q !== null && e.q > -0.014,
  "Yallop A-C (q > -0.160)": (e) => e.q !== null && e.q > -0.16,
  "age >= 20 h, lag >= 40 min": (e) => e.ageHours >= 20 && lag(e) >= 40,
  "age >= 24 h, lag >= 48 min": (e) => e.ageHours >= 24 && lag(e) >= 48,
  "Moon sets after Sun": (e) => e.ageHours > 0 && lag(e) > 0,
};

/** The arithmetic ("Kuwaiti") calendar: the baseline any rule has to beat. */
function tabularStart(year: number, month: number): number {
  const jd =
    Math.ceil(29.5 * (month - 1)) + (year - 1) * 354 + Math.floor((3 + 11 * year) / 30) + 1948439.5;
  return Math.round((jd - 2440587.5) * DAY_MS);
}

// ─── Run ─────────────────────────────────────────────────────────────────────

type Tally = { right: number; wrong: string[] };
const tally = (): Tally => ({ right: 0, wrong: [] });
const starts = new Map<string, Tally>();
const reportsAtPlace = new Map<string, Tally>();
for (const name of Object.keys(RULES)) {
  starts.set(name, tally());
  reportsAtPlace.set(name, tally());
}
starts.set("Tabular (Kuwaiti)", tally());
const product = tally();
const productHedged = tally();
const borderline: string[] = [];

const fmtEvening = (e: Evening): string =>
  `${dayKey(e.day)} age ${e.ageHours.toFixed(1).padStart(5)} h, lag ${
    e.lagMinutes === null ? "   -" : e.lagMinutes.toFixed(0).padStart(4)
  } min, ARCL ${e.arcl.toFixed(1).padStart(4)}°, ARCV ${e.arcvGeocentric.toFixed(1).padStart(5)}°, ` +
  `W ${e.width.toFixed(2)}′, q ${e.q === null ? "     -" : e.q.toFixed(3).padStart(6)} ${yallopZone(e.q)}, ` +
  `V ${e.v === null ? "    -" : e.v.toFixed(2).padStart(5)} ${zone(e.v)}`;

for (const m of MONTHS) {
  const start = parseDay(m.start);
  const found = SearchMoonPhase(0, new Date(start - 5 * DAY_MS), 6);
  if (!found) throw new Error(`no new moon before ${m.label}`);
  const conjunction = found.date;
  const delhi: Evening[] = [];
  for (let d = istDay(conjunction); d <= start; d += DAY_MS) {
    delhi.push(evening(d, conjunction, "delhi"));
  }

  if (VERBOSE) {
    const at = new Date(conjunction.getTime() + IST_MS).toISOString().slice(0, 16);
    console.log(`\n${m.label}: kept from ${m.start}; new moon ${at.replace("T", " ")} IST`);
    for (const e of delhi) console.log(`  ${fmtEvening(e)}`);
    for (const r of m.reports) {
      console.log(
        `  report: ${r.evening} ${r.seen ? "seen" : "not seen"} at ${r.at ?? "(unnamed)"}`,
      );
    }
  }

  for (const [name, visible] of Object.entries(RULES)) {
    // The day after the first evening the rule calls visible.
    const first = delhi.find(visible);
    const predicted = (first ?? delhi[delhi.length - 1]!).day + DAY_MS;
    const off = Math.round((predicted - start) / DAY_MS);
    const s = starts.get(name)!;
    if (off === 0) s.right++;
    else s.wrong.push(`${m.label} ${off > 0 ? "+" : ""}${off}`);

    for (const r of m.reports) {
      const e = evening(parseDay(r.evening), conjunction, r.at ?? "delhi");
      const t = reportsAtPlace.get(name)!;
      if (visible(e) === r.seen) t.right++;
      else t.wrong.push(`${r.evening} ${r.seen ? "seen" : "not seen"} at ${r.at ?? "delhi"}`);
    }
  }

  // What the product says: domain/hijri/calendar.ts, from its own new-moon count.
  const prediction = hijriMonthStart(m.year, m.month);
  const first = civilKey(prediction.first);
  const earlier = prediction.mayBeDayEarlier ? civilKey(addDays(prediction.first, -1)) : null;
  if (m.start === first) product.right++;
  else product.wrong.push(`${m.label}: kept ${m.start}, said ${first}`);
  if (m.start === first || m.start === earlier) productHedged.right++;
  else productHedged.wrong.push(`${m.label}: kept ${m.start}, said ${first}`);

  for (const e of delhi.filter((x) => odehZone(x.v) === "B")) {
    const elsewhere = (Object.keys(PLACES) as City[])
      .filter((p) => p !== "delhi")
      .map((p) => {
        const other = evening(e.day, conjunction, p);
        return `${p} ${other.v?.toFixed(2) ?? "-"} ${zone(other.v)}`;
      });
    const said = m.reports
      .filter((r) => r.evening === dayKey(e.day))
      .map((r) => `${r.seen ? "seen" : "not seen"} at ${r.at ?? "(unnamed)"}`);
    borderline.push(
      `${dayKey(e.day)} ${m.label}: Delhi V ${e.v?.toFixed(2)}; ${said.join(", ") || "no report"}` +
        `\n    ${elsewhere.join(" · ")}`,
    );
  }

  const tab = Math.round((tabularStart(m.year, m.month) - start) / DAY_MS);
  const t = starts.get("Tabular (Kuwaiti)")!;
  if (tab === 0) t.right++;
  else t.wrong.push(`${m.label} ${tab > 0 ? "+" : ""}${tab}`);
}

const line = (name: string, t: Tally, of: number): string =>
  `  ${name.padEnd(30)} ${String(t.right).padStart(2)}/${of}  ${t.wrong.join("; ")}`;

console.log(`\nMonth starts, predicted at New Delhi (${MONTHS.length} months)`);
for (const [name, t] of starts) console.log(line(name, t, MONTHS.length));
console.log(line("calendar.ts, first day", product, MONTHS.length));
console.log(line("calendar.ts, or a day earlier", productHedged, MONTHS.length));

const reportCount = MONTHS.reduce((n, m) => n + m.reports.length, 0);
console.log(`\nReports judged at the place they came from (${reportCount} reports)`);
for (const [name, t] of reportsAtPlace) console.log(line(name, t, reportCount));

console.log("\nZone-B evenings at Delhi, and the same evening elsewhere");
for (const b of borderline) console.log(`  ${b}`);
