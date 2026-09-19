# ADR 0011 — Offline on a Raspberry Pi 5: the server moves into the house, and the safety half comes first

**Status:** Proposed · **Date:** 2026-09-14
**Overturns, for offline operation only,** the non-goal "No on-device inference"
([01 §8](../01-architecture.md#8-non-goals)). **Breaks** "the device never holds provider
credentials" ([01 §3.2](../01-architecture.md#32-transport)) — see open question 1.
**Revisits** [ADR 0007](0007-audio-front-end.md)'s rejection of device-side endpointing and
[ADR 0008](0008-degradation-policy.md)'s rejection of a durable write-ahead log. **Adds a
second voice** beside [ADR 0005](0005-tts-provider-split.md)'s one, for free conversation only.

## Context

### What "offline" means here

The house loses its uplink: broadband drops, the router is dark in a power cut, a data pack
runs out. The question is what the device must still do **on a Raspberry Pi 5 alone, with
nothing else in the house**.

Today the answer is nothing. Every word heard and every word spoken crosses the internet
twice — device to our `backend`, `backend` to Sarvam — and so does the medication reminder,
which needs no intelligence at all, and the escalation ladder, which exists precisely for the
evening nobody answers.

### The board, and a correction to the brief

**There is no 6 GB Raspberry Pi 5.** It ships with 1, 2, 4, 8 or 16 GB. This ADR plans against
the **8 GB board with a 6 GB working budget**; the rest is the OS, page cache for
memory-mapped model files, and headroom against the OOM killer — which on this device kills a
person's reminders along with the chat. What 4 GB and 16 GB change is in Decision 9.

| Constraint | What it forces |
|---|---|
| 4× Cortex-A76, **no NPU, no GPU path for inference** | ASR, LLM and TTS share four cores. Every latency figure has to be measured with the other two running |
| LPDDR4X, ~34 GB/s memory bandwidth (reported) | LLM decode is bandwidth-bound: ~10 tok/s for a ~1 GB model, 3.5–5 tok/s for a 4B. **16 GB does not make it faster** — only roomier |
| Throttles at 85 °C; 7–8 W under sustained LLM load (reported) | Active cooling is mandatory. The thermal test is a 30-minute conversation, not a turn |
| **No analogue audio jack, no microphone** | Audio is USB or I²S. A mic array with on-board AEC takes [ADR 0007](0007-audio-front-end.md)'s highest-risk component off the CPU entirely |
| **The RTC needs a battery on J5** | Without one, a power cut with no internet restarts the clock from its last saved value. Decision 4 — a double-dose risk, not a cosmetic bug |
| microSD; one PCIe 2.0 ×1 lane | Models load from NVMe, not SD. The lane is shared: NVMe **or** an AI HAT+ 2, not both, without a switch board |
| No modem | Nothing reaches the family. Email needs the internet that just went away |

### What already works with no network

More than [01](../01-architecture.md) suggests, and it is the reason this is feasible at all:

- Every built-in tool, the games, and the panchang (`astronomy-engine`, offline place table).
- The emergency phrase table (`ai/src/copy/emergency-intent.ts`) — local, checked before any
  network call.
- In-process session, schedule and escalation stores, and the bounded `mem:writes` buffer.
- Pre-rendered holding audio (`npm run render:holding`).
- `elderguard-backend`'s schema already compiles for SQLite — its suite runs without a
  database server, and `tests/test_schema_portability.py` holds the Postgres side unchanged.
- **The seam.** `ai/src/providers/factories.ts` is the only place a vendor is named; `Session`
  sees `AsrClient`, `TtsClient` and `LlmClient` and nothing else.

### What does not: measured

The twelve statically exported tool definitions serialise, through `toSchema`, to **8,131
characters — about 2,300 tokens** at 3.5 characters a token. That is before the system prompt
(626 characters), the profile, the turn window, and the seventeen capability tools built by
factories. The full surface is 29 tools; **~5,000 tokens is an extrapolation, not a
measurement.**

Reported prompt processing on a Pi 5 is **25–108 tok/s** for ~1B models, varying by model and
runtime. A cold 5,000-token prompt is therefore **roughly 45 seconds to over three minutes**
before the first word. Tool calling the way the cloud path does it is not a latency problem on
this board. It does not run.

## Decision

### 1. The backend always runs on the Pi — online as well

Not a second deployment that takes over when the first disappears. `backend`,
`elderguard-backend` on SQLite and Mosquitto run on the device permanently, and `pi_client`
connects to `ws://127.0.0.1:8080`. Online, the factories return the Sarvam clients exactly as
today. Offline, they return local ones.

```mermaid
flowchart LR
    subgraph PI["Raspberry Pi 5 (8 GB)"]
        CLIENT["pi_client<br/>mic array · speaker · SOS button"] -->|ws://127.0.0.1| BE["backend<br/>Session · ticker · sweep · outbox"]
        BE --> EG["elderguard-backend<br/>SQLite · anomaly bands"]
        BAND["band / sensors"] -->|MQTT| MQ["Mosquitto"] --> EG
        BE -. offline .-> LOCAL["local ASR · TTS · LLM"]
        BE --> SMS["LTE modem<br/>SMS"]
    end
    BE -. online .-> SARVAM["Sarvam ASR · LLM · TTS"]
    BE -. outbox, when online .-> CLOUD["cloud elderguard<br/>dashboard · family · heartbeat watch"]
```

**Why always, and not failover.** The ticker and the sweep own every utterance the device makes
unprompted — `onOccurrence` never speaks. A cloud scheduler that hands over to an edge one on
connectivity is two code paths deciding whether a tablet reminder happened, which on the edge
of every outage is two reminders or none. There is one authority, and it sits where the
speaker is.

The cloud keeps what only the cloud can do: the family-facing copy of the safety service, the
dashboard, and noticing that a device has gone quiet (Decision 6).

**This does not port anything into Python.** The Pi runs the same `ai/` scheduler and sweep
under Node. A reimplementation in `pi_client` would be a second copy of "did the reminder land".

### 2. Two offline tiers, and only the first is committed

| | **O-safe** — committed | **O-talk** — gated on O-0 |
|---|---|---|
| Medication reminders, check-ins, escalation | ✅ edge ticker and sweep, pre-rendered Bulbul clips | ✅ |
| Family told | SMS over an LTE modem | SMS |
| SOS | GPIO button; band alerts judged by the local safety service | + spoken "help", through the existing phrase table on local transcripts |
| Confirming a dose | Button | + a local phrase matcher (Decision 5) |
| Spoken vitals | Not taken — "tell me again later" | Taken, stored locally, synced |
| Time, repeat, panchang, games | — | Deterministic, no model |
| Free conversation | One pre-rendered line, once per outage | A small local model, chat only, no tools |
| Weather, news, radio, calendar, mail | Unregistered | Unregistered |

O-safe needs no model at all. It carries most of the value and none of the model risk.

### 3. Safety sentences keep Bulbul's voice: pre-render them

A companion whose voice changes when the router goes off is, to an eighty-year-old, a stranger
in the room. ADR 0008 already names the smaller version of this — an outage apology in a
different voice.

Every reviewed string with no free slot — fillers, refusals, closings, check-in lines,
emergency acknowledgements — is rendered by an extended `npm run render:holding`. The
medication lines do have a slot, and `{label}` is quoted verbatim, never interpreted
(`ai/src/copy/medication.ts`), so both `reminder` and `nudge` are rendered **per schedule, when
it is created**, while online, and stored beside it.

A schedule created offline has no Bulbul clip. In O-talk it is spoken by the local voice. In
O-safe, with no local voice, it fires as a chime, a light, and an SMS to family that a reminder
could not be spoken. Never silence.

### 4. The ticker refuses an untrusted clock

A reminder at the wrong time is worse than a missed one: "it's time for your BP tablet" an hour
after it was taken is a double dose. The ticker fires only when the clock is **trusted** — NTP
has synced this boot, or the RTC battery is present and the RTC reports a valid time. Untrusted
means no spoken reminders, an SMS to family, and a boot log line naming the reason. The RTC
battery is a hardware requirement, not an accessory.

### 5. Offline, the model talks; it does not act

Three reasons, each sufficient on its own:

1. The schema tokens do not fit the board (Context).
2. Tool-calling reliability of a 1–2B model in Indic languages is unmeasured here and has no
   reason to be good. It took `npm run verify:tools` to trust it on a 105B model.
3. Some calls are dangerous when wrong. A false `confirm_medication` switches off the ladder
   that exists for exactly the evening something is wrong.

So O-talk sends the model **no tool schemas**. Actions are recognised on the final transcript
by deterministic tables, the pattern `emergency-intent.ts` already proves:

- **emergency** — the existing table, unchanged, still first;
- **stop, repeat, time** — small tables of the same shape;
- **dose confirmation** — a table with **the opposite asymmetry to emergency**: when in doubt,
  do not confirm. A missed confirmation costs the family a text message. A false one costs the
  person their safety net.

Every new table is eleven translations with native review, like the rest of `src/copy/`. The
difference is that only the household's languages must be reviewed before that household ships
(Decision 11).

### 6. The cloud notices a silent device, because the device cannot

A device without an uplink cannot report that it has none. `devices.py` already writes
`device:heartbeat:{id}` with a 120 s TTL; nothing reads its absence. The cloud safety service
turns a lapsed heartbeat into a notice to family — "the device has been offline since…" — after
a threshold that is open question 4. Without this, O-safe's SMS is the only channel, and it
fails silently wherever the modem has no signal.

### 7. The outbox: at-least-once delivery, exactly-once rows

Readings, alerts and escalation outcomes sync up through a durable outbox, drained when the
uplink returns.

`shared/src/providers/http.ts` never retries a POST, because a retried blood pressure is a
second row in somebody's health record. **The outbox is not a retry and must not become one.**
It is safe for one reason only: every queued write carries its own identity. Two changes, both
on the seam:

- **`SelfReportedVital` accepts an optional `event_id`.** It forbids unknown fields today, so
  this is a schema change rather than a field that would be quietly dropped.
  `telemetry_records.event_id` is already UNIQUE; a duplicate answers `stored: true`, not a 500.
- **The companion sends `recorded_at`.** `toWirePayload` (`ai/src/domain/vitals.ts`) omits it
  and the service stamps its own receive time. For a reading taken at 07:00 and delivered at
  18:00, that is eleven hours wrong in a health record — invisible today, routine offline.

Alerts raised offline carry the time they were raised and arrive labelled late. A 03:00 SOS
delivered at 09:00 must never read as happening now.

Down-sync — schedules, preferences, contacts — is server-wins per record, with every conflict
logged. Confirmations and readings are append-only and cannot conflict.

Excluded from the outbox by name: game rounds and scores ([ADR 0010](0010-games-and-activities.md)).

**This is a fourth loop.** CLAUDE.md says a fourth loop should be a conversation, not a commit;
this ADR is that conversation. Connectivity is derived from the drain's own results and from
provider failures — it does not become a fifth loop polling a health endpoint.

### 8. Durable stores on the device

At the edge a power cut is routine, not an incident. In-process stores lose the schedule, the
escalation in flight and the `mem:writes` backlog. ADR 0008 rejected a write-ahead log as a
second storage system added to survive an outage of the first, to revisit if drops were ever
non-trivial. On a device that loses power weekly they are non-trivial by construction.

SQLite in WAL mode with `synchronous=FULL`, on NVMe, behind the existing `ScheduleStore`,
escalation store, `MemWriteStream` and `LongTermStore` interfaces, sharing the contract suites
the memory and Redis implementations already pass. One side effect worth writing down: the
"half of personalization survives a restart" asymmetry in CLAUDE.md does not exist on the
device — inferred facts become as durable as chosen settings.

### 9. The memory budget

**Every row is an estimate until O-0 measures it.**

| Process | O-safe | O-talk | Basis |
|---|---|---|---|
| Raspberry Pi OS Lite, headless | 0.35 GB | 0.35 GB | Typical |
| `backend` (Node) | 0.25 GB | 0.25 GB | To measure |
| `elderguard-backend` on SQLite, Mosquitto, Redis | 0.2 GB | 0.2 GB | Postgres dropped at the edge |
| VAD | — | 0.05 GB | Silero-class |
| ASR, one or two languages | — | 0.8–1.0 GB | IndicConformer 600M at INT8, plus runtime |
| LLM, ~1B at Q4, 4k context | — | 1.0–1.2 GB | Gemma 3 1B reported at ~1.1 GB |
| TTS, one voice per language | — | 0.2–0.4 GB | Non-autoregressive class |
| **Total** | **~0.8 GB** | **~2.9–3.5 GB** | Against a 6 GB budget |

The headroom is deliberate: model files are memory-mapped and page cache is what keeps a second
turn from re-reading them off disk.

- **4 GB board.** O-safe fits with room to spare. O-talk fits only with a ~300 MB-class ASR and
  a sub-1B model. Not recommended.
- **8 GB board — the plan.** A ~1B model with room. A 4B model at ~2.8 GB (QAT, reported) fits
  on paper and decodes at ~5 tok/s; O-0 decides whether that trade is worth it.
- **16 GB board.** Room for a 4B model and a second language's models side by side. **Decode
  speed is identical.** Buy it only if O-0 shows that quality, not speed, is what fails.

### 10. Mode is chosen at session open, never mid-session

Losing the uplink mid-session is already handled: ASR, TTS or LLM unavailable is `mute` in
ADR 0008 — one line from holding audio, then close — and the next session opens local. The
uplink returning waits for the idle close. A conversation does not change voice mid-sentence
because the router rebooted.

The tool registry and the speakability gate are computed once, at open, for the mode. Offline,
"speakable" means "a local voice is installed" ([06](../06-speakability-gate.md)), and
unconfigured-means-unregistered removes weather, news and the rest without new code.

### 11. The household's languages, not the fleet's

Eleven languages is a fleet requirement. A device serves one or two people. Offline models are
installed for the languages in that person's preferences, loaded at boot. Switching offline
into a language with no local voice is the case the gate already handles: continue in the
previous language, acknowledge the limit once.

## Candidates to measure in O-0

Sizes, licences and figures below are as published or reported. None has been run on a Pi 5 by
us. A licence marked *check* has not been read in full and must be before anything ships.

**ASR**

| Candidate | Languages | Size | Licence | Note |
|---|---|---|---|---|
| AI4Bharat IndicConformer 600M multilingual | All 22 | 600M | MIT | INT8 ONNX for CPU and streaming are reported, partly from community ports. Real-time factor on an A76 unknown |
| Sarvam Edge ASR | 10 Indic + English | 74M, ~294 MB | Proprietary SDK | Same vendor. Figures are from a Snapdragon 8 Gen 3 phone. Linux arm64 availability unknown — open question 2 |

**TTS**

| Candidate | Languages | Licence | Note |
|---|---|---|---|
| Sarvam Edge TTS | 10 Indic + English | Proprietary SDK | 24M, ~60 MB. Whether it sounds like Bulbul is unknown and is the question that matters |
| AI4Bharat Indic-TTS (FastPitch + HiFi-GAN) | Per-language models | *check* | Non-autoregressive: the class most likely to be real-time on this CPU |
| AI4Bharat Indic Parler-TTS | 20 Indic + English | Apache 2.0 | Parler-TTS Mini based, autoregressive. Measure it; expect it to miss real time |
| AI4Bharat IndicF5 | 11 Indic, no English | *check* | Flow-matching. Heavy for a CPU |
| Meta MMS-TTS | Many | **CC BY-NC 4.0** | **Excluded.** Non-commercial |

**LLM**

| Candidate | Licence | Reported on Pi 5 | Note |
|---|---|---|---|
| Gemma 3 1B / 4B QAT | Gemma Terms of Use | 1B ~25 pp / ~10 tg tok/s; 4B QAT ~12 / ~5 | Large vocabulary; measure Indic token counts, not English |
| Qwen3 1.7B | Apache 2.0 | Not found | Cleanest licence in the list |
| Llama 3.2 1B / 3B | Llama 3.2 Community Licence | 3B ~4–6 tg tok/s | Hindi is officially supported; the other nine are not |
| Sarvam-30B | Apache 2.0 | Does not fit | ~22 GB at Q4. The right model for a hub; not for this board |

## Slices

The discipline of [04](../04-milestones.md): each slice is demoable, says what it does not do,
and the unmeasured risks go first.

### O-0 — Bring-up and measurement (no product code)

**Hardware:** Pi 5 8 GB · official Active Cooler · 27 W USB-C supply · M.2 HAT with NVMe ·
RTC battery on J5 · USB mic array with on-board AEC (XMOS XVF class) · USB or I²S speaker · UPS
with a clean-shutdown signal · USB LTE modem that sends SMS · GPIO SOS button (`pi_client`
already reads `SOS_BUTTON_GPIO`).

**Measure:**

1. Resident memory at idle: OS, `backend`, `elderguard-backend` on SQLite, Mosquitto.
2. ASR: final-transcript latency and real-time factor in `hi-IN` and one Dravidian language,
   **with an LLM decoding at the same time**.
3. TTS: time to first audio and real-time factor for each candidate, one clause, native script.
4. LLM: prefill and decode rates for three candidates on llama.cpp, with a real Hindi and Tamil
   conversation window. Never an English prompt.
5. Thermal: a scripted 30-minute conversation loop, reading `vcgencmd get_throttled` throughout.
6. Power: pull the plug twenty times mid-write. SQLite integrity check each time; the clock after
   each boot with the RTC battery in and out.
7. SMS: send latency and failure behaviour with the modem in the house's weakest spot.

**Deliverable:** a findings note, and an offline column in [03](../03-latency-budget.md) built
from measurements only.

**Exit — and the O-4 gate, proposed for agreement:** O-talk proceeds only if the estimate built
from these numbers gives mouth-to-ear **p50 ≤ 4 s and p95 ≤ 8 s** in the household language, no
throttling across 30 minutes, and peak memory ≤ 6 GB. If it fails, O-safe and O-3 ship and O-4
waits for different hardware.

### O-1 — The backend on the Pi, online

**Demo:** the product exactly as it is today, running entirely on the Pi against Sarvam.

**Scope:** Node ≥ 22.6 on arm64 under systemd · `elderguard-backend` on SQLite, with its Alembic
migrations verified on that dialect · local Mosquitto and Redis · SQLite implementations of the
schedule, escalation, `mem:writes` and long-term stores against the shared contract suites · the
clock-trust gate (Decision 4).

**Does not:** do anything offline, load a model, or sync.

**Exit:** the boot log against a synthetic `.env`, diffed before and after, shows only the
intended store changes. Power is pulled ten times across an evening with two reminders
scheduled, and each fires once and on time. With the RTC battery out and no network, the ticker
refuses and says why.

### O-2 — O-safe

**Demo:** the router is unplugged for 24 hours. A reminder plays in Bulbul's voice, goes
unanswered, and the family gets an SMS. The SOS button reaches the family. The cloud sent a
"device offline" notice during the outage. On reconnect the dashboard shows each reading once,
at the time it was taken.

**Scope:** an SMS `NotificationChannel` beside email (`ai/src/notify/transport.ts` already
expects one) · per-schedule rendering and an extended `render:holding` · the outbox, with
`event_id` and `recorded_at` on the wire and the matching change in `elderguard-backend` · the
heartbeat-lapse notice in the cloud service · mode selection at session open · the one
pre-rendered "I can't chat right now, but I'm still here for your reminders" line.

**Does not:** listen to speech offline. **Spoken "help" does not work in O-safe** — only the
button and the band do — and families must be told that at setup, not find it out.

### O-3 — Local ears and voice, no model

**Demo:** offline, in the household's language: "what time is it", "say that again", "I took my
tablet" and "help" are all handled correctly with the network cable out.

**Scope:** a `LocalAsr` — VAD for `speech_start`/`speech_end`, the chosen ASR for transcripts,
and a real `confidence`, which finally makes the low-confidence reprompt in 01 §6 buildable · a
`LocalTts` · factories that choose by mode · the gate keyed per mode · the deterministic tables
from Decision 5. Endpointing moves onto the device, and ADR 0007's reason against it — the
device cannot see the transcript — no longer holds.

**Does not:** run a language model. Anything outside the tables gets one pre-rendered line.

### O-4 — Local LLM, chat only

**Gate:** O-0 passed.

**Scope:** `llama-server` on the device · `SarvamLlm` generalised into an OpenAI-compatible client
— it already posts to `/v1/chat/completions`, and only the base URL, the auth header and the
model name are Sarvam's — keeping the error taxonomy in `llm-client.ts` intact · no tool schemas
· the stable prompt prefix kept as a persisted KV cache, the same byte-identical property the
cloud path keeps for Sarvam's cached-input tier · a shorter turn window if O-0 says so · the
distiller running on the local model overnight, where latency costs nothing.

**Does not:** call tools, switch into an uninstalled language, or try to match the online
companion's depth.

**Exit:** ten consecutive offline turns in `hi-IN` meeting the O-0 thresholds, no throttling
across 30 minutes, peak resident memory ≤ 6 GB.

## Options considered and rejected

**Failover between a cloud backend and an edge one.** Two authorities for every unprompted
utterance. Rejected in Decision 1.

**Porting the scheduler and ladder into `pi_client`.** A second implementation of whether a
reminder landed, in a second language, with its own tests.

**Reduced-schema tool calling on the local model.** Still costs prefill on every turn, and still
lets a small model confirm a dose nobody took.

**A keyword-spotting model for "help" in O-safe.** A new model per language to train and review,
when O-3 reuses the phrase table that is already reviewed. O-safe relies on the button until
then, and says so.

**A home hub — a 32 GB mini-PC running Sarvam-30B.** Not rejected on merit: Apache 2.0, 2.4B
active parameters, the same tokenizer and tuning family as the model the cloud path runs, and
~22 GB at Q4. It is outside the brief, which is a Pi 5 alone. If O-0 fails the gate, this is
the next conversation.

**Raspberry Pi AI HAT+ 2 (Hailo-10H, 8 GB on board).** Accelerates a narrow list of compiled
models, Whisper among them — and Whisper is weak in most of our eleven languages. It also takes
the PCIe lane from the NVMe drive. A watch item, not a plan.

## Consequences

- **Documents that change on acceptance:** 01 §8 and §3.2 · a new offline column in 03 · 06,
  gate keyed per mode · notes on ADRs 0005, 0007 and 0008 · CLAUDE.md on the loop count and the
  personalization asymmetry.
- **`SARVAM_API_KEY` sits in a home** unless open question 1 finds another answer.
- **A new release step.** Per-schedule clips need a live Bulbul at the moment a schedule is
  created, and every copy change means re-rendering everything, not just the holding audio.
- **Model files of 1–3 GB have to reach devices over rural links.**
- **The 800 ms target does not apply offline.** O-talk gets its own target, set by O-0 and
  written down, not inherited.
- **Residency improves.** An offline conversation is the strongest posture this product has:
  nothing leaves the house.

## Open questions

1. **Credentials on the device.** A relay that holds the Sarvam key and issues short-lived,
   per-device tokens; or per-device keys with revocation; or accept the risk in writing.
2. **Sarvam Edge on Linux arm64.** Is it available, on what terms, and does its voice match
   Bulbul closely enough to use for everything offline?
3. **Does the cloud safety service re-judge readings synced from the edge?** Proposed: no. Alerts
   raised at the edge sync as alerts, so each reading has exactly one judge — the rule that the
   anomaly bands live in one place, applied across two instances of the same service.
4. **How long a lapsed heartbeat waits before family are told.** Too short turns a router reboot
   into a scare; too long is the evening nobody knew.
5. **Which languages count as the household's.** The stored preference only, or the preference
   plus `hi-IN` and `en-IN` for a visiting relative?

## Sources

- [Gemma 3 on Raspberry Pi 5: benchmarked](https://www.kunalganglani.com/blog/gemma-3-raspberry-pi-5-benchmark) — memory, prefill and decode rates, bandwidth, power, throttle point
- [Running LLMs on Raspberry Pi 5 with real benchmarks](https://tinyweights.dev/posts/run-llms-raspberry-pi-5/)
- [How well do LLMs perform on a Raspberry Pi 5?](https://www.stratosphereips.org/blog/2025/6/5/how-well-do-llms-perform-on-a-raspberry-pi-5)
- [ai4bharat/indic-conformer-600m-multilingual](https://huggingface.co/ai4bharat/indic-conformer-600m-multilingual)
- [Sarvam Edge, technical summary](https://www.analyticsvidhya.com/blog/2026/03/sarvam-edge/) — the product page returned 403 during research
- [AI4Bharat Indic-TTS](https://github.com/AI4Bharat/Indic-TTS) · [Indic Parler-TTS](https://huggingface.co/ai4bharat/indic-parler-tts) · [IndicF5](https://huggingface.co/ai4bharat/IndicF5)
- [Open-sourcing Sarvam 30B and 105B](https://www.sarvam.ai/blogs/sarvam-30b-105b) · [Sarvam-30B memory requirements](https://localmodel.run/model/sarvam-30b)
- [Raspberry Pi AI HAT+ 2](https://www.jeffgeerling.com/blog/2026/raspberry-pi-ai-hat-2/)
