/**
 * The Hijri month against the days India kept.
 *
 * EVERY `kept` DATE IS A DAY INDIA OBSERVED, read in September 2026 off a news
 * report of a moon-sighting committee's announcement or of the day itself —
 * never off a printed Islamic calendar, which is a prediction. The source for
 * each row, and the sightings behind it, are in scripts/hijri-criteria.ts; the
 * reasoning is docs/adr/0013-muslim-festivals.md.
 *
 * A failure in the first block means this code and India now disagree about a
 * month that has already happened. The miss that is known is pinned by name, so
 * a change that fixes it — or adds another — is a change somebody has to see.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HIJRI_REFERENCE,
  hijriMonthStart,
  hijriMonthsBetween,
} from "../src/domain/hijri/calendar.ts";
import { crescentOnEvening, odehZone } from "../src/domain/hijri/crescent.ts";
import type { Place } from "../src/domain/panchang/astro.ts";
import { addDays, type CivilDate } from "../src/domain/panchang/day.ts";
import { civilDateKey } from "../src/domain/panchang/resolve.ts";

/** [month, Hijri year, Hijri month, the first day India kept]. */
const KEPT: [string, number, number, string][] = [
  ["Ramadan 1444", 1444, 9, "2023-03-24"],
  ["Shawwal 1444", 1444, 10, "2023-04-22"],
  ["Dhu al-Hijjah 1444", 1444, 12, "2023-06-20"],
  ["Muharram 1445", 1445, 1, "2023-07-20"],
  ["Rabi al-Awwal 1445", 1445, 3, "2023-09-17"],
  ["Ramadan 1445", 1445, 9, "2024-03-12"],
  ["Shawwal 1445", 1445, 10, "2024-04-11"],
  ["Dhu al-Hijjah 1445", 1445, 12, "2024-06-08"],
  ["Muharram 1446", 1446, 1, "2024-07-08"],
  ["Rabi al-Awwal 1446", 1446, 3, "2024-09-05"],
  ["Ramadan 1446", 1446, 9, "2025-03-02"],
  ["Shawwal 1446", 1446, 10, "2025-03-31"],
  ["Dhu al-Hijjah 1446", 1446, 12, "2025-05-29"],
  ["Muharram 1447", 1447, 1, "2025-06-27"],
  ["Rabi al-Awwal 1447", 1447, 3, "2025-08-25"],
  ["Ramadan 1447", 1447, 9, "2026-02-19"],
  ["Shawwal 1447", 1447, 10, "2026-03-21"],
  ["Dhu al-Hijjah 1447", 1447, 12, "2026-05-19"],
  ["Muharram 1448", 1448, 1, "2026-06-17"],
  ["Rabi al-Awwal 1448", 1448, 3, "2026-08-15"],
];

const predictions = KEPT.map(([label, year, month, kept]) => ({
  label,
  kept,
  said: hijriMonthStart(year, month),
}));

const day = (s: string): CivilDate => {
  const [year, month, d] = s.split("-").map(Number) as [number, number, number];
  return { year, month, day: d };
};

const utc = (d: CivilDate): number => Date.UTC(d.year, d.month - 1, d.day);

/** The civil date in India an instant falls on, as a UTC-midnight timestamp. */
const istDay = (instant: Date): number => {
  const local = new Date(instant.getTime() + 5.5 * 3_600_000);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
};

const hyderabad: Place = {
  latitude: 17.385,
  longitude: 78.4867,
  timezone: "Asia/Kolkata",
  elevation: 505,
};

describe("Hijri month starts against the days India kept", () => {
  it("puts nineteen of twenty on the day India kept, and Rabi al-Awwal 1447 a day late", () => {
    // The known miss: a zone-B crescent at Delhi that Hyderabad, under a zone-A
    // sky, saw on 24 August 2025. See ADR 0013.
    const misses = predictions
      .filter((p) => civilDateKey(p.said.first) !== p.kept)
      .map((p) => `${p.label}: kept ${p.kept}, said ${civilDateKey(p.said.first)}`);
    assert.deepEqual(misses, ["Rabi al-Awwal 1447: kept 2025-08-25, said 2025-08-26"]);
  });

  it("covers all twenty once 'or a day earlier' is counted", () => {
    const outside = predictions.filter((p) => {
      const first = civilDateKey(p.said.first);
      const earlier = civilDateKey(addDays(p.said.first, -1));
      return p.kept !== first && !(p.said.mayBeDayEarlier && p.kept === earlier);
    });
    assert.deepEqual(
      outside.map((p) => p.label),
      [],
    );
  });

  it("says 'or a day earlier' on exactly the months decided after a zone-B evening", () => {
    assert.deepEqual(
      predictions.filter((p) => p.said.mayBeDayEarlier).map((p) => p.label),
      ["Ramadan 1444", "Muharram 1445", "Shawwal 1445", "Rabi al-Awwal 1447", "Dhu al-Hijjah 1447"],
    );
  });
});

