/**
 * get_panchang, find_festival, and the capability that decides whether either
 * exists.
 *
 * The almanac's numbers are pinned against Drik Panchang in panchang.test.ts;
 * this file is about what the MODEL is handed. Every clock here is fixed, and
 * every expected date is one that file already proves against a published
 * calendar — so a failure here is the tool's shaping or filtering, never the
 * astronomy.
 *
 * One `PlaceCalendars` (home: Delhi) is shared by every tool built in this
 * file, and one without a home by the ask-mode tests: a year of festivals is
 * ~400 ms to compute per place, and the cache is exactly what the capability
 * shares between its two tools in production.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { registerCapabilities } from "../src/capabilities/register.ts";
import { panchangCapability } from "../src/capabilities/panchang.ts";
import { FESTIVALS } from "../src/domain/panchang/festivals.ts";
import {
  PlaceCalendars,
  createFindFestival,
  createGetPanchang,
  offers,
  type PanchangDeps,
} from "../src/tools/panchang.ts";
import type { ToolSpec } from "../src/tools/registry.ts";
import { invocation, testConfig, type LogLine } from "./helpers.ts";

const DELHI = { latitude: 28.635556, longitude: 77.224444 };
const calendars = new PlaceCalendars(DELHI);

/** 09:30 in India on the given day. */
const ist = (date: string) => () => new Date(`${date}T09:30:00+05:30`).getTime();

function deps(over: Partial<PanchangDeps> = {}): PanchangDeps {
  return {
    calendars,
    traditions: ["hindu"],
    regions: [],
    monthNames: "purnimanta",
    now: ist("2026-09-13"),
    ...over,
  };
}

async function call(spec: ToolSpec, args: Record<string, unknown> = {}) {
  return spec.handler(args, invocation());
}

type Match = { festival: string; date: string; days_away: number } & Record<string, unknown>;

// ─── get_panchang ────────────────────────────────────────────────────────────

