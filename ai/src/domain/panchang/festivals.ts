/**
 * Festivals and observances — Hindu, Sikh, Jain and Muslim.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RULES, NOT DATES. Nothing in this file says "Diwali is on 8 November". A row
 * says which tithi, in which lunar month, must be in force at which part of the
 * day — and resolve.ts turns that into a civil date for a place. A table of
 * dates would be right for one year, in one city, under one convention, and
 * silently wrong everywhere else.
 *
 * A TYPED MODULE RATHER THAN A JSON ASSET, for the reason the trivia bank is
 * one: a malformed rule fails `npm run typecheck` instead of failing in front of
 * a user. See domain/games/bank.ts.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * MONTHS ARE AMANTA, ALWAYS. North India names a Krishna paksha after the NEXT
 * month (purnimanta): Janmashtami is "Bhadrapada Krishna Ashtami" in Delhi and
 * "Shravana Krishna Ashtami" in Pune, and it is the same night. One convention
 * is stored and the other is a naming step at the edge — storing both would be
 * two sources of truth that agree until the day they do not. Where a row's
 * purnimanta name is the one people know, the note says so.
 *
 * Only the Krishna paksha is affected. A Shukla paksha tithi has the same month
 * name under both conventions.
 *
 * A rule names a NIJA month. In a year with an adhika month (2026 has Adhika
 * Jyeshtha) a festival waits for the nija one unless its row says
 * `keptInAdhika` — Ganga Dussehra is the one that does.
 *
 * `tithi` counts 1–15 within its paksha: Shukla 15 is Purnima, Krishna 15 is
 * Amavasya.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * A MUSLIM ROW NAMES A HIJRI DAY, AND ITS DATE IS A PREDICTION. India begins a
 * Hijri month when a committee announces the crescent. A row says which day of
 * which month; domain/hijri/calendar.ts says when India is expected to reach it,
 * judged at New Delhi for every household (docs/adr/0013-muslim-festivals.md).
 * Every such date goes out marked as expected, however well the rule has matched
 * past months — which is not `verify`; that still means what it says below.
 *
 * A `night` row is kept on the evening BEFORE its Hijri date — Shab-e-Barat is
 * the night that opens 15 Sha'ban — and is dated by that evening, as Diwali is.
 *
 * `muslimSect` and `onlyWhenAsked` narrow what is OFFERED, never what is
 * answered: a Shia observance is offered only where the deployment names Shia,
 * and one that some Sunni schools keep and others reject is never offered at
 * all. `solemn` marks a day of mourning that nobody is wished a happy one. All
 * three are for Muslim rows; the other traditions' rows do not use them.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHICH TRADITIONS A PERSON KEEPS IS THEIRS TO SAY. Nothing here should be
 * OFFERED to someone who has not said they keep it — a companion wishing a Sikh
 * grandmother a happy Karwa Chauth is not a small miss. The tools filter by
 * `PANCHANG_TRADITIONS` and `PANCHANG_REGIONS`, set by whoever configures the
 * person's device, and never inferred from the language they speak. Asked for
 * by name, any row is answered. (A per-person stored preference is the
 * follow-up — docs/08-follow-ups.md.)
 *
 * `verify` MEANS NOBODY HAS MATCHED THIS RULE TO A PUBLISHED DATE. A row
 * WITHOUT it has been: test/panchang.test.ts pins every such row to the dates
 * Drik Panchang (Hindu, Jain) or the Golden Temple's calendar (Sikh) printed
 * for 2025 and 2026, in the city whose convention the row follows — or, for a
 * Muslim row, to a report of a day India kept — and a test fails if an
 * unflagged row has no golden date. A flagged row is still
 * answered, marked `unconfirmed` so the model says it may be a day out, and the
 * server names every one it will offer at boot — the way unreviewed spoken copy
 * is reported. A golden date is how the flag comes off, and nothing else is.
 *
 * Nothing here judges an auspicious time or tells anyone what to do. The tools
 * report the day and the convention used, and a date that can differ by a day
 * between two printed calendars is said with that in mind.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export const TRADITIONS = ["hindu", "sikh", "jain", "muslim"] as const;
export type Tradition = (typeof TRADITIONS)[number];

/** Amanta order. Chaitra opens the lunar year in most of the country. */
export const MASAS = [
  "chaitra",
  "vaishakha",
  "jyeshtha",
  "ashadha",
  "shravana",
  "bhadrapada",
  "ashvin",
  "kartika",
  "margashirsha",
  "pausha",
  "magha",
  "phalguna",
] as const;
export type Masa = (typeof MASAS)[number];

export type Paksha = "shukla" | "krishna";

export type Tithi = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15;

/**
 * Sidereal signs. A solar month is named by the sign the Sun is in, so these
 * double as the solar months — Punjab's Vaisakh is `mesha`, Tamil Thai and
 * Punjab's Magh are both `makara`, Kerala's Chingam is `simha`.
 */
export const RASHIS = [
  "mesha",
  "vrishabha",
  "mithuna",
  "karka",
  "simha",
  "kanya",
  "tula",
  "vrishchika",
  "dhanu",
  "makara",
  "kumbha",
  "meena",
] as const;
export type Rashi = (typeof RASHIS)[number];

export const NAKSHATRAS = [
  "ashwini",
  "bharani",
  "krittika",
  "rohini",
  "mrigashira",
  "ardra",
  "punarvasu",
  "pushya",
  "ashlesha",
  "magha",
  "purva_phalguni",
  "uttara_phalguni",
  "hasta",
  "chitra",
  "swati",
  "vishakha",
  "anuradha",
  "jyeshtha",
  "mula",
  "purva_ashadha",
  "uttara_ashadha",
  "shravana",
  "dhanishta",
  "shatabhisha",
  "purva_bhadrapada",
  "uttara_bhadrapada",
  "revati",
] as const;
export type Nakshatra = (typeof NAKSHATRAS)[number];

/**
 * The part of the day the tithi must cover for that civil day to be the
 * festival. This is the single field that most often moves a festival by a day,
 * and why "which day is Diwali" has an argument every few years.
 */
export type Kaal =
  /** Udaya tithi — whatever is in force at local sunrise. The default for vrats. */
  | "sunrise"
  /** About 96 minutes before sunrise. Naraka Chaturdashi's bath. */
  | "arunodaya"
  /** The forenoon. */
  | "purvahna"
  /** The third of five equal parts of daytime. Ganesh Chaturthi, Rama Navami. */
  | "madhyahna"
  /** The fourth of five equal parts of daytime. Vijayadashami, Bhai Dooj. */
  | "aparahna"
  /** About 2 h 24 min after sunset. Diwali's Lakshmi Puja, Dhanteras. */
  | "pradosh"
  /** Around local midnight. Janmashtami, Maha Shivaratri, Kali Puja. */
  | "nishita"
  /** When the moon rises. Karwa Chauth, Sankashti Chaturthi. */
  | "moonrise";

