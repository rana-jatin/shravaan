# ADR 0017 — The safety service moves into the Node backend

**Status:** Paused after stage 1 of 8 · **Date:** 2026-11-28

**Paused, 2026-11-28.** The need behind this port turned out to be narrower: label a device's
vitals, alert on them, and alert on a fall. ADR 0018 does that in this process with stage 1's
bands, without moving the rest of the safety service. Stages 2–8 stay as written, for whenever
one backend is wanted for its own sake.

**Changes:** the arrangement in `CLAUDE.md` and `elderguard-backend/README.md`
("The companion seam") in which the safety service is a separate Python process that the
companion reaches over HTTP, in one direction. That arrangement stays true until stage 5, when
the companion stops calling it. Until then both descriptions are accurate.

## Context

`elderguard-backend/` is a FastAPI service of about 3,400 lines with its own Postgres, Redis,
MQTT consumer, SMTP sender and pytest suite (about 3,000 lines, 158 tests). It owns
four things:

- the health record: users, devices, telemetry, alerts and stated preferences
- the one place a reading is judged: the anomaly bands in `ml_eval_service.py`
- device identity: QR pairing, year-long device tokens, caregiver logins
- the SOS email, sent the moment the button is pressed

The companion reaches it through `/api/v1/companion/*` with a shared key, and through four
narrow interfaces on its side (`VitalsSink`, `AlertFeed`, `PreferencesSink`,
`DeviceDirectory`, in `ai/src/providers/elderguard.ts`) plus the alert doorbell.

Keeping it separate has costs:

- two languages and two test suites, one of them outside `npm run check`
- `JWT_SECRET_KEY` held in two places, and it signs caregiver sessions as well as device tokens
- a second shared secret (`COMPANION_API_KEY`)
- a second deployable, with its own Postgres and Redis

The ESP32 also goes around it. Its readings and falls stay in the Node process and never meet
the bands. The owner wants one backend.

## Decision

1. **A new workspace package, `safety/` (`@sp-i/safety`), beside `ai/`.**
   - It imports `@sp-i/protocol` and `@sp-i/shared` and nothing else from this repo.
   - `ai/` may not import it. ESLint fails the build if it does.
   - `backend/composition/` is the only place the two meet. It hands safety's implementations to
     the interfaces `ai/` already declares, which match by shape, so neither package imports the
     other.

   The network boundary used to guarantee that the language model's package could not read the
   bands, the record, or a free-text field next to a reading. A package boundary now guarantees
   it, and lint enforces it.

2. **The same database.**
   - The tables, columns and enum values match Alembic head `0005`, so an existing Postgres
     carries over untouched.
   - Until the migrations themselves are ported (stage 2), the Node side reads `alembic_version`
     at boot and refuses a schema it does not know.

3. **The same HTTP API, on the Node server, under `/api/v1/`.**
   - It covers `auth`, `devices`, `preferences`, `telemetry` and `alerts`.
   - The paths, bodies and status codes stay the same, so an existing client changes only its
     host and port.
   - `/api/v1/companion/*` is not ported. Its one caller becomes a function call, and
     `X-Companion-Key` and `VITALS_API_*` go with it (stage 8).

4. **The same behaviour, ported together with its tests.**
   - The bands, and the ingest limits wider than the bands.
   - At most one alert per batch, a fall outranking a reading, and a 15-minute cooldown per kind
     of alert that a resolved alert does not hold.
   - An anomaly is never emailed. An SOS is emailed at once, after its row is committed.
   - QR pairing, and bcrypt passwords, so existing hashes keep working.
   - HS256 tokens typed `device` or `user`, which `ai/src/domain/device-token.ts` already checks.
   - MQTT telemetry and SOS, where an unreadable SOS is still raised.

5. **The tests need no database**, as the rest of the repo's tests do. One store interface has an
   in-memory and a Postgres implementation. A contract suite runs against Postgres only when
   `SAFETY_DATABASE_URL` is set, the same arrangement the Redis stores have.

## What this gives up