describe("the calendar's shape", () => {
  it("keeps every month 29 or 30 days, begun two or three days after its new moon, 1400–1500 AH", () => {
    // Months are computed from their own new moons, not chained, so neither is
    // guaranteed by construction. Both are what calendar.ts's header says.
    const odd: string[] = [];
    let previous = hijriMonthStart(1400, 1);
    for (let year = 1400; year <= 1500; year++) {
      for (let month = year === 1400 ? 2 : 1; month <= 12; month++) {
        const current = hijriMonthStart(year, month);
        const length = (utc(current.first) - utc(previous.first)) / 86_400_000;
        if (length !== 29 && length !== 30)
          odd.push(`${previous.year}/${previous.month} lasts ${length}`);
        const after = (utc(current.first) - istDay(current.newMoon)) / 86_400_000;
        if (after !== 2 && after !== 3) odd.push(`${year}/${month} begins ${after} days on`);
        previous = current;
      }
    }
    assert.deepEqual(odd, []);
  });

  it("carries the count across a Hijri new year", () => {
    const last = hijriMonthStart(1447, 12);
    const next = hijriMonthStart(1448, 1);
    assert.equal(civilDateKey(next.first), "2026-06-17");
    const gap = (utc(next.first) - utc(last.first)) / 86_400_000;
    assert.ok(gap === 29 || gap === 30, `Dhu al-Hijjah 1447 is ${gap} days`);
  });

  it("lists the months that begin in a window, in order and without gaps", () => {
    const from = day("2026-01-01");
    const to = day("2026-12-31");
    const months = hijriMonthsBetween(from, to);
    assert.ok(months.length === 12 || months.length === 13, `${months.length} months`);
    for (const m of months) {
      assert.ok(utc(m.first) >= utc(from) && utc(m.first) <= utc(to), `${m.year}/${m.month}`);
    }
    const indices = months.map((m) => m.year * 12 + m.month);
    for (let i = 1; i < indices.length; i++) assert.equal(indices[i], indices[i - 1]! + 1);
    // Nothing that begins in the window is left out at either end.
    const before = hijriMonthStart(
      Math.floor((indices[0]! - 2) / 12),
      ((indices[0]! - 2) % 12) + 1,
    );
    const after = hijriMonthStart(Math.floor(indices.at(-1)! / 12), (indices.at(-1)! % 12) + 1);
    assert.ok(utc(before.first) < utc(from));
    assert.ok(utc(after.first) > utc(to));
    assert.ok(months.some((m) => m.year === 1447 && m.month === 9));
  });

  it("refuses a month that does not exist", () => {
    for (const [year, month] of [
      [1447, 0],
      [1447, 13],
      [1447, 1.5],
      [1447.5, 1],
    ] as const) {
      assert.throws(() => hijriMonthStart(year, month), RangeError, `${year}/${month}`);
    }
  });
});

describe("the crescent", () => {
  it("draws Odeh's zones where he drew them", () => {
    assert.equal(odehZone(5.65), "A");
    assert.equal(odehZone(5.64), "B");
    assert.equal(odehZone(2), "B");
    assert.equal(odehZone(1.99), "C");
    assert.equal(odehZone(-0.96), "C");
    assert.equal(odehZone(-0.97), "D");
    assert.equal(odehZone(null), null);
  });

  it("has no V before the new moon", () => {
    // Shawwal 1445's new moon was at 23:51 IST on 8 April 2024: after that sunset.
    const { newMoon } = hijriMonthStart(1445, 10);
    const c = crescentOnEvening(day("2024-04-08"), HIJRI_REFERENCE, newMoon);
    assert.ok(c.ageHours < 0);
    assert.equal(c.v, null);
  });

  it("reproduces the evening of the one miss: zone B at Delhi, zone A at Hyderabad", () => {
    // The numbers ADR 0013 quotes, to the hundredth it prints them.
    const { newMoon } = hijriMonthStart(1447, 3);
    const atDelhi = crescentOnEvening(day("2025-08-24"), HIJRI_REFERENCE, newMoon);
    const atHyderabad = crescentOnEvening(day("2025-08-24"), hyderabad, newMoon);
    assert.equal(odehZone(atDelhi.v), "B");
    assert.equal(odehZone(atHyderabad.v), "A");
    assert.ok(Math.abs(atDelhi.v! - 4.88) < 0.006, `Delhi V ${atDelhi.v}`);
    assert.ok(Math.abs(atHyderabad.v! - 6.91) < 0.006, `Hyderabad V ${atHyderabad.v}`);
  });
});
