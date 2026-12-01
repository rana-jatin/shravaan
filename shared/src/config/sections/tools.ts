/**
 * The external tools a deployment may switch on: weather, news, music,
 * calendars and the panchang. Unconfigured means unregistered.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { opt, num, optNum, list, type Pairs } from "../read.ts";

export function toolsSection({
  news,
  calendars,
  googleCalendars,
}: {
  news: Pairs;
  calendars: Pairs;
  googleCalendars: Pairs;
}) {
  return {
    /** get_weather. Open-Meteo is EU-hosted - see src/tools/external.ts. */
    weather: {
      // --- External tools -------------------------------------------------------

      /**
       * Weather, via Open-Meteo. OFF BY DEFAULT, for the reason ASR failover is.
       *
       * Open-Meteo needs no key and charges nothing, which makes it the obvious
       * choice on every axis except the one this product cares about: it is
       * EU-hosted, so a weather question sends a place name out of India. That is
       * a much smaller exposure than routing a user's VOICE to Deepgram — a city
       * name against an audio stream — but it is the same decision, and it belongs
       * to whoever owns the data-protection posture. See docs/05-open-questions.md
       * Q14 and the divider above `createGetWeather`.
       *
       * Swapping providers is a config change plus the response mapping in
       * builtin.ts, which assumes Open-Meteo's `current`/`daily` shape.
       */
      enabled: opt("WEATHER_ENABLED", "false") === "true",
      apiBase: opt("WEATHER_API_BASE", "https://api.open-meteo.com"),
      geocodeBase: opt("WEATHER_GEOCODE_BASE", "https://geocoding-api.open-meteo.com"),
      /**
       * Only used when the model sends a blank place — never to override one it
       * gave. Unset means the companion asks which city, which is the right answer
       * far more often than a guess is.
       */
      defaultPlace: process.env["WEATHER_DEFAULT_PLACE"]?.trim() || null,
      /**
       * Country tried FIRST when geocoding, then abandoned if it finds nothing.
       *
       * Not cosmetic. Asked for "Allahabad", an unbiased Open-Meteo query returns
       * ten Iranian villages and no Indian hit — a live call returned weather for
       * Razavi Khorasan, fluently and with nothing to mark it wrong. A preference
       * rather than a filter, so "London" still resolves to Britain on the retry.
       * Empty disables it. See PLACE_ALIASES in src/tools/builtin.ts.
       */
      countryBias: opt("WEATHER_COUNTRY_BIAS", "IN") || null,
      /**
       * India Post, for six-digit PIN codes — which Open-Meteo cannot geocode at
       * all. Empty disables pincode support and the tool asks for a place name.
       *
       * One for the residency ledger: this host is in India, so the lookup most
       * likely to be phrased as a number never leaves the country.
       */
      pincodeApiBase: opt("WEATHER_PINCODE_API", "https://api.postalpincode.in") || null,
      /**
       * How long a resolved place keeps its coordinates, in hours. 0 disables.
       *
       * A day, because Pune's latitude does not change and neither does the
       * district a PIN code sits in. It is the hop worth caching hardest: two
       * round trips, and the one that repeats most, since the same few places
       * are asked about all day.
       */
      geocodeCacheHours: num("WEATHER_GEOCODE_CACHE_HOURS", 24),
      /**
       * How long a forecast stays fresh, in seconds. 0 disables.
       *
       * Ten minutes: Open-Meteo publishes on a fifteen-minute cadence, so less
       * buys the same numbers at more cost, and more risks a companion saying
       * it is dry through the first ten minutes of rain.
       */
      forecastCacheSeconds: num("WEATHER_FORECAST_CACHE_SECONDS", 600),
    },

    /** get_news. Feeds are per deployment; unconfigured is unregistered. */
    news: {
      /**
       * News, via RSS. Also off by default, and configured as feed URLs rather
       * than a vendor — which is deliberate: it lets a deployment point at a
       * domestic outlet and keep the hop in India, where a news API would not.
       *
       * Format: `category=url` pairs, comma-separated. Categories outside
       * NEWS_CATEGORIES are ignored at registration, and only the categories
       * actually configured are offered to the model as enum values.
       *
       *   NEWS_FEEDS="top=https://…/national.rss,sports=https://…/sport.rss"
       *
       * No default feeds ship, and that is not laziness. A wrong URL here is a
       * companion confidently reading someone else's headlines, and the repo has
       * no way to verify a feed it has never fetched — the same honesty the
       * Sarvam API bases carry above (Q12).
       */
      feeds: news.pairs,
      /**
       * Comma-separated segments that carried no `=`, in order.
       *
       * Almost always the tail of a URL that contained a literal comma: the pair
       * splits, the first half stays a perfectly valid URL, and the rest lands
       * here. Surfaced rather than dropped because the alternative is a feed that
       * 404s at request time with nothing in the log pointing at the config.
       */
      feedsDropped: news.dropped,
      headlineLimit: num("NEWS_HEADLINE_LIMIT", 5),
      /**
       * How long a feed's headlines stay fresh, in seconds. 0 disables.
       *
       * Five minutes, and the number comes from what news IS rather than from
       * load. A wire service publishes a few times an hour; nobody asking a
       * companion what is happening is better served by a headline five minutes
       * newer. Without it the same feed is fetched once per question, per
       * conversation — and a house with two devices asking at breakfast is the
       * ordinary case, not the busy one.
       */
      cacheSeconds: num("NEWS_CACHE_SECONDS", 300),
    },

    /** play_music. Live radio always; YouTube only with a key. */
    music: {
      /**
       * Music. Radio needs nothing; songs need a YouTube key.
       *
       * Off by default like the other external tools — but note the egress here is
       * larger than weather's. Station METADATA comes from Radio Browser (EU), and
       * the audio streams from whichever third-party host the station runs on.
       * See docs/05-open-questions.md Q14.
       */
      enabled: opt("MUSIC_ENABLED", "false") === "true",
      /**
       * Drop every non-stop transcript while media plays.
       *
       * OFF. It was on, and it was wrong: asking for the weather over the radio
       * got silence, and a companion that stops listening the moment it starts
       * entertaining you is not a companion.
       *
       * The cost of leaving it off is real — the ASR transcribes song lyrics as
       * user speech, and the model will sometimes answer them. Turn this on if
       * that becomes intolerable before ducking exists. "Stop" is matched locally
       * either way and is never affected by this setting.
       */
      restrictListening: opt("MUSIC_RESTRICT_LISTENING", "false") === "true",
      /**
       * Playback volume, 0-100, applied when a stream starts.
       *
       * Below 100 because there is still no device-side AEC. It used to be the
       * ONLY defence: with no ducking, any real volume meant the microphone heard
       * the loudspeaker instead of the person, the ASR never reported speech, and
       * the companion appeared to stop listening — reported live at 55.
       *
       * The device now ducks under both voices (MUSIC_DUCK_VOLUME), so this is a
       * comfort setting again rather than the thing keeping the product usable.
       */
      volume: num("MUSIC_VOLUME", 70),
      /**
       * The ffmpeg that turns a radio stream into 24 kHz PCM for a device that
       * cannot decode one itself (hello `media: "pcm"`, the ESP32). Only run
       * for such a device, so a server with none of them never needs it.
       */
      ffmpegPath: opt("MUSIC_FFMPEG_PATH", "ffmpeg"),
      radioApi: opt("MUSIC_RADIO_API", "https://de1.api.radio-browser.info"),
      /**
       * How often to refill the station list. Never inside a turn — a refresh of
       * six languages measured 4.4 s against the live directory, and it is
       * somebody's volunteer server.
       */
      refreshMinutes: num("MUSIC_REFRESH_MINUTES", 180),
      /** Fallbacks handed to the device per lookup. Stations rot; one is not enough. */
      stationsPerLanguage: num("MUSIC_STATIONS_PER_LANGUAGE", 3),
      /**
       * Drop plain-http streams. 15% of Indian stations are unencrypted, and the
       * device fetches whatever URL a community-edited directory returns.
       */
      secureOnly: opt("MUSIC_SECURE_ONLY", "true") !== "false",
      /**
       * Offered — never taken silently — when a language has no stations at all.
       * Gujarati has zero in the directory. Empty means say so and stop.
       */
      fallbackLanguage: opt("MUSIC_FALLBACK_LANGUAGE", "hi-IN") || null,
      /**
       * YouTube Data API key. Absent means `song` mode is not offered at all — the
       * `mode` enum shrinks to ["radio"].
       *
       * Quota: search costs 100 of 10,000 free daily units, so 100 searches a day.
       * Fine for a prototype, not for users.
       */
      youtubeApiKey: process.env["YOUTUBE_API_KEY"]?.trim() || null,
      youtubeApiBase: opt("YOUTUBE_API_BASE", "https://www.googleapis.com"),
    },

    /** get_appointments and add_appointment. iCal and Google. */
    calendar: {
      /**
       * Calendars, as iCal feed URLs. `label=url` pairs, same parsing as NEWS_FEEDS.
       *
       * The CREDENTIAL-FREE path, and still the fallback: Google publishes a
       * per-calendar "secret address in iCal format" under Settings > Integrate
       * calendar, and a caregiver pastes that one URL. No OAuth, no tokens, no
       * Google Cloud project. Read-only.
       *
       * ⚠ THE URL IS THE CREDENTIAL. It carries a `private-<hash>` segment and
       * anyone holding it can read that diary indefinitely, with no login and no
       * audit trail. It is a secret shaped like a link — never log it whole.
       *
       * The label is SPOKEN, so name it as a person would: `amma=https://...`.
       *
       *   CALENDAR_FEEDS="mine=https://calendar.google.com/calendar/ical/.../basic.ics"
       */
      feeds: calendars.pairs,
      feedsDropped: calendars.dropped,
      eventLimit: num("CALENDAR_EVENT_LIMIT", 6),
      /**
       * Google Calendar API v3 — the upgrade over the iCal feed.
       *
       * Worth it mainly because `singleEvents=true` makes GOOGLE expand the
       * recurrences. Our own expander had seven defects in it (D10), every one of
       * which spoke a wrong appointment aloud; Google's handles BYSETPOS,
       * BYMONTHDAY, RDATE and real TZID conversion, which ours does not.
       *
       * `label=calendarId` pairs. The id is an email-shaped string — a user's own
       * calendar is their Gmail address, and "primary" works ONLY with a
       * credential that has a user identity (never an API key).
       */
      googleIds: googleCalendars.pairs,
      googleIdsDropped: googleCalendars.dropped,
      /**
       * ⚠ AN API KEY READS PUBLIC CALENDARS AND NOTHING ELSE.
       *
       * A key answers "which project is calling"; it carries no user identity and
       * therefore no OAuth scope. Google's discovery document lists a required
       * scope on every write method (events.insert/update/patch/delete), and
       * there is no public-write scope the way there is a
       * `calendar.events.public.readonly` for reads. So with a key alone:
       *
       *   read a PUBLIC calendar ....... yes
       *   read a PRIVATE calendar ...... no
       *   write anything ............... no
       *
       * Use it for public data — a holidays calendar — and nothing more.
       */
      googleApiKey: process.env["GOOGLE_CALENDAR_API_KEY"]?.trim() || null,
      /**
       * A service account, as either inline JSON or a path to the file Google
       * Cloud downloads. THE credential for a private diary and for writing.
       *
       * The setup a caregiver can actually complete: create the service account,
       * then in Google Calendar use "Share with specific people" and paste its
       * `client_email` exactly as they would share with a person. No consent
       * screen, no refresh-token lifecycle, and it works on a consumer Gmail
       * calendar — not only Workspace.
       *
       * Sharing as "Make changes to events" is what enables add_appointment;
       * "See all event details" keeps it read-only.
       */
      googleServiceAccountJson: process.env["GOOGLE_SERVICE_ACCOUNT_JSON"]?.trim() || null,
      /**
       * Which calendar `add_appointment` writes to, by label. A write target is
       * always explicit: with two calendars configured and no target named, the
       * write tool is not registered at all rather than guessing which diary a
       * hospital appointment belongs in.
       */
      writeTarget: process.env["CALENDAR_WRITE_TARGET"]?.trim() || null,
    },

    /**
     * get_panchang and find_festival. Computed in-process; nothing leaves it.
     *
     * OFF BY DEFAULT, and not for residency — there is no hop. Off because a
     * festival calendar says something about which religion a person keeps,
     * and a companion that greets a Sikh grandmother with Karwa Chauth has
     * guessed about her. Somebody who knows her turns it on and names the
     * traditions; nothing infers them, least of all from the language she speaks.
     *
     * Values here are checked in the capability, not thrown on: a malformed
     * latitude costs the panchang, not the whole companion. See
     * ai/src/capabilities/panchang.ts.
     */
    panchang: {
      enabled: opt("PANCHANG_ENABLED", "false") === "true",
      /**
       * Which festival lists are OFFERED unprompted: `hindu`, `sikh`, `jain`,
       * `muslim`, comma-separated. Asked by name, any festival is answered —
       * "when is Guru Nanak Jayanti" deserves a date whoever asks it.
       */
      traditions: list("PANCHANG_TRADITIONS"),
      /**
       * Only with `muslim` above: `sunni` or `shia`, whichever the person keeps.
       * Unset offers what every Muslim household keeps and nothing else; a sect
       * adds its own observances. Named by somebody who knows the person, like
       * the traditions — never inferred. Checked in the capability.
       */
      muslimSect: opt("PANCHANG_MUSLIM_SECT", "").toLowerCase() || null,
      /**
       * Where sunrise is measured. A panchang is a local thing: the tithi of
       * a day is the one in force at THAT sunrise, so Chennai and Amritsar can
       * disagree about which day a festival falls on, and both be right.
       * Required when enabled. City-level precision is plenty.
       */
      latitude: optNum("PANCHANG_LATITUDE"),
      longitude: optNum("PANCHANG_LONGITUDE"),
      /**
       * Regional festivals to include beside the pan-Indian ones — `punjab`,
       * `tamil_nadu`, `bengal`, `kerala` and so on. Empty means pan-Indian only,
       * so a household in Delhi is not told about Vishu.
       */
      regions: list("PANCHANG_REGIONS"),
      /**
       * How a Krishna paksha month is named. `purnimanta` (North India: the
       * month ends at the full moon) or `amanta` (South and West: it ends at the
       * new moon). The same night is "Bhadrapada" to one and "Shravana" to the
       * other; the wrong one is simply wrong to the person hearing it.
       */
      monthNames: opt("PANCHANG_MONTH_NAMES", "purnimanta"),
    },
  };
}