- **The SOS button shares a process with the voice pipeline.** Before, the voice agent could
  crash and the button still emailed the family. Now it cannot. The SOS path touches nothing in
  `ai/`, so a Sarvam or LLM outage does not reach it, but a crash of the process does. A process
  supervisor that restarts it (systemd, Railway) moves from advisable to required, and stage 4
  makes the boot log say so.
- **One replica.** The safety service could have scaled on its own. Now it inherits the server's
  "one replica only" (CLAUDE.md), and the alert doorbell is in-process. The doorbell was also
  in-process in Python, where `--workers N` had the same gap.
- **FastAPI's `/docs` page goes away.** Nothing generates OpenAPI on the Node side.

## Stages

Each stage passes `npm run check`, and none changes what a user hears until stage 5.

| # | Stage | State |
|---|---|---|
| 1 | **Domain.** The bands, ingest limits, the alert decision, CSV parsing, preference validation and MQTT parsing. Pure, with the Python tests ported. | Done |
| 2 | **Store.** The `SafetyStore` interface, the in-memory store, Postgres through `pg`, the schema check, and the migrations as SQL. | |
| 3 | **Services.** Ingest and alerts, SOS and mail (through the `MailSender` that `ai/` already has), passwords and tokens, pairing, preferences, the snapshot and context reads. | |
| 4 | **HTTP.** The Python API's routes and status codes in `backend/src/transport/`, the telemetry rate limit, and the CSV upload. | |
| 5 | **Composition.** In-process adapters for the companion's interfaces. `SAFETY_DATABASE_URL` selects them, `VITALS_API_BASE` still selects the remote service, and setting both refuses to boot. | |
| 6 | **MQTT.** The consumer, with an SOS never shed under backpressure. | |
| 7 | **The ESP32 into the record.** Its telemetry and falls reach the bands and the alert ladder. This needs a device token on the board and is its own decision. | |
| 8 | **Remove the Python service.** Delete `elderguard-backend/`, the HTTP client and `/companion/*`, and update CLAUDE.md, `.env.example`, the README and ADRs 0011 and 0014. | |

## Deliberate differences from the Python service

These are recorded here so that nobody reads them as porting mistakes.

**How they were found.** Stage 1 was checked differentially. 682 inputs went through both the
Python service's own functions and the port: the test cases plus a seeded fuzz of every band
edge, time and UUID form, CSV quoting case, preference field and MQTT payload shape. 672
agreed, and every one of the other 10 is listed below. The harness was a one-off run on
2026-11-28 and is not in the repo. Rerun it if stage 1's domain changes before the Python
service is gone.

- **A JSON value must already be the type the field holds.** Pydantic's lax mode coerced the
  wrong type, and the port refuses it. That covers a pulse sent as `"72"` (over HTTP or MQTT), a
  time sent as the string `"1788253200"`, a pace sent as `"1.0"` or `true`, and
  `memory_enabled` sent as `"true"`, `"yes"` or `1`. Nothing in this repo sends any of these.
  Accepting them would make a malformed field look like a reading, or like consent.
- **A boolean is not a number to the bands.** Python's `float(True)` is 1.0, so the bands read
  `heart_rate_bpm: true` as a pulse of 1. Ingest refuses a boolean before the bands see it, so
  no stored reading could reach this either way.
- **Cells past the CSV header are kept under `_extra`.** Python stored them under the JSON key
  `"null"`. When every named cell of such a row was blank, Python's upload failed with a 500
  instead; here that row is skipped as blank.
- **A time with no offset is read as UTC.** Python stored a naive time and let Postgres apply
  the session zone, which was UTC on every deployment so far. The new parser states the
  assumption instead of inheriting it. The two agreed on every such input once Python's
  result was read as UTC.
- **A CSV with a byte order mark is read by the parser itself.** Python stripped it at the
  route (`utf-8-sig`), so the domain function never saw one.

## Open questions

1. `bcryptjs` (pure JS) or `bcrypt` (native)? A native build is a toolchain on Windows and on
   the Pi. Either one must verify the `$2b$` hashes Python wrote. Decided in stage 3.
2. Is `SAFETY_DATABASE_URL` the right name? Railway injects `DATABASE_URL` for its Postgres
   plugin, so an alias may be worth having. Decided in stage 5.