describe("get_panchang", () => {
  it("gives today's almanac in local 24-hour times, rounded as a printed one is", async () => {
    const r = await call(createGetPanchang(deps()));
    assert.equal(r["date"], "2026-09-13");
    assert.equal(r["weekday"], "Sunday");
    assert.equal(r["sunrise"], "06:05");
    assert.equal(r["sunset"], "18:29");
    assert.equal(r["vara"], "ravivara");
    // Drik prints the Dwitiya's end as 07:08; it is 07:08:3x here, so it
    // rounds either way. panchang.test.ts holds the 90-second tolerance for
    // that — this asserts the shape the model is handed.
    const tithi = r["tithi"] as { name: string; paksha: string; until: string }[];
    assert.deepEqual(
      tithi.map((t) => `${t.paksha} ${t.name}`),
      ["shukla dwitiya", "shukla tritiya"],
    );
    assert.match(tithi[0]!.until, /^07:0[89]$/);
    assert.equal(tithi[1]!.until, "07:07 next day");
    assert.equal(r["month"], "bhadrapada");
    assert.deepEqual(r["samvat"], { vikram: 2083, shaka: 1948, samvatsara: "siddharthi" });
    const m = r["muhurat"] as Record<string, unknown>;
    assert.equal(m["rahu_kalam"], "16:56 to 18:29");
    assert.equal(m["nishita"], "23:54 to 00:40 next day");
    assert.deepEqual(m["dur_muhurtam"], ["16:50 to 17:39"]);
  });

  it("leaves choghadiya out unless asked, because it is sixteen slots long", async () => {
    const tool = createGetPanchang(deps());
    assert.equal((await call(tool))["choghadiya"], undefined);

    const r = await call(tool, { include_choghadiya: true });
    const c = r["choghadiya"] as { day: { name: string; quality: string; time: string }[] };
    assert.deepEqual(c.day[0], { name: "udveg", quality: "bad", time: "06:05 to 07:38" });
    assert.equal(c.day.length, 8);
  });

  it("reads a date the model resolved, and refuses one that does not exist", async () => {
    const tool = createGetPanchang(deps());
    assert.equal((await call(tool, { date: "2026-09-14" }))["weekday"], "Monday");
    assert.deepEqual(await call(tool, { date: "2026-02-30" }), {
      found: false,
      reason: "bad_date",
      got: "2026-02-30",
    });
    assert.equal((await call(tool, { date: "next tuesday" }))["reason"], "bad_date");
  });

  it("works out today, tomorrow and yesterday itself, so the model never guesses them", async () => {
    // Measured on Sarvam: one run passed 2025-07-05 for "kal". See RELATIVE_DAYS.
    const tool = createGetPanchang(deps());
    const tomorrow = await call(tool, { date: "Tomorrow" });
    assert.equal(tomorrow["date"], "2026-09-14");
    assert.equal(tomorrow["days_from_today"], 1);
    assert.equal((await call(tool, { date: "yesterday" }))["date"], "2026-09-12");
    assert.equal((await call(tool, { date: "today" }))["days_from_today"], 0);
    // A guessed date is still answered — somebody may ask about a past day —
    // but it says how far away it is, so "kal" read against it sounds wrong.
    assert.equal((await call(tool, { date: "2025-07-05" }))["days_from_today"], -435);
  });

  it("names the month the way this deployment does", async () => {
    // Diwali 2025: the same fortnight is Kartika in Delhi and Ashvin in Pune.
    const north = await call(createGetPanchang(deps()), { date: "2025-10-20" });
    const south = await call(createGetPanchang(deps({ monthNames: "amanta" })), {
      date: "2025-10-20",
    });
    assert.equal(north["month"], "kartika");
    assert.equal(south["month"], "ashvin");
    assert.equal(south["month_convention"], "amanta");
    assert.equal(
      south["samvat"] && (south["samvat"] as { samvatsara: string }).samvatsara,
      "vishvavasu",
    );
  });

  it("says which festivals fall on the day — only the ones this household keeps", async () => {
    const hindu = await call(createGetPanchang(deps()), { date: "2026-11-08" });
    const sikh = await call(createGetPanchang(deps({ traditions: ["sikh"] })), {
      date: "2026-11-08",
    });
    const keys = (r: Record<string, unknown>) =>
      (r["festivals"] as { festival: string }[]).map((f) => f.festival);
    assert.ok(keys(hindu).includes("diwali"));
    assert.ok(!keys(hindu).includes("bandi_chhor_divas"));
    assert.deepEqual(keys(sikh), ["bandi_chhor_divas"]);
  });
});

// ─── find_festival ───────────────────────────────────────────────────────────

