# CLAUDE.md

Orientation for anyone — human or agent — changing this repo.

`README.md` is the product tour. `docs/` is the spec and outranks both: where
this file and `docs/` disagree, `docs/` is right and this file is stale.

---

## What this is

A multilingual companion voice agent, plus the physical device and dashboard
around it. A person talks to a dedicated device (a Raspberry Pi, `pi/`); it
streams PCM to the `backend` server over a WebSocket; `backend` calls into the
`ai` package, which runs ASR → LLM → TTS and streams audio back. It speaks 11
Indian languages, remembers across days, and lets you switch language
mid-conversation. `frontend/` is a companion control dashboard, still a
wiring-proof starter. `mobile/` is a phone-facing companion app: typed chat by
default, answered by Groq rather than the voice pipeline, with a Voice mode
that hands off to the same Sarvam ASR/LLM/TTS pipeline everything else in this
file describes, and a Health tab — vitals, activity, sleep and trends from a
wearable — which by default talks to no backend at all and reads a
deterministic local mock instead (opted in, it reads the phone's own motion
sensor, or the companion device's sensors through `backend`). Chat and voice are two models but can be one memory: with
`CHAT_SHARED_MEMORY` on, what is typed (or photographed) in one is known in the
other.

It also reminds somebody about their tablets, asks how they are once a day,
keeps the readings they say out loud, and tells their family when nobody
answers. That half leans on `elderguard-backend/`, a Python service that
already ingests telemetry from a wearable band and checks it against anomaly
bands — the companion talks to it rather than keeping a second copy of anyone's
health record.

An npm workspaces monorepo: `protocol`, `clients/web`, `shared`, `safety`, `ai`, `backend`,
`frontend`, `mobile` are npm packages (`package.json` each); `pi/` and `elderguard-backend/` are
separate Python packages (their own `pyproject.toml`), not npm workspace
members. See **Repo layout** below.

TypeScript on Node ≥ 22.6, run directly with `--experimental-strip-types`.
**There is no build step in `protocol`/`shared`/`ai`/`backend`.** No bundler, no `dist/`,
no transpile. `tsc` is a checker, not a compiler (`noEmit`). `frontend/` and
`mobile/` are normal Vite apps and do bundle for production — that constraint
is about the Node packages, not the two browser ones.

---

## Repo layout

```
protocol/  the wire protocols (device, chat, ops events): types, parsers, and
           one JSON example of every message. Imports nothing, so a browser
           can use it too
clients/web/
           @sp-i/web-client: the browser side, framework-free and shared by
           both apps. The device socket, mic capture and PCM playback, the
           chat and read-aloud clients, the language list, the ops view's
           state. Imports only @sp-i/protocol; each app keeps its own hooks
shared/    config loading, cross-cutting types, the http fetch contract,
           retry-with-backoff (three packages reach it)
safety/    elderguard-backend's pure domain, ported into Node (docs/adr/0017,
           paused after stage 1 of 8). Its bands judge a device's own readings
           under DEVICE_ALERTS_ENABLED (docs/adr/0018). A sibling of ai/:
           neither imports the other, and eslint says so, because this holds the
           health record and the bands and ai holds the language model
ai/        the turn-loop pipeline — orchestrator, ASR/LLM/TTS providers,
           tools, capabilities, memory, session store, the scheduler and the
           escalation ladder. Nearly every test lives here.
backend/   server.ts (boot order) + composition/ (the DI root) + transport/
           (the HTTP router, health checks, capability routes, the device
           gateway, and the WebSocket adapters for /device, /chat, /events)
frontend/  React + Vite + TS dashboard starter, plus an operations view over
           the /events stream. Imports @sp-i/protocol and @sp-i/web-client
mobile/    React + Vite + TS phone UI — Groq text chat (POST, or the /chat
           WebSocket with VITE_CHAT_TRANSPORT=ws), Sarvam voice mode, and a
           health dashboard over a mock sensor feed, or the phone's own motion
           sensor with VITE_SENSORS=phone. Imports @sp-i/protocol and
           @sp-i/web-client, and no other workspace package
pi/        Python — the real device: mic in/speaker out, onboard sensors.
           Also the fall model's HTTP service for the ESP32
           (`pi_client.fall.serve`), which runs on the laptop, not the Pi
esp32/     Arduino — the same device on an ESP32-S3: mic, speaker, two
           pulse sensors, a thermometer and a motion sensor, whose readings
           it sends as `telemetry` on the voice socket, and every motion
           frame as `motion`. Not npm; see its README
elderguard-backend/
           Python — telemetry from the band, the anomaly bands, alerts, and
           the identity the companion reads at the top of a session. NOT an
           npm workspace; its own pyproject and its own pytest suite.
SisFall_model/
           Python — the fall detector: training, the artifact, and the ONE
           preprocessing implementation, which pi/ imports rather than
           copies. Its dataset (729 MB) is not in git.
```

`ai/` reaches `elderguard-backend` over HTTP and that service never calls back.
One direction, no inbound auth on a WebSocket server, and an unreachable
service degrades to "I cannot keep that reading" rather than half a state
machine. See `ai/src/providers/elderguard.ts` and that package's README.

`protocol → shared → ai → backend` is one-way: `ai` never imports from
`backend`, `shared` never imports from either, and `protocol` imports nothing. Cross-package imports are bare specifiers
(`@sp-i/shared/config/env.ts`, `@sp-i/ai/orchestrator/session.ts`) resolved
through each package's `package.json#exports` — a wildcard mapping straight to
`.ts` sources, not a build. `frontend` and `pi` talk to `backend` only over
the protocols in `protocol/` (the Pi over `device.ts`; the dashboard over
`device.ts` and `events.ts`); neither imports Node-side code. The Pi is held to it by its own test of the fixtures in
`protocol/fixtures/device/`.

Almost everything that isn't `server.ts`/`composition/`/`transport/` lives in `ai/` —
including `store/` (session working memory), because `orchestrator/session.ts`
depends on it directly. That's not a compromise; it's what the import graph
actually looks like. `docs/01-architecture.md` predates the package split and
stays product-level, not file-level — this file is the only place the split
itself is documented, for now.

---

## Commands

```bash
npm run check      # format:check + lint + typecheck + test — what CI runs
npm test           # runs test --workspaces (ai, safety, backend, ...); no credentials, no network
npm run typecheck  # tsc --noEmit, per workspace package
npm run lint       # eslint (--fix to apply) — one root config, every package
npm run format     # prettier (format:check to verify)
npm run dev        # the backend server, on :8080 (npm run dev -w backend)
npm run device     # the laptop device client: mic in, speaker out (npm run device -w ai, needs ffmpeg)
npm run frontend   # the dashboard dev server (npm run dev -w frontend)
npm run mobile     # the mobile app dev server, on :5174 (npm run dev -w mobile)
```

Any script also runs directly against one package: `npm run <script> -w ai`,
`-w backend`, `-w shared`, `-w safety`, `-w protocol`, `-w clients/web`, `-w frontend`, `-w mobile`. `pi/` is not npm — see
`pi/README.md`.

`npm run verify:*` scripts (now `-w ai`) talk to live providers and need real
keys. They are deliberately outside `check`. `verify:photo` (the two-hop photo pipeline) and `verify:vision` (its
single-hop baseline) are the exceptions to `-w ai`: they live in
`backend/scripts/` because they send the chat endpoint's own prompts, and their
test photos are drawn first by `python backend/scripts/vision-fixtures/make.py`.

**Run `npm run check` before every commit.** Not `npm test` alone: the lint and
format gates catch a different class of problem, and a commit that skips them
tends to be followed by a commit that fixes them.

---

## Architecture

```
pi/ ──ws──▶ backend/server.ts ──▶ ai/orchestrator Session (the turn loop)
                 │                     │
                 │                     ├─▶ ai/providers  Sarvam ASR/LLM/TTS, Deepgram
                 │                     ├─▶ ai/tools      function calling
                 │                     ├─▶ ai/store      working memory (Redis or in-proc)
                 │                     └─▶ mem:writes ──▶ ai/memory/worker.ts ──▶ long-term
                 │
                 ├─▶ ai/scheduler   ticker: a schedule came due
                 ├─▶ ai/escalation  sweep: nobody answered, climb the ladder
                 ├─▶ ai/vitals      watcher: an alert was raised over there
                 │                            │
                 │                            ▼
                 │                   elderguard-backend (HTTP, one direction)
                 │
                 └─▶ backend/composition/  builds all of the above at boot,
                                            from ai/ + shared/config

The three loops reach a live conversation through `SessionRegistry`, which
hands back three verbs: say this prepared sentence, and open or close the ear
of a device that waits to be woken. A capability holding it cannot run a turn,
reach the model, or read a transcript.
```

**The layering, and it points one way.**

| Layer | Package | Rule |
|---|---|---|
| `domain/` | `shared/` (cross-cutting) or `ai/` (turn-loop-specific) | Pure. No I/O, no clients, no config reads. Fully unit-tested. |
| `providers/`, `store/` | `ai/` | Everything that leaves the process, behind an interface. |
| `tools/` | `ai/` | The model's function-calling surface. |
| `orchestrator/` | `ai/` | The turn loop. Depends on interfaces, never on concrete providers. |
| `composition/` | `backend/` | The only place that picks implementations. |
| `transport/` | `backend/` | Sockets and requests in, service calls out. No product logic: an adapter parses, admits and dispatches. |
| `server.ts` | `backend/` | Boot order, and mounting the transports. |

`domain/` importing from `providers/` is a smell. `domain/radio-catalogue.ts`
was the one instance — it did network I/O from inside `domain/` — and now lives
at `ai/src/providers/radio-catalogue.ts`. This paragraph claimed that move for a
while before it happened, which is its own lesson: a rule the docs assert and
the tree does not follow is worse than a rule nobody wrote down. If you find
another, move it the same way.

**No import cycles.** There were three (type-only, in `tools/`) and they are
gone. Keep it that way; a cycle usually means a type is defined next to one of
its producers instead of next to its consumer. The package boundaries add a
second way to get this wrong: `ai/` reaching into `backend/` (even by mistake,
via a relative path escaping the package) would create a cycle with
`backend → ai`. ESLint enforces the package direction now, relative paths
included (`no-restricted-imports` in `eslint.config.js`), along with
`domain/` never reaching `providers/` or `store/`. Type-only cycles inside a
package are still a discipline, not a guarantee.

---

## The conventions that are load-bearing

**Every I/O boundary is injectable, and this is why the test suite needs no
credentials.** Providers take an `HttpFetch`; `Session` takes `makeAsr` /
`makeTts` / `makeLlm` factories. A test hands in a fake and never opens a
socket. If you add something that talks to the network, it takes its client as a
dependency — otherwise you have made a piece of the system untestable, and
`docs/07-defect-register.md` §9 records what that cost last time.

**A domain outcome is data; only infrastructure throws.** A tool returning
`{repeated: false, reason: "nothing_said_yet"}` succeeds. `ok: false` costs a
`spoken_fallback_key`, and every key costs eleven translations — so modelling
"there is nothing to repeat" as an error would let the translation backlog, not
the engineering, decide how many tools this product can carry. Read the header
of `ai/src/tools/builtin.ts` before adding a tool.

**Unconfigured means unregistered means never described to the user.** An agent
that offers the weather and then cannot fetch it is worse than one that never
mentioned it. External tools are factories, registered only where a deployment
configured them. See `ai/src/tools/external.ts`.

**Config is nested by concern** — `cfg.weather.apiBase`, `cfg.mail.smtp.host`.
Validate at boot and fail there, not on the first session. `.env.example` (at
repo root, covering every package) is kept in sync with `shared/src/config/` by
hand; if you add a variable, document it there. Each concern is a section in
`shared/src/config/sections/`, and `env.ts` only runs the checks that span
sections and puts them together, in an order that is also the order a bad
environment's errors are reported in.

**Residency is a decision, not a default.** Every hop is Sarvam, in India, on
purpose. Anything that relocates a user's voice or words out of the country —
the Deepgram ASR and TTS standbys, care signals, Open-Meteo — is opt-in and says so at
boot. Do not flip one of those defaults without reading
`docs/05-open-questions.md` Q14.

**Comments explain why, not what.** This codebase's comments carry measurements,
rejected alternatives and the reasoning behind a constant. When you move code,
move its comment with it. When a comment says something was measured, do not
paraphrase the numbers away.

---

## Things that will surprise you

- **`mem:writes` has a Redis implementation that is not wired.**
  `RedisMemWriteStream` implements the `docs/02` §3 spec and `backend/server.ts`
  never selects it, so the stream is in-process even with `REDIS_URL` set.
  Tested, and documented at both ends. Wiring it is a one-line change and a
  behaviour change.
- **`ai/src/orchestrator/session.ts` is ~1600 lines on purpose.** The turn loop,
  barge-in, tool rounds and the degradation ladder are one machine. Pieces with
  a real seam were extracted; `#openAsr` touches fourteen pieces of private
  state and was deliberately left alone.
- **Never cast to `Config`; use `testConfig()`.** Two fixtures once built one
  with `as unknown as Config`, and the nested-config migration typechecked clean
  while thirteen tests failed for exactly that reason. Both now go through
  `testConfig()` (`ai/test/helpers.ts`), and eslint rejects the cast — so a
  config rename fails the build at the fixture instead of at runtime.
- **The server will not boot until you say how devices are admitted.** Set
  `DEVICE_TOKEN_SECRET` (the safety service's `JWT_SECRET_KEY`, plus
  `VITALS_API_*`) or `DEV_TRUSTED_UID=true`, never both. With a secret, a hello
  must carry the device's pairing token. The uid is whoever
  `/companion/devices/{id}` says owns that device, and `hello.uid` is ignored.
  While the safety service is unreachable every device is refused
  (`auth_unavailable`): this call fails closed where every other call to that
  service degrades. `DEV_TRUSTED_UID` believes the hello as sent, for local work
  and the test suite. See `backend/src/composition/device-auth.ts`.
- **Capability routes are admitted the way a device is.** A capability may
  return `routes` on its report; they mount under `/api/cap/<name>/` and every
  caller goes through the socket's own `DeviceAuth` first:
  `Authorization: Bearer <device token>`, or `X-Claimed-Uid` under
  `DEV_TRUSTED_UID`. A handler gets the admitted person and never a credential.
  The first is medication's read-only `GET /api/cap/medication/schedules`. See
  `backend/src/transport/capability-routes.ts`.
- **`/events` exists only with `OPERATOR_TOKEN`.** It streams every live
  session, degradation, proactive line and reminder step for every person on
  the server, so it takes its own credential (a device token names one
  person's device). Unset, the path answers 404. The token is the first frame,
  never the URL. No event carries what anybody said or a reading's value, and
  that is an allowlist test on the union in `protocol/src/events.ts`, not a
  convention.
- **`LOG_LEVEL` filters only when set.** Unset writes every line, as the server
  always did; an unknown value refuses to boot. A logger passed to `start()`
  is not filtered (`shared/src/domain/log.ts`).
- **`DEVICE_FRAME_MS` and `MUSIC_DUCK_VOLUME` are read by the device clients**
  (`ai/scripts/device-client.ts` and `pi/pi_client/main.py`), not the server.
- **`HOLDING_AUDIO_DIR` defaults to `../ai/assets/holding`**, relative to
  `backend/`'s cwd — where `npm run dev` launches the server from. Overriding
  it for some other launch method means recomputing that relative path from
  wherever the process actually starts.
- **The three Redis contract suites are skipped unless `REDIS_URL` is set.**
  Session store, schedules and escalations. They HAVE now been run against a
  real instance and were green, so the line that used to sit here — that they
  had never been executed — is no longer true. CI still does not run them, so
  they will drift silently unless somebody runs them before trusting the path.
- **One replica only, and the boot log says so.** Live sessions, chat
  threads, the recent-exchange bridge, `mem:writes`, long-term memory and the
  ops events all live in the process, and nothing routes between processes:
  a reminder on one replica cannot reach a conversation open on another.
  `REDIS_URL` does not change that (the line is a warning then). docs/09 8.2
  is what fixing it takes.
- **Three loops, and only three.** The ticker fires a due schedule
  (`ai/src/scheduler/`), the sweep walks an unanswered reminder up its ladder
  (`ai/src/escalation/`), and the vitals watcher polls the safety service for
  alerts raised where this process cannot see them (`ai/src/vitals/`), and
  polls at once when that service's alert stream rings. The stream is not a
  fourth loop: it carries an alert id and nothing else, the poll is still how
  an alert arrives, and the connection is outbound like the poll
  (`ai/src/providers/alert-stream.ts`, `VITALS_ALERT_STREAM`). All
  three are inert until a capability hands them work, so a default build starts
  none of them. A fourth loop should be a conversation, not a commit.
- **`onOccurrence` never speaks.** The sweep owns every utterance the device
  makes without being asked, so exactly one code path says a reminder out loud
  and exactly one decides whether it landed. A capability that spoke at
  schedule time would make the first attempt follow different rules from the
  retry.
- **Half of personalization survives a restart and half does not.** Settings a
  person *chose* — what to call them, the language to open in, pace, reply
  length, memory on/off — are rows in Postgres on `elderguard-backend` and come
  back on `JsonContext.preferences`. Facts the distiller *inferred* are in
  `InMemoryLongTermStore` and are gone on restart. So "call me Amma" outlives a
  deploy and "my sister is Meera" does not. Both halves are documented at their
  own ends; the asymmetry is only visible from here.
- **`VITALS_API_BASE`/`VITALS_API_KEY` also carry preferences.** The name says
  vitals because that is the capability that configured the client, and
  `ai/src/capabilities/vitals.ts` contributes `fetchContext`,
  `savePreferences` and (when opted in) `fetchHealthSnapshot` from it. Unset,
  `set_preference`, `set_language` and
  `set_speaking_pace` still work for the conversation in progress and write
  nothing down — the tools report `remembered: false` rather than promising
  otherwise.
- **A stored language is a seed and a TTS voice, never a prompt instruction.**
  `preferencesBlock` renders the name, the pronouns and the reply length, and
  deliberately says nothing about language or pace. A standing "speak Tamil"
  would fight gates 2 and 3 on every code-mixed turn, and a model told to speak
  slowly writes shorter sentences rather than talking slower. There are tests
  asserting both absences. The typed chat does not name one either, and a
  photo sent with no caption is therefore answered in English: naming the
  language was built and measured, and moved the script without making the
  writing trustworthy — a Hindi reply about a medicine ended in Turkish. See
  `IMAGE_ONLY_PROMPT` in `backend/src/composition/chat-photo.ts` for the
  numbers and what would change it.
- **Nothing tells anybody their reading looked wrong.** Vitals results carry a
  number, a unit and a time, and there is a test asserting they carry nothing
  else — a tool result is handed to a language model and spoken aloud in the
  same turn, so a field named `severity` is medical advice with extra steps.
  The same holds for the health snapshot below, at both ends. The numbers go to
  the family, who can act on them; the person is asked how they are, in
  reviewed copy. See `ai/src/capabilities/vitals.ts`. THE EXCEPTION IS THE
  PHONE, under `DEVICE_ALERTS_ENABLED` (off by default, ADR 0018): the Health
  tab labels each of the device's newest readings "Safe" or "Unsafe" from the
  bands. The device itself still says no number and no judgement, and the
  voice tools are unchanged.
- **With `VITALS_SNAPSHOT_IN_PROMPT=true`, the model sees readings it was not
  asked about.** Off by default. When on, the newest reading of each kind and
  the newest fall are rendered LAST in the system message every turn, as
  reference: the model is told not to raise them, not to judge them, and not
  to mention a fall first. It is a separate fetch (`fetchHealthSnapshot`,
  `/companion/snapshot`), not a field on context — context stays health-free
  for everyone. A turn never waits for it; the fetch starts on a turn and lands
  for the next. The fall comes from the SisFall model on the Pi's IMU through
  the existing `motion_state: "fall"` path, and its probability never leaves
  `raw_payload`. See `docs/adr/0014-health-snapshot-in-prompt.md`.
- **The anomaly bands live in the Python service and nowhere else.** One place
  judges a vital sign. `ai/src/domain/vitals.ts` mirrors that service's INGEST
  limits so a value that would bounce off the API is refused locally with a
  reason the device can say — those are "no person has this" bounds, not
  thresholds, and confusing the two would put a second opinion in the companion.
  SINCE ADR 0018 THERE IS A SECOND COPY OF THE SAME TABLE: the Node port in
  `safety/src/domain/bands.ts`, which judges only a device's own readings (the
  ESP32's, which never reach the Python service). It is a copy, not a second
  opinion: stage 1 of ADR 0017 checked it against the Python functions on 682
  inputs. Until the Python service is gone, a band changed in one place is
  changed in both. `ai/` may not import it; composition hands it in.
- **`shared/src/providers/http.ts` retries GETs and never anything else.** The
  method is the gate rather than the caller's diligence: retrying the POST that
  stores somebody's blood pressure is a second row in their health record.
  `retry: true` on a POST is ignored, and there is a test on that.
- **Nine of eleven languages have placeholder spoken copy.** The server warns at
  boot. It is not shippable to users until a native speaker reviews it.
- **The ASR standby has two ears.** Flux hears Hindi and English, as it always
  did; Nova-3 hears the other nine (ADR 0020), `language=multi` for six of them
  and pinned for Malayalam, Punjabi and Odia. Each language is opt-in
  (`ASR_FAILOVER_LANGUAGES`, Hindi and English by default), because Nova has no
  turn-taking: a turn ends at its `UtteranceEnd`, ~1.4 s after the last word,
  and NOT at `speech_final`, which split a Hindi sentence at its comma live.
  Both are `provider: "deepgram"`; `AsrSpec.model` says which.
- **Bulbul has a standby voice now, off by default.** `TTS_FAILOVER_ENABLED`
  (ADR 0019) lets a session whose language is in `TTS_FAILOVER_LANGUAGES`
  (Hindi and English by default) keep talking in a Deepgram Flux voice when
  Bulbul has spent its reconnects, for the rest of that session and never back.
  It is a different person's voice and nobody is told; the reply in flight is
  lost; and the companion's replies go to Deepgram (`DEEPGRAM_TTS_BASE`, India
  by default — whether that endpoint keeps them in India is Deepgram's to say,
  docs/05 Q14). Six of the eight languages Deepgram speaks are Early Access with
  no number normalisation and nobody has listened to them: `npm run verify:tts
  -- --render` writes the set. The plan is checked at boot even while the flag
  is off. The copy is masculine, so the default voices are male.
- **`SYSTEM_PROMPT`'s tuning was measured on a model we no longer run.** The
  numbers in its comment are for `sarvam-105b`; we run
  `sarvam-105b-conversations`. Re-tuning is open work.
- **A game round lives on the session object and nowhere else.** `start_game`
  is the first tool that spans turns, and its state is deliberately not in
  Redis: the round holds an answer key that must not leave the process and a
  score that is explicitly not a record of the person. So "what did I score
  yesterday" has no answer, by design. See `docs/adr/0010-games-and-activities.md`.
- **Game results must never reach care signals.** A digit span looks enough
  like a cognitive screening item that the line has to be written down. Nobody
  consented to a test; it is a pastime.
- **The panchang is astronomy, and its test is a printed calendar.**
  `ai/src/domain/panchang/` computes sunrise, tithi and every muhurat in-process
  (`astronomy-engine`, MIT — no network), and `ai/test/panchang.test.ts` pins it
  to Drik Panchang's published values. A festival date is a RULE in
  `festivals.ts`, and a rule without a `verify` flag must have a golden date in
  that test or the suite fails. So changing a rule means finding the published
  date it now reproduces, not reasoning about it. Two definitions look wrong and
  were measured: moonrise is the Moon's centre, not its limb (Drik, to the
  minute), and a tie between two days goes to the FIRST, not the fuller one.
