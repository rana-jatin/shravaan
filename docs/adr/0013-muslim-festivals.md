# ADR 0013 — Muslim festivals: a crescent predicted at New Delhi, and said as a prediction

**Status:** Proposed · **Date:** 2026-09-14
**Extends** the festival calendar ([festivals.ts](../../ai/src/domain/panchang/festivals.ts),
[tools/panchang.ts](../../ai/src/tools/panchang.ts)) with a fourth tradition. **Leaves unchanged**
every Hindu, Sikh and Jain row, and how those rows are offered.

## Context

`find_festival` answers for Hindu, Sikh and Jain households. Asked "when is Eid?", it says
`not_in_calendar` — and two tests and a case in `npm run verify:panchang` assert exactly that.
A companion for Indian elders that can date Guru Nanak Jayanti but not Eid is missing the
festivals of about one Indian in seven.

The table's design carries over: rules rather than dates, one table, festivals offered only to the
traditions a deployment names and answered for anyone who asks by name, and a golden date as the
only way a rule stops being `verify`. Four facts do not fit it, and they decide this ADR.

**1. An Islamic date in India is announced, not calculated.** A month begins on the evening its
crescent is sighted, or after thirty days if it is not. Committees declare it that evening — the
Markazi Chand Committee in Lucknow, the Shahi Imams of Jama Masjid and Fatehpuri Masjid in Delhi,
the Nakhoda committee in Kolkata, Majlis Ulama-e-Deccan in Hyderabad, the Kerala Hilal Committee.
The companion answers before that evening, so every date it gives is a prediction. That is a
different kind of uncertainty from `verify`: `verify` means nobody has matched a rule to a printed
date, and a golden date takes it away. Here a rule can match every past month and next month's
date is still a prediction.

**2. India is neither one sky nor Saudi Arabia.** India usually keeps a month a day after the Gulf.
Committees accept a sighting from anywhere in the country, and some regions keep their own: Kerala
and Kargil celebrated Eid on 10 April 2024 while the rest of India kept the 11th; Kashmir's clerics
reported a sighting for Bakrid on 27 May 2026, and the Centre closed its Delhi offices on the 28th.

**3. The Islamic day begins at sunset.** Shab-e-Barat, Shab-e-Qadr and Shab-e-Miraj are nights,
kept on the evening *before* the Hijri date they are named for. The panchang is built on sunrise.

**4. Sunni and Shia keep different days, and one day with different meanings.** Chehlum and
Eid-e-Ghadir are Shia observances. Ashura is a voluntary fast for many Sunnis and a day of mourning
for Shia — "Happy Muharram" is the same mistake as Karwa Chauth to a Sikh grandmother. And some
observances (Milad-un-Nabi, Shab-e-Barat, Shab-e-Miraj) are kept by some Sunni schools and
rejected by others, so a sect does not settle them.

### Measured

[`ai/scripts/hijri-criteria.ts`](../../ai/scripts/hijri-criteria.ts) judges candidate rules against
**20 Hijri month starts India kept between March 2023 and August 2026**, each read off a news report
of the announcement or of the day being observed (sources are in the script, row by row). No printed
Islamic calendar was used: that would be somebody else's prediction, and matching it would prove
nothing. The script also judges **21 evening reports** ("sighted", "not sighted") at the place each
report names. Every rule is evaluated at New Delhi with the coordinates `panchang.test.ts` uses, at
Yallop's best time (sunset plus four-ninths of the lag).

| Rule, at New Delhi | Month starts | Reports, at their own place |
|---|---|---|
| **Odeh zone A** (V ≥ 5.65: visible to the naked eye) | **19/20** | **19/21** |
| Odeh zone A, *or a day earlier* when the evening before was zone B | **20/20** | — |
| Yallop A–B (q > −0.014) | 17/20 | 18/21 |
| Yallop A–C (q > −0.160) | 16/20 | 18/21 |
| Odeh A–B (V ≥ 2) | 16/20 | 17/21 |
| Moon age ≥ 20 h and lag ≥ 40 min | 20/20 | 18/21 |
| Moon age ≥ 24 h and lag ≥ 48 min | 17/20 | 17/21 |
| Arithmetic ("Kuwaiti") calendar | 11/20 | — |
| Moon sets after the Sun, conjunction before sunset (Saudi-style) | 1/20 | 14/21 |

**Zone B is where India splits, and nowhere else.** Five evenings in the sample were Odeh zone B at
Delhi. India did not accept the crescent on three (V 4.45, 4.72, 5.38) or on a fourth with no report
(3.12, the month began two days later), and accepted it on one (4.88). No zone C or D evening was
ever accepted, and no zone A evening was ever rejected.

**The one miss was seen where the sky was better.** On 24 August 2025 the Rabi al-Awwal crescent
was zone B at Delhi (4.88) and Lucknow (5.13) but zone A at Kolkata (5.69), Mumbai (6.82),
Hyderabad (6.91) and Ponnani (8.01). Hyderabad's committee announced it, and India kept
Milad-un-Nabi on 5 September; the Delhi prediction is a day late.