describe("find_festival by name", () => {
  it("finds the next one, however it is spelt", async () => {
    const tool = createFindFestival(deps());
    for (const name of ["Diwali", "Deepavali", "diwali"]) {
      const r = await call(tool, { name });
      const [first] = r["matches"] as Match[];
      assert.equal(first?.festival, "diwali", name);
      assert.equal(first?.date, "2026-11-08");
      assert.equal(first?.days_away, 56);
      assert.equal(first?.["weekday"], "Sunday");
    }
    const [shiv] = (await call(tool, { name: "shivratri" }))["matches"] as Match[];
    assert.equal(shiv?.festival, "maha_shivaratri");
    assert.equal(shiv?.date, "2027-03-06");
  });

  it("answers for any tradition when asked by name", async () => {
    // A Hindu deployment offers no Sikh festivals — but asked, it answers.
    const r = await call(createFindFestival(deps()), { name: "Guru Nanak Jayanti" });
    const [first] = r["matches"] as Match[];
    assert.equal(first?.festival, "guru_nanak_gurpurab");
    assert.equal(first?.date, "2026-11-24");
  });

  it("answers a name several traditions share with the household's own reading", async () => {
    // Jains keep Diwali as Mahavir's nirvana. Measured on Sarvam: handed both
    // rows, the model told a Hindu and Sikh household about Mahavir Nirvana in
    // five runs of five, which is offering a festival nobody asked about.
    const hindu = await call(createFindFestival(deps()), { name: "Diwali" });
    assert.deepEqual(
      (hindu["matches"] as Match[]).map((m) => m.festival),
      ["diwali"],
    );
    const jain = await call(createFindFestival(deps({ traditions: ["jain"] })), { name: "Diwali" });
    assert.deepEqual(
      (jain["matches"] as Match[]).map((m) => m.festival),
      ["mahavir_nirvana"],
    );
    const both = await call(createFindFestival(deps({ traditions: ["hindu", "jain"] })), {
      name: "Diwali",
    });
    assert.deepEqual((both["matches"] as Match[]).map((m) => m.festival).sort(), [
      "diwali",
      "mahavir_nirvana",
    ]);
  });

  it("gives the next two of a recurring day", async () => {
    // Parsva and Indira Ekadashi, as Drik prints them for New Delhi.
    const r = await call(createFindFestival(deps()), { name: "ekadasi" });
    const matches = r["matches"] as Match[];
    assert.deepEqual(
      matches.map((m) => [m.festival, m.date, m["recurring"]]),
      [
        ["ekadashi", "2026-09-22", true],
        ["ekadashi", "2026-10-06", true],
      ],
    );
  });

  it("says it does not have a festival rather than guessing one", async () => {
    const tool = createFindFestival(deps());
    for (const name of ["Easter", "Christmas", "puja"]) {
      const r = await call(tool, { name });
      assert.equal(r["found"], 0, name);
      assert.equal(r["reason"], "not_in_calendar", name);
    }
  });

  it("marks a date nobody has matched to a published calendar", async () => {
    const [maghi] = (await call(createFindFestival(deps()), { name: "Maghi" }))[
      "matches"
    ] as Match[];
    assert.equal(maghi?.["unconfirmed"], true);
    const [diwali] = (await call(createFindFestival(deps()), { name: "Diwali" }))[
      "matches"
    ] as Match[];
    assert.equal(diwali?.["unconfirmed"], undefined);
  });

  it("reports a festival still running today, not next year's", async () => {
    const tool = createFindFestival(deps({ now: ist("2026-01-15"), regions: ["tamil_nadu"] }));
    const [pongal] = (await call(tool, { name: "Pongal" }))["matches"] as Match[];
    assert.equal(pongal?.date, "2026-01-14");
    assert.equal(pongal?.["ongoing"], true);
    assert.equal(pongal?.["last_day"], "2026-01-16");
  });

  it("asks for a name or a window when given neither", async () => {
    assert.deepEqual(await call(createFindFestival(deps())), {
      found: 0,
      reason: "need_name_or_window",
    });
  });
});

describe("find_festival by window", () => {
  const keysOf = (r: Record<string, unknown>) => (r["festivals"] as Match[]).map((f) => f.festival);

  it("lists what is coming this week", async () => {
    const r = await call(createFindFestival(deps()), { window: "week" });
    assert.equal(r["from"], "2026-09-13");
    assert.equal(r["to"], "2026-09-19");
    // Hartalika Teej is the same day, but it is a North Indian and Marathi
    // observance, and this deployment named no region.
    assert.deepEqual(keysOf(r), ["ganesh_chaturthi"]);

    const north = await call(createFindFestival(deps({ regions: ["north_india"] })), {
      window: "week",
    });
    assert.deepEqual(keysOf(north), ["ganesh_chaturthi", "hartalika_teej"]);
  });

  it("offers only the traditions this deployment names", async () => {
    const sikh = createFindFestival(deps({ traditions: ["sikh"], now: ist("2026-11-01") }));
    const keys = keysOf(await call(sikh, { window: "month" }));
    assert.ok(keys.includes("bandi_chhor_divas"));
    assert.ok(keys.includes("guru_nanak_gurpurab"));
    assert.ok(!keys.includes("diwali"));
    assert.ok(!keys.includes("chhath_puja"));
  });

  it("leaves regional festivals out unless the region is named", async () => {
    const at = ist("2026-10-15");
    const delhi = keysOf(await call(createFindFestival(deps({ now: at })), { window: "month" }));
    const kolkata = keysOf(
      await call(createFindFestival(deps({ now: at, regions: ["bengal"] })), { window: "month" }),
    );
    assert.ok(!delhi.includes("durga_puja"));
    assert.ok(!delhi.includes("kali_puja"));
    assert.ok(kolkata.includes("durga_puja"));
    assert.ok(kolkata.includes("kali_puja"));
    assert.ok(delhi.includes("diwali") && kolkata.includes("diwali"));
  });

  it("says so when nothing falls in the window", async () => {
    const r = await call(
      createFindFestival(deps({ traditions: ["jain"], now: ist("2026-06-01") })),
      {
        window: "today",
      },
    );
    assert.equal(r["found"], 0);
    assert.equal(r["reason"], "nothing_in_window");
  });
});