- **The panchang offers festivals only for traditions somebody named.**
  `PANCHANG_TRADITIONS` gates what `find_festival` lists and `get_panchang`
  mentions; a festival asked for by name is answered for anyone. Nothing may
  infer a religion — not from language, not from a question once asked. A
  Muslim household is narrowed once more: `PANCHANG_MUSLIM_SECT` adds a sect's
  own observances, and three that schools disagree about are offered to nobody
  (`onlyWhenAsked`). That sect is Muslim-only; the Jain rows' `sect` field
  exists and still gates nothing.
- **With no home configured, the panchang asks which city.** Both tools take a
  `city`, resolved against an offline table of Indian places
  (`ai/src/domain/places.ts`) — never the weather geocoder, which leaves the
  country. The model is told to keep passing the city for the rest of the
  conversation; nothing stores it, so the next session asks again. Weather's
  old-name table (`PLACE_ALIASES`) lives in that module too. The exception is a
  Muslim festival, which `find_festival` answers for India without a city — and
  its no-home description differs from `get_panchang`'s on purpose, because the
  shared one made the model ask first (measured, in the header of
  `ai/src/tools/panchang.ts`).
- **A Muslim festival date is a prediction, and one date for all of India.**
  `ai/src/domain/hijri/` predicts the crescent at New Delhi for every household
  — Chennai gets Delhi's date on purpose — and every result carries
  `moon_sighting: "expected"`. It matched 19 of 20 recent month starts, and 20
  of 20 with the day-earlier hedge; nothing hears the committees that actually
  announce them. A Muslim row's golden date in `panchang.test.ts` is a reported
  day India kept, not a printed calendar. See `docs/adr/0013-muslim-festivals.md`.
