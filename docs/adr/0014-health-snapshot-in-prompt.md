# ADR 0014 — The newest readings in the prompt, as reference, and a fall label from the Pi

**Status:** Accepted · **Date:** 2026-09-19
**Reverses** the rule that a reading reaches the model only when the person asks for it
([tools/vitals.ts](../../ai/src/tools/vitals.ts)), **for deployments that opt in**
(`VITALS_SNAPSHOT_IN_PROMPT`, off by default). **Leaves unchanged** the context payload, which
stays health-free; the rule that nothing judges a reading; and the escalation ladder as the only
thing that speaks about a reading or a fall without being asked.

## Context

Until now the model saw a vital sign in exactly one way: the person asked ("what was my sugar
this morning?"), the model called `recent_vitals`, and the tool returned a number, a unit, a time
and a source. The session-context payload was kept free of health data on purpose
([schemas/companion.py](../../elderguard-backend/app/schemas/companion.py), and a test asserting
the absence), because anything in it is something the device may raise unprompted.

That leaves the model ignorant of the most relevant fact in some conversations. A person who says
"I feel breathless" is talking to a companion that does not know their oxygen was 88 ten minutes
ago — though the band measured it and the safety service has it. The product decision is that the
model should know the latest state every turn.

At the same time, the Pi grows a fall detector. `SisFall_model/` holds a gradient-boosted
classifier trained on the SisFall dataset (2 s windows of 6-axis IMU data at 50 Hz), and the Pi
is worn at the waist — SisFall's own placement. Measured on SisFall, at the chosen threshold
(0.96, "maximum trial sensitivity at ≤ 1 false alarm per hour of ADL"):

| Split | Trial sensitivity | False alarms per hour of activity |
|---|---|---|
| Subject-wise 5-fold CV | 98.9% (1778/1798) | 0.96 |
| Device-block holdout | 99.5% (744/748) | 1.13 |
| Trained on adults, run on elderly | — (see below) | **3.00** |

The elderly row is the one that describes this product's users, and it is three times the
adults'. Its sensitivity is not reported because all 75 elderly fall trials in SisFall come from
one subject, a judo instructor; the elderly cohort supports false-alarm claims only. SisFall's
activity set is enriched with jogging, fast stairs and jumps, so an ordinary day should produce
fewer — but that has not been measured on this hardware, and nothing here claims it.

## Decision

**1. A separate snapshot, never a field on context.** `GET /companion/snapshot/{uid}` on the
safety service returns the newest row per metric and the newest `motion_state = fall` row within
a window (default 24 h, capped at 72). It is fetched by a separate contribution
(`fetchHealthSnapshot`), registered only when `VITALS_SNAPSHOT_IN_PROMPT=true`. Context stays
identity and entitlements for every caller, so the opt-in is one switch rather than a promise
each caller of context has to keep.

**2. Numbers and times, and nothing that judges them.** A reading is `kind, value, second?,
unit, at, minutes_ago, source`. A fall is `at, minutes_ago, source`. No band, no direction, no
alert, no status, no trend, and not the detector's probability. Both ends enforce it
independently: the service has a test on its key set, and the companion's `parseSnapshot` builds
every field by name, so a field added upstream stops there rather than reaching a prompt.
`source` is collapsed to three tokens because it is a free string on the service side and any
device holding a token can write it.

**3. Reference, not a topic.** It is rendered last in the system message, after the profile, with
standing instructions: do not bring these up yourself; if asked, give the number, unit, time and
whether the device measured it or they said it; never say whether a reading is high, low, normal,
better or worse; do not mention a fall unless they do — the device asks separately.

**4. Never on the turn's critical path.** A turn starts a fetch if one is due (at most one per
session per `VITALS_SNAPSHOT_REFRESH_SECONDS`) and renders what the previous fetch brought. A
failure keeps the last snapshot, whose `minutes_ago` keeps ageing. There is no new loop: nothing
fetches for a session nobody is talking to.