/**
 * Which civil day a solar month begins on, given the instant of sankranti.
 * Regions genuinely disagree, which is why Vishu and Pohela Boishakh can fall
 * on different days from the same sankranti.
 */
export type SolarDayRule =
  /**
   * The Hindu day (sunrise to sunrise) the sankranti falls in. Punjab: gives the
   * SGPC's Vaisakhi of 13 April 2025 (ingress 03:21 on the 14th) and 14 April
   * 2026, and 13 Poh on 28 December 2026.
   */
  | "sankranti_day"
  /** The civil day (midnight to midnight). Odisha: Pana Sankranti 14 April 2025. */
  | "civil_day"
  /** That day if before sunset, otherwise the next. Tamil; Makar Sankranti's punya kaal. */
  | "before_sunset"
  /** That day if before the end of madhyahna, otherwise the next. Kerala's month. */
  | "before_madhyahna_end"
  /**
   * The first sunrise after the sankranti. Vishu, whose kani is seen at dawn:
   * 14 April 2025 (ingress 03:21) but 15 April 2026 (ingress 09:32).
   */
  | "first_sunrise_after"
  /** The next day if before midnight, otherwise the day after. Bengal, Assam. */
  | "next_day_before_midnight";

export const REGIONS = [
  "north_india",
  "assam",
  "bengal",
  "bihar",
  "gujarat",
  "karnataka",
  "kerala",
  "maharashtra",
  "odisha",
  "punjab",
  "rajasthan",
  "tamil_nadu",
  "telugu_states",
] as const;
export type Region = (typeof REGIONS)[number];

export type JainSect = "shvetambara" | "digambara";

export const MUSLIM_SECTS = ["sunni", "shia"] as const;
export type MuslimSect = (typeof MUSLIM_SECTS)[number];

/** In order: domain/hijri/calendar.ts numbers Muharram 1 and Dhu al-Hijjah 12. */
export const HIJRI_MONTHS = [
  "muharram",
  "safar",
  "rabi_al_awwal",
  "rabi_al_thani",
  "jumada_al_ula",
  "jumada_al_akhirah",
  "rajab",
  "shaban",
  "ramadan",
  "shawwal",
  "dhu_al_qadah",
  "dhu_al_hijjah",
] as const;
export type HijriMonth = (typeof HIJRI_MONTHS)[number];

export type LunarRule = {
  kind: "lunar";
  masa: Masa;
  paksha: Paksha;
  tithi: Tithi;
  kaal: Kaal;
  /** A nakshatra that should also prevail — preferred, not required. */
  nakshatra?: Nakshatra;
  /**
   * What to do when Bhadra (Vishti karana) covers the window. Two rites, two
   * answers, each matched against Drik for 2025 and 2026:
   *
   *   after_bhadra  — a night rite (Holika Dahan). If Bhadra ends before
   *                   midnight, wait for it that night; if it runs past
   *                   midnight, move to the next day.
   *   next_morning  — a daytime rite (Raksha Bandhan). Try Bhadra-free
   *                   aparahna, then Bhadra-free pradosh, then the next morning
   *                   if the tithi lasts three muhurtas past sunrise.
   */
  bhadra?: "after_bhadra" | "next_morning";
  /**
   * An Ekadashi fast, which has to be broken (parana) in Dwadashi. When the
   * Ekadashi spans two days and Dwadashi is gone before the sunrise after the
   * second, the fast is kept on the first — Prabodhini Ekadashi 2025 is on
   * 1 November, not the 2nd, for exactly this reason.
   */
  parana?: true;
};

/** The day the Sun enters a sign. */
export type SankrantiRule = { kind: "sankranti"; rashi: Rashi; day: SolarDayRule };

/** The nth day of a solar month, e.g. 13 Poh. */
export type SolarDateRule = { kind: "solar_date"; month: Rashi; date: number; day: SolarDayRule };

/** A nakshatra within a solar month — Onam, Karthigai Deepam, Thaipusam. */
export type SolarNakshatraRule = {
  kind: "solar_nakshatra";
  month: Rashi;
  nakshatra: Nakshatra;
  kaal: Kaal;
  day: SolarDayRule;
};

/** A tithi within a solar month rather than a lunar one — Vaikuntha Ekadashi. */
export type SolarTithiRule = {
  kind: "solar_tithi";
  month: Rashi;
  paksha: Paksha;
  tithi: Tithi;
  kaal: Kaal;
  day: SolarDayRule;
  /**
   * The Vaishnava Ekadashi rule: if Dashami is still in force at arunodaya,
   * the fast moves to the next day. Vaikuntha Ekadashi 2025 is 31 December in
   * Chennai for this reason — the Ekadashi began at 07:52 on the 30th and was
   * over before sunrise on the 31st.
   */
  vaishnava?: true;
};

/**
 * Offset from another festival, in civil days. Holi is the day after Holika
 * Dahan whatever convention placed Holika Dahan, and saying so here keeps the
 * two from drifting apart.
 */
export type RelativeRule = { kind: "relative"; to: string; days: number };

/** A fixed Gregorian date. Used only for the 2003 Nanakshahi calendar. */
export type GregorianRule = { kind: "gregorian"; month: number; date: number };

/**
 * A day of a Hijri month, on the day India is expected to keep it. The same
 * date for every place: India keeps one Hijri calendar, not one per city.
 */
export type HijriRule = {
  kind: "hijri";
  month: HijriMonth;
  /** 1–30. */
  day: number;
  /** Kept on the evening before `day`, and dated by that evening. */
  night?: true;
};

/** A whole Hijri month — Ramadan. Its first and last day are the month's own, not a span. */
export type HijriMonthRule = { kind: "hijri_month"; month: HijriMonth };

export type Rule =
  | LunarRule
  | SankrantiRule
  | SolarDateRule
  | SolarNakshatraRule
  | SolarTithiRule
  | RelativeRule
  | HijriRule
  | HijriMonthRule;