- **The wake word and the voice check run on the device, and fail open.**
  `pi/pi_client/wake/` (openWakeWord features, our heads on numpy) and
  `pi/pi_client/voice/` (CAM++ on the wake clip), in-process on the Pi and as
  a child process of `npm run device -- --wake`. A device whose detector will
  not load streams all day, as before, and says so. The models are not in git
  (`pi/models/`) and are PROVISIONAL: W-0 was skipped, the phrase heads were
  trained on synthetic Bulbul speech only, and every threshold is a default
  (ADR 0015 W-2). The voiceprint never leaves the device; the server only ever
  sees `{ match, score, model }`, and "learn my voice" is off unless
  `VOICE_ENROLMENT_ENABLED` (consent is ADR 0015 open question 3).
- **The mobile Health tab reads a mock, the phone, or the device, never the
  safety service.** By default vitals, activity, sleep and trends in `mobile/` come
  from `mobile/src/services/mockSensorService.ts` — no WebSocket, no HTTP, no
  `elderguard-backend`. With `VITE_SENSORS=phone` they come from the phone
  (`phoneSensorService.ts`): steps from its accelerometer while the page is
  visible, nothing else, and a card saying heart rate, SpO₂, pulse,
  temperature and sleep need a wearable. The step counter's thresholds are
  judgement tested on synthetic traces, not tuned on a phone. It is deterministic on purpose (history is a hash of
  (day, slot), so a chart is reproducible and `Math.random()` appears nowhere
  in it), and the seam for a real band is the `SensorService` interface in
  `mobile/src/types/sensors.ts`: every component reads that and nothing else,
  so swapping the feed is one implementation plus one argument to
  `useSensorData`. The tab compares a reading against the same person's recent
  readings and never against a band of its own — no band lives in the phone.
  What it does show, on the device feed under the server's
  `DEVICE_ALERTS_ENABLED`, is the server's band for each newest reading ("Safe"
  or "Unsafe") and a banner while an alert is open (ADR 0018). The third feed is
  `VITE_SENSORS=device` (`deviceSensorService.ts`): see the next entry. One
  section reads none of the three: "How fall detection works", at the foot of
  the tab, draws SisFall's own recordings cut into the fall model's 2 s windows
  (`mobile/src/data/fall-windows.json`, written by
  `mobile/scripts/make-fall-windows.py` with the model's own preprocessing and
  the subject-held-out fold models). It is somebody else's data on purpose and
  says so on screen; `mobile/test/fall-windows.test.ts` holds the file to
  `preprocess.py`'s window grid and labels.