// ─── Which place ─────────────────────────────────────────────────────────────

/** No home: the deployment that asks. Shared, so each city is computed once. */
const asking = new PlaceCalendars(null);

describe("which place the answer is for", () => {
  it("asks for a city when there is no home and none was named", async () => {
    const d = deps({ calendars: asking });
    const panchang = await call(createGetPanchang(d));
    assert.deepEqual(panchang, { found: false, reason: "need_place" });
    const festival = await call(createFindFestival(d), { name: "Diwali" });
    assert.deepEqual(festival, { found: 0, reason: "need_place" });
    const week = await call(createFindFestival(d), { window: "week" });
    assert.equal(week["reason"], "need_place");
  });

  it("does not ask where somebody is before saying a festival is not in the calendar", async () => {
    const r = await call(createFindFestival(deps({ calendars: asking })), { name: "Easter" });
    assert.equal(r["reason"], "not_in_calendar");
  });

  it("tells the model to ask only in the deployment that has no home", () => {
    const withHome = createGetPanchang(deps()).description;
    const without = createGetPanchang(deps({ calendars: asking })).description;
    assert.ok(!withHome.includes("need_place"));
    assert.ok(without.includes("need_place"));
    // Measured on Sarvam: find_festival told to "pass `city`" asked for one
    // before an Eid date. It calls first; the almanac, which always needs a
    // sunrise, keeps the sentence it was measured with.
    const festival = createFindFestival(deps({ calendars: asking })).description;
    assert.ok(festival.includes("before asking where they are"));
    assert.ok(!without.includes("before asking where they are"));
    for (const spec of [createGetPanchang(deps()), createFindFestival(deps())]) {
      assert.equal(spec.parameters.properties["city"]?.type, "string", spec.name);
      assert.ok(!(spec.parameters.required ?? []).includes("city"), spec.name);
    }
  });

  it("answers for the city named, by its old name too, in that city's sunrise", async () => {
    const d = deps({ calendars: asking, now: ist("2026-01-14") });
    const r = await call(createGetPanchang(d), { city: "Madras" });
    assert.equal(r["place"], "Chennai, Tamil Nadu");
    // The Chennai golden day in panchang.test.ts: Drik prints 06:35 and 18:01.
    assert.equal(r["sunrise"], "06:35");
    assert.equal(r["sunset"], "18:01");
  });

  it("lets a named city override home", async () => {
    const home = await call(createGetPanchang(deps()));
    const away = await call(createGetPanchang(deps()), { city: "Chennai" });
    assert.equal(home["place"], "home");
    assert.equal(home["sunrise"], "06:05");
    assert.equal(away["place"], "Chennai, Tamil Nadu");
    assert.notEqual(away["sunrise"], home["sunrise"]);
  });

  it("finds a festival for the city named", async () => {
    const r = await call(createFindFestival(deps({ calendars: asking })), {
      name: "Diwali",
      city: "Delhi",
    });
    assert.equal(r["place"], "Delhi");
    const [first] = r["matches"] as Match[];
    assert.equal(first?.date, "2026-11-08");
  });

  it("says which places it has, rather than guessing one abroad", async () => {
    const r = await call(createGetPanchang(deps()), { city: "London" });
    assert.deepEqual(r, {
      found: false,
      reason: "unknown_place",
      got: "London",
      note: "Indian cities and towns only",
    });
  });

  it("hands back both candidates when a spelling fits two places", async () => {
    const r = await call(createGetPanchang(deps()), { city: "Amrawati" });
    assert.equal(r["reason"], "ambiguous_place");
    assert.deepEqual(r["candidates"], ["Amaravati, Andhra Pradesh", "Amravati, Maharashtra"]);
  });

  it("keeps a bounded number of cities, and never evicts home", () => {
    const small = new PlaceCalendars(DELHI, 2);
    const home = small.home;
    const pune = small.forCity({ latitude: 18.5204, longitude: 73.8567 });
    small.forCity({ latitude: 13.0878, longitude: 80.2783 });
    small.forCity({ latitude: 22.5697, longitude: 88.3697 });
    assert.equal(small.cities, 2);
    assert.notEqual(small.forCity({ latitude: 18.5204, longitude: 73.8567 }), pune);
    assert.equal(small.forCity(DELHI), home);
  });
});

