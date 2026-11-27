# 08 — Follow-ups

What was deliberately not done, and why. Separate from
[07-defect-register.md](07-defect-register.md): those are things that are
wrong, these are things that are absent. Nothing here is a surprise waiting to
be found — each entry was a decision, and the reason for it is the useful half.

Ordered by how much it would cost somebody to discover it the hard way.

---

## 1. Product decisions nobody has made

### Who sets up a reminder

Medication and the daily check-in are configured **by the person themselves,
out loud, through the model**. That is backwards for a feature whose entire
point is the family's peace of mind, and it is the largest open question in the
elder-care half.

The caregiver dashboard is where it belongs. `frontend/` is a wiring-proof
starter that shows connection status and a settings panel, and makes no product
decision beyond them. Until it exists, a caregiver sets a reminder up on the
device, out loud, standing next to the person it is about — which at least
means nobody is being watched without knowing it.

### Nobody but the person can edit their preferences

The settings panel is `/preferences/me` and only `/preferences/me`. A caregiver
editing an elder's settings is a real requirement and needs the pairing
relationship §2 says nothing establishes — guessing at it would put one user's
name into another user's prompt. The companion-key route (`PUT
/companion/preferences/{uid}`) already writes for a named user, so the missing
piece is authorisation, not plumbing.

### Four preference fields are named and not built

`interests`, `avoid_topics`, `quiet_hours` and `proactive_enabled` were in the
original design and are deliberately absent from the table. Each needs a product
decision about what the agent actually *does* with it before a column is worth
having, and the entries above are the evidence that those decisions are the
scarce thing here, not the schema.

### There is no way to review what the agent remembers about you

The settings panel has a global memory off switch and the voice path has
`forget_this` and `recall`. What nobody has is a list: "here is what I know
about you, delete any of it." That needs an HTTP surface on `backend/`, which
has none, over a fact store that is in-process and does not survive a restart
(§3) — so the screen would be listing something untrue by tomorrow. Worth
building once [ADR 0004](adr/0004-vector-store.md) lands, and not before.

### `EMERGENCY_CONTACTS` is doing three jobs

Medication, the daily check-in and vitals all escalate to the same list as
`raise_alarm`. Reusing it is the conservative reading — in elder care they are
almost always the same people — but the questions are not identical. "Who do I
call if they fall" is not "who wants to know they skipped a tablet", and a
deployment needing them apart needs a second list rather than a workaround.

The boot log says which list a capability is using. That is the whole of the
mitigation.

### A hardware SOS reaches the family but not the person

`elderguard-backend` emails the moment the button is pressed. The companion's
alert watcher skips SOS alerts on purpose: the emergency capability owns what
the device says about an alarm, in copy written for exactly that moment, and
two systems narrating one event to a frightened person is worse than one of
them staying quiet.

The gap is real and named in `ai/src/vitals/alert-watcher.ts`. Closing it means
routing that alert into the emergency capability's acknowledgement rather than
into the vitals ladder.

### Which traditions a person keeps is a deployment setting, not a preference

`PANCHANG_TRADITIONS` and `PANCHANG_REGIONS` decide which festivals the
companion brings up, and they are environment variables because one device is
one person today. The honest home is a stored preference beside the name and
language — something the person or a caregiver sets and can change — but that
is a column on `elderguard-backend` and a decision about who may set it for
somebody else (see "Nobody but the person can edit their preferences"). What
must not happen in the meantime is inference: nothing reads a religion from a
language, a name or a festival somebody once asked about.

A Muslim household's sect is the same shape, one level down.
`PANCHANG_MUSLIM_SECT` decides whether Shia observances are offered. Three more
— Milad-un-Nabi, Shab-e-Barat and Shab-e-Miraj — are offered to nobody, because
some Sunni schools keep them and others reject them, and no setting records
which school a household follows. They are answered when asked. A stored
preference for the school is what would let a household that keeps them hear
about them unprompted; until it exists, each is one `onlyWhenAsked` flag on its
row ([ADR 0013](adr/0013-muslim-festivals.md)).

The place is the same shape. `PANCHANG_LATITUDE`/`PANCHANG_LONGITUDE` are the
home the sunrise is measured for. A person staying at their daughter's house in
another city can now say so — both tools take a `city` — but has to say it
each conversation, and a deployment with no home configured asks every session.
Remembering the city is a stored preference beside the name and language, with
the same open question about who may set it for somebody else. The table it is
resolved against (`ai/src/domain/places.ts`) is Indian cities and towns only,
on purpose: the alternative is the weather geocoder, and a sunrise is not worth
sending somebody's whereabouts out of the country.

### Prayer times, and Ramadan beside the medication reminders

Neither is built. Namaz times are the same astronomy as sunrise — computed
in-process, no hop — and for many Muslim elders the question they would ask a
calendar most often. They were left out because each is a convention: Asr moves
by about an hour between the Hanafi and Shafi'i reckonings, and Fajr and Isha
depend on the angle below the horizon a school uses. That is the same "which
school" preference the festivals lack, and a wrong prayer time is worse than a
missing one.

Ramadan meets the medication capability without either knowing. A reminder due
at two in the afternoon falls inside a fast, and the companion will say it on
time. Whether a dose moves to sehri or iftar is a question for the person's
doctor, not a rule this code should apply. What is missing is somebody deciding
what the reminder says in the meantime.

---

## 2. The seam between the two services

### A resumed session is not checked against its owner

The `uid` used to be whatever a device's `hello` said. Now pairing sets it. The
hello carries the token `/devices/pair` issued, `backend/` verifies it under
the safety service's JWT secret, and `GET /companion/devices/{id}` says who
owns the device (`backend/src/composition/device-auth.ts`). The old entry here
("`uid` is assumed to be the safety service's user id") is closed, except under
`DEV_TRUSTED_UID`, which is for local work and believes the hello as before.

What is still open is `sid`. A hello that names a previous sid resumes that
thread (`Session.#restore`). The store loads the state and turn window by sid
alone, and nothing compares `state.user_id` with the uid that was just
verified. Sids are random and only ever sent to the device that owns them, so
this needs a leaked sid, from a log line for example. But then any paired
device could resume someone else's conversation and have their recent turns in
its prompt. The fix is one comparison in `#restore`, treating a mismatch as a
fresh session. It is a change to the turn loop and was kept out of the admission
change on purpose.

