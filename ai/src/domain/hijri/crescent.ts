/**
 * How visible a new crescent is from one place, on one evening.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ODEH'S CRITERION, BECAUSE IT IS THE ONE THAT REPRODUCED INDIA. Judged at New
 * Delhi, zone A put 19 of 20 Hijri months on the day India kept them, March 2023
 * to August 2026; Yallop's naked-eye categories managed 17, and the rule Saudi
 * Arabia's calendar resembles managed one. The table and every source are in
 * docs/adr/0013-muslim-festivals.md and scripts/hijri-criteria.ts.
 *
 *   V = ARCV − (7.1651 − 6.3226·W + 0.7319·W² − 0.1018·W³)
 *
 * ARCV is the Moon's altitude above the Sun and W the crescent's width in
 * arcminutes, both topocentric and without refraction, at Yallop's "best time":
 * sunset plus four-ninths of the lag. Odeh (2004), Experimental Astronomy 18.
 *
 * THE MOON SETS BY THE CONVENTIONAL DEFINITION HERE — upper limb, standard
 * refraction — not astro.ts's centre-on-the-horizon, which exists to match the
 * moonrise Drik prints for Karwa Chauth. Nothing here is compared with a printed
 * moonset; the lag only places the best time. This is the definition the ADR's
 * measurement ran on, and its numbers reproduce only with it.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { Body, Equator, Horizon, Observer, SearchRiseSet } from "astronomy-engine";

import type { Place } from "../panchang/astro.ts";
import { localMidnight, type CivilDate } from "../panchang/day.ts";

const AU_KM = 149_597_870.7;
const MOON_RADIUS_KM = 1737.4;
const EARTH_RADIUS_KM = 6378.14;
const DEG = Math.PI / 180;

export type Crescent = {
  sunset: Date;
  /** Hours from the new moon to sunset. Negative before it. */
  ageHours: number;
  /** Minutes from sunset to moonset. Null when no moonset follows that noon within a day. */
  lagMinutes: number | null;
  /** Separation of Sun and Moon, degrees. */
  arcl: number;
  /** Moon above Sun, topocentric and airless, degrees — Odeh's ARCV. */
  arcv: number;
  /**
   * The same with the Moon's parallax put back — Yallop's ARCV. Nothing in the
   * product reads it; scripts/hijri-criteria.ts compares against Yallop with it.
   */
  arcvGeocentric: number;
  /** Width of the lit crescent, topocentric, arcminutes. */
  width: number;
  /** Odeh's V. Null when the new moon is still to come or the Moon sets first. */
  v: number | null;
};

/**
 * A — visible to the naked eye · B — with optical aid, possibly the naked eye ·
 * C — with optical aid only · D — not visible.
 */
export type OdehZone = "A" | "B" | "C" | "D";

export function odehZone(v: number | null): OdehZone | null {
  if (v === null) return null;
  if (v >= 5.65) return "A";
  if (v >= 2) return "B";
  if (v >= -0.96) return "C";
  return "D";
}

/** Shared by Odeh and Yallop: the arc of vision a crescent of width `w` needs. */
function widthTerm(w: number): number {
  return -6.3226 * w + 0.7319 * w * w - 0.1018 * w ** 3;
}

function geometry(instant: Date, observer: Observer) {
  const s = Equator(Body.Sun, instant, observer, true, true);
  const sun = Horizon(instant, observer, s.ra, s.dec, "");
  const m = Equator(Body.Moon, instant, observer, true, true);
  const moon = Horizon(instant, observer, m.ra, m.dec, "");
  const distanceKm = m.dist * AU_KM;
  const parallax = Math.asin(EARTH_RADIUS_KM / distanceKm) / DEG;
  const cosArcl =
    Math.sin(sun.altitude * DEG) * Math.sin(moon.altitude * DEG) +
    Math.cos(sun.altitude * DEG) *
      Math.cos(moon.altitude * DEG) *
      Math.cos((sun.azimuth - moon.azimuth) * DEG);
  const arcl = Math.acos(Math.min(1, Math.max(-1, cosArcl))) / DEG;
  const semiDiameter = (Math.asin(MOON_RADIUS_KM / distanceKm) / DEG) * 60;
  return {
    arcl,
    arcv: moon.altitude - sun.altitude,
    arcvGeocentric: moon.altitude + parallax * Math.cos(moon.altitude * DEG) - sun.altitude,
    width: semiDiameter * (1 - Math.cos(arcl * DEG)),
  };
}

/** The crescent after the new moon at `newMoon`, on the evening of `date` at `place`. */
export function crescentOnEvening(date: CivilDate, place: Place, newMoon: Date): Crescent {
  const observer = new Observer(place.latitude, place.longitude, place.elevation ?? 0);
  const noon = new Date(localMidnight(date, place.timezone).getTime() + 12 * 3_600_000);
  const sunset = SearchRiseSet(Body.Sun, observer, -1, noon, 1)?.date;
  if (!sunset) throw new Error(`no sunset on ${date.year}-${date.month}-${date.day}`);
  const moonset = SearchRiseSet(Body.Moon, observer, -1, noon, 1)?.date ?? null;

  const ageHours = (sunset.getTime() - newMoon.getTime()) / 3_600_000;
  const lagMinutes = moonset ? (moonset.getTime() - sunset.getTime()) / 60_000 : null;
  const inSky = ageHours > 0 && lagMinutes !== null && lagMinutes > 0;
  const bestTime = inSky ? new Date(sunset.getTime() + (lagMinutes * 60_000 * 4) / 9) : sunset;
  const g = geometry(bestTime, observer);
  return {
    sunset,
    ageHours,
    lagMinutes,
    ...g,
    v: inSky ? g.arcv - (7.1651 + widthTerm(g.width)) : null,
  };
}

/** Yallop's q, for the measurement script. Null in the same cases as `v`. */
export function yallopQ(c: Crescent): number | null {
  return c.v === null ? null : (c.arcvGeocentric - (11.8371 + widthTerm(c.width))) / 10;
}