export type Festival = {
  /** A token, never a translated value. The model says it in the turn's language. */
  key: string;
  traditions: readonly Tradition[];
  /** Absent means observed across the country. */
  regions?: readonly Region[];
  /** Jain rows only. Absent means both sects keep it. */
  sect?: JainSect;
  /** The principal day. */
  rule: Rule;
  /**
   * Civil days around the principal day that belong to the observance.
   * APPROXIMATE: a skipped or repeated tithi makes Navratri eight or ten days,
   * so anything that needs the exact last day has its own row.
   */
  span?: { daysBefore: number; daysAfter: number };
  /**
   * Kept in the adhika month when the year has one, and not again in the nija
   * month after it. The exception, not the rule — Drik puts Ganga Dussehra 2026
   * in Adhika Jyeshtha (25 May) while Nirjala Ekadashi waits for the nija month
   * (25 June).
   */
  keptInAdhika?: true;
  /**
   * Sikh rows only. The 2003 Nanakshahi calendar fixed some Gurpurabs to
   * Gregorian dates; the SGPC returned most to Bikrami dates in 2010, and
   * gurdwaras differ on which they follow. `rule` is the SGPC date; this is the
   * other one, for a deployment that asks for it.
   */
  nanakshahi2003?: GregorianRule;
  /** Muslim rows only. Absent means Sunni and Shia households both keep it. */
  muslimSect?: MuslimSect;
  /**
   * Muslim rows only. Kept by some households of the tradition and rejected by
   * others, in ways no deployment setting records — so never offered unprompted,
   * and answered when somebody asks for it by name.
   */
  onlyWhenAsked?: true;
  /** Muslim rows only. A day of mourning: nobody is wished a happy one. */
  solemn?: true;
  /** What people call it, for matching a spoken name. Latin script for now. */
  aliases: readonly string[];
  note?: string;
  verify?: string;
};

// ─── Constructors — they keep a row to one readable line ─────────────────────

function lunar(
  masa: Masa,
  paksha: Paksha,
  tithi: Tithi,
  kaal: Kaal,
  nakshatra?: Nakshatra,
): LunarRule {
  return { kind: "lunar", masa, paksha, tithi, kaal, ...(nakshatra ? { nakshatra } : {}) };
}

function sankranti(rashi: Rashi, day: SolarDayRule): SankrantiRule {
  return { kind: "sankranti", rashi, day };
}

function relative(to: string, days: number): RelativeRule {
  return { kind: "relative", to, days };
}

function gregorian(month: number, date: number): GregorianRule {
  return { kind: "gregorian", month, date };
}

function hijri(month: HijriMonth, day: number, night?: "night"): HijriRule {
  return { kind: "hijri", month, day, ...(night ? { night: true } : {}) };
}

// ─── The list ────────────────────────────────────────────────────────────────

