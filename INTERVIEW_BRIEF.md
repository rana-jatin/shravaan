# Interview Brief — Shravaan (sp-i)

> Every claim cites `file:line` from the working tree on branch `restructure-v2` (2026-11-28).
> **NOT IN CODE** = I searched and it isn't there. Don't quote a number that isn't in this file.

---

## 1. 30-second pitch

**Shravaan is a multilingual voice companion for elderly people in India, plus a mobile app for them.**

- A person talks to a small device at home (Raspberry Pi or ESP32). The device streams raw audio over one WebSocket to a Node server (`backend/src/server.ts:1-59`).
- The server runs a **cascaded ASR → LLM → TTS pipeline on Sarvam**, which is hosted in India. It speaks **11 languages** (10 Indian languages plus English) and handles code-mixing and switching language mid-conversation (`shared/src/config/languages.json:4-16`, `ai/src/orchestrator/session.ts:956-962`).
- **Beyond conversation:**
  - medication reminders and daily check-ins, which escalate to family by email when nobody answers (`ai/src/escalation/ladder.ts:2-25`)
  - a **deterministic "help" detector** that runs before any LLM call (`session.ts:1713-1730`)
  - memory across days (`ai/src/memory/worker.ts:1-8`)
  - a mobile app with Groq-powered typed chat and photo reading (`backend/src/composition/chat.ts:1-27`)
- **Core technical idea:** a home-built streaming turn loop (ADR 0001, `docs/adr/0001-orchestrator.md:20-21`):
  - LLM tokens are cut into clauses and sent to TTS, so speech starts at the first clause, not at the end of the reply (`ai/src/domain/clause-chunker.ts:1-12`).
  - Every I/O boundary can be swapped for a fake, so the whole system is testable without API keys (`server.ts:98-126`).
  - Every failure has a spoken fallback (`ai/src/domain/degradation.ts:32-41`).
  - Safety-critical paths are lookup tables and fixed rules, not model calls.

---

## 2. Architecture

### Mermaid

```mermaid
flowchart LR
  subgraph Clients
    PI["Pi device (pi/, Python)<br/>wake word + voice check on-device"]
    ESP["ESP32-S3 (esp32/, Arduino)<br/>mic, speaker, pulse, temp, IMU"]
    MOB["Mobile app (mobile/, React+Vite)<br/>typed chat · voice · health tab"]
    DASH["Ops dashboard (frontend/, React+Vite)"]
  end

  subgraph Node["backend/ + ai/ — ONE Node 22 process"]
    TR["transport/: HTTP router,<br/>WS /device /chat /events"]
    AUTH["composition/device-auth<br/>JWT + owner lookup"]
    SESS["Session turn loop<br/>(ai/orchestrator/session.ts)"]
    CHAT["Chat handler<br/>(composition/chat.ts)"]
    TOOLS["Tools (32 defined)"]
    LOOPS["3 loops: scheduler ·<br/>escalation sweep · vitals watcher"]
    MW["Memory worker + LLM distiller"]
    LTM[("Long-term memory<br/>IN-PROCESS · HashingEmbedder<br/>NO vector DB")]
  end

  REDIS[("Redis — optional<br/>session state, schedules, escalations")]
  SARVAM["Sarvam (India)<br/>saaras ASR · sarvam-105b-conversations · bulbul TTS"]
  GROQ["Groq Cloud<br/>gpt-oss-20b · qwen3.8-27b vision"]
  DG["Deepgram — opt-in<br/>ASR standby · care signals"]
  EG["elderguard-backend<br/>FastAPI"]
  PG[("Postgres 16<br/>5 tables")]
  MQTT["Mosquitto MQTT<br/>wearable telemetry"]
  FALL["Fall model service<br/>pi_client.fall.serve (sklearn)"]
  EXT["Open-Meteo · Radio Browser ·<br/>YouTube · RSS · iCal"]
  MAIL["SMTP / SendGrid / Resend / Brevo<br/>family email"]

  PI -- "PCM + JSON (WS)" --> TR
  ESP -- "PCM + telemetry + motion (WS)" --> TR
  MOB -- "POST /api/chat/text or WS /chat" --> TR
  MOB -- "voice mode: WS /device" --> TR
  DASH -- "WS /events" --> TR
  TR --> AUTH --> SESS
  TR --> CHAT
  SESS <--> SARVAM
  SESS --> TOOLS --> EXT
  SESS -. failover .-> DG
  CHAT --> GROQ
  SESS & CHAT -- mem:writes --> MW --> LTM
  MW --> SARVAM
  SESS <--> REDIS
  LOOPS --> SESS
  LOOPS & TOOLS --> MAIL
  TOOLS & LOOPS & AUTH -- "HTTP, one direction" --> EG
  EG --> PG
  MQTT --> EG
  TR -- "motion stream" --> FALL
```

### Whiteboard version (60 seconds)

```
  [Pi/ESP32] --WS audio--+
  [Mobile] --chat/voice--+-->  NODE SERVER (one process)
  [Dashboard] --events---+     |
                               |  VOICE:  ASR -> [help? | lang gate | lock] -> LLM+tools -> clause chunker -> TTS -> device
                               |  CHAT:   validate -> (memory?) -> Groq -> plain text -> reply
                               |  ASYNC:  mem:writes -> worker -> LLM distiller -> facts/episodes -> profile
                               |  LOOPS:  reminders / escalation ladder / vitals alerts -> email family
                               |
            +------------------+-------------+---------------+--------------+
            |                  |             |               |              |
         SARVAM              GROQ        ELDERGUARD        REDIS         EMAIL
     ASR/LLM/TTS (India)  typed chat   FastAPI+Postgres  (optional)    family
                                       +MQTT wearable
```

### Tech stack