### The companion holds the secret that signs caregiver sessions

Admission verifies device tokens locally, so `DEVICE_TOKEN_SECRET` on the
companion equals `JWT_SECRET_KEY` on the safety service. That key also signs
`type: "user"` tokens, so whoever reads the companion's environment can mint a
caregiver session for any account over there. The alternative is to send the
token to the safety service and have it verify the token as well as resolve
it: one route, and the secret stays in one process. It was not taken because
local verification refuses a forged token without a network hop. Revisit if
the two services ever run on different hosts or under different operators.

### There is no per-user timezone anywhere

`GET /companion/context/{uid}` can return one and the safety service has
nowhere to get it from, so every schedule falls back to `DEFAULT_TIMEZONE`. For
a single-household deployment that is correct. For anything wider it means a
reminder set for "eight o'clock" fires on the server's idea of eight.

A `timezone` column on `users` and one line in the context endpoint.

### The companion's HTTP client does not retry

`shared/providers/http.ts` retries idempotent GETs; `ElderguardClient` has its
own `#send` and does not, because it needs to read 404 and 409 as data before
anything decides whether to retry. In practice a failed alert poll is retried
thirty seconds later by the watcher, and `record` is a POST that must not
repeat — so the gap costs one turn's reading, once.

### A Redis blip turns telemetry ingest into a 500

`enforce_rate_limit` raises when Redis is unreachable, and the telemetry routes
call it before storing anything. Found while running the two services against
each other: the safety service returned "Internal server error" for a perfectly
good reading because a Redis container had gone away. A rate limiter that
cannot reach its store should fail open, or at least fail with a status the
caller can act on.