export const FESTIVALS: readonly Festival[] = [
  // ── Hindu: lunar, in the order of the year ──────────────────────────────────
  {
    key: "ugadi",
    traditions: ["hindu"],
    regions: ["karnataka", "telugu_states"],
    rule: lunar("chaitra", "shukla", 1, "sunrise"),
    aliases: ["Ugadi", "Yugadi"],
  },
  {
    key: "gudi_padwa",
    traditions: ["hindu"],
    regions: ["maharashtra"],
    rule: lunar("chaitra", "shukla", 1, "sunrise"),
    aliases: ["Gudi Padwa", "Marathi New Year"],
  },
  {
    key: "chaitra_navratri",
    traditions: ["hindu"],
    rule: lunar("chaitra", "shukla", 1, "sunrise"),
    span: { daysBefore: 0, daysAfter: 8 },
    aliases: ["Chaitra Navratri", "Vasant Navratri", "Navratri"],
  },
  {
    key: "rama_navami",
    traditions: ["hindu"],
    rule: lunar("chaitra", "shukla", 9, "madhyahna"),
    aliases: ["Ram Navami", "Rama Navami", "Sri Rama Navami"],
  },
  {
    key: "hanuman_jayanti",
    traditions: ["hindu"],
    regions: ["north_india"],
    rule: lunar("chaitra", "shukla", 15, "sunrise"),
    aliases: ["Hanuman Jayanti"],
    note: "Telugu, Tamil and Kannada traditions keep other dates; those are rows still to add.",
  },
  {
    key: "akshaya_tritiya",
    traditions: ["hindu", "jain"],
    rule: lunar("vaishakha", "shukla", 3, "purvahna"),
    aliases: ["Akshaya Tritiya", "Akha Teej"],
    note: "For Jains, the day Rishabhdev broke his year-long fast; the varshitap parana.",
  },
  {
    key: "vat_savitri_amavasya",
    traditions: ["hindu"],
    regions: ["north_india"],
    rule: lunar("vaishakha", "krishna", 15, "aparahna"),
    aliases: ["Vat Savitri", "Vat Savitri Vrat"],
    note: "Jyeshtha Amavasya in the purnimanta names used where it is kept.",
  },
  {
    key: "ganga_dussehra",
    traditions: ["hindu"],
    regions: ["north_india"],
    rule: lunar("jyeshtha", "shukla", 10, "sunrise", "hasta"),
    keptInAdhika: true,
    aliases: ["Ganga Dussehra", "Gangavataran"],
  },
  {
    key: "nirjala_ekadashi",
    traditions: ["hindu"],
    rule: { ...lunar("jyeshtha", "shukla", 11, "sunrise"), parana: true },
    aliases: ["Nirjala Ekadashi", "Bhimseni Ekadashi"],
    note: "Smarta and Vaishnava calendars can differ by a day on any Ekadashi.",
  },
  {
    key: "vat_purnima",
    traditions: ["hindu"],
    regions: ["maharashtra", "gujarat"],
    rule: lunar("jyeshtha", "shukla", 15, "aparahna"),
    aliases: ["Vat Purnima", "Vat Savitri Purnima"],
    note: "Can fall a day before the Purnima people otherwise keep — 10 June 2025, not the 11th.",
  },
  {
    key: "rath_yatra",
    traditions: ["hindu"],
    regions: ["odisha"],
    rule: lunar("ashadha", "shukla", 2, "sunrise"),
    aliases: ["Rath Yatra", "Ratha Jatra"],
  },
  {
    key: "devshayani_ekadashi",
    traditions: ["hindu"],
    rule: { ...lunar("ashadha", "shukla", 11, "sunrise"), parana: true },
    aliases: ["Devshayani Ekadashi", "Ashadhi Ekadashi", "Toli Ekadashi"],
    note: "Opens Chaturmas.",
  },
  {
    key: "guru_purnima",
    traditions: ["hindu"],
    rule: lunar("ashadha", "shukla", 15, "sunrise"),
    aliases: ["Guru Purnima", "Vyasa Purnima"],
  },
  {
    key: "hariyali_teej",
    traditions: ["hindu"],
    regions: ["north_india", "rajasthan"],
    rule: lunar("shravana", "shukla", 3, "sunrise"),
    aliases: ["Hariyali Teej", "Shravani Teej"],
  },
  {
    key: "nag_panchami",
    traditions: ["hindu"],
    rule: lunar("shravana", "shukla", 5, "purvahna"),
    aliases: ["Nag Panchami"],
    note: "Gujarat keeps it in the Krishna paksha instead; that is a row still to add.",
  },
  {
    key: "raksha_bandhan",
    traditions: ["hindu"],
    rule: { ...lunar("shravana", "shukla", 15, "aparahna"), bhadra: "next_morning" },
    aliases: ["Raksha Bandhan", "Rakhi", "Rakhi Purnima"],
    note: "The tying avoids Bhadra; the resolver reports that window, not a different day.",
  },
  {
    key: "krishna_janmashtami",
    traditions: ["hindu"],
    rule: lunar("shravana", "krishna", 8, "nishita", "rohini"),
    aliases: ["Janmashtami", "Krishna Janmashtami", "Gokulashtami"],
    note:
      "Bhadrapada Krishna Ashtami in purnimanta names. Smarta and Vaishnava " +
      "(ISKCON) observance can fall a day apart.",
  },
  {
    key: "hartalika_teej",
    traditions: ["hindu"],
    regions: ["north_india", "maharashtra"],
    rule: lunar("bhadrapada", "shukla", 3, "sunrise"),
    aliases: ["Hartalika Teej", "Hartalika"],
  },
  {
    key: "ganesh_chaturthi",
    traditions: ["hindu"],
    rule: lunar("bhadrapada", "shukla", 4, "madhyahna"),
    aliases: ["Ganesh Chaturthi", "Vinayaka Chaturthi", "Vinayagar Chaturthi"],
  },
  {
    key: "anant_chaturdashi",
    traditions: ["hindu"],
    rule: lunar("bhadrapada", "shukla", 14, "sunrise"),
    aliases: ["Anant Chaturdashi", "Ganesh Visarjan"],
  },
  {
    key: "mahalaya_amavasya",
    traditions: ["hindu"],
    rule: lunar("bhadrapada", "krishna", 15, "aparahna"),
    span: { daysBefore: 14, daysAfter: 0 },
    aliases: ["Mahalaya", "Mahalaya Amavasya", "Sarva Pitru Amavasya", "Pitru Paksha"],
    note: "Closes Pitru Paksha. Ashvin Amavasya in purnimanta names.",
  },
  {
    key: "sharad_navratri",
    traditions: ["hindu"],
    rule: lunar("ashvin", "shukla", 1, "sunrise"),
    span: { daysBefore: 0, daysAfter: 8 },
    aliases: ["Navratri", "Navaratri", "Sharad Navratri"],
  },
  {
    key: "durga_puja",
    traditions: ["hindu"],
    regions: ["bengal", "assam", "odisha", "bihar"],
    rule: lunar("ashvin", "shukla", 7, "sunrise"),
    span: { daysBefore: 1, daysAfter: 3 },
    aliases: ["Durga Puja", "Pujo", "Maha Saptami"],
    note:
      "Maha Shashthi to Bijoya Dashami, anchored on Saptami at sunrise. Bengal " +
      "counts these days by sunrise, so Kolkata's can run a day behind Delhi's.",
  },
  {
    key: "bijoya_dashami",
    traditions: ["hindu"],
    regions: ["bengal", "assam", "odisha"],
    rule: lunar("ashvin", "shukla", 10, "sunrise"),
    aliases: ["Bijoya Dashami", "Bijoya"],
    note: "Bengal's Vijayadashami, by sunrise: 21 October 2026 in Kolkata, 20th in Delhi.",
  },
  {
    key: "durga_ashtami",
    traditions: ["hindu"],
    rule: lunar("ashvin", "shukla", 8, "sunrise"),
    aliases: ["Durga Ashtami", "Maha Ashtami"],
  },
  {
    key: "maha_navami",
    traditions: ["hindu"],
    rule: lunar("ashvin", "shukla", 9, "aparahna"),
    aliases: ["Maha Navami", "Ayudha Puja"],
    note:
      "Can share a day with Durga Ashtami (19 October 2026 in Delhi). Bengal's " +
      "Navami is inside durga_puja's span and follows sunrise instead.",
  },
  {
    key: "vijayadashami",
    traditions: ["hindu"],
    rule: lunar("ashvin", "shukla", 10, "aparahna"),
    aliases: ["Dussehra", "Dasara", "Vijayadashami", "Bijoya Dashami"],
  },
  {
    key: "sharad_purnima",
    traditions: ["hindu"],
    rule: lunar("ashvin", "shukla", 15, "nishita"),
    aliases: ["Sharad Purnima", "Kojagari Purnima", "Kojagari Lakshmi Puja"],
  },
  {
    key: "karwa_chauth",
    traditions: ["hindu"],
    regions: ["north_india", "punjab", "rajasthan"],
    rule: lunar("ashvin", "krishna", 4, "moonrise"),
    aliases: ["Karwa Chauth", "Karva Chauth"],
    note: "Kartika Krishna Chaturthi in purnimanta names.",
  },
  {
    key: "dhanteras",
    traditions: ["hindu"],
    rule: lunar("ashvin", "krishna", 13, "pradosh"),
    aliases: ["Dhanteras", "Dhanatrayodashi"],
  },
  {
    key: "naraka_chaturdashi",
    traditions: ["hindu"],
    rule: lunar("ashvin", "krishna", 14, "arunodaya"),
    aliases: ["Naraka Chaturdashi", "Choti Diwali", "Roop Chaudas"],
    note: "In Tamil Nadu this is the day called Deepavali.",
  },
  {
    key: "diwali",
    traditions: ["hindu"],
    rule: lunar("ashvin", "krishna", 15, "pradosh"),
    aliases: ["Diwali", "Deepavali", "Lakshmi Puja"],
    note: "Kartika Amavasya in purnimanta names.",
  },
  {
    key: "kali_puja",
    traditions: ["hindu"],
    regions: ["bengal", "assam", "odisha"],
    rule: lunar("ashvin", "krishna", 15, "nishita"),
    aliases: ["Kali Puja", "Shyama Puja"],
  },
  {
    key: "govardhan_puja",
    traditions: ["hindu"],
    rule: lunar("kartika", "shukla", 1, "sunrise"),
    aliases: ["Govardhan Puja", "Annakut", "Balipratipada", "Padwa"],
  },
  {
    key: "gujarati_new_year",
    traditions: ["hindu"],
    regions: ["gujarat"],
    rule: lunar("kartika", "shukla", 1, "sunrise"),
    aliases: ["Bestu Varas", "Gujarati New Year"],
    verify:
      "a Gujarati calendar — same day as Govardhan Puja by this rule, not matched to one printed",
  },
  {
    key: "bhai_dooj",
    traditions: ["hindu"],
    rule: lunar("kartika", "shukla", 2, "aparahna"),
    aliases: ["Bhai Dooj", "Bhau Beej", "Bhai Phonta", "Bhai Tika", "Yama Dwitiya"],
  },
  {
    key: "chhath_puja",
    traditions: ["hindu"],
    regions: ["bihar"],
    rule: lunar("kartika", "shukla", 6, "sunrise"),
    span: { daysBefore: 2, daysAfter: 1 },
    aliases: ["Chhath", "Chhath Puja", "Surya Shashthi"],
    note: "The principal day is the evening arghya; the dawn arghya is the day after.",
  },
  {
    key: "prabodhini_ekadashi",
    traditions: ["hindu"],
    rule: { ...lunar("kartika", "shukla", 11, "sunrise"), parana: true },
    aliases: ["Prabodhini Ekadashi", "Dev Uthani Ekadashi", "Tulsi Vivah"],
    note: "Closes Chaturmas. Tulsi Vivah is kept on this day or the next.",
  },
  {
    key: "kartik_purnima",
    traditions: ["hindu", "jain"],
    rule: lunar("kartika", "shukla", 15, "sunrise"),
    aliases: ["Kartik Purnima", "Dev Deepawali", "Tripuri Purnima"],
    note: "For Jains, the Shatrunjaya yatra reopens. Same day as Guru Nanak's Gurpurab.",
  },
  {
    key: "gita_jayanti",
    traditions: ["hindu"],
    rule: { ...lunar("margashirsha", "shukla", 11, "sunrise"), parana: true },
    aliases: ["Gita Jayanti", "Mokshada Ekadashi"],
  },
  {
    key: "dattatreya_jayanti",
    traditions: ["hindu"],
    regions: ["maharashtra", "karnataka", "telugu_states"],
    rule: lunar("margashirsha", "shukla", 15, "pradosh"),
    aliases: ["Datta Jayanti", "Dattatreya Jayanti"],
  },
  {
    key: "vasant_panchami",
    traditions: ["hindu"],
    rule: lunar("magha", "shukla", 5, "purvahna"),
    aliases: ["Vasant Panchami", "Basant Panchami", "Saraswati Puja"],
  },
  {
    key: "maha_shivaratri",
    traditions: ["hindu"],
    rule: lunar("magha", "krishna", 14, "nishita"),
    aliases: ["Maha Shivaratri", "Shivaratri", "Shivratri"],
    note: "Phalguna Krishna Chaturdashi in purnimanta names.",
  },
  {
    key: "holika_dahan",
    traditions: ["hindu"],
    rule: { ...lunar("phalguna", "shukla", 15, "pradosh"), bhadra: "after_bhadra" },
    aliases: ["Holika Dahan", "Chhoti Holi", "Kamadahanam"],
    note: "The fire avoids Bhadra; the resolver reports that window, not a different day.",
  },
  {
    key: "holi",
    traditions: ["hindu"],
    rule: relative("holika_dahan", 1),
    aliases: ["Holi", "Dhulandi", "Rangwali Holi"],
  },

  // ── Hindu: solar ────────────────────────────────────────────────────────────
  {
    key: "makar_sankranti",
    traditions: ["hindu"],
    rule: sankranti("makara", "before_sunset"),
    aliases: ["Makar Sankranti", "Sankranti", "Uttarayan", "Khichdi"],
  },
  {
    key: "lohri",
    traditions: ["hindu", "sikh"],
    regions: ["punjab", "north_india"],
    rule: relative("makar_sankranti", -1),
    aliases: ["Lohri"],
    verify: "a published date — Drik's lists as fetched did not carry Lohri",
  },
  {
    key: "pongal",
    traditions: ["hindu"],
    regions: ["tamil_nadu"],
    rule: sankranti("makara", "before_sunset"),
    span: { daysBefore: 1, daysAfter: 2 },
    aliases: ["Pongal", "Thai Pongal"],
    note: "Bhogi the day before; Mattu Pongal and Kaanum Pongal after.",
  },
  {
    key: "magh_bihu",
    traditions: ["hindu"],
    regions: ["assam"],
    rule: sankranti("makara", "next_day_before_midnight"),
    aliases: ["Magh Bihu", "Bhogali Bihu"],
    verify: "Assamese month-start rule",
  },
  {
    key: "puthandu",
    traditions: ["hindu"],
    regions: ["tamil_nadu"],
    rule: sankranti("mesha", "before_sunset"),
    aliases: ["Puthandu", "Tamil New Year"],
  },
  {
    key: "vishu",
    traditions: ["hindu"],
    regions: ["kerala"],
    rule: sankranti("mesha", "first_sunrise_after"),
    aliases: ["Vishu", "Vishu Kani"],
  },
  {
    key: "pohela_boishakh",
    traditions: ["hindu"],
    regions: ["bengal"],
    rule: sankranti("mesha", "next_day_before_midnight"),
    aliases: ["Pohela Boishakh", "Poila Baisakh", "Bengali New Year"],
    note: "West Bengal's traditional reckoning. Bangladesh fixes it to 14 April.",
  },
  {
    key: "bohag_bihu",
    traditions: ["hindu"],
    regions: ["assam"],
    rule: sankranti("mesha", "next_day_before_midnight"),
    aliases: ["Bohag Bihu", "Rongali Bihu"],
    verify: "Assamese month-start rule",
  },
  {
    key: "pana_sankranti",
    traditions: ["hindu"],
    regions: ["odisha"],
    rule: sankranti("mesha", "civil_day"),
    aliases: ["Pana Sankranti", "Maha Vishuba Sankranti", "Odia New Year"],
  },
  {
    key: "onam",
    traditions: ["hindu"],
    regions: ["kerala"],
    rule: {
      kind: "solar_nakshatra",
      month: "simha",
      nakshatra: "shravana",
      kaal: "sunrise",
      day: "before_madhyahna_end",
    },
    span: { daysBefore: 9, daysAfter: 0 },
    aliases: ["Onam", "Thiruvonam"],
    note: "Thiruvonam in Chingam, ten days from Atham.",
    verify: "a year when Chingam holds two Thiruvonams — none in 2025 or 2026 to check against",
  },
  {
    key: "karthigai_deepam",
    traditions: ["hindu"],
    regions: ["tamil_nadu"],
    rule: {
      kind: "solar_nakshatra",
      month: "vrishchika",
      nakshatra: "krittika",
      kaal: "sunrise",
      day: "before_sunset",
    },
    aliases: ["Karthigai Deepam", "Karthikai Deepam", "Thiruvannamalai Deepam"],
    note: "Krittika at sunrise. Kerala's is judged at dusk, and can be the day before.",
  },
  {
    key: "karthika_deepam_kerala",
    traditions: ["hindu"],
    regions: ["kerala"],
    rule: {
      kind: "solar_nakshatra",
      month: "vrishchika",
      nakshatra: "krittika",
      kaal: "pradosh",
      day: "before_madhyahna_end",
    },
    aliases: ["Karthika Deepam", "Thrikarthika", "Karthigai Deepam"],
    note: "Krittika at dusk: 3 December 2025 in Kochi, a day before Chennai's.",
  },
  {
    key: "vaikuntha_ekadashi",
    traditions: ["hindu"],
    regions: ["tamil_nadu", "kerala", "karnataka", "telugu_states"],
    rule: {
      kind: "solar_tithi",
      month: "dhanu",
      paksha: "shukla",
      tithi: 11,
      kaal: "sunrise",
      day: "before_sunset",
      vaishnava: true,
    },
    aliases: ["Vaikuntha Ekadashi", "Mukkoti Ekadashi", "Swargavathil Ekadashi"],
    note: "Can come twice in one Gregorian year — 10 January and 31 December 2025.",
  },
  {
    key: "thaipusam",
    traditions: ["hindu"],
    regions: ["tamil_nadu", "kerala"],
    rule: {
      kind: "solar_nakshatra",
      month: "makara",
      nakshatra: "pushya",
      kaal: "sunrise",
      day: "before_sunset",
    },
    aliases: ["Thaipusam", "Thaipoosam"],
  },

  // ── Sikh ────────────────────────────────────────────────────────────────────
  {
    key: "guru_gobind_singh_prakash_purab",
    traditions: ["sikh"],
    rule: lunar("pausha", "shukla", 7, "sunrise"),
    nanakshahi2003: gregorian(1, 5),
    aliases: ["Guru Gobind Singh Jayanti", "Guru Gobind Singh Gurpurab", "Prakash Purab"],
  },
  {
    key: "maghi",
    traditions: ["sikh"],
    regions: ["punjab"],
    rule: sankranti("makara", "sankranti_day"),
    aliases: ["Maghi", "Mela Maghi"],
    note: "Remembers the Chali Mukte at Sri Muktsar Sahib. First of Magh.",
    verify: "Punjabi month-start rule against the SGPC jantri",
  },
  {
    key: "hola_mohalla",
    traditions: ["sikh"],
    rule: relative("holika_dahan", 1),
    span: { daysBefore: 0, daysAfter: 2 },
    aliases: ["Hola Mohalla", "Hola"],
    note: "First of Chet. The Nanakshahi calendar of 2003 kept this on its lunar date.",
    verify: "SGPC jantri — the day after Holika Dahan, or the day after Holi",
  },
  {
    key: "vaisakhi",
    traditions: ["sikh", "hindu"],
    rule: sankranti("mesha", "sankranti_day"),
    nanakshahi2003: gregorian(4, 14),
    aliases: ["Vaisakhi", "Baisakhi", "Khalsa Sajna Diwas"],
    note:
      "For Sikhs, the founding of the Khalsa in 1699; for Punjabi Hindus, the harvest. " +
      "13 April 2025 and 14 April 2026 match the Golden Temple's calendar.",
  },
  {
    key: "guru_arjan_dev_shaheedi_purab",
    traditions: ["sikh"],
    rule: lunar("jyeshtha", "shukla", 4, "sunrise"),
    nanakshahi2003: gregorian(6, 16),
    aliases: ["Guru Arjan Dev Shaheedi Purab", "Guru Arjan Dev Martyrdom Day"],
    note: "Jeth sudi 4, in the nija month: 18 June 2026, not in 2026's Adhika Jyeshtha.",
  },
  {
    key: "guru_granth_sahib_pehla_prakash_purab",
    traditions: ["sikh"],
    rule: lunar("bhadrapada", "shukla", 1, "sunrise"),
    aliases: ["Pehla Prakash Purab", "Guru Granth Sahib Prakash Purab"],
    note: "The first installation at Harmandir Sahib, 1604. 12 September 2026.",
  },
  {
    key: "guru_ram_das_prakash_purab",
    traditions: ["sikh"],
    rule: lunar("ashvin", "krishna", 2, "sunrise"),
    aliases: ["Guru Ram Das Jayanti", "Guru Ram Das Prakash Purab"],
    note: "Kartik vadi 2 in the purnimanta names the jantri uses.",
    verify: "SGPC jantri",
  },
  {
    key: "bandi_chhor_divas",
    traditions: ["sikh"],
    rule: relative("diwali", 0),
    aliases: ["Bandi Chhor Divas", "Bandi Chhor Diwas"],
    note: "Guru Hargobind's return from Gwalior Fort. Kept on its lunar date in 2003 too.",
  },
  {
    key: "guru_nanak_gurpurab",
    traditions: ["sikh"],
    rule: lunar("kartika", "shukla", 15, "sunrise"),
    aliases: ["Guru Nanak Jayanti", "Guru Nanak Gurpurab", "Prakash Utsav", "Gurpurab"],
    note: "Kartik Purnima. The Nanakshahi calendar of 2003 kept this on its lunar date.",
  },
  {
    key: "guru_tegh_bahadur_shaheedi_purab",
    traditions: ["sikh"],
    rule: lunar("margashirsha", "shukla", 5, "sunrise"),
    nanakshahi2003: gregorian(11, 24),
    aliases: ["Guru Tegh Bahadur Shaheedi Purab", "Guru Tegh Bahadur Martyrdom Day"],
  },
  {
    key: "vadde_sahibzade_shaheedi",
    traditions: ["sikh"],
    rule: { kind: "solar_date", month: "dhanu", date: 8, day: "sankranti_day" },
    aliases: ["Vadde Sahibzade Shaheedi Purab", "Chamkaur Sahib Shaheedi"],
    note: "Ajit Singh and Jujhar Singh at Chamkaur. 8 Poh — 23 December 2026.",
  },
  {
    key: "chhote_sahibzade_shaheedi",
    traditions: ["sikh"],
    rule: { kind: "solar_date", month: "dhanu", date: 13, day: "sankranti_day" },
    aliases: ["Shaheedi Jor Mela", "Chhote Sahibzade Shaheedi Purab", "Mata Gujri Shaheedi"],
    note:
      "Zorawar Singh, Fateh Singh and Mata Gujri at Sirhind. 13 Poh — 28 December " +
      "2026. Not the same thing as Veer Bal Diwas, a government observance on a " +
      "fixed Gregorian date.",
    verify: "the Jor Mela's own days, which run either side of 13 Poh",
  },

  // ── Jain ────────────────────────────────────────────────────────────────────
  {
    key: "rishabhdev_janma_kalyanak",
    traditions: ["jain"],
    rule: lunar("phalguna", "krishna", 9, "sunrise"),
    aliases: ["Rishabhdev Jayanti", "Adinath Jayanti"],
    note: "Chaitra Krishna Navami in purnimanta names.",
    verify: "a Jain panchang",
  },
  {
    key: "ayambil_oli_chaitra",
    traditions: ["jain"],
    sect: "shvetambara",
    rule: lunar("chaitra", "shukla", 7, "sunrise"),
    span: { daysBefore: 0, daysAfter: 8 },
    aliases: ["Ayambil Oli", "Navpad Oli", "Chaitri Oli"],
  },
  {
    key: "mahavir_janma_kalyanak",
    traditions: ["jain"],
    rule: lunar("chaitra", "shukla", 13, "sunrise"),
    aliases: ["Mahavir Jayanti", "Mahavir Janma Kalyanak"],
  },
  {
    key: "mahavir_kevala_jnana",
    traditions: ["jain"],
    rule: lunar("vaishakha", "shukla", 10, "sunrise"),
    aliases: ["Mahavir Kevalgyan Kalyanak", "Mahavira Swami Kevalagyan"],
  },
  {
    key: "paryushana",
    traditions: ["jain"],
    sect: "shvetambara",
    rule: relative("samvatsari", -7),
    span: { daysBefore: 0, daysAfter: 7 },
    aliases: ["Paryushan", "Paryushana", "Paryushan Parva"],
    note: "Eight days, ending on Samvatsari.",
  },
  {
    key: "samvatsari",
    traditions: ["jain"],
    sect: "shvetambara",
    rule: lunar("bhadrapada", "shukla", 5, "madhyahna"),
    aliases: ["Samvatsari", "Micchami Dukkadam"],
    note:
      "Panchami covering midday, as Drik's Jain calendar keeps it — 28 August 2025 and 15 " +
      "September 2026, the day after Ganesh Chaturthi. Tapa Gaccha keeps Chaturthi, " +
      "a day earlier.",
    verify: "which gaccha the person follows — Chaturthi or Panchami",
  },
  {
    key: "das_lakshana_parva",
    traditions: ["jain"],
    sect: "digambara",
    rule: lunar("bhadrapada", "shukla", 5, "sunrise"),
    span: { daysBefore: 0, daysAfter: 9 },
    aliases: ["Das Lakshana", "Daslakshan Parva", "Paryushana"],
    note: "Panchami to Anant Chaturdashi.",
    verify: "a Digambara panchang",
  },
  {
    key: "kshamavani",
    traditions: ["jain"],
    sect: "digambara",
    rule: lunar("bhadrapada", "krishna", 1, "sunrise"),
    aliases: ["Kshamavani", "Kshamavani Parva"],
    note: "Ashvin Krishna Pratipada in purnimanta names.",
    verify: "a Digambara panchang",
  },
  {
    key: "ayambil_oli_ashvin",
    traditions: ["jain"],
    sect: "shvetambara",
    rule: lunar("ashvin", "shukla", 7, "sunrise"),
    span: { daysBefore: 0, daysAfter: 8 },
    aliases: ["Ayambil Oli", "Navpad Oli", "Aso Oli"],
  },
  {
    key: "mahavir_nirvana",
    traditions: ["jain"],
    rule: relative("diwali", 0),
    aliases: ["Mahavir Nirvan Kalyanak", "Mahavir Nirvana", "Diwali"],
    verify: "a Jain panchang — the nirvana is kept at the end of that night",
  },
  {
    key: "vir_nirvan_samvat_new_year",
    traditions: ["jain"],
    rule: lunar("kartika", "shukla", 1, "sunrise"),
    aliases: ["Jain New Year", "Vir Nirvan Samvat"],
    note: "Also Gautam Swami's Kevala Jnana.",
    verify: "a Jain panchang",
  },
  {
    key: "gyan_panchami",
    traditions: ["jain"],
    sect: "shvetambara",
    rule: lunar("kartika", "shukla", 5, "sunrise"),
    aliases: ["Gyan Panchami", "Jnana Panchami", "Labh Pancham"],
    verify: "a Jain panchang",
  },
  {
    key: "maun_ekadashi",
    traditions: ["jain"],
    rule: lunar("margashirsha", "shukla", 11, "sunrise"),
    aliases: ["Maun Ekadashi", "Maun Agiyaras"],
    note: "Same day as Gita Jayanti.",
    verify: "a Jain panchang",
  },
  {
    key: "paush_dashami",
    traditions: ["jain"],
    rule: lunar("margashirsha", "krishna", 10, "sunrise"),
    aliases: ["Paush Dashami", "Posh Dashami", "Parshvanath Janma Kalyanak"],
    note: "Paush Krishna Dashami in purnimanta names.",
    verify: "a Jain panchang",
  },

  // ── Muslim: in the order of the Hijri year ──────────────────────────────────
  {
    key: "islamic_new_year",
    traditions: ["muslim"],
    // Solemn for everyone, though only Shia households mourn: a Sunni household
    // loses a greeting, and a Shia one is not wished a happy start to Muharram.
    solemn: true,
    rule: hijri("muharram", 1),
    aliases: ["Islamic New Year", "Hijri New Year", "Islami Naya Saal"],
    note: "For Shia households it opens the mourning of Muharram rather than a celebration.",
  },
  {
    key: "muharram_ashra",
    traditions: ["muslim"],
    muslimSect: "shia",
    solemn: true,
    rule: hijri("muharram", 1),
    span: { daysBefore: 0, daysAfter: 9 },
    aliases: ["Ashra", "Ashra-e-Muharram"],
    note: "The ten days of majlis for Imam Husain, ending on Ashura.",
  },
  {
    key: "ashura",
    traditions: ["muslim"],
    solemn: true,
    rule: hijri("muharram", 10),
    aliases: ["Ashura", "Muharram", "Youm-e-Ashura", "Yaum-e-Ashura", "Ashoora"],
    note:
      "What India's holiday lists call Muharram. For Shia households the day of mourning " +
      "for Imam Husain at Karbala; for many Sunni households a voluntary fast.",
  },
  {
    key: "chehlum",
    traditions: ["muslim"],
    muslimSect: "shia",
    solemn: true,
    rule: hijri("safar", 20),
    aliases: ["Chehlum", "Arbaeen", "Chahallum"],
    note: "The fortieth day after Ashura.",
    verify: "a report of the day India kept — no Safar month is pinned yet",
  },
  {
    key: "milad_un_nabi",
    traditions: ["muslim"],
    muslimSect: "sunni",
    onlyWhenAsked: true,
    rule: hijri("rabi_al_awwal", 12),
    aliases: [
      "Milad-un-Nabi",
      "Eid-e-Milad",
      "Eid Milad-un-Nabi",
      "Barawafat",
      "Mawlid",
      "Nabidinam",
    ],
    note:
      "Kept by some Sunni schools and not others. Shia households keep the Prophet's " +
      "birthday on 17 Rabi al-Awwal; that is a row still to add.",
  },
  {
    key: "shab_e_miraj",
    traditions: ["muslim"],
    onlyWhenAsked: true,
    rule: hijri("rajab", 27, "night"),
    aliases: ["Shab-e-Miraj", "Shab-e-Meraj", "Lailat al-Miraj", "Laylat al-Miraj", "Meraj"],
    verify: "a report of the night India kept — no Rajab month is pinned yet",
  },
  {
    key: "shab_e_barat",
    traditions: ["muslim"],
    onlyWhenAsked: true,
    rule: hijri("shaban", 15, "night"),
    aliases: ["Shab-e-Barat", "Shab-e-Baraat", "Lailat al-Baraah", "Nisf Shaban"],
    note: "For Shia households, also the birth of the Twelfth Imam.",
    verify: "a report of the night India kept — no Sha'ban month is pinned yet",
  },
  {
    key: "ramadan",
    traditions: ["muslim"],
    rule: { kind: "hijri_month", month: "ramadan" },
    aliases: ["Ramadan", "Ramzan", "Ramazan", "Ramzaan", "Roza"],
    note: "The first day is the first roza; taraweeh begins the evening before.",
  },
  {
    key: "shab_e_qadr",
    traditions: ["muslim"],
    rule: hijri("ramadan", 27, "night"),
    aliases: ["Shab-e-Qadr", "Laylat al-Qadr", "Lailatul Qadr", "Night of Power"],
    note: "Sought in the odd nights of the last ten; the 27th is the one South Asia keeps.",
    verify: "a report of the night India kept",
  },
  {
    key: "eid_ul_fitr",
    traditions: ["muslim"],
    rule: hijri("shawwal", 1),
    aliases: [
      "Eid",
      "Eid ul-Fitr",
      "Eid al-Fitr",
      "Id-ul-Fitr",
      "Meethi Eid",
      "Choti Eid",
      "Ramzan Eid",
      "Cheriya Perunnal",
    ],
    note: "Chand raat is the evening before.",
  },
  {
    key: "day_of_arafah",
    traditions: ["muslim"],
    rule: hijri("dhu_al_hijjah", 9),
    aliases: ["Day of Arafah", "Youm-e-Arafah", "Arafat"],
    note: "The day before Bakrid, kept by many as a fast.",
    verify: "a report of the day India kept — it follows Dhu al-Hijjah's pinned start",
  },
  {
    key: "eid_ul_adha",
    traditions: ["muslim"],
    rule: hijri("dhu_al_hijjah", 10),
    span: { daysBefore: 0, daysAfter: 2 },
    aliases: [
      "Eid",
      "Bakrid",
      "Bakra Eid",
      "Bakri Eid",
      "Eid ul-Adha",
      "Eid al-Adha",
      "Id-ul-Zuha",
      "Eid-uz-Zuha",
      "Eid ul-Azha",
      "Badi Eid",
      "Qurbani Eid",
      "Valiya Perunnal",
    ],
    note: "Qurbani runs three days, to the 12th.",
  },
  {
    key: "eid_e_ghadir",
    traditions: ["muslim"],
    muslimSect: "shia",
    rule: hijri("dhu_al_hijjah", 18),
    aliases: ["Eid-e-Ghadir", "Eid al-Ghadir", "Ghadir"],
    verify: "a report of the day India kept — it follows Dhu al-Hijjah's pinned start",
  },
];