| Layer | Technology | Where in code |
|---|---|---|
| Device (Pi) | Python, openWakeWord features + own heads, CAM++ voice check | `pi/pi_client/wake/detector.py`, `pi/pi_client/voice/embedder.py` |
| Device (ESP32) | Arduino, ESP32-S3, MPU-6050 | `esp32/` (1 `.ino`, 1,044 lines) |
| Wire protocol | Typed TS messages + JSON fixtures | `protocol/src/device.ts`, `chat.ts`, `events.ts` |
| Server runtime | Node ≥22.6, TS run directly (`--experimental-strip-types`), no build | `package.json:7-9`, `backend/Dockerfile:1-5` |
| WebSockets | `ws` ^8.18 | `backend/src/server.ts:62,355-378` |
| Voice LLM / ASR / TTS | Sarvam `sarvam-105b-conversations` / `saaras:v3-realtime` / `bulbul:v3` | `shared/src/config/sections/voice.ts:28-29,63` |
| Chat LLM | Groq `openai/gpt-oss-20b`, vision `qwen/qwen3.8-27b` | `shared/src/config/sections/chat.ts:40,53` |
| ASR standby | Deepgram `flux-general-multi` (opt-in) | `voice.ts:140,165` |
| Working memory | Redis (ioredis) or in-process, behind a circuit breaker | `backend/src/composition/memory.ts:61-64` |
| Long-term memory | In-process store + 128-dim hashing embedder | `memory.ts:91`, `ai/src/memory/long-term-store.ts:96-124` |
| Safety service | FastAPI 0.116, SQLAlchemy 2 async, asyncpg, Alembic, Redis, paho-mqtt | `elderguard-backend/requirements.txt` |
| Database | Postgres 16 | `docker-compose.yml:83-97` |
| Fall detection | sklearn `HistGradientBoostingClassifier`, 2 s windows at 50 Hz | `SisFall_model/src/train.py:24,64`, `preprocess.py:42-51` |
| Panchang | `astronomy-engine` 2.1.19, offline | `ai/package.json`, `ai/src/domain/panchang/` |
| Frontends | React 18.3, Vite 6 | `mobile/`, `frontend/` package.json |
| CI | GitHub Actions | `.github/workflows/ci.yml` |

---

## 3. Request lifecycle

### A. Typed message from the mobile app (the "frontend → reply" path)

| # | Step | Code |
|---|---|---|
| 1 | `ChatPanel` picks HTTP or WebSocket based on `VITE_CHAT_TRANSPORT` | `mobile/src/ChatPanel.tsx:47` |
| 2 | `sendChatMessage` → `POST /api/chat/text` | `clients/web/src/chat.ts:105,116` |
| 3 | Node HTTP server → router (CORS and origin check) | `backend/src/server.ts:301-312`, `transport/http.ts:68,78` |
| 4 | `handleText` → `admitRequest`: 503 if Groq is off, body cap 6 MB | `composition/chat.ts:458,425-443,124` |
| 5 | `reply()`: checks the image (data-URL regex, 4 MB) and that there is a message | `chat.ts:478-513` |
| 6 | `identify()` → `DeviceAuth.admit`, **only if `CHAT_SHARED_MEMORY` is on**. Then `recall()` loads context (cache, then safety service) and profile | `chat.ts:368-388,396-417` |
| 7 | Builds messages: system prompt + preferences/profile/last hour + photo rules or notes + up to 20 history turns + user message (with the image if there is one) | `chat.ts:528-548,668-686,111` |
| 8 | `llm.stream` with `maxTokens: 800` and a 45 s deadline. A photo switches to the vision model | `chat.ts:566-575,174,272` |
| 9 | `GroqLlm.stream` → Groq's OpenAI-compatible API, `stream: true` | `ai/src/providers/groq-llm.ts:106-128` |
| 10 | Errors → `timeout` / `rate_limited` / `upstream_error` → HTTP 504 / 429 / 502 | `chat.ts:584-606,691-698` |
| 11 | Photo replies are split at `[[PRINTED TEXT]]`; `plainText()` strips markdown | `chat.ts:614-618`, `composition/chat-photo.ts:135` |
| 12 | With shared memory: records a `turn_completed` + writes to the recent-exchange bridge | `chat.ts:623-638` |
| 13 | `done` → `respond(res, 200, …)`. On the WS transport, text deltas stream as they arrive | `chat.ts:469-471`, `transport/ws-chat.ts:73` |

### B. A spoken turn (the core product)