- **A device's `telemetry` stays in this process, not the safety service.** With
  `DEVICE_SENSORS_ENABLED`, a device's heart rate, SpO₂, pulse and temperature
  (esp32/ sends them every two seconds) are kept per person for 24 hours IN THE
  PROCESS by the `sensors` capability, and served at
  `GET /api/cap/sensors/readings`, which the phone polls as `VITE_UID`. They
  never reach the safety service, so they never meet its anomaly bands there.
  With `DEVICE_ALERTS_ENABLED` they meet the Node copy of those bands instead
  (ADR 0018): the route carries each newest value's `statuses`, and a reading
  out of range for `DEVICE_ALERT_SUSTAIN_SECONDS` (10) opens the vitals alert
  ladder. Without it, they alert nobody. That is a second, smaller copy of somebody's readings,
  which the Vitals block of `.env.example` warns against, and it is kept small
  on purpose: a display buffer, not a record. docs/09 8.4 is the path that
  would put them in the record. It needs a phone credential, and 5.2 decided
  phones do not log in. The device computes the numbers itself; the server
  only drops values no person has (the safety service's ingest limits). The
  voice model does not see them by default. `DEVICE_SENSORS_TOOL` registers
  `device_readings`, a tool it calls when asked, which returns the latest frame
  only if it is at most 10 seconds old. Nothing goes in the prompt: it was a
  prompt block first, and a block that moved every turn sat ahead of the whole
  history and broke the cached prefix (ADR 0016). A turn that asks costs one
  more model round. Whether the model picks this tool over `recent_vitals` has
  not been measured. Typed chat, sensor history, raw light levels and the
  safety service stay outside it.
- **The ESP32's falls are detected in another process, and only shown.** The
  SisFall model cannot run on that chip, so the board sends every 200 Hz frame
  of its MPU-6050 as `motion` (raw FIFO bytes, base64, a batch every quarter
  second), and with `FALL_DETECTOR_URL` the `fall` capability forwards each
  connection's stream, in order, to `python -m pi_client.fall.serve` on the
  laptop. That runs the Pi's own `FallDetector`, `decode_fifo` and axis map, so
  there is still one preprocessing implementation. A hole in `seq` starts the
  detector again, never a window across it. A fall becomes a `FALL detected`
  log line and a row on the phone's Health tab (`GET /api/cap/fall/status`,
  the day's falls kept in the process, a time each and no probability). Without
  `DEVICE_ALERTS_ENABLED`, NOTHING ELSE: no alert, no question to the person, no
  family email, because the companion's routes on the safety service cannot
  file a fall and the board has no credential there. With it (ADR 0018), the
  fall opens the vitals alert ladder in this process: the device asks, asks
  again, and the family is emailed if nobody answers. The safety service still
  never hears of it. See `ai/src/capabilities/fall.ts`. With a fall on it, the fall
  card opens that fall (`GET /api/cap/fall/moments`): |a| as the model read it
  (its own 50 Hz signal) from 4 s before to 5 s after, every window scored in
  that span, and WHY the window fired. The fall service works that out by
  scoring the window again with each of six parts of it (impact, free fall,
  their order, rotation, tilt, movement overall) swapped for SisFall's
  everyday median, and sends only decisions: needed, counted, barely or
  against (`pi/pi_client/fall/reasons.py`). Still no probability, and no
  size for any reason. The medians come from
  `SisFall_model/models/everyday_reference.json`, written by
  `python SisFall_model/src/reference.py` from the training table, which is
  not in git; without that file the detector runs and says why it cannot
  explain. The server holds 8 s of motion so a fall has its "before", keeps
  the newest 10 falls with theirs, and forgets the rest. With
  `FALL_LOG_PATH` each fall is ALSO appended to a local JSON Lines file
  (`ai/src/store/fall-journal.ts`): once when found, once when nothing more
  will be added to it, the later line winning; the last day is read back at
  boot, and the file is never pruned. Still no probability, still nobody
  told, and a file that will not write never stops detection. A live graph of the
  last 15 s came first and was taken out: it showed the detector working and
  nothing about a fall.
- **The ESP32's fall threshold can be raised, and only by somebody saying yes.**
  With `--calibrate DIR` (`FALL_CALIBRATION_DIR`), the fall service keeps ONLY
  the seconds around each moment the live detector flags (3 s before its
  window to 5 s after, on the live window grid, as CSV `predict.py` reads);
  between flags it holds 10 s in memory and counts how long it watched, and
  writes nothing. That is enough because a proposal only goes up, and a higher
  threshold can only stop flagging what the current one flagged. Every 15
  minutes of watching it scores the round's clips again with the model's own
  `read_signal`/`score_signal`/`merge_events` (`pi/pi_client/fall/
  calibration.py`). If they hold more events than the artifact's own target
  allows for that much watching (a false alarm an hour, so none in a quarter
  hour), and a HIGHER row of `threshold_sweep.csv` would not, the phone's
  Health tab lists the flagged moments and asks (`/api/cap/fall/calibration`).
  Never down: an ordinary quarter hour holds none of the hard everyday
  activities the trained threshold was chosen against. Never past the sweep's
  highest row, so every cost shown is SisFall's measured sensitivity. A
  declined round is never counted again, because "keep" may mean one was a
  fall. A round is not closed while a clip is still collecting its "after".
  The threshold is the service's, for every stream, and comes back after a
  restart for the same model only. Only thresholds, times and counts leave
  that process, never a probability. The Pi's own detector is untouched.
- **The fall service has no login, so on a public address it takes a secret.**
  `FALL_DETECTOR_TOKEN` (the same name and value on the service and the server)
  is sent as `Authorization: Bearer`; with it set the service answers 401 to
  everything but a bare `/health` (`{"ok": true}`, for a platform health check),
  and a service told to listen on anything but loopback REFUSES TO START without
  one. Without that, anybody who found the URL could `POST /v1/calibration` and
  raise the threshold, or feed it motion and raise falls. The server refuses to
  boot with a short token, a token with no `FALL_DETECTOR_URL`, or one that
  would go over plain `http://` to another machine. A 401 is reported as the
  secret being wrong, not as the service being down. See
  `pi/pi_client/fall/serve.py`.
- **The phone can open a device's microphone, under `TAP_TO_TALK_ENABLED`.**
  Off by default. The mobile Voice tab then offers "This device" (its own call,
  as before) or "Companion device", where it closes its own call and a tap
  calls `POST /api/cap/talk/wake`: every session of that person whose device
  said `listen: "on_wake"` wakes, as a device's own wake would, and sleeps
  after `LISTEN_IDLE_MS`. A second tap, or switching back to "This device",
  calls `POST /api/cap/talk/sleep`, which closes the ear AT ONCE, mid-sentence
  if need be (`Session#sleep`), and cancels a pending ASR reopen so the stop
  is not undone a moment later. It is not a mute: a reminder can still open
  the ear for its answer. `wake` and `sleep` are the verbs on `LiveSession`
  beside speaking, and the caller learns whether the ear is open and never what
  it heard. The ESP32 now says `on_wake`, since it has no wake word: before, it
  streamed all day, and in the same room as the laptop's call both answered.
  See `ai/src/capabilities/talk.ts`.
- **Typed chat and the voice line share a memory only under
  `CHAT_SHARED_MEMORY`** — off by default, separate from `GROQ_ENABLED`,
  because it sends what was SAID on the India-resident line to Groq (docs/05
  Q14). When on, `backend/src/composition/chat.ts` admits the caller with the
  socket's own `DeviceAuth` (so under `DEVICE_TOKEN_SECRET` a bare uid gets the
  memoryless chat, never a claimed memory), renders the same
  `preferencesBlock`/`profileBlock` the voice prompt does, and writes every
  exchange to `mem:writes` under a server-minted `chat:<uuid>` sid. A photo is
  remembered as what the vision model said about it, never as the picture.
  Both channels also read and write a **recent-exchange bridge**
  (`ai/src/store/recent-exchanges.ts`): the last hour, verbatim, so "what did I
  just show you?" works on the next voice turn, before the distiller has
  decided anything. It is in-process even with `REDIS_URL`, and obeys the same
  two switches as `mem:writes` — memory off, and a visitor's voice.