// ─── The capability ──────────────────────────────────────────────────────────

function wire(panchang: Record<string, unknown>, now = ist("2026-09-13")) {
  const lines: LogLine[] = [];
  const wiring = registerCapabilities(
    testConfig({ panchang: { enabled: true, ...panchang } }),
    (level, msg, extra = {}) => lines.push({ level, msg, extra }),
    { capabilities: [panchangCapability], now },
  );
  // Clears the warm-up timers, so no test leaves a year of arithmetic behind.
  wiring.dispose();
  const names = wiring.tools.all().map((t) => t.name);
  return { wiring, lines, names };
}

describe("the panchang capability", () => {
  it("is off by default, so nobody's religion is assumed", () => {
    const wiring = registerCapabilities(testConfig(), undefined, {
      capabilities: [panchangCapability],
    });
    assert.deepEqual(wiring.unconfigured, ["panchang"]);
    assert.equal(wiring.tools.all().length, 0);
  });

  it("registers without a home, and says the companion will ask which city", () => {
    const { names, lines, wiring } = wire({ traditions: ["hindu"] });
    assert.deepEqual(names, ["get_panchang", "find_festival"]);
    assert.equal(wiring.reports[0]?.registered, true);
    const detail = wiring.reports[0]?.detail["panchang"] as Record<string, unknown>;
    assert.equal(detail["place"], "asks");
    assert.ok(lines.some((l) => l.level === "info" && l.msg.includes("ask which city")));
    assert.ok(!lines.some((l) => l.level === "error"));
  });

  it("refuses half a home rather than quietly asking instead", () => {
    const { names, lines, wiring } = wire({ traditions: ["hindu"], latitude: 28.6 });
    assert.deepEqual(names, []);
    assert.equal(wiring.reports[0]?.registered, false);
    assert.ok(lines.some((l) => l.level === "error" && l.msg.includes("usable place")));
  });

  it("refuses a place where the Sun may not rise", () => {
    const { names } = wire({ traditions: ["hindu"], latitude: 78.2, longitude: 15.6 });
    assert.deepEqual(names, []);
  });

  it("registers the almanac alone when no tradition is named", () => {
    const { names, lines } = wire(DELHI);
    assert.deepEqual(names, ["get_panchang"]);
    assert.ok(lines.some((l) => l.level === "warn" && l.msg.includes("find_festival")));
  });

  it("registers both tools, and drops values this build does not know", () => {
    const { names, lines, wiring } = wire({
      ...DELHI,
      traditions: ["sikh", "zoroastrian"],
      regions: ["punjab", "atlantis"],
      monthNames: "solar",
    });
    assert.deepEqual(names, ["get_panchang", "find_festival"]);
    const errors = lines.filter((l) => l.level === "error").map((l) => l.msg);
    assert.equal(errors.length, 3);
    const detail = wiring.reports[0]?.detail["panchang"] as Record<string, unknown>;
    assert.deepEqual(detail["traditions"], ["sikh"]);
    assert.deepEqual(detail["regions"], ["punjab"]);
    assert.equal(detail["month_names"], "purnimanta");
    // A city, not a street.
    assert.deepEqual(detail["place"], [28.6, 77.2]);
  });

  it("names, at boot, the unconfirmed festivals it will offer", () => {
    const { lines } = wire({ ...DELHI, traditions: ["sikh"], regions: ["punjab"] });
    const warn = lines.find((l) => l.msg.includes("not yet matched"));
    const festivals = warn?.extra["festivals"] as string[];
    assert.ok(festivals.includes("maghi"));
    assert.ok(festivals.includes("hola_mohalla"));
    // Hindu-only rows are not this deployment's to report.
    assert.ok(!festivals.includes("gujarati_new_year"));
  });

  describe("PANCHANG_MUSLIM_SECT", () => {
    const detailOf = (w: ReturnType<typeof wire>) =>
      w.wiring.reports[0]?.detail["panchang"] as Record<string, unknown>;
    const unconfirmedOf = (w: ReturnType<typeof wire>) =>
      w.lines.find((l) => l.msg.includes("not yet matched"))?.extra["festivals"] as string[];
    const offeredOf = (sect: "sunni" | "shia" | undefined) =>
      FESTIVALS.filter((f) =>
        offers(f, { traditions: ["muslim"], regions: [], ...(sect ? { muslimSect: sect } : {}) }),
      )
        .map((f) => f.key)
        .sort();

    it("offers the rows .env.example says, for each sect and for none", () => {
      const shared = [
        "ashura",
        "day_of_arafah",
        "eid_ul_adha",
        "eid_ul_fitr",
        "islamic_new_year",
        "ramadan",
        "shab_e_qadr",
      ];
      assert.deepEqual(offeredOf(undefined), shared);
      assert.deepEqual(offeredOf("sunni"), shared);
      assert.deepEqual(
        offeredOf("shia"),
        [...shared, "chehlum", "eid_e_ghadir", "muharram_ashra"].sort(),
      );
    });

    it("hands the sect to the tools, and reports it", async () => {
      const w = wire({ ...DELHI, traditions: ["muslim"], muslimSect: "shia" }, ist("2026-06-10"));
      assert.equal(detailOf(w)["muslim_sect"], "shia");
      const find = w.wiring.tools.all().find((t) => t.name === "find_festival")!;
      const month = (await call(find, { window: "month" }))["festivals"] as Match[];
      assert.ok(month.some((f) => f.festival === "muharram_ashra"));
      // Named and known: nothing to say about it beyond the report.
      assert.ok(!w.lines.some((l) => l.msg.includes("PANCHANG_MUSLIM_SECT")));
    });

    it("names at boot only the unconfirmed rows that sect is offered", () => {
      const none = unconfirmedOf(wire({ ...DELHI, traditions: ["muslim"] }));
      const shia = unconfirmedOf(wire({ ...DELHI, traditions: ["muslim"], muslimSect: "shia" }));
      assert.deepEqual(none, ["shab_e_qadr", "day_of_arafah"]);
      assert.deepEqual([...shia].sort(), [
        "chehlum",
        "day_of_arafah",
        "eid_e_ghadir",
        "shab_e_qadr",
      ]);
      // Answered when asked, but offered to nobody, so on nobody's list.
      for (const list of [none, shia]) assert.ok(!list.includes("shab_e_barat"));
    });

    it("says when no sect is named, and offers what every household keeps", () => {
      const w = wire({ ...DELHI, traditions: ["hindu", "muslim"] });
      assert.equal(detailOf(w)["muslim_sect"], "unset");
      assert.ok(w.lines.some((l) => l.level === "info" && l.msg.includes("PANCHANG_MUSLIM_SECT")));
    });

    it("drops a sect it does not know rather than guessing one", () => {
      const w = wire({ ...DELHI, traditions: ["muslim"], muslimSect: "sunnni" });
      assert.deepEqual(w.names, ["get_panchang", "find_festival"]);
      assert.equal(detailOf(w)["muslim_sect"], "unset");
      const error = w.lines.find((l) => l.level === "error");
      assert.ok(error?.msg.includes("PANCHANG_MUSLIM_SECT"), error?.msg);
    });

    it("ignores a sect without the tradition, and leaves that report as it was", () => {
      const w = wire({ ...DELHI, traditions: ["hindu"], muslimSect: "sunni" });
      assert.ok(w.lines.some((l) => l.level === "warn" && l.msg.includes("does not name muslim")));
      assert.ok(!("muslim_sect" in detailOf(w)));
      assert.ok(!("muslim_sect" in detailOf(wire({ ...DELHI, traditions: ["hindu"] }))));
    });
  });
});