| # | Step | Code |
|---|---|---|
| 1 | The device opens a WS. Binary frames = audio, text frames = control | `transport/ws-device.ts:13-31` |
| 2 | `hello` → `deviceAuth.admit` (token check + owner lookup) → `new Session` → `start()` | `transport/device-gateway.ts:260,122,143,175-176` |
| 3 | `start` → `#restore` (window, context, profile) → language gate 1 → open TTS, open ASR | `session.ts:702-738,747-760` |
| 4 | PCM → `pushAudio` → Sarvam ASR WS `/speech-to-text-realtime/ws` (`mode=codemix`, `language=auto`) | `device-gateway.ts:181`, `session.ts:1213`, `providers/sarvam-asr.ts:66-72` |
| 5 | ASR `final` → `#onFinal` | `session.ts:983,1702` |
| 5a | **Emergency matcher first** (no network) | `session.ts:1724-1730` |
| 5b | Media "stop / quieter / louder", matched locally | `session.ts:1751-1765` |
| 5c | Language gates 2 and 3. An unspeakable language is refused before the LLM is called | `session.ts:1769-1785,1893-1929` |
| 5d | One turn at a time per session (store lock, 10 s TTL) | `session.ts:1789-1800`, `shared/src/domain/redis-keys.ts:16` |
| 6 | `#respond` → `buildMessages` (system + preferences + profile + last hour + optional health) | `session.ts:1942-1967`, `orchestrator/prompt.ts:59-106` |
| 7 | Tool loop: up to 3 rounds, `tool_choice` `auto` then `none` | `session.ts:2005-2018`, `session-deps.ts:173` |
| 8 | `#llmStream`: retries only until the first token, with a filler after 600 ms | `session.ts:2197-2286` |
| 9 | `SarvamLlm.stream` → `POST /v1/chat/completions`, `stream: true` | `providers/sarvam-llm.ts:62-85` |
| 10 | Text deltas → `ClauseChunker` → `#emitToTts` → Bulbul WS `/text-to-speech/ws` → `device.sendAudio` | `session.ts:1988-2000,2521-2525,1026-1039`, `providers/sarvam-tts.ts:103` |
| 11 | Tool calls → `#runTools` → `validateArgs` → results go back to the model as `role:"tool"` | `session.ts:2054,2068-2083`, `tools/executor.ts:103` |
| 12 | After the reply: record the turn; send `turn_completed` to `mem:writes` without waiting for it; write the bridge | `session.ts:2113-2139,1842-1870` |
| 13 | Async: the worker distils facts; when the session closes it writes an episode and rebuilds the profile | `memory/worker.ts:193-298,338-343` |

---

## 4. LLM layer

### Providers and models

| Use | Provider | Default model | Configured at |
|---|---|---|---|
| Voice conversation | Sarvam | `sarvam-105b-conversations` | `shared/src/config/sections/voice.ts:63` (`SARVAM_LLM_MODEL`) |
| Memory distiller | Sarvam (same factory) | same | `backend/src/composition/memory.ts:116`, `ai/src/providers/factories.ts:44` |
| Typed chat | Groq | `openai/gpt-oss-20b` | `shared/src/config/sections/chat.ts:40` (`GROQ_MODEL`) |
| Photo chat | Groq | `qwen/qwen3.8-27b` | `config/sections/chat.ts:53` (`GROQ_VISION_MODEL`) |
| ASR | Sarvam | `saaras:v3-realtime` | `voice.ts:28` |
| TTS | Sarvam | `bulbul:v3`, speaker `shubh` | `voice.ts:29,84` |
| ASR standby (Hindi/English only) | Deepgram | `flux-general-multi` | `voice.ts:140`, off by default `voice.ts:165` |
| Care signals (after a session ends) | Deepgram `/v1/read` | — | `memory.ts:97-110`, off by default |

### Routing (deterministic; no LLM picks the route)

- **Voice always uses Sarvam.** `createLlm` only ever returns `SarvamLlm` (`factories.ts:44`). Groq is never on the voice path (`config/sections/chat.ts:15-22`).
- **Typed chat uses Groq. A photo goes to the vision model** (`composition/chat.ts:574`).
- **Before the LLM:** the emergency table, the media-intent table and the language gate. All three are rules (`session.ts:1724-1785`).
- **Tool choice:** the model chooses (`auto`). The last round is forced to `none` so the turn ends in prose (`session.ts:2018`).
  - `required` is deliberately never sent: on this model it loops whitespace up to the token cap (`voice.ts:58-61`).
  - The tools offered are filtered by person and device (`session.ts:2010`).
- **LLM retries** (`shared/src/domain/backoff.ts:53-59`):
  - base 250 ms, cap 2 s, 3 attempts, 2.5 s total budget, full jitter
  - only for 429, empty completion or a dropped connection (`session.ts:2254-2257`)
  - **only before the first token.** Once the user has heard part of a reply, a retry would talk over it (`session.ts:2197-2209`).
- **Fails 3 turns in a row → the session closes** with a farewell (`session-deps.ts:233`, `session.ts:2309`).
- **ASR:**
  - up to 4 reopens (`session-deps.ts:183`)
  - then a switch to Deepgram if that is enabled and the language is Hindi or English (`session.ts:1088-1117`)
- **TTS:** there is no second TTS provider. A pre-recorded apology is played when TTS fails (`server.ts:269-276,285`).
- **Chat:** a 45 s deadline and no retries (`composition/chat.ts:272`).
- **HTTP client:** retries GETs only, never POSTs, so a reading is never stored twice (`shared/src/providers/http.ts:132-133`).
- **Store circuit breaker:** opens after 3 failures, stays open 10 s (`ai/src/domain/circuit-breaker.ts:30`).

### Key prompts

| Prompt | Purpose (one line) | File |
|---|---|---|
| Voice `SYSTEM_PROMPT` | Warm companion, 1–2 spoken sentences, no markdown, mirror the user's language, say one sentence before every tool call | `ai/src/orchestrator/session-deps.ts:285-296` |
| `preferencesBlock` | Name, pronouns, "keep it short". **Deliberately says nothing about language or pace** | `orchestrator/prompt.ts:129-147` |
| `profileBlock` | Known facts, unfinished threads, 3 recent episodes; "don't recite it" | `prompt.ts:157-188` |
| `recentExchangesBlock` | Last hour of the other channel, verbatim, as "you said" | `prompt.ts:211-227` |
| `HEALTH_SNAPSHOT_RULES` + block | Latest readings as reference only; never judge them; don't raise a fall (opt-in) | `prompt.ts:251-256,282` |
| Chat `SYSTEM_PROMPT` | Text companion with no memory, plain text, readings rule | `backend/src/composition/chat.ts:210-218` |
| Chat `SHARED_SYSTEM_PROMPT` | "One companion, one memory" across voice and chat | `chat.ts:225-233` |
| `IMAGE_RULES` | One photo; read only what is printed; never give a medicine's purpose or dose unless printed | `composition/chat-photo.ts:69-80` |
| `IMAGE_ONLY_PROMPT` | A photo with no caption: describe it warmly, ask what they want to know | `chat-photo.ts:115-117` |
| `photoNotesBlock` | Printed text from the last photo, kept for follow-up questions | `chat-photo.ts:200` |
| Distiller `SYSTEM` | Return JSON facts/summary/topics/threads/mood; a contradiction supersedes an old fact | `ai/src/memory/distiller.ts:38-56` |
| 32 tool descriptions | Function-calling schemas | `ai/src/tools/*.ts` |