**5. The fall label is the existing fall path, fed by a real detector.** The Pi runs the SisFall
model on its MPU6050 and, on an event, publishes a telemetry point with `motion_state: "fall"`.
From there nothing is new: `alert_type_for` files a FALL alert, the watcher finds it, and the
ladder asks in reviewed copy. The probability travels in `raw_payload` for whoever evaluates the
detector, and neither the snapshot nor `/vitals` returns `raw_payload`.

## Why not the alternatives

**Put the readings on context.** Context is cached for the session and read by more than the
prompt. Putting health data there would make "the context carries no health data" false for
every deployment, including the ones that never wanted this, and the test guarding it would have
to go.

**Keep it tool-only and improve the tool description.** The model calls `recent_vitals` when the
person names a reading. It does not call it when somebody says "I feel dizzy", which is the case
this decision is for.

**Let the model raise it, or ask after a fall.** A second, unreviewed voice asking about a fall
the ladder is already asking about — and, at the elderly false-alarm rate above, often about a
fall that did not happen — is the failure the ladder exists to prevent.

**Send the fall probability, or the bands' direction.** "0.97" beside "fall", or `direction:
"low"` beside an oxygen level, is a judgement the model would repeat. The judgement already has
one home (the bands), and one consequence (a question in reviewed copy).

**Fetch the snapshot inside the turn.** A round trip to the safety service before the model is
asked is latency on every turn, spent to make the snapshot at most one turn fresher.

## Consequences

- **The model may still volunteer a reading.** The instruction is a prompt, not a guarantee.
  Nothing in this design can stop a model saying "your oxygen was 88 earlier" unprompted; what it
  cannot do is say that 88 is low, because nothing it was given says so. If this is observed, the
  answer is to turn the switch off, not to add copy.
- **Health readings reach the LLM provider every turn** rather than when asked. Residency is
  unchanged — the same in-country model already received them as tool results — but the volume
  is not. The boot log says whether it is on.
- **`recent_vitals` stays.** It answers for anything older than the window, and it is the only
  path in a deployment that did not opt in.
- **The Pi's BME280 reading now goes out as `raw_payload.ambient_temperature_c`.** It is the air
  at the chip — warmed by the Pi and by the body when worn — so neither the room's temperature
  nor the person's. It used to go out as the body-temperature column, and would have been
  rendered to the model as the person's temperature. See
  [D13](../07-defect-register.md#d13--the-pis-own-air-temperature-filed-as-the-persons).
- **Every time the service returns for a reading now carries its offset.** Found by running
  the real client against the real service: on SQLite a stored time came back with no zone,
  JavaScript read it as the server's local time, and a pulse taken five minutes earlier was
  rendered as `minutes_ago: 335`. `VitalRead` and `FallSeen` now send UTC with its offset, and
  `parseSnapshot` reads an offset-less time as UTC regardless. This changes `GET /vitals` too,
  and so what `recent_vitals` hands the model. That tool still passes times through in UTC
  rather than the person's local time — a pre-existing gap this does not close.
- **The detector is validated on SisFall, not on this device.** The MPU6050 is set to ±16 g and
  ±2000 °/s to match SisFall's sensors (its ±2 g default clips every impact), and sampled at
  200 Hz from its FIFO. Placement, mounting axis and the chip's own noise are unmeasured.

## Open questions

- **A per-person switch.** `memory_enabled` lets somebody turn off what is remembered about them;
  nothing yet lets them turn this off. Needed before real users.
- **On-body false-alarm rate.** An hour of ordinary activity with the Pi worn at the waist,
  counting events. A materially higher rate than SisFall's means the axis map or placement needs
  work before a family is emailed on the strength of it.
- **Whether the model honours "do not bring these up".** Measurable with a scripted conversation
  against the live model; not yet done. `SYSTEM_PROMPT`'s own tuning was measured on a model we
  no longer run.