- **A chat conversation ends by going quiet.** HTTP has no hang-up, so its
  `session_closed` fires after `TTL.SESSION_SECONDS` idle, when the same person
  opens a new chat screen, or at shutdown. Until then it has no episode; the
  bridge's hour is what covers that gap.
- **A photo is answered in two hops, and the first is never shown.** The vision
  model reads it into a fixed JSON record (a category, plain English notes, the
  printed words, a few safety flags); the text model — `GROQ_MODEL`, which
  cannot see — writes the reply from that record under the rules of its
  category: medicine, plant, outfit, bill, general, or a private document. The
  record is parsed, retried once if it is not the record, and scrubbed in code
  before anything keeps it (`backend/src/composition/chat-photo.ts`,
  `chat-photo-pii.ts`). The rules are the ones the single-hop prompt was
  measured to need — the vision model misread an expiry in 3 of 5 replies at the
  old photo size, invented "(Dose: 1 tablet)", and took Groq's tiles of one
  photo for several; numbers in the header of `verify-vision.ts`, which now
  measures the old shape as a baseline. MEASURED 2026-12-01 (`npm run verify:photo`,
  two drawn cartons, `--repeat 5`): qwen takes `json_schema` strict with an
  image; 10/10 records parsed, none cut off, 8/8 facts, no expiry wrong. The
  text model misspelt the brand ("Glucornorm") and dropped the check-the-pack
  ending on a caption-less reply in the first run; with `COPY_PRINTED` and the
  ending put after any question, the brand came back as printed 20/20 and the
  ending was last in 16/16 replies that gave the expiry. Hindi read cleanly.
  TAMIL STILL GARBLES WORDS around correct values ("500 மெகா" for 500 mg), so
  an explicit Tamil reply is not ready. Drawn cartons, so the reading numbers
  are optimistic. A change to the prompt or the rules is a change to measure.
