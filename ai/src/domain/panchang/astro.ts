/**
 * Where the Sun and Moon are, in the frame a panchang uses.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY A LIBRARY IN `domain/`. The layering rule is "no I/O, no clients, no
 * config", and `astronomy-engine` is none of those: it is arithmetic on a date,
 * with no network, no files and no global state. It is MIT-licensed, which is
 * the reason it was chosen over Swiss Ephemeris (AGPL or a paid licence). Its
 * lunar theory is good to well under an arcminute, which is about two minutes
 * of time on a nakshatra boundary — inside the rounding every printed panchang
 * does.
 *
 * TROPICAL IN, SIDEREAL OUT. The library reports longitudes against the moving
 * equinox. A panchang measures them against the stars, so the ayanamsa is
 * subtracted. Tithi and karana never need it — both depend on Moon minus Sun,
 * and the ayanamsa cancels — but nakshatra, yoga, rashi and sankranti do.
 *
 * LAHIRI, because it is the Government of India's standard (the Calendar Reform
 * Committee, 1955) and what Drik Panchang uses by default. Reproduced here the
 * way Swiss Ephemeris defines it: 23.245524743° at its 1956 epoch, carried
 * forward by general precession in longitude. The library's longitudes are
 * TRUE (they include nutation), so nutation in longitude is taken off as well —
 * leaving it in moves a sankranti by up to seven minutes, which is enough to
 * put Pongal on the wrong day when the ingress is near sunset.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  Body,
  EclipticGeoMoon,
  MakeTime,
  Observer,
  SearchAltitude,
  SearchRiseSet,
  SunPosition,
  e_tilt,
} from "astronomy-engine";

export type Place = {
  latitude: number;
  longitude: number;
  /** IANA zone. Every civil date in this module is a date in this zone. */
  timezone: string;
  /** Metres. Matters by seconds, not minutes; defaults to sea level. */
  elevation?: number;
};

const DAY_MS = 86_400_000;
const J2000_TT_JD = 2451545.0;
const LAHIRI_EPOCH_JD = 2435553.5;
const LAHIRI_AT_EPOCH = 23.245524743;

function norm360(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** General precession in longitude since J2000, arcseconds (IAU 2006, to T²). */
function precessionArcsec(centuries: number): number {
  return 5028.796195 * centuries + 1.1054348 * centuries * centuries;
}

/** Mean Lahiri ayanamsa, degrees. */
export function lahiriAyanamsa(instant: Date): number {
  const t = MakeTime(instant).tt / 36525;
  const t0 = (LAHIRI_EPOCH_JD - J2000_TT_JD) / 36525;
  return LAHIRI_AT_EPOCH + (precessionArcsec(t) - precessionArcsec(t0)) / 3600;
}

/** Apparent tropical longitudes of date, degrees. */
function tropical(instant: Date): { sun: number; moon: number; dpsi: number } {
  const time = MakeTime(instant);
  return {
    sun: SunPosition(time).elon,
    moon: EclipticGeoMoon(time).lon,
    dpsi: e_tilt(time).dpsi / 3600,
  };
}

/** Moon minus Sun, [0, 360). Tithi and karana are read from this. */
export function elongation(instant: Date): number {
  const { sun, moon } = tropical(instant);
  return norm360(moon - sun);
}

/** Sidereal (Lahiri) longitude of the Sun, [0, 360). */
export function sunSidereal(instant: Date): number {
  const { sun, dpsi } = tropical(instant);
  return norm360(sun - dpsi - lahiriAyanamsa(instant));
}

/** Sidereal (Lahiri) longitude of the Moon, [0, 360). */
export function moonSidereal(instant: Date): number {
  const { moon, dpsi } = tropical(instant);
  return norm360(moon - dpsi - lahiriAyanamsa(instant));
}

/** Sun plus Moon, sidereal, [0, 360). Yoga is read from this. */
export function yogaAngle(instant: Date): number {
  const { sun, moon, dpsi } = tropical(instant);
  const ayanamsa = lahiriAyanamsa(instant) + dpsi;
  return norm360(sun - ayanamsa + (moon - ayanamsa));
}

/**
 * The instant an ever-increasing angle next reaches `target`, searching
 * forward (`direction` 1) or back (-1) no further than `maxDays`.
 *
 * Scans in `stepDays` and bisects the step that crosses. The signed distance is
 * wrapped to (-180, 180], which jumps from +180 to -180 half a cycle away from
 * the target; that jump runs the opposite way to a real crossing, so it is
 * never mistaken for one. The only requirement is that the angle moves well
 * under 180° in ONE step — the Moon's 15°/day and a quarter-day step leave
 * plenty of room.
 */
export function findCrossing(
  angle: (instant: Date) => number,
  target: number,
  from: Date,
  direction: 1 | -1,
  maxDays: number,
  stepDays: number,
): Date | null {
  const signed = (instant: Date): number => {
    const d = norm360(angle(instant) - target);
    return d > 180 ? d - 360 : d;
  };

  let a = from.getTime();
  let fa = signed(from);
  const limit = a + direction * maxDays * DAY_MS;
  const step = direction * stepDays * DAY_MS;

  while (direction === 1 ? a < limit : a > limit) {
    const b = direction === 1 ? Math.min(a + step, limit) : Math.max(a + step, limit);
    const fb = signed(new Date(b));
    const crossed = direction === 1 ? fa < 0 && fb >= 0 : fa >= 0 && fb < 0;
    if (crossed) {
      let lo = Math.min(a, b);
      let hi = Math.max(a, b);
      // A second is finer than any panchang prints; forty halvings of a
      // six-hour step get there with room to spare.
      while (hi - lo > 1000) {
        const mid = (lo + hi) / 2;
        if (signed(new Date(mid)) < 0) lo = mid;
        else hi = mid;
      }
      return new Date(hi);
    }
    a = b;
    fa = fb;
  }
  return null;
}

function observer(place: Place): Observer {
  return new Observer(place.latitude, place.longitude, place.elevation ?? 0);
}

/**
 * Next rise (`direction` 1) or set (-1) of a body after `from`, within a day
 * and a half. Null only for the Moon, which skips a rise or a set about once a
 * month.
 *
 * ⚠ THE TWO BODIES ARE DEFINED DIFFERENTLY, ON PURPOSE, AND IT WAS MEASURED.
 *
 * Sun: the upper limb with standard refraction — what a person means by
 * sunrise, and what Drik Panchang prints. Against Drik for New Delhi and
 * Chennai, on three dates, every sunrise and sunset agreed to the rounded
 * minute (06:04:57 is Drik's 06:05).
 *
 * Moon: the topocentric CENTRE crossing the geometric horizon, no refraction.
 * The upper-limb-with-refraction definition rose four minutes early and set
 * four minutes late against Drik on all three dates; this one matched every
 * moonset to the minute. The visible limb is the better astronomy, but
 * Karwa Chauth is broken at the moonrise the family's calendar prints, and a
 * companion four minutes ahead of it is the one that is wrong.
 */
export function riseSet(
  body: "sun" | "moon",
  place: Place,
  direction: 1 | -1,
  from: Date,
  limitDays = 1.5,
): Date | null {
  const found =
    body === "sun"
      ? SearchRiseSet(Body.Sun, observer(place), direction, from, limitDays)
      : SearchAltitude(Body.Moon, observer(place), direction, from, limitDays, 0);
  return found ? found.date : null;
}