---

## 3. Infrastructure that is written and not wired

### `RedisMemWriteStream` implements the spec and nothing selects it

It satisfies `docs/02` §3 and `backend/server.ts` never chooses it, so the
`mem:writes` stream is in-process even with `REDIS_URL` set. Tested, documented
at both ends, and a one-line change — but a behaviour change, not a cleanup.

### Half of personalization is durable and half is not

Preferences are rows in Postgres on the safety service and survive a restart.
The facts and episodes the companion distils are in `InMemoryLongTermStore` and
do not — so "call me Amma" outlives a deploy and "my sister is Meera" does not.
Both are documented at their own ends and the asymmetry is invisible from
outside, which is what makes it worth writing down here: a demo that restarts
between sessions will look like the memory feature is broken and the settings
feature works, and that is exactly what is happening. [ADR
0004](adr/0004-vector-store.md) is the fix and is still Proposed.

### MQTT has no authentication and no per-device ACLs

`mosquitto.conf` runs open. `MQTT_USERNAME`/`MQTT_PASSWORD` are read if set and
there is no ACL layer, so any client that can reach the broker can publish
telemetry or an SOS for any device id. The topic-to-device check in
`parse_message` rejects a payload that disagrees with its topic, which stops
confusion and not spoofing.

### The Postgres write-concurrency path is untested

The suite runs on in-memory SQLite, which serialises writes. Nothing exercises
two transactions racing for the same device row — `pair_device` uses
`with_for_update()` precisely because that race exists, and the lock is
therefore unverified.

### paho's Callback API v1 is deprecated

Every MQTT test emits the warning. Moving to v2 changes the `on_message`
signature and is mechanical; it is deferred because the consumer was rewritten
recently and two changes to the same file in one week is how a regression hides.

### `disconnect()` does not drain in-flight writes

`TelemetryMQTTConsumer.disconnect` stops the loop and drops `self._loop`.
Futures already in flight complete or not depending on timing. A bounded drain
would be a dozen lines; the failure it prevents is losing telemetry recorded in
the last moment before a shutdown, which is the least valuable telemetry there
is.

---

## 4. Things that will bite at scale, not at one device

### One replica only

Every boot logs `single replica only` with the list of what lives in the
process: live sessions, chat threads, photo notes and read-aloud tokens, the
recent-exchange bridge, `mem:writes` and long-term memory, and the ops events.
A second replica would not see any of them, so a reminder due on one could
not reach a conversation open on the other. `REDIS_URL` shares sessions,
schedules and escalations and none of the above, which is why the line is a
warning when it is set. docs/09 step 8.2 is the fix: the registry routed over
Redis pub/sub, `RedisMemWriteStream` wired in (§3), and the bridge in Redis.

### The caches are per process

`TtlCache` is in-memory, so two servers keep two copies and a restart
re-fetches. Correct for data this cheap and this public. A shared cache would
mean Redis on the read path for a weather lookup, which is a worse trade than
the duplicate request it saves.

### ioredis logs unhandled error events when Redis is down

Setting `REDIS_URL` with nothing listening produces repeated "Unhandled error
event" stacks. Pre-existing, and now with more clients attached than before:
sessions, schedules, escalations and memory each hold one. The clients all use
`lazyConnect` and recover on their own; the noise is the whole of the problem.

### The Redis contract suites are skipped unless `REDIS_URL` is set

Three suites — session store, schedules, escalations. They have now been run
against a real instance (all green), but CI does not, so they will drift
silently unless somebody runs them before trusting that path.

---

## 5. Copy and language

### Nine of eleven languages are placeholder text

Hindi and English are reviewed; the rest are machine-drafted and the server
warns at boot with the exact list. This covers every catalogue, including the
four new lines the vitals ladder speaks and the medication and check-in copy.
**It is not shippable to users until a native speaker reviews it**, and the
stop-the-music phrases are the loudest case, because a bad translation there
means the music does not stop.