- **Only an ID or a card makes a photo private, and a private photo is dropped
  whole.** Aadhaar, PAN, a card number that passes Luhn, and a passport, voter or
  licence number beside its name make the whole record `sensitive_pii`: the
  words and notes are replaced by one fixed sentence, nothing is noted for a
  follow-up (and the last photo's notes are cleared), nothing reaches `mem:writes`
  or the bridge, and the reply says it will not keep or repeat any numbers. It
  does NOT say it did not read them: the photo has already gone to Groq. A
  one-time code, CVV or UPI/ATM PIN is hidden in place and the rest of the
  document stays. A bill's account number is let through, by decision
  (2026-12-01); the one crossing is a bill number printed in 4-4-4 groups that
  starts 2-9, which reads as an Aadhaar and is blocked. The model's own
  `sensitive_pii` is trusted, and the code is the second guard, not the first.
- **A photo's reading is kept for a follow-up, briefly, and never written down.**
  `PhotoNotes` holds the record per conversation for the chat's idle window, so
  "and the expiry?" goes to the text model with the same category rules and no
  second photo against a key that allows about three a minute. Never kept for
  somebody with memory switched off. The notes are NOT written to `mem:writes`
  or the bridge: a monitor's display is in them, and what reaches those is the
  reply and a "(sent a photo)" marker, as before. So the voice line cannot be
  asked "what was the batch number?" about a photo; only the chat can.
- **Faces are blurred on the phone, before upload, and it fails open.**
  `mobile/src/faceBlur.ts` runs Google's MediaPipe face detector (BlazeFace, in
  WASM, on the CPU — ML Kit is a native SDK and cannot run in a web page) on the
  downscaled canvas and mosaics each face, grown by 35%, before the JPEG is
  made. The model and runtime are served from the app's own origin
  (`npm run vendor:face -w mobile`, which `dev` and `build` run first), never
  fetched from a CDN by the phone. If they are missing or fail to load, the
  photo goes out as it is; nothing on screen may say faces are hidden for
  certain. On the whole picture the short-range model missed a face 11% of the
  frame wide — a person beside the carton they held up went to Groq unblurred —
  so it looks again in overlapping tiles, held to a stricter bar because the
  tiles also "found" a face in a carton's printed text (`faceRegions.ts` has
  the numbers, from one portrait and two labels). It still misses a face under
  about 6% of the long side, and does nothing about an ID held in a hand. RUN IN REAL CHROME (headless, desktop, 2026-12-01): it
  found the one face in a portrait and blurred it through `fileToDataUrl`, found
  none on a drawn label, and with the model blocked it logged and sent the photo
  unblurred. NOT run on a phone, with several faces, or through the Chat tab.