### Parameters

| Call | temperature | max_tokens | Streaming | Tools | Structured output |
|---|---|---|---|---|---|
| Voice turn | not set (provider default) | not set | yes | OpenAI-style function calling | none |
| Distiller | **0.2** (`distiller.ts:93`) | not set | yes (collected) | none | JSON requested in the prompt, parsed defensively (`distiller.ts:112-125`). No `response_format`/JSON schema: **NOT IN CODE** |
| Typed chat | not set | **800** (`chat.ts:174`) | yes | **none** | plain text, `plainText()` |
| Photo chat | not set | 450 (read) + 800 (reply) | yes (after the read) | none | two hops: JSON record (`chat-photo.ts`), reply from it |

- **Sarvam quirks the code handles:**
  - tool-call arguments arrive in fragments and are put back together (`sarvam-llm.ts:102-105`)
  - `max_tokens` counts reasoning tokens (`providers/llm-client.ts:73-76`)
  - any `<think>` reasoning is removed before it can be spoken (`ai/src/domain/think-filter.ts:21,51`)
- **Tool arguments are checked against the schema before a tool runs** (`tools/executor.ts:103`).
- **Every tool call has its own deadline** (`executor.ts:9-10`).

### Cost and latency controls

- **Picked the smaller model.** Measured over 12 calls: `sarvam-105b` (reasoning) took 12,777 ms to the first token, `-conversations` took 313 ms (medians, `voice.ts:37-43`).
- **Clause chunking:** the first chunk can go at 12 characters; then about 60, at most 240 (`clause-chunker.ts:38-43`).
- **Prompt-cache ordering:** the system prompt goes from most stable to least stable, so the cacheable prefix stays identical. Sarvam charges about ⅓ for cached input (`prompt.ts:44-57,153-155`).
  - Device sensor readings were moved out of the prompt into a tool for the same reason (`prompt.ts:53-57`).
- **The language gate runs before the LLM**, so the rate limit is never spent on a reply that cannot be spoken (`providers/sarvam-llm.ts:9-11`, `session.ts:1771-1775`).
- **Fixed caps:**
  - history: 12 turns (`redis-keys.ts:40`)
  - profile: 30 facts, 10 episodes, 5 threads (`memory/profile.ts:13-17`)
  - chat history: 20 turns (`chat.ts:111`)
- **Fetched once:** context is fetched at session open, and again only after a tool changed it, at most once per round (`session.ts:2059-2066`).
- **Memory writes never block a turn.** The worker reads in batches of 64 (`memory/worker.ts:101`).
- **Response caching or semantic caching: NOT IN CODE.** Token or cost accounting: **NOT IN CODE.**

---

## 5. Memory / RAG

**Headline: there is no vector database.** On every turn the model sees a **precomputed, capped profile**. Semantic search is only used by two tools.

| Item | Value | Code |
|---|---|---|
| Vector DB | **None wired.** `InMemoryLongTermStore` | `backend/src/composition/memory.ts:91` |
| Planned | Postgres + pgvector, ADR 0004, status **Proposed** | `docs/adr/0004-vector-store.md:1-3` |
| Embedding model | `HashingEmbedder`: hashed bag of tokens, 128 dims, "NOT FOR PRODUCTION", no cross-lingual matching | `ai/src/memory/long-term-store.ts:86-124` |
| Real embedding model | "Deliberately undecided" (code-mixed Indian text needs a real evaluation) | `long-term-store.ts:68-79` |
| Similarity | cosine (dot product of normalised vectors) | `long-term-store.ts:125-130` |
| Chunking | None. The unit is one LLM-distilled **fact** | `memory/distiller.ts:38-56` |
| top-k | 5 (`recall`, `forget_this`) | `tools/builtin.ts:463`, `session.ts:516` |
| Thresholds | search keeps score > 0; forget needs ≥ 0.5, because forgetting too much cannot be undone | `in-memory-long-term-store.ts:84`, `session.ts:521` |
| Reranking | None in search. The profile ranks by salience that halves every 90 days, top 30 | `memory/profile.ts:26-31,46-49` |
| Filters | `uid` match + live rows only (not superseded, not deleted) | `in-memory-long-term-store.ts:82` |

### Memory tiers

| Tier | Holds | Store | Lifetime |
|---|---|---|---|
| Working | last 12 turns, state, lock | Redis or in-process `sess:{sid}:*` | 30 min idle (`redis-keys.ts:14`) |
| Context | identity + chosen preferences | `user:{uid}:ctx` | 15 min (`redis-keys.ts:22`) |
| Profile | facts, threads, episodes, rendered into every prompt | `user:{uid}:profile` | 7 days (`redis-keys.ts:28`) |
| Long-term | facts + episodes | **in-process, lost on restart** | `memory.ts:122-125` |
| Bridge | last hour, verbatim, voice and chat | in-process | 60 min (`store/recent-exchanges.ts:69`) |
| Chosen preferences | name, language, pace, memory on/off | Postgres `user_preferences` | durable (`elderguard-backend/app/models/preferences.py:40-78`) |

### When memory is written and read

- **Write, every turn:** a `turn_completed` event, sent without waiting. A failure costs tomorrow's memory, not today's turn (`session.ts:1835-1870,2122`).
  - `remember_this` → `explicit_recall` (`session.ts:501-510`)
  - session close → `session_closed` (`session.ts:2630-2636`)