### The copy tables are TypeScript, not JSON

A translator cannot open them. Extracting them would help, and the reason it
has not happened is that the tables carry the reasoning that makes them correct
— which languages inflect for the speaker's gender, why a stop phrase must not
be paraphrased, what was measured — and JSON cannot hold a comment. Doing it
properly means deciding where the reasoning goes first.

### `SYSTEM_PROMPT` is tuned to a model we no longer run

Every measurement in its comment is from `sarvam-105b`. On
`sarvam-105b-conversations` the preamble rate fell from ~78% to 22%, measured
twice. It matters less than it sounds — the silence it covers collapsed from
~12.8 s to ~1.05 s — but the prompt is tuned to the wrong model and re-tuning
it is open work.

---

## 6. Measurement

### Tool selection quality and end-to-end latency are unmeasured

The zero-configuration tool list has grown, and a configured deployment now
offers more still. This is the first thing to measure rather than a background
concern — see [03-latency-budget.md](03-latency-budget.md).

The panchang is the one exception, and the shape of how it was measured is the
thing worth copying. `npm run verify:panchang` drives twenty-two questions —
Hindi, Tamil, Punjabi, Malayalam, Hinglish, a city that is not in India, a
follow-up, Eid asked of a household with no home — through the real client,
registry and executor with the full fourteen-tool list, and judges each run
mechanically. It went from 39/45 to 45/45 in three rounds, and two of the three
fixes were things no offline test could have found: the model guessing a date
fourteen months off, and volunteering a Jain observance to a household that
keeps none. The Muslim cases took three more fixes, 54/63 to 63/66, of the same
kind: asking which city before an Eid date, never saying a night was a night,
and reading "never wish them a happy one" aloud about Ashura. The numbers are in
the header of `ai/src/tools/panchang.ts`. What it does not cover: 66 runs is
enough to see a one-in-three failure and not a one-in-fifty one, and a check
that passes has still had a human read only the replies the regexes flagged. In
a script other than Latin, a missing hedge is flagged for a human rather than
failed.

### The festival rules are proven for two years, in six cities

Every festival without a `verify` flag reproduces a date Drik Panchang or the
Golden Temple's calendar published for 2025 or 2026 (`ai/test/panchang.test.ts`),
and every muhurat matched Drik to the minute on seven weekdays. That is the
evidence and also its edge. What is known not to be covered:

- **Eclipses.** No rule looks at one. 2026's Holika Dahan sat beside a lunar
  eclipse and was disputed in print; the Bhadra rule happens to land on Drik's
  date, but a year where the eclipse is the deciding reason will not.
- **Surya Siddhanta.** The SGPC's jantri reckons solar months by the older
  siddhantic sankranti. One secondary source put 2025's Mesha sankranti at
  08:15 on 13 April — nineteen hours before the Lahiri ingress computed here.
  The "Hindu day of the ingress" rule matches every published Sikh date so far;
  that is two rules agreeing, not the same calculation, and it is unchecked
  against the jantri itself.
- **Rows still marked `verify`** — the server lists the ones a deployment
  offers at boot. Mostly Jain, plus a few Sikh and regional dates nobody has
  checked against a calendar of the right sect or region.
- **Amrit Kalam, Varjyam and Godhuli** are not computed: they depend on
  per-nakshatra tables that could not be confirmed, and a wrong auspicious time
  is worse than a missing one.
- **Vaishnava Ekadashi** is modelled only where a row says so (Vaikuntha
  Ekadashi). ISKCON households can fast a day later than the Smarta date the
  recurring Ekadashi gives, and nothing here tells them so.

### Muslim dates are predicted at one place, and nothing hears the announcement

A Muslim festival's date comes from a crescent-visibility criterion judged at
New Delhi for all of India ([ADR 0013](adr/0013-muslim-festivals.md)). It got 19
of 20 recent month starts exactly, and 20 of 20 counting the "may be a day
earlier" the result carries when the evening before was borderline. Every such
date is said as expected. What is known not to be covered:

- **The announcement.** A month begins when a committee announces the crescent,
  and nothing reaches this process from one. On the 29th evening, "is Eid
  tomorrow?" has a real answer an hour after sunset, and the companion cannot
  give it. A feed per committee is a network hop and a residency decision.
- **Kerala, Kashmir and Ladakh** sometimes keep their own day. No criterion
  applied to Kerala's own sky reproduced Kerala's, so a Kerala household hears
  India's date, sometimes a day late.
- **Dawoodi Bohra households** keep an arithmetic calendar, not a sighted one.
  `PANCHANG_MUSLIM_SECT` has no value for them, and they hear the sighted date.
- **Rows still marked `verify`**: Chehlum, Shab-e-Miraj, Shab-e-Barat,
  Shab-e-Qadr, Arafah and Eid-e-Ghadir. Pinning a Rajab and a Sha'ban would put
  Shab-e-Miraj and Shab-e-Barat on more than the rule.
- **Rows not written**, among them the Shia observance of the Prophet's birth
  on 17 Rabi al-Awwal, beside the Sunni Milad-un-Nabi on the 12th.
- **Urdu is not spoken** ([01](01-architecture.md)), so an Urdu-speaking
  household cannot be answered in Urdu. The live cases cover Hindi, Hinglish,
  Malayalam and English.

### Degradation is tested against simulated failures only

Every provider outage in the suite is a fake throwing on cue. No real outage
has been observed end to end.

### ~~`LOG_LEVEL` does nothing~~ (done 2026-11-09)

Implemented in `shared/src/domain/log.ts`: unset writes every line as before,
and an unknown value refuses to boot. See docs/09 step 2.4.

---

## 7. The mobile health dashboard

### It reads a mock, and nothing is connected to a band

`mobile/`'s Health tab draws vitals, activity, sleep and trends out of
`mobile/src/services/mockSensorService.ts`. No wearable, no HTTP, and — the part
worth knowing — no `elderguard-backend`, which is where this system's real
readings already live. The seam is `SensorService`
(`mobile/src/types/sensors.ts`): every component reads that interface and never
the mock, so a real feed is one more implementation and one argument in
`useSensorData`. What that swap does **not** settle is whose readings they are.
The chat endpoint this app already uses has no auth of its own
(`backend/src/composition/chat.ts` says so in its header), and vitals are not
something to serve to whoever asks — so the honest order is authentication
first, feed second.

### Steps and sleep have no source in this system at all

The vitals in `elderguard-backend` are the ones a band already reports. Steps,
distance, active minutes, sleep duration and sleep stages are not among them —
nothing in this repo records any of them. Wiring the Health tab to the safety
service would therefore light up the vitals half and leave the activity and
sleep halves still reading a mock, which is a worse state than either end of it.
Deciding where those come from is a product decision (§1), not an integration.

### The theme switch is only reachable on the mock feed

All three tabs now draw from `theme/theme.ts`, and the app opens on the calm
light palette; dark is opt-in. But the only switch is in the health header's ⋮
menu, and that menu exists only for the mock feed (it is the demo surface). With
`VITE_SENSORS=phone` or `device` there is no way to reach dark at all. That is
acceptable while light is the product's face, and a settings screen is the
natural home for the switch once there is one; putting it back in a menu that
otherwise forces mock states would mix a real setting with scaffolding.

### Pulse and temperature have no detail screen

Heart rate, blood oxygen, activity and sleep each open one. Pulse reads as
corroboration of heart rate and skin temperature moves half a degree across a
day, so a screen apiece would have been two more taps showing the same shape.
`SensorChart` takes any series, so adding them is a screen rather than a
feature.

### The device card's buttons do nothing

"Manage" and "Pair" are inert. Pairing, forgetting and firmware belong to
whatever real integration replaces the mock, and a button that opens a screen
nobody has designed is worse than one that admits it is not there yet.
"Reconnect" does work, because the mock can honestly answer it.
