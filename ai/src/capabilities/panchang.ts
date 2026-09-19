/**
 * The panchang and the festival calendar — Hindu, Sikh, Jain and Muslim.
 *
 * HALF-CONFIGURED, AND WHICH HALF MATTERS. The almanac needs a place: sunrise
 * decides the day's tithi. A deployment that names the person's home gets
 * answers for it without a question; one that names no home still registers,
 * and the tools tell the model to ASK which city the person is in, resolved
 * against an offline table of Indian cities (domain/places.ts). One coordinate
 * without the other, or one out of range, is a typo rather than a choice, and
 * the capability does not register at all. The festival list needs
 * traditions as well: without them `get_panchang` still registers and
 * `find_festival` does not, because a festival tool with nobody's festivals in
 * it would either offer everyone's or offer nothing.
 *
 * UNUSABLE VALUES ARE LOGGED, NOT THROWN. A mistyped region costs that region's
 * festivals and says so at boot; it does not cost the companion. Out-of-range
 * coordinates cost the capability, for the same reason missing ones do.
 *
 * A MUSLIM SECT IS NAMED OR ABSENT, NEVER GUESSED. `PANCHANG_MUSLIM_SECT` means
 * something only beside `muslim` in the traditions, and chooses among Muslim
 * rows only. Unset, a Muslim household is offered what Sunni and Shia
 * households both keep; a mistyped value is dropped to that same set and says
 * so, because offering less is the recoverable direction — a Sunni household
 * offered Shia mourning days, or the reverse, has been told something about
 * itself. See ADR 0013.
 *
 * UNCONFIRMED ROWS ARE NAMED AT BOOT. A festival whose rule has never been
 * matched to a published date (`verify` in domain/panchang/festivals.ts) is
 * still answered, marked unconfirmed so the model hedges — and the operator is
 * told which of them this deployment will offer, the way unreviewed spoken copy
 * is reported, so "not yet checked" is a list somebody can work through.
 *
 * THE YEAR CACHE IS WARMED AFTER BOOT, one year per tick, so the first person
 * to ask when Diwali is does not wait 400 ms for the arithmetic — and nothing
 * warms at all until the event loop is free.
 */

import {
  FESTIVALS,
  MUSLIM_SECTS,
  REGIONS,
  TRADITIONS,
  type MuslimSect,
  type Region,
  type Tradition,
} from "../domain/panchang/festivals.ts";
import { civilDateOf } from "../domain/panchang/day.ts";
import {
  PlaceCalendars,
  createFindFestival,
  createGetPanchang,
  offers,
  type MonthNames,
  type PanchangDeps,
} from "../tools/panchang.ts";
import type { Capability, CapabilityReport } from "./types.ts";

/** Split a configured list into the values this build knows and the rest. */
function known<T extends string>(values: readonly string[], allowed: readonly T[]) {
  const ok = values.filter((v): v is T => (allowed as readonly string[]).includes(v));
  return { ok: [...new Set(ok)], unknown: values.filter((v) => !ok.includes(v as T)) };
}