- **Distil, every batch:** facts are extracted as events arrive. Facts already known are reinforced, not duplicated (`worker.ts:203-234`). An event-id ledger skips events seen twice (`worker.ts:48-56`).
- **Distil, every session:** the episode is built only on `session_closed`, from the whole session (`worker.ts:236-298`). Then the profile is rebuilt and saved (`worker.ts:338-343`).
- **Read, once per session:** profile and context are loaded when the session opens (`session.ts:747-760`).
- **Read, every turn:** the profile is rendered (`session.ts:1952`) and the last-hour bridge is read (`session.ts:1958-1966`).
- **Why this split:** it keeps long-term memory off the latency path. Worker lag is treated as a quality metric with an SLO of 100 pending events (`worker.ts:4-7,103,122-129`).
- **Corrections:** a superseded fact is kept, never overwritten. Deletes are soft (`long-term-store.ts:15-24`).
- **Memory off** (`memory_enabled: false`) → no profile rendered and nothing written (`prompt.ts:81-85`, `session.ts:1849,1878-1887`).
- **Visitor's voice** (the voice check says it is someone else) → never recorded (`session.ts:1882-1886`).

### Isolation between users

- **RLS policies: NOT IN CODE** (I searched for policy and row-level-security SQL and found none). Isolation is done in application code:
  - The uid comes from a **verified device token plus the safety service's owner lookup**. `hello.uid` is ignored (`backend/src/composition/device-auth.ts:13-24`).
  - Keys are namespaced by `sid` / `uid` (`shared/src/domain/redis-keys.ts:45-80`).
  - Fact search filters on `f.uid === uid` (`in-memory-long-term-store.ts:82`).
  - The chat's session id is created by the server. The client's thread id is only a hint, so nobody can name their way into another person's conversation (`composition/chat.ts:145-151`).
  - An unadmitted chat gets **no memory**, never a shared "anonymous" person (`chat.ts:62-65,371-377`).
  - Capability routes pass the same `DeviceAuth` first (`transport/capability-routes.ts:89`).

---

## 6. Safety and guardrails

### Layers

| # | Layer | Rule or LLM | Code |
|---|---|---|---|
| 1 | **Emergency phrase table**, 3 tiers: unambiguous phrases; "help help" repeated; the word "help" only in a turn of ≤ 4 words. Checks the session language + English, native script + transliteration | **Rule**, runs first on every final transcript | `ai/src/copy/emergency-intent.ts:204,234-284`; `session.ts:1713-1730` |
| 2 | `raise_alarm` tool, for things like "my chest hurts" | **LLM** | `ai/src/tools/emergency.ts:304-320` |
| 3 | One alerter behind both: 2-minute cooldown, 20 s send deadline, says aloud if the send failed | Rule | `emergency.ts:36-47`, `session.ts:2504-2506` |
| 4 | Notifier tries **every** channel and never throws | Rule | `ai/src/notify/notifier.ts:3-11` |
| 5 | Language gate at 3 points, before the LLM; a refusal is spoken, never silent | Rule | `ai/src/domain/gate.ts:1-13,204`, `session.ts:2531` |
| 6 | Escalation ladder: meds nudge 10 → family 20 → abandon 120 min; check-in 20/40/240. It only climbs | Rule (pure reducer) | `ai/src/escalation/ladder.ts:2-25`, `shared/src/config/sections/reminders.ts:42-49,86-88` |
| 7 | Vital-sign bands, **only in Python**: HR 40–180, SpO₂ ≥ 90, temp 35–39 °C, BP 90–180 / 50–120, glucose 60–300 | Rule | `elderguard-backend/app/services/ml_eval_service.py:63-78` |
| 8 | Vitals watcher: polls the safety service's alerts → ladder | Rule | `ai/src/vitals/alert-watcher.ts:1-8` |
| 9 | "Never judge a reading": the result has no severity field (a test checks this), plus prompt rules | Data rule + **prompt** | `ai/test/vitals.test.ts:493`, `prompt.ts:251-256`, `chat.ts:183-186` |
| 10 | Output filters: remove `<think>` from speech, strip markdown from chat, split out printed text | Rule | `think-filter.ts:51`, `ai/src/domain/plain-text.ts:23`, `chat-photo.ts:135` |
| 11 | Input limits: body 6 MB, image 4 MB, image-type regex, uid ≤ 128 chars, chat frame cap | Rule | `chat.ts:124-154`, `server.ts:362` |
| 12 | Device auth **fails closed** when the safety service is down | Rule | `device-auth.ts:26-32` |
| 13 | Ops events never carry what anybody said (test) | Rule | `ai/test/ops-events.test.ts:130` |
| 14 | Fall detection on the ESP32 → **only shown, no alert** | Model, display only | `ai/src/capabilities/fall.ts:14-25` |

**Escalation path:** table or tool → `EmergencyAlerter` → every configured channel (SMTP or SendGrid/Resend/Brevo, `.env.example:873`) → the device says aloud whom it is telling (`emergency-intent.ts:277-290`). **It does not call 108.** "THIS IS NOT AN EMERGENCY SERVICE" (`emergency.ts:23-27`).

### ⚠ Safety decisions made by a single LLM with no rule-based backup