describe("matching a spoken festival name", () => {
  it("bridges romanisations without letting close names collide", async () => {
    const { findByName } = await import("../src/domain/panchang/lookup.ts");
    const keys = (q: string) => findByName(q).map((m) => m.row.key);
    assert.deepEqual(keys("Shivaratri"), keys("shivratri"));
    assert.deepEqual(keys("Janmastami"), ["krishna_janmashtami"]);
    assert.deepEqual(keys("Holi"), ["holi"]);
    assert.deepEqual(keys("Hola"), ["hola_mohalla"]);
    // "Navratri" is both, and the tool sorts them by which comes next.
    assert.deepEqual(keys("Navratri").sort(), ["chaitra_navratri", "sharad_navratri"]);
    assert.deepEqual(keys("go"), []);
  });
});

// ─── Muslim households ───────────────────────────────────────────────────────

describe("find_festival and a Muslim household", () => {
  const keysOf = (r: Record<string, unknown>) => (r["festivals"] as Match[]).map((f) => f.festival);
  const muslim = (over: Partial<PanchangDeps> = {}) => deps({ traditions: ["muslim"], ...over });

  it("offers what every Muslim household keeps, and a sect's own only to that sect", async () => {
    // From 10 June 2026 a month holds the Islamic New Year (17th) and Ashura (26th).
    const at = ist("2026-06-10");
    const shared = keysOf(await call(createFindFestival(muslim({ now: at })), { window: "month" }));
    const shia = keysOf(
      await call(createFindFestival(muslim({ now: at, muslimSect: "shia" })), { window: "month" }),
    );
    assert.ok(shared.includes("islamic_new_year") && shared.includes("ashura"), `${shared}`);
    assert.ok(!shared.includes("muharram_ashra"));
    assert.ok(shia.includes("muharram_ashra"));
  });

  it("never offers what only some schools keep, and answers it when asked", async () => {
    const tool = createFindFestival(muslim({ now: ist("2026-08-20"), muslimSect: "sunni" }));
    assert.ok(!keysOf(await call(tool, { window: "week" })).includes("milad_un_nabi"));
    const [milad] = (await call(tool, { name: "Barawafat" }))["matches"] as Match[];
    assert.equal(milad?.festival, "milad_un_nabi");
    assert.equal(milad?.date, "2026-08-26");
  });

  it("keeps Muslim rows out of every other household's lists", async () => {
    // Bakrid 2026 was on 28 May.
    const hindu = await call(createFindFestival(deps({ now: ist("2026-05-25") })), {
      window: "week",
    });
    assert.ok(!keysOf(hindu).includes("eid_ul_adha"));
  });

  it("marks a Muslim date as expected, and says when it could be a day early", async () => {
    // Asked by name from a Hindu household: answered, and hedged the same way.
    const tool = createFindFestival(deps({ now: ist("2026-05-01") }));
    const [bakrid] = (await call(tool, { name: "Bakrid" }))["matches"] as Match[];
    assert.equal(bakrid?.festival, "eid_ul_adha");
    assert.equal(bakrid?.date, "2026-05-28");
    assert.equal(bakrid?.["moon_sighting"], "expected");
    assert.equal(bakrid?.["may_be_day_earlier"], true);
    const [diwali] = (await call(tool, { name: "Diwali" }))["matches"] as Match[];
    assert.equal(diwali?.["moon_sighting"], undefined);
  });

  it("says a night is a night, and a day of mourning is not a celebration", async () => {
    const tool = createFindFestival(muslim({ now: ist("2026-06-10") }));
    const [ashura] = (await call(tool, { name: "Ashura" }))["matches"] as Match[];
    assert.equal(ashura?.date, "2026-06-26");
    assert.equal(ashura?.["solemn"], true);
    const [qadr] = (await call(tool, { name: "Shab-e-Qadr" }))["matches"] as Match[];
    assert.equal(qadr?.["night"], true);
    assert.equal(qadr?.["unconfirmed"], true);
  });

  it("answers 'Eid' with both Eids, the nearer first", async () => {
    const matches = (await call(createFindFestival(muslim()), { name: "Eid" }))[
      "matches"
    ] as Match[];
    assert.deepEqual(matches.map((m) => m.festival).sort(), ["eid_ul_adha", "eid_ul_fitr"]);
    assert.ok(matches[0]!.days_away <= matches[1]!.days_away);
  });

  it("puts the day's Muslim observance in get_panchang, with the same flags", async () => {
    const r = await call(createGetPanchang(muslim()), { date: "2026-06-26" });
    const festivals = r["festivals"] as Record<string, unknown>[];
    assert.deepEqual(festivals, [{ festival: "ashura", moon_sighting: "expected", solemn: true }]);
  });

  it("dates a Muslim festival for India without asking which city", async () => {
    const tool = createFindFestival(deps({ calendars: asking, now: ist("2026-05-01") }));
    const r = await call(tool, { name: "Bakrid" });
    assert.equal(r["place"], "India");
    const [bakrid] = r["matches"] as Match[];
    assert.equal(bakrid?.date, "2026-05-28");
    // A city named is still checked: this is India's calendar, not London's.
    const abroad = await call(tool, { name: "Bakrid", city: "London" });
    assert.equal(abroad["reason"], "unknown_place");
    // And a Hindu festival still waits on a sunrise somewhere.
    assert.equal((await call(tool, { name: "Diwali" }))["reason"], "need_place");
  });

  it("lists what is coming up without a city only when every tradition is Muslim", async () => {
    const at = ist("2026-06-10");
    const only = await call(createFindFestival(muslim({ calendars: asking, now: at })), {
      window: "month",
    });
    assert.equal(only["place"], "India");
    assert.ok(keysOf(only).includes("ashura"));
    const both = createFindFestival(
      deps({ calendars: asking, now: at, traditions: ["hindu", "muslim"] }),
    );
    assert.equal((await call(both, { window: "month" }))["reason"], "need_place");
  });

  it("keeps the city-free calendar to Muslim rows", () => {
    const year = asking.india.year(2026, "Asia/Kolkata");
    assert.ok(year.length > 0);
    assert.deepEqual([...new Set(year.flatMap((o) => o.traditions))], ["muslim"]);
  });

  it("tells every household how to say a Muslim date, and get_panchang only a Muslim one", () => {
    for (const d of [deps(), muslim()]) {
      const text = createFindFestival(d).description;
      for (const word of ["Muslim", "moon_sighting", "may_be_day_earlier", "night", "solemn"]) {
        assert.ok(text.includes(word), `find_festival for ${d.traditions}: ${word}`);
      }
    }
    // A Hindu household's get_panchang never lists a Muslim day, so its copy
    // stays the one that was measured.
    assert.ok(!createGetPanchang(deps()).description.includes("moon_sighting"));
    assert.ok(createGetPanchang(muslim()).description.includes("moon_sighting"));
  });
});