// ─── Recurring observances ───────────────────────────────────────────────────

export type RecurringRule =
  | {
      kind: "every_tithi";
      paksha?: Paksha;
      tithis: readonly Tithi[];
      kaal: Kaal;
      /** See `LunarRule.parana`. The same rule for every Ekadashi, not just the named ones. */
      parana?: true;
    }
  | { kind: "every_sankranti"; day: SolarDayRule };

export type Recurring = {
  key: string;
  traditions: readonly Tradition[];
  sect?: JainSect;
  rule: RecurringRule;
  aliases: readonly string[];
  note?: string;
};

/**
 * Days that come round every fortnight or month. Kept apart from FESTIVALS
 * because "when is the next Ekadashi" is a different question from "when is
 * Diwali", and a week's festival list with four recurring days in it buries
 * the one that matters.
 */
export const RECURRING: readonly Recurring[] = [
  {
    key: "ekadashi",
    traditions: ["hindu"],
    rule: { kind: "every_tithi", tithis: [11], kaal: "sunrise", parana: true },
    aliases: ["Ekadashi", "Gyaras"],
    note: "Smarta and Vaishnava can differ by a day when Dashami touches the dawn.",
  },
  {
    key: "purnima",
    traditions: ["hindu", "jain"],
    rule: { kind: "every_tithi", paksha: "shukla", tithis: [15], kaal: "sunrise" },
    aliases: ["Purnima", "Poornima", "Full moon"],
  },
  {
    key: "amavasya",
    traditions: ["hindu"],
    rule: { kind: "every_tithi", paksha: "krishna", tithis: [15], kaal: "sunrise" },
    aliases: ["Amavasya", "Amavas", "New moon"],
  },
  {
    key: "sankashti_chaturthi",
    traditions: ["hindu"],
    rule: { kind: "every_tithi", paksha: "krishna", tithis: [4], kaal: "moonrise" },
    aliases: ["Sankashti Chaturthi", "Sankatahara Chaturthi"],
  },
  {
    key: "pradosh_vrat",
    traditions: ["hindu"],
    rule: { kind: "every_tithi", tithis: [13], kaal: "pradosh" },
    aliases: ["Pradosh", "Pradosham", "Pradosh Vrat"],
  },
  {
    key: "masik_shivaratri",
    traditions: ["hindu"],
    rule: { kind: "every_tithi", paksha: "krishna", tithis: [14], kaal: "nishita" },
    aliases: ["Masik Shivaratri"],
  },
  {
    key: "sangrand",
    traditions: ["sikh"],
    rule: { kind: "every_sankranti", day: "sankranti_day" },
    aliases: ["Sangrand", "Sankranti"],
    note: "The first day of each solar month; the Barah Maha is read.",
  },
  {
    key: "masya",
    traditions: ["sikh"],
    rule: { kind: "every_tithi", paksha: "krishna", tithis: [15], kaal: "sunrise" },
    aliases: ["Masya", "Masia"],
  },
  {
    key: "puranmashi",
    traditions: ["sikh"],
    rule: { kind: "every_tithi", paksha: "shukla", tithis: [15], kaal: "sunrise" },
    aliases: ["Puranmashi", "Pooranmashi"],
  },
  {
    key: "jain_parva_tithi",
    traditions: ["jain"],
    rule: { kind: "every_tithi", tithis: [8, 14], kaal: "sunrise" },
    aliases: ["Atham", "Chaudas", "Pakkhi"],
    note: "Ashtami and Chaturdashi of both pakshas; many keep Shukla Panchami too.",
  },
];