1. **Typed mobile chat has no emergency detection at all.** `matchEmergency` is called only in `session.ts:1725`. `composition/chat.ts` has no matcher and offers no tools, so "I've fallen" typed into the app goes only to Groq.
2. **Calm descriptions of symptoms on voice** ("my chest hurts") depend entirely on the model choosing `raise_alarm` (`emergency.ts:14-16`). If the LLM is rate-limited or down, that path does not fire.
3. **Not judging readings in the model's own words** is enforced by the prompt only. No output classifier: **NOT IN CODE** (`prompt.ts:251-256`).
4. **Reading medicine labels from photos** is governed by the prompt only, and the model was measured inventing label lines (`chat-photo.ts:49`, `backend/scripts/verify-vision.ts:52`).
5. **What gets remembered** is one distiller call at temperature 0.2, with no check on the facts it returns (`distiller.ts:84-120`).

- Also: **emergency phrases are reviewed only for en-IN and hi-IN.** The other nine languages are drafts (`emergency-intent.ts:31-38`).
- Prompt-injection or moderation filter on input: **NOT IN CODE.**

---

## 7. Data model

### Postgres (elderguard-backend, SQLAlchemy 2 + Alembic, 5 migrations in `alembic/versions/0001-0005`)

| Table | Purpose | Key columns | Code |
|---|---|---|---|
| `users` | Elder or family account | email (unique), full_name, password_hash, role | `app/models/user.py:17-31` |
| `devices` | Paired hardware | hardware_uid, qr_token_hash, **owner_id → users**, status, last_seen_at | `app/models/device.py:17-29` |
| `user_preferences` | Settings the person chose | preferred_name, pronouns, language, timezone, speech_pace, response_length, memory_enabled | `app/models/preferences.py:40-78` |
| `telemetry_records` | Vitals and motion | HR, SpO₂, temp, systolic, diastolic, glucose, motion_state, source, raw_payload JSON, unique event_id | `app/models/telemetry.py:30-59` |
| `alerts` | Anomalies and SOS | device_id, alert_type, status, source, details JSON | `app/models/telemetry.py:62-76` |

**Node side (Redis keys, not tables):** `sess:{sid}:{state,turns,pending,lock}`, `user:{uid}:{ctx,profile}`, `mem:writes`, `sched:*` (**no TTL**, on purpose), `esc:*` (48 h) (`shared/src/domain/redis-keys.ts:12-80`).

### Auth

| Who | Mechanism | Code |
|---|---|---|
| Device → Node | Signed JWT issued at pairing, checked locally, **plus** an owner lookup on the safety service. Or `DEV_TRUSTED_UID` for local work, never both | `backend/src/composition/device-auth.ts:13-37` |
| User → safety service | bcrypt + JWT access token | `elderguard-backend/app/core/security.py:46-50,71-94` |
| Node → safety service | One shared `X-Companion-Key`, `compare_digest`; unset → 503 | `elderguard-backend/app/api/deps.py:91-112` |
| Operator → `/events` | `OPERATOR_TOKEN`, sent as the first frame | `backend/src/composition/operator-auth.ts:1-10`, `server.ts:365-378` |
| Pairing | One-time QR token | `app/api/v1/endpoints/devices.py:24,48` |
| Rate limit | 120 requests / 60 s (Redis counter) on the safety service | `deps.py:30-35` |
| **RLS** | **NOT IN CODE** | — |

---

## 8. Infrastructure and deployment

- **Containers** (`docker-compose.yml`):
  - `voice-backend` (Node 22, health check on `/readyz`) `:11-42`
  - `shravaan-api` (FastAPI) `:45-81`
  - `postgres:16-alpine` `:83-97`
  - `redis:7-alpine` with AOF `:99-108`
  - `eclipse-mosquitto:2`, **bound to loopback because it allows anonymous publishing** `:110-121`
- **Hosting:** Railway is detected through `RAILWAY_REPLICA_REGION` and logged as "hosted outside India — test data only" (`server.ts:430-439`, `shared/src/config/sections/server.ts:85-91`). The deployed MQTT broker image turns authentication on (`deploy/mosquitto/Dockerfile:1-3`).
- **Secrets:** environment variables only.
  - A required variable throws at boot (`voice.ts:22` `req("SARVAM_API_KEY")`).
  - `.env.example` documents 146 variable lines.
  - Compose refuses to start without `POSTGRES_PASSWORD` (`docker-compose.yml:1-8,90`).
- **Residency is opt-in:** Groq, Deepgram and shared memory each log a warning at boot when turned on (`server.ts:235-289`).
- **Single replica only**, and the server says so at boot (`server.ts:408-428`).
- **CI** (`.github/workflows/ci.yml:5-35`):
  - on push to main/master and on PRs: `npm ci` → format → lint → typecheck → test
  - no credentials, no network
  - **the Python suites are not run in CI**
- **Logging:**
  - JSON lines to stdout (`server.ts:92-96`), filtered by `LOG_LEVEL` (`server.ts:155`)
  - per-turn stage timing with an `over_budget` flag (`session.ts:2659-2668`)
  - a ledger of degradations (`degradation.ts:32-41`)
- **Health and ops:** `/healthz` and `/readyz` (`backend/src/transport/health.ts:35,40`); live ops stream on `/events`.
- **Sentry, Prometheus, OpenTelemetry, dashboards or alerting on metrics: NOT IN CODE.**

---

## 9. Evals and metrics

### In the repo

| What | Measures | Where |
|---|---|---|
| TS unit and integration tests | 88 files, **1,705** `it`/`test` cases; run in CI | `ai/test/`, `backend/test/`, `mobile/test/`, … |
| Python tests | 20 files, **253** `test_` functions; not in CI | `elderguard-backend/tests/`, `pi/tests/` |
| Panchang golden tests | Sunrise, tithi and festival dates against Drik Panchang's printed calendar | `ai/test/panchang.test.ts` |
| `verify:tools` | Does Sarvam do OpenAI-style tool calling? (live key) | `ai/scripts/verify-tool-calling.ts:1-6` |
| `verify:panchang` | Does the model pick the right panchang tool? | `ai/scripts/verify-panchang.ts:1-6` |
| `verify:alert` | Does a real alert email arrive? | `ai/scripts/verify-alert.ts:1-3` |
| `verify:asr` | Is the Deepgram standby reachable? | `ai/scripts/verify-asr.ts:1-5` |
| `verify:care` | Do Deepgram `/v1/read` field names match the client? | `ai/scripts/verify-care-signals.ts:1-6` |
| `verify:vision` | Vision behaviour on real photos | `backend/scripts/verify-vision.ts:1-10` |
| Fall model eval | Subject-wise GroupKFold(5), 38 subjects | `SisFall_model/models/metrics.json:106-120` |