- **A photo with no caption is answered in English, and one with a caption in
  the caption's language.** That is the only thing the chat says about
  language: no stored preference, no locale hint (the stored language is a
  seed for the voice line, above). An explicit language is the next step and
  waits on `verify:photo -- --only language`.

- **`frontend/` and `pi/` are wiring-proof starters, not products.** The
  frontend shows connection status against the device protocol, and an
  operations view over `/events`; `pi_client`
  does the mic/speaker/sensor plumbing with mock fallbacks off-device. Neither
  makes a product decision (what the dashboard shows, which sensors ship) —
  those are still open. `mobile/` is a step further along — it makes the
  product decision of a chat-first UI with a voice tab — but shares the same
  starter caveat: unauthenticated text chat (`backend/src/composition/chat.ts`
  says so in its own header), and the transcript lives in the browser tab and
  nowhere else — what the server keeps is the shared memory above, not the
  conversation. The one exception is fall
  detection on the Pi's IMU
  (`pi_client/fall/`, ADR 0014), which assumes the Pi is worn at the waist and
  imports its preprocessing from `SisFall_model/src` rather than a copy. Its
  parity tests (`cd pi && python -m pytest`) are outside `npm run check`.

---

## Working on this repo

- Small, verifiable steps. Run `npm run check` after each one.
- Prefer moves over delete-and-recreate so history survives.
- Don't change external behaviour as a side effect of a refactor. If a change
  alters what a user hears or an operator sees, say so explicitly.
- For anything touching boot wiring, the strongest available check is to boot
  the server against a synthetic `.env` before and after and diff the log. It
  catches what the test suite does not.
- New provider or tool? Give it an injectable client, register it only where
  configured, and add its variables to `.env.example`.

---

## Where the reasoning lives

| Document | What it settles |
|---|---|
| `docs/01-architecture.md` | Start here. |
| `docs/02-data-contracts.md` | Redis keys, `mem:writes`, the turn window. |
| `docs/03-latency-budget.md` | What the providers publish, and what they don't. |
| `docs/06-speakability-gate.md` | Heard vs speakable, and the three gates. |
| `docs/07-defect-register.md` | Known defects, with the mechanism for each. |
| `docs/08-follow-ups.md` | What was deliberately not done, and why. |
| `CONTRIBUTING.md` | Adding a capability, and the rules that go with it. |
| `docs/adr/` | Twenty decisions, including the ones still Proposed. |