export const panchangCapability: Capability = {
  name: "panchang",

  isConfigured: (cfg) => cfg.panchang.enabled,

  register(registry, { cfg, log, now }): CapabilityReport {
    const { latitude, longitude } = cfg.panchang;
    const home = latitude !== null && longitude !== null ? { latitude, longitude } : null;
    const asks = latitude === null && longitude === null;
    if (!asks && (!home || Math.abs(home.latitude) > 66 || Math.abs(home.longitude) > 180)) {
      // 66°, not 90°: above the polar circles the Sun can fail to rise or set
      // for days, and a Hindu day is defined from sunrise. And ONE coordinate
      // is a half-typed home, not a choice to be asked — so it refuses rather
      // than quietly falling back to asking.
      log("error", "panchang enabled without a usable place — not registered", {
        latitude,
        longitude,
        hint:
          "set both PANCHANG_LATITUDE and PANCHANG_LONGITUDE to the person's home city, " +
          "or leave both empty and the companion asks which city",
      });
      return { name: "panchang", registered: false, tools: [], detail: { panchang: false } };
    }
    if (!home) {
      log("info", "panchang has no home place — the companion will ask which city", {
        note: "Indian cities and towns only, from an offline table; see domain/places.ts",
      });
    }

    const traditions = known<Tradition>(cfg.panchang.traditions, TRADITIONS);
    const regions = known<Region>(cfg.panchang.regions, REGIONS);
    if (traditions.unknown.length > 0) {
      log("error", "PANCHANG_TRADITIONS has values this build does not know — dropped", {
        dropped: traditions.unknown,
        known: TRADITIONS,
      });
    }
    if (regions.unknown.length > 0) {
      log("error", "PANCHANG_REGIONS has values this build does not know — dropped", {
        dropped: regions.unknown,
        known: REGIONS,
      });
    }

    let monthNames: MonthNames = "purnimanta";
    if (cfg.panchang.monthNames === "amanta" || cfg.panchang.monthNames === "purnimanta") {
      monthNames = cfg.panchang.monthNames;
    } else {
      log("error", "PANCHANG_MONTH_NAMES must be amanta or purnimanta — using purnimanta", {
        got: cfg.panchang.monthNames,
      });
    }

    const keepsMuslim = traditions.ok.includes("muslim");
    const sect = cfg.panchang.muslimSect;
    let muslimSect: MuslimSect | null = null;
    if (sect !== null && !keepsMuslim) {
      log("warn", "PANCHANG_MUSLIM_SECT is set but PANCHANG_TRADITIONS does not name muslim", {
        got: sect,
        note: "ignored: it only chooses among Muslim observances",
      });
    } else if (sect !== null) {
      const match = MUSLIM_SECTS.find((s) => s === sect);
      if (match) {
        muslimSect = match;
      } else {
        log("error", "PANCHANG_MUSLIM_SECT must be sunni or shia — dropped", {
          got: sect,
          known: MUSLIM_SECTS,
          note: "only what every Muslim household keeps is offered",
        });
      }
    } else if (keepsMuslim) {
      log("info", "no PANCHANG_MUSLIM_SECT — offering what every Muslim household keeps", {
        note: "set sunni or shia to add that sect's own observances",
      });
    }

    const calendars = new PlaceCalendars(home);
    const deps: PanchangDeps = {
      calendars,
      traditions: traditions.ok,
      regions: regions.ok,
      ...(muslimSect ? { muslimSect } : {}),
      monthNames,
      now,
    };

    const tools: string[] = [];
    const panchang = createGetPanchang(deps);
    registry.register(panchang);
    tools.push(panchang.name);

    if (traditions.ok.length > 0) {
      const festival = createFindFestival(deps);
      registry.register(festival);
      tools.push(festival.name);

      // The same test the tools apply, so a Shia-only row is not on a Sunni
      // household's list, and a row only answered when asked is on nobody's.
      const unconfirmed = FESTIVALS.filter((f) => f.verify && offers(f, deps)).map((f) => f.key);
      if (unconfirmed.length > 0) {
        log("warn", "festival dates not yet matched to a published calendar", {
          festivals: unconfirmed,
          note: "answered, but marked unconfirmed; see `verify` in domain/panchang/festivals.ts",
        });
      }
    } else {
      log("warn", "find_festival not registered: PANCHANG_TRADITIONS names no tradition", {
        known: TRADITIONS,
        note: "get_panchang is registered; nobody's festivals are offered",
      });
    }

    // Warm this year and next in the deployment's zone, one per tick, after
    // boot. A session in another zone computes its own on first use. With no
    // home there is nothing to warm: nobody knows which city will be asked.
    const timers: NodeJS.Timeout[] = [];
    const warm = calendars.home;
    if (warm) {
      const timezone = cfg.defaultTimezone;
      const thisYear = civilDateOf(new Date(now()), timezone).year;
      [thisYear, thisYear + 1].forEach((year, i) => {
        const timer = setTimeout(() => warm.year(year, timezone), 100 + i * 50);
        timer.unref();
        timers.push(timer);
      });
    }

    return {
      name: "panchang",
      registered: true,
      tools,
      detail: {
        panchang: {
          traditions: traditions.ok,
          // Only beside `muslim`: every other deployment's report reads as it did.
          ...(keepsMuslim ? { muslim_sect: muslimSect ?? "unset" } : {}),
          regions: regions.ok,
          month_names: monthNames,
          // Rounded to a tenth of a degree (about 11 km): enough for an
          // operator to see the right city, not enough to be somebody's street.
          place: home
            ? [Math.round(home.latitude * 10) / 10, Math.round(home.longitude * 10) / 10]
            : "asks",
          computed: "in-process",
        },
      },
      dispose: () => timers.forEach((t) => clearTimeout(t)),
    };
  },
};