### Numbers measured and written in the code (safe to quote, with the caveat)

- **First token:** 12,777 ms → 313 ms median after the model switch (12 calls) (`voice.ts:37-43`).
- **Model speaks before a tool call:** 7/9 on the old model, **2/9 on the current one**. A silent tool turn now lasts a median 1.05 s (`session-deps.ts:261-283`).
- **Fall model:** ROC-AUC **0.9997**, PR-AUC **0.994**. At threshold 0.96: trial sensitivity **98.9 %** at **0.96 false alarms per hour** of daily activity (`metrics.json:3,108-120`).
- **Groq vision:**
  - first word in 0.7–2.6 s usually, 33.7 s once (`chat.ts:266-268`)
  - 13 of 27 replies came back in markdown before the plain-text rule (`chat.ts:192-193`)
  - a photo costs about 1,962–1,967 prompt tokens at every size (`chat.ts:133-139`)
- **Hijri dates:** the crescent prediction matched 19 of 20 months (`ai/src/domain/hijri/crescent.ts:6`).

### NOT measured (NOT IN CODE)

- **End-to-end latency** (device capture, network, playback). The server timing log says so itself (`session.ts:2667`).
- ASR word error rate per language, TTS quality, LLM answer quality or hallucination rate.
- Precision and recall of the emergency matcher on real speech; distiller fact precision; retrieval quality.
- Load or concurrency tests, cost per conversation, user counts, uptime.
- Native-speaker review of 9 languages (pending, `emergency-intent.ts:31-38`).

---

## 10. Honest weak spots (and a one-line fix for each)

| # | Risk | Evidence | One-line fix |
|---|---|---|---|
| 1 | **Long-term memory is not durable and retrieval is lexical only.** A restart loses inferred facts; Hindi and English versions of the same fact don't match | `composition/memory.ts:91,122-125`, `long-term-store.ts:86-92` | "Implement ADR 0004: Postgres + pgvector with a multilingual embedder, behind the existing `LongTermStore` interface, and run the same contract tests." |
| 2 | **Single replica.** Sessions, chat threads, `mem:writes` and the bridge are in-process; `RedisMemWriteStream` exists but is not wired | `server.ts:408-428`, `memory.ts:76-84` | "Wire the Redis stream (a one-line change), route each uid to one replica, and share the session registry over pub/sub." |
| 3 | **Typed chat has no emergency path** | `matchEmergency` only at `session.ts:1725` | "Run the same `matchEmergency` + `EmergencyAlerter` on chat text before the Groq call." |
| 4 | **Trust boundaries are coarse.** Memoryless chat is unauthenticated; CORS defaults to `*`; one shared companion key can read any uid on the safety service; no RLS | `chat.ts:67-69`, `server.ts:313-319`, `deps.py:91-112` | "Scope credentials per device or user, set `CORS_ALLOWED_ORIGINS`, rate-limit chat, add Postgres RLS on `owner_id`." |
| 5 | **Provider rate limits set the ceiling.** Sarvam allows 40/60/120 requests a minute **per account**; Groq vision 8,000 tokens a minute | `sarvam-llm.ts:4-6`, `chat.ts:165-172` | "Higher tier or a pool of keys, a queue with admission control, and a smaller model for distillation." |

Also worth knowing:
- 9 of 11 languages have placeholder copy, including the emergency phrases (`emergency-intent.ts:31-38`).
- The voice prompt was tuned on the old model (`session-deps.ts:273-278`).
- Python tests are not in CI (`ci.yml`).
- There is no second TTS provider (`server.ts:285`).

---

## 11. Likely interview questions

1. **"Why this vector DB?"**
   - Be straight: none is wired yet. ADR 0004 proposes pgvector, still marked Proposed (`docs/adr/0004-vector-store.md:3`).
   - The hot path doesn't need one: every turn gets a capped, salience-ranked profile (`profile.ts:13-49`).
   - Semantic search is only used for the `recall` / `forget` tools.
   - The real open question is the embedder for code-mixed Indian text (`long-term-store.ts:68-79`).

2. **"What if the LLM provider goes down?"**
   - Retries happen only before the first token, within a 2.5 s jittered budget (`backoff.ts:53-59`). A filler line plays after 600 ms.
   - After 3 failed turns the session closes politely (`session-deps.ts:233`).
   - The help detector needs no LLM (`session.ts:1724`). TTS failure plays a pre-recorded apology (`server.ts:269-276`). ASR can fail over to Deepgram for Hindi and English (`session.ts:1110-1117`).

3. **"How would you scale to 100K users?"**
   - Today it is one replica (`server.ts:414`), and the Sarvam per-account rate limit is the real ceiling (`sarvam-llm.ts:4-6`).
   - Path:
     - Redis for `mem:writes` (already implemented, `memory.ts:76-84`)
     - pgvector for long-term memory
     - routing by uid with a shared session registry
     - horizontal Node replicas
     - enterprise LLM quota or several keys