**The two wrong reports are the regions that kept their own day.** Kerala's sighting at Ponnani and
Kargil's, on 9 April 2024, were zone B where they were made (4.07 and 4.78). Delhi was 4.72 and
did not see it. No criterion applied to Kerala's own sky reproduces Kerala's day. Srinagar on
17 May 2026, by contrast, was zone A (5.71): the sighting reported from Kashmir that evening is the
one Odeh predicts there.

## Decision

### 1. One reference point for India: New Delhi

A Hijri month begins on the day after the first evening, from its own new moon onward, on which
the crescent at New Delhi is **Odeh zone A** at best time. Every month is computed from its own new
moon, so a miss in one month does not carry into the next.

The reference is New Delhi and not "anywhere in India". On the five zone-B evenings measured,
taking the best of the eight cities in the script instead fixes Rabi al-Awwal 1447 and breaks
Dhu al-Hijjah 1447 — Srinagar and Kargil were zone A on 17 May 2026 and India kept Bakrid on the
28th. It trades a Milad-un-Nabi miss for a Bakrid one.

The answer does not depend on the person's city, so a question that names only Muslim festivals
does not ask which city they are in.

### 2. Every Muslim date is said as expected, and a zone-B month says which way it can move

Every result from a Hijri rule carries a field saying the date is expected, and the tool
description tells the model to say India fixes it when the new moon that begins its month is
sighted. That sighting is the evening before only on the 1st: Ashura is settled ten days ahead, and
a description that said "the evening before" would be wrong for most rows. When the evening before
the predicted sighting was zone B at Delhi, the result also says it may be a day earlier. With that,
all 20 measured months fall inside what the tool would say.

This is not `verify`. A Hijri rule can still carry `verify` — "Shab-e-Qadr is the 27th night" is a
convention somebody has to match to a published date — and that flag behaves as it does today. The
moon-sighting hedge is permanent and applies to every Hijri row.

### 3. Nights are dated by their evening

An observance kept on the night before its Hijri date is dated by the civil day of that evening —
the convention Diwali and Holika Dahan already follow — and the result says it is a night.

### 4. `muslim` is a tradition; sect belongs to Muslim rows only

`muslim` joins `TRADITIONS`. A Muslim row may carry `muslimSect: "sunni" | "shia"`, set per
deployment by `PANCHANG_MUSLIM_SECT`. A row with a sect is offered only to a deployment naming that
sect; with no sect named, only the rows every Muslim household keeps are offered. Asked for by
name, any row is answered, as today. A value other than `sunni` or `shia` is dropped with an error
at boot and offers that shared set, because offering less is the recoverable mistake; a sect set
without `muslim` among the traditions is ignored with a warning.

This does not touch the Jain `sect` field or any Hindu, Sikh or Jain row. The Jain field is still
not used for offering; that is out of scope here, by decision.

A Muslim row may be `solemn`, and the model is told never to wish anyone a happy one.

A Muslim row may be `onlyWhenAsked`: never offered unprompted, answered when somebody names it.
Milad-un-Nabi, Shab-e-Barat and Shab-e-Miraj are, because some Sunni schools keep them and others
reject them, and no deployment setting records which school a household follows. Turning one back
on is one flag on its row.

### 5. The rows

| Key | Hijri date | Kept | Sect | Notes |
|---|---|---|---|---|
| `islamic_new_year` | 1 Muharram | day | — | solemn: it opens Shia mourning |
| `muharram_ashra` | 1–10 Muharram | span | shia | solemn |
| `ashura` | 10 Muharram | day | — | solemn; "Muharram" in India's holiday lists |
| `chehlum` | 20 Safar | day | shia | solemn; verify |
| `milad_un_nabi` | 12 Rabi al-Awwal | day | sunni | only when asked |
| `shab_e_miraj` | 27 Rajab | night before | — | only when asked; verify |
| `shab_e_barat` | 15 Sha'ban | night before | — | only when asked; verify |
| `ramadan` | the whole month | month | — | first and last day from the month bounds |
| `shab_e_qadr` | 27 Ramadan | night before | — | the South Asian convention; verify |
| `eid_ul_fitr` | 1 Shawwal | day | — | Eid, Meethi Eid, Cheriya Perunnal |
| `day_of_arafah` | 9 Dhu al-Hijjah | day | — | verify |
| `eid_ul_adha` | 10 Dhu al-Hijjah | 10–12 | — | Bakrid, Id-ul-Zuha, Valiya Perunnal, Eid |
| `eid_e_ghadir` | 18 Dhu al-Hijjah | day | shia | verify |

`verify` means what it means for every other row: no report of a day India kept has been matched
to it yet. Seven rows are pinned to one (`panchang.test.ts`); the six flagged are either nights,
whose evening is a convention to confirm, or in months nothing has pinned.

"Eid" is an alias of both Eids on purpose: the name lookup already returns every row a name means,
nearest first.

### 6. Nothing leaves the process

The crescent is computed from `astronomy-engine`, as the panchang is. There is no feed, no key and
no residency question.