4. **"How do you prevent hallucinations?"**
   - Ground facts in tools, not the model:
     - time and panchang are computed locally and tested against a printed calendar (`ai/test/panchang.test.ts`)
     - "minutes ago" is computed in code because "the model has no clock" (`prompt.ts:272-275`)
     - tool results carry no severity field (`vitals.test.ts:493`)
   - Prompt rules for photos (`chat-photo.ts:69-80`).
   - Honest: there is no hallucination eval (§9).

5. **"Why cascaded, not speech-to-speech?"**
   - ADR 0002 wants three separately addressable stages (`docs/adr/0002-cascaded-vs-speech-to-speech.md:15`).
   - That makes the language gate, the help table, India residency and barge-in control possible, and streaming plus clause chunking recovers the latency.

6. **"How do you keep it fast?"**
   - Streaming plus clause chunking (`clause-chunker.ts:38-43`).
   - The conversations model: 313 ms vs 12.8 s to the first token (`voice.ts:37-43`).
   - Cache-friendly prompt order (`prompt.ts:44-57`), gate before the LLM, memory work off the turn path.
   - Caveat: end-to-end latency is not measured (`session.ts:2667`).

7. **"How do you handle code-mixing?"**
   - ASR runs with `mode=codemix` and `language=auto` (`session.ts:956-962`). Gates 2 and 3 decide when to switch.
   - Hindi↔English mixing is never treated as declining a language (`session.ts:1919-1925`).
   - A stored language seeds the session and picks the TTS voice; it is never a prompt instruction (`prompt.ts:114-118`).

8. **"Why is emergency detection a lookup table?"**
   - "Slow and wrong are the same outcome" (`session.ts:1721`). An LLM adds a rate limit, retries and the risk of reading a cry for help as figurative (`emergency-intent.ts:4-21`).
   - The tiers keep false alarms down ("help me pick a song" doesn't fire). The LLM tool covers what the table misses.

9. **"How do you test without API keys?"**
   - Every I/O boundary is injectable, including the whole boot (`BootOverrides`, `server.ts:98-126`).
   - 1,705 TS cases run in CI with no network (`ci.yml:32-35`). Live checks are separate `verify:*` scripts.

10. **"How are users' data isolated, and what about privacy?"**
    - Identity comes from a verified token plus an owner lookup (`device-auth.ts:13-24`). Keys are per uid; searches filter by uid.
    - Memory has an off switch at both ends (`prompt.ts:81-85`). A visitor's speech is not recorded (`session.ts:1882-1886`).
    - Everything that sends data out of India is opt-in and logged at boot (`server.ts:235-289`).

11. **"What happens when a user corrects the companion?"**
    - The distiller marks the old fact as superseded (`distiller.ts:12-14`). The old row is kept for history and soft-deleted, never overwritten (`long-term-store.ts:15-24`).
    - Repeating a known fact reinforces it instead of duplicating it (`worker.ts:212-218`).
    - `forget_this` deletes only matches scoring ≥ 0.5 (`session.ts:521`).

12. **"Why two LLM vendors?"**
    - Voice stays on Sarvam for India residency (ADR 0003).
    - Groq serves only typed chat and photos. Groq has no India region, so chat is off by default, and sharing memory with it is a second, separate switch (`config/sections/chat.ts:24-29,57-68`).

---

## 12. Numbers I can quote (all counted from the repo)

### Lines of code (tracked files, `wc -l`)

| Language | Files | Lines |
|---|---|---|
| TypeScript (`.ts`) | 328 | 76,774 |
| TSX | 45 | 10,797 |
| Python | 99 | 15,095 |
| Arduino (`.ino`) | 1 | 1,044 |
| JavaScript | 3 | 2,506 (eslint config + fall-report charts) |
| Docs (`docs/*.md`) | 28 | 8,135 |

- **TS/TSX split:** 53,715 in `src/`, 28,391 in tests, 5,588 in scripts.
- **TS by package:** `ai` 58,022 · `mobile` 15,583 (TS + TSX) · `backend` 7,532 · `shared` 2,352 · `clients/web` 1,886 · `protocol` 1,416 · `frontend` 780.
- **Python by package:** `elderguard-backend` 6,390 · `pi` 6,113 · `SisFall_model` 2,064.

### Counts

| Thing | Count | Source |
|---|---|---|
| LLM providers | **2** (Sarvam, Groq) | `factories.ts:44`, `config/sections/chat.ts:30-53` |
| LLM models (defaults) | **3** (`sarvam-105b-conversations`, `gpt-oss-20b`, `qwen3.8-27b`) | `voice.ts:63`, `config/sections/chat.ts:40,53` |
| Speech providers | **2** (Sarvam, Deepgram) | `factories.ts:39-42` |
| Postgres tables | **5** | `elderguard-backend/app/models/` |
| Node HTTP endpoints | **12**: 2 chat, 2 health, 8 capability routes | `chat.ts:652-655`, `health.ts:35-40`, `capabilities/{fall,medication,sensors,talk}.ts` |
| Node WebSocket paths | **3** (`/device`, `/chat`, `/events`) | `server.ts:382-397` |
| Safety-service endpoints | **23** (22 routes + `/health`) | `app/api/v1/endpoints/*.py`, `app/main.py:61` |
| System prompts / blocks | **11** | §4 table |
| Tools defined | **32** | `ai/src/tools/*.ts` |
| Capabilities in catalogue | **16** | `ai/src/capabilities/catalogue.ts:31-64` |
| Speakable languages | **11** | `shared/src/config/languages.json:4-16` |
| Degradation states | **10** | `ai/src/domain/degradation.ts:32-41` |
| ADRs | **16** | `docs/adr/` |
| TS tests | 88 files / **1,705** cases | `*/test/*.test.ts` |
| Python tests | 20 files / **253** functions | `elderguard-backend/tests`, `pi/tests` |
| npm workspaces | **7** | `package.json:10-18` |
| Documented env vars | **146** | `.env.example` |