## Why not the alternatives

**The arithmetic calendar.** 11 of 20, and it runs a day early in exactly the months people ask
about — all four Ramadans measured, and two of the four Shawwals. It is the right model for a
Dawoodi Bohra household, whose calendar is arithmetic — a later convention, not this one.

**Saudi Arabia's dates.** 1 of 20. India keeps its months a day later, and a companion that followed
the Gulf would wish somebody Eid Mubarak on the last day of their fast.

**Moon age ≥ 20 h and lag ≥ 40 min.** 20 of 20 at Delhi, with thresholds picked after looking at the
data: the age limit sits a tenth of an hour above the oldest crescent India did not accept (19.9 h,
and 19.7 h on another evening). Judged at the places the reports came from, it falls to 18 of 21,
below Odeh. Odeh's threshold was published in 2004 from observations that owe nothing to this
sample.

**Visible anywhere in India.** See Decision 1: it moves the miss from Milad-un-Nabi to Bakrid.

**A Kerala convention.** The measurement above: Kerala's day is not a visibility calculation at
Kerala. A Kerala household gets India's date, sometimes a day late.

**Reading the announcements.** The honest answer to "is Eid tomorrow?" on the 29th evening is the
committee's announcement, and nothing here can hear it. Fetching it means a feed per committee and a
network hop, which is a residency and reliability question this ADR does not open. A follow-up.

**Leave Muslim festivals out.** What ships today.

## Consequences

- **A confident date the week before is a day out about one month in twenty** (1 of 20 measured at
  Delhi), and the zone-B hedge covered that one. The companion never says a Muslim date without
  saying it is expected.
- **"Or a day earlier" is not rare.** 305 of the 1,211 months from 1400 to 1500 AH carry it — about
  one in four, as in the sample (5 of 20) — and of those five, India actually began one a day
  early. Open question 2 is decided with that in view: a hedge said every fourth month has to be
  said lightly.
- **Kerala, Kashmir, Ladakh and Bohra households get India's date**, and it is sometimes a day off
  for them. Documented, not modelled.
- **When a month is a day off, Ramadan is a day off for the whole month**, including "which roza is
  today".
- **The `find_festival` description changes for every deployment**, not only Muslim ones, so
  `npm run verify:panchang` was rerun in full on 2026-09-15, with new cases for Eid in Hindi and
  Malayalam, Ramzan, Shab-e-Barat, Ashura to a Shia household, and a Muslim household with no home.
  Every unchanged Hindu and Sikh case passed. Getting the Muslim cases to pass took three changes
  to the copy, each measured: without a home, `find_festival` calls before asking for a city (the
  model had asked first for "ईद कब है?" six times in six); a night is an instruction to say, not a
  fact about the row; and the solemn sentence names no greeting, because "never wish them a happy
  one" was read aloud. The final run passed 63 of 66, the three being the script's own judging;
  the numbers are in the header of `ai/src/tools/panchang.ts`.
- **Tests that change:** the two tools tests that use "Eid" as the example of a festival not in the
  calendar, and the `eid` case in `verify-panchang.ts`. No assertion about a Hindu, Sikh or Jain row
  changes.
- **New tests:** `hijri.test.ts` pins the 20 month starts in the script's table; the golden-date rule
  in `panchang.test.ts` extends to Muslim rows.
- **The evidence has an edge.** Twenty months, mostly festival months (Ramadan, Shawwal,
  Dhu al-Hijjah, Muharram, Rabi al-Awwal); no Rajab or Sha'ban month is pinned yet. The sources are
  news reports of announcements, not the committees' own notices. A zone-A evening lost to cloud
  would make a month a day *later* than predicted; none is in the sample, and the hedge does not
  cover it.
- **`PANCHANG_` now names a calendar that is not a panchang.** Kept, and documented, the way
  `VITALS_API_*` carries preferences.

## Open questions

1. **Milad-un-Nabi, Shab-e-Barat and Shab-e-Miraj, once a preference exists.** Decided for now:
   only when asked (Decision 4). A per-person preference that records which school somebody
   follows would let a household that keeps them hear about them unprompted.
2. **Is the hedge one field or two?** A flag the model reads as "or a day earlier", or an explicit
   second date. Answered for now by `verify:panchang`: one field. In the final run, all six replies
   to a result carrying `may_be_day_earlier` (Ramzan and Ashura) said it could be a day earlier, in
   one clause. Revisit if a language not yet measured drops it.
3. **Which months to pin next.** Rajab and Sha'ban, so Shab-e-Miraj and Shab-e-Barat rest on more
   than the rule.

## Sources

- The 20 month starts and 21 reports, with one URL per row:
  [`ai/scripts/hijri-criteria.ts`](../../ai/scripts/hijri-criteria.ts)
- Odeh, M. Sh. (2004), "New Criterion for Lunar Crescent Visibility", *Experimental Astronomy* 18,
  39–64
- Yallop, B. D. (1997), "A Method for Predicting the First Sighting of the New Crescent Moon",
  NAO Technical Note No. 69
