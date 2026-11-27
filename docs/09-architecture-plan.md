# 09 — Architecture audit, and the plan for the transport layer

Audited 2026-11-09 on `restructure-v2` (uncommitted working tree). The goal
was: any component reachable over an HTTP API or a WebSocket without
rewriting it, while keeping the design modular.

**Status, 2026-11-11:** Phases 0–3 are committed (`4c7f923`), Phase 4 and 5.1
on top of them (`50ca57c`), Phase 6 after that (`0e9106b`), and Phase 7 after
that (`6aa5420`). F1, F2, F3, F5, F6, F7, F8, F10, F11, F12 and F13 are fixed.
F9 is partly fixed (see 2.2). 5.2 was dropped by decision, so F4 stands. 8.1
is committed (`6d9e5f2`); F14 is partly fixed (see 8.1). The boot line 8.2
asks for is committed (`d05ee4d`), and 8.3 after it. The rest of Phase 8
(the 8.2 routing, and 8.4) waits for a need.

## 1. Verdict

**The core is already modular. The edges, where it meets a transport, are
not.** Capabilities, providers, stores and the turn loop all sit behind
interfaces and are injected. What is not behind an interface:

- the **wire protocol**, which is a comment and five hand-written copies;
- the **inbound transports**, which are a WebSocket handler written inline in
  `server.ts` and an HTTP "router" that is really the chat handler;
- the **composition root**, which reads `process.env` itself and cannot be
  given fakes;
- **identity**, which only knows about a device's hello.

So this does not need a rewrite. It needs a **ports-and-adapters layer at the
edges**: one typed protocol, a transport layer that turns sockets and requests
into calls on transport-agnostic services, and a composition root that can be
built with fakes. Nothing in this plan touches `Session`'s internals except
typing one method.

## 2. What is already right — keep it

| Seam | Where | Why it matters for this plan |
|---|---|---|
| Capability plugins | `ai/src/capabilities/` | One file per feature; `isConfigured` → `register` → report. Phase 6 extends this seam instead of inventing another. |
| Provider ports | `providers/asr-client.ts`, `tts-client.ts`, `llm-client.ts`, `factories.ts` | The turn loop never names a vendor. |
| HTTP contract | `shared/src/providers/http.ts` (`HttpFetch`) | Outbound HTTP is injectable and retries GETs only. Phase 2 gives WebSockets the same thing. |
| Device port | `DeviceLink` in `orchestrator/session-deps.ts:34` | `Session` has no idea it is on a WebSocket. Phase 3 builds on this. |
| Proactive door | `orchestrator/session-registry.ts` (`LiveSession`) | Background loops can say one sentence and nothing else. |
| Safety-service ports | `VitalsSink`, `AlertFeed`, `PreferencesSink`, `DeviceDirectory` in `providers/elderguard.ts` | Narrow on purpose; one client implements all four. |
| Health feed port | `SensorService` in `mobile/src/types/sensors.ts` | Swapping the mock for a real feed is one class. |

## 3. Findings

Severity is about how much it blocks "reachable over an API or a socket", not
about whether anything is broken today.

| # | Finding | Evidence | Severity |
|---|---|---|---|
| F1 | **The device protocol has no type and five implementations.** The spec is a comment; the server sends `Record<string, unknown>`. The copies have already drifted: the frontend and mobile headers document `hello { uid }` with no `device_token` or `listen`; the Pi ignores the media messages. A renamed field fails at runtime, on one client. | `backend/src/server.ts:1-74`, `session-deps.ts:36`, `ai/scripts/device-client.ts`, `frontend/src/useDeviceSocket.ts:8`, `mobile/src/useDeviceSocket.ts:9`, `pi/pi_client/main.py:248-267` | High |
| F2 | **WebSocket dispatch is written inline in `server.ts`.** Admission, session building, the registry and an `if` chain over `msg.type` are all in one closure. A second transport (another path, a test harness, MQTT for the Pi) means copying it. | `backend/src/server.ts:267-412` | High |
| F3 | **There is no HTTP router.** Every request goes to `chat.handle`, which does CORS, `OPTIONS`, 404s and dispatches `/api/chat/speak`. A new endpoint means editing the chat handler. CORS is hard-coded to `*`. The voice backend has no health endpoint, and its Dockerfile has no `HEALTHCHECK`. | `server.ts:244-246`, `composition/chat.ts:376-401`, `backend/Dockerfile` | High |
| F4 | **The phone has no credential.** `DeviceAuth.admit` takes a hello record; chat makes up a hello to call it. The only credential is a device token, and mobile sends only a self-chosen `uid`. With `DEVICE_TOKEN_SECRET` set, mobile voice is refused and mobile chat runs without memory. The safety service already issues user access tokens. | `composition/device-auth.ts:58`, `chat.ts:332`, `mobile/src/useDeviceSocket.ts:90`, `mobile/src/chatApi.ts:83`, `elderguard-backend/app/core/security.py:81` | High (for any real deployment) |
| F5 | **The composition root cannot be injected.** `start()` takes no arguments and reads `process.env`. The backend test suite sets env vars and, despite a key named `test-key-not-used-for-network-calls`, opens a real WebSocket to Sarvam's TTS endpoint (seen in this audit's run as `tts … Unexpected server response: 403`). That breaks the "no credentials, no network" rule. | `server.ts:125-130`, `backend/test/server.test.ts:22-28` | Medium-high |
| F6 | **Capabilities cannot expose an API.** They contribute tools, session contributions and scheduler/escalation handlers, but no routes and no events. Medication cannot show its schedules to a dashboard; nothing can push "a reminder went unanswered" to a browser. | `capabilities/types.ts` (`CapabilityReport`) | Medium-high |
| F7 | **Chat logic is fused to HTTP.** 813 lines mix validation, identity, recall, prompt building, the Groq call, threads and memory writes with status codes. Groq streams, but the reply is buffered and sent in one piece, and a streaming transport would have to duplicate all of it. | `composition/chat.ts:376-583`, buffering at `:513-519` | Medium |
| F8 | **Outbound WebSockets are not injectable.** HTTP has `HttpFetch`, but the three socket providers call `new WebSocket` directly, so their framing has no tests at the socket layer. | `providers/sarvam-asr.ts:65`, `sarvam-tts.ts:101`, `deepgram-asr.ts:89` | Medium |
| F9 | **One service, several clients.** `ElderguardClient` is built separately by device auth and by the vitals capability, with no single place that owns "the client for service X" (timeouts, a breaker). | `device-auth.ts:178`, `capabilities/vitals.ts:78`; also `memory.ts:98`, `chat.ts:295` | Medium-low |
| F10 | **Compose doesn't connect the two services.** It sets `SHRAVAAN_API_URL`, which nothing reads; the code reads `VITALS_API_BASE`/`VITALS_API_KEY`. | `docker-compose.yml:18` | Medium (5-minute fix) |
| F11 | **Browser code is forked, and not linted or tested.** `pcmAudio.ts`, `useDeviceSocket.ts` and `languages.ts` exist in both `frontend/` and `mobile/` and have drifted (mobile's player has `sampleRate`, `resume`, `remainingMs`). ESLint ignores both packages, and `npm test` runs neither. Mobile is 9.1k lines. | `eslint.config.js:31-32`, root `package.json` workspaces | Medium |
| F12 | **No ops event stream.** Live sessions, degradations and scheduler/escalation steps exist only as log lines. A dashboard cannot subscribe to them. | `server.ts` `log(...)` throughout | Medium |
| F13 | **The logger type exists four times, and `LOG_LEVEL` does nothing.** | `composition/types.ts:9`, `CapabilityLog`, `WatcherLog`, `SessionDeps.log` | Low |
| F14 | **One config file knows every feature.** `shared/src/config/env.ts` is 1052 lines, so adding a capability still means editing `shared`. | `shared/src/config/env.ts` | Low-medium |
| F15 | **Several pieces assume a single process.** `SessionRegistry`, the recent-exchange bridge, `ChatThreads`, `PhotoNotes`, `SpeechTokens` and the in-process `mem:writes` all live in memory. With a second replica, a ticker on replica A cannot reach a session open on replica B. This is not a bug at one replica, but it caps any later gateway split. | `docs/08-follow-ups.md` §3-4 | Low now |

**Baseline at audit time.** `npm run check` **fails** at `format:check` on 5
files (`backend/test/chat-speech.test.ts`, `mobile/src/{chatApi.ts,
SpeakButton.tsx, useDeviceSocket.ts, VoicePanel.tsx}`). Lint and typecheck
pass. Tests: ai 1316 pass / 3 skipped, backend 97 pass. The working tree has
45 modified files and about 70 untracked ones, none committed.

## 4. Target shape

```
            ADAPTERS (backend/src/transport/)          SERVICES (transport-agnostic)
  ┌─────────────────────────────────────────┐   ┌─────────────────────────────────┐
  WS  /device ──► ws-device ──► DeviceGateway ──► Session        (DeviceLink port)
  HTTP POST /api/chat/text ─┐                 │   │
  WS   /chat ───────────────┴──────────────────► ChatService    (LLM + memory ports)
  HTTP /api/cap/<name>/...  ──────────────────► capability routes
  WS   /events  ◄──────────────────────────────── OpsEvent bus   (no transcripts, no readings)
  HTTP GET  /healthz /readyz
  └──── every adapter resolves a Credential → Principal through ONE Auth port ────┘

  outbound:  HttpFetch (exists) + WsConnect (new) → every provider
  contract:  @sp-i/protocol — types + parsers + JSON fixtures, imported by the
             server, frontend, mobile, the laptop client; the Pi tests against the fixtures
```

Rules this adds, each enforced by a tool rather than by a paragraph:

1. **`@sp-i/protocol` imports nothing**, and is compiled with no Node types,
   so it stays safe to import in a browser.
2. **A transport adapter contains no product logic.** It parses, authenticates
   and maps to a service call. If two adapters would need the same `if`, that
   `if` belongs in the service.
3. **There are no anonymous capability routes.** Every route gets a resolved
   `Principal`, and an unconfigured capability has no route: it returns 404,
   the same rule as for tools.
4. **Ops events never carry what anybody said or a reading's value.** A test
   on the event union enforces this, the same way the vitals tests do.
5. **Import direction is linted:** `protocol ← shared ← ai ← backend`, and
   browser packages may import only `protocol` and the web client.

## 5. The plan

Every step is small, ends with `npm run check` green, and keeps external
behaviour the same unless it is marked **⚑ behaviour change**. Size is S (under
half a day), M (1–2 days) or L (3+ days).

### Phase 0 — Baseline (S)

| Step | Change | Check |
|---|---|---|
| 0.1 | `npm run format` on the five files; add `__pycache__/` to `.gitignore`. | `npm run check` green |
| 0.2 | Commit the current `restructure-v2` working tree as a checkpoint, so each refactor below is its own reviewable diff. **Done: `b27b5b3`**, rana-jatin as sole author. | `git status` clean |
| 0.3 | ⚑ `docker-compose.yml`: replace `SHRAVAAN_API_URL` with `VITALS_API_BASE: http://shravaan-api:8000` and pass `VITALS_API_KEY` through (F10). | `docker compose config` |
| 0.4 | Boot the server against a synthetic `.env` (`DEV_TRUSTED_UID=true`, dummy keys) and save the boot log to compare against after Phases 2 and 3. | log saved |

### Phase 1 — One protocol (M) — **done 2026-11-09**

Both boot logs are identical to the Phase 0 baseline. Two changes from the
plan as first written: `PROTOCOL_VERSION` was left out because nothing would
read it yet, and the chat types moved to Phase 4, where the chat WebSocket
gives them a second user.

| Step | Change | Check |
|---|---|---|
| 1.1 | New workspace `protocol/` (`@sp-i/protocol`, `exports: ./* → ./src/*`, no dependencies, tsconfig without `node` types). `src/device.ts`: discriminated unions `DeviceToServer` (hello, wake, media_ended, voice_enrolment, voice_forgotten) and `ServerToDevice` (ready, notice, clear_audio, session_closed, play_media, stop_media, set_media_volume, listen, sleep, enrol_voice, forget_voice). | typecheck |
| 1.2 | In the same file: `parseDeviceMessage` (lenient field by field, as the server always read a frame) and `parseServerMessage` (strict, for clients), returning `{ ok: false, reason }` rather than throwing. The wire parsers (`parseVoiceVerdict`, `parseEnrolmentReport`, `parseVoiceIdHello`) moved here with their comments and are re-exported from `ai/src/domain/attribution.ts`. `server.ts` dispatches on the parsed union with a `switch`. | existing voice-id/attribution tests and `server.test.ts` pass unchanged |
| 1.3 | Type `DeviceLink.sendControl(msg: ServerToDevice)` and `MediaController`'s sink. The compiler lists all 12 send sites. | typecheck |
| 1.4 | Golden fixtures `protocol/fixtures/device/*.json`, one per message. A TS test parses each one. A new `pi/tests/test_protocol_fixtures.py` asserts the Pi either handles every server→device type or lists it as ignored, so the media gap shows up as data instead of a log line. | `npm test`, `cd pi && python -m pytest` |
| 1.5 | ESLint `no-restricted-imports` for the import-direction rule (rule 5), plus CLAUDE.md's "`domain/` never imports `providers/`". This turns the documented discipline into a failing check. | `npm run lint` |
| 1.6 | `server.ts`'s header points to `protocol/src/device.ts` as the spec; its WHY paragraphs stay where they are. CLAUDE.md's repo layout gains `protocol/`. | — |

### Phase 2 — An injectable composition root (M) — **done 2026-11-09**

Done before the transport refactor because it makes that refactor testable
without the network. Both boot logs are identical to the Phase 0 baseline.

| Step | Change | Check |
|---|---|---|
| 2.1 | `start(overrides?: BootOverrides)` with `cfg`, `log`, `makeAsr`, `makeTts`, `makeLlm`, `fetch` and `chatLlm`. Defaults are today's behaviour. The provider fakes moved from `ai/test/helpers.ts` to `ai/src/testing/fake-providers.ts` (re-exported, plus `fakeProviders()`) so the backend suite can use them. `server.test.ts` boots on them and no longer reaches Sarvam (F5). | backend 97/97 with no `tts … 403` in the output |
| 2.2 | **Partly done.** One `HttpFetch` now flows from `start()` through `CapabilityContext.fetch` to vitals, weather, news, music and the iCal calendars, as well as to device admission and care signals. **Not done:** sharing one `ElderguardClient` between device auth and vitals. The client is stateless, and device auth must be built before the capabilities and fail the boot, so sharing it costs more than it saves until something stateful (a breaker) sits in front of the service. Google Calendar and the mail API still take the wider `typeof fetch` and default on their own. | two capability tests prove the injected fetch reaches the safety service |
| 2.3 | `ai/src/providers/ws-connect.ts` (not `shared`: only `ai` opens sockets): `WsConnect` and the narrow `WsSocket` the providers use. Sarvam ASR/TTS and Deepgram take it, defaulting to `ws`. Seven framing tests for `SarvamAsr` against a fake socket (F8). | `ai/test/sarvam-asr.test.ts` |
| 2.4 | `shared/src/domain/log.ts`: one `Log` type (`CapabilityLog`, `TickerLog`, `RunnerLog`, `WatcherLog` and backend's `Log` are aliases) and `atLevel`. `LOG_LEVEL` works: unset writes everything as before, and an unknown value refuses to boot (F13). | `ai/test/log.test.ts`; `LOG_LEVEL=warn` boot shows warn lines only |

### Phase 3 — The inbound transport layer (L) — **done 2026-11-09**

The basic boot log is identical to the baseline. The full profile adds exactly
one line, the planned CORS warning. Behaviour changes, all small: `GET
/healthz` and `GET /readyz` exist; CORS `Allow-Methods` now reads `GET, POST,
OPTIONS` because GET routes are mounted; a handler that throws is a 500
instead of an unhandled rejection that would end the process; and
`CORS_ALLOWED_ORIGINS` can narrow CORS (unset is `*`, as before).

| Step | Change | Check |
|---|---|---|
| 3.1 | `backend/src/transport/http.ts`: a dependency-free router (exact method + exact path), `respond`, `readBody`, `readJsonObject`, and CORS from `CORS_ALLOWED_ORIGINS`, validated at boot. It warns at boot when `*` is combined with device tokens. Everything chat used to do for every path is kept: CORS on 404s, OPTIONS → 204, unknown path or wrong method → 404. | `backend/test/http-router.test.ts` (8) |
| 3.2 | `ChatHandler` exposes `routes` (`handleText`, `handleSpeak`) instead of `handle`, and server.ts mounts them. The chat tests mount through the router; their assertions did not change (F3). | `chat.test.ts`, `chat-speech.test.ts` green |
| 3.3 | ⚑ `backend/src/transport/health.ts`: `/healthz` is the event loop answering. `/readyz` is 503 only once shutdown starts; a degraded store or buffering `mem:writes` is reported but does not make the server unready (ADR 0008). It names nobody and counts nothing. `HEALTHCHECK` in `backend/Dockerfile`, and a healthcheck on the compose `voice-backend`. | `server.test.ts` |
| 3.4 | `backend/src/transport/device-gateway.ts`: `createDeviceGateway(...).attach(conn)`, where `conn` is `{ sendAudio, sendControl, close, isOpen }` and the result is `{ audio, text, closed }`. Admission, session building, the registry and the dispatch moved here from `server.ts` with their comments (F2). | `backend/test/device-gateway.test.ts` (8), no socket |
| 3.5 | `backend/src/transport/ws-device.ts` (the `ws` adapter) and `transport/upgrade.ts` (upgrade routing by path). `/device` names the device socket, and every unclaimed path is still it, so existing clients on `/` work unchanged. `server.ts` is 385 lines, down from 489. | `server.test.ts`: `/device`, `/` and `/anything?x=1` all open a session |

### Phase 4 — Chat as a service, then a second transport for it (M) — **done 2026-11-09**

Boot logs unchanged from Phase 3. The POST's responses are byte-identical:
`chat.test.ts` and `chat-speech.test.ts` pass with no assertion changed, and
a new test compares the socket's `done` with the POST's 200 for the same
request.

| Step | Change | Check |
|---|---|---|
| 4.1 | `ChatService` (`enabled`, `reply(body, { stream, signal })` → `delta` / `done` / `error` events), built by `buildChatHandler` and exposed as `handler.service`. **It stays in `backend/src/composition/chat.ts`** rather than moving to `ai/src/chat/`: it depends on `DeviceAuth` and on chat-photo/chat-speech beside it, and moving them is a pure relocation with no design in it. Do it as its own commit. Memory is now written just before `done` is handed over rather than just after it, so a consumer that stops reading cannot skip it. A caller that hangs up abandons the model call, and nothing is remembered (F7). | new socket tests; HTTP tests unchanged |
| 4.2 | `POST /api/chat/text` is an adapter: it collects `done` or `error` into the same status and body as before. `@sp-i/protocol/chat.ts` types the request, the HTTP answer, the socket frames and the error codes, with fixtures. | `protocol/test/chat.test.ts` |
| 4.3 | ⚑ `WS /chat` (`backend/src/transport/ws-chat.ts`): `{ type: "chat", id, ...fields }` in; provisional `delta`s (never for a photo), then one `done` or `error`, each tagged with `id`. One request at a time per socket (`busy` otherwise). Frames are capped at the POST's 6 MB, and the handshake checks `Origin` against `CORS_ALLOWED_ORIGINS`, because a browser does not apply CORS to sockets. Mobile opts in with `VITE_CHAT_TRANSPORT=ws` (`mobile/src/chatSocket.ts`, same request body as the POST via `chatRequestFields`); the pending bubble shows the text as it streams. The default is still the POST. | `backend/test/chat-ws.test.ts` (10), `server.test.ts`, mobile typecheck and build |

### Phase 5 — Identity that isn't a hello (M) — **5.1 done 2026-11-09**

Boot logs unchanged. Two operator-visible changes: a refusal for a missing
token now logs `no device_token presented` (it said `in hello`, which chat
never was), and the POST also accepts `Authorization: Bearer <device token>`.

| Step | Change | Check |
|---|---|---|
| 5.1 | `Credentials` (`{ deviceToken?, claimedUid? }`) in `composition/device-auth.ts`, and `DeviceAuth.admit(credentials)`. Not a union of kinds, as first planned: a Pi presents both a token and its `--uid`, and the MODE decides which counts, so the type says what was presented and never which one to believe. There is no `user` kind, since 5.2 was dropped; a new credential is a new field plus the mode that checks it. Transports extract: `credentialsOf(hello)` in the gateway, `chatCredentials(body)` for both chat transports, and `Authorization: Bearer` on the POST, which wins over the body. Nothing reads a raw hello any more. One tightening: under DEV_TRUSTED_UID a non-string uid is now `anonymous` rather than stringified. | `device-auth.test.ts` (inputs reshaped, assertions unchanged, plus 5 new), 2 new Bearer tests in `chat.test.ts` |
| 5.2 | **Not built: phones do not log in** (decided 2026-11-09). The mobile app keeps sending a claimed uid, so F4 stands: under `DEVICE_TOKEN_SECRET`, mobile voice is refused and chat has no memory, exactly as today. 5.1's `Credential` union is where a phone credential would plug in later without touching any adapter. | — |

### Phase 6 — Capabilities expose APIs and events (M) — **done 2026-11-09**

Boot logs unchanged for the basic profile. Three planned changes elsewhere: with
medication on, a `capability routes` line; with `OPERATOR_TOKEN` set, an
`ops event stream` line; and the verified-mode CORS warning now says "chat and
capability endpoints". Every response's `Access-Control-Allow-Headers` is now
`Content-Type, Authorization, X-Claimed-Uid` (it was `Content-Type`), so a
browser may send a capability route its credentials.

| Step | Change | Check |
|---|---|---|
| 6.1 | ⚑ `CapabilityReport.routes?: CapabilityRoute[]`, `{ method, path, handler(principal, body) }`, mounted under `/api/cap/<name>/` by `backend/src/transport/capability-routes.ts`, only for a registered report. Every caller is admitted by the socket's own `DeviceAuth` before a handler runs (rule 3): credentials come from headers only, `Authorization: Bearer <device token>` and, under `DEV_TRUSTED_UID`, `X-Claimed-Uid`. Refused is 401 with `WWW-Authenticate: Bearer`, or 503 for `auth_unavailable`. A handler returns `{ ok: true, body }` (200) or `{ ok: false, error: "invalid_request" }` (400); a throw is the router's 500. A path is checked at boot. First consumer: medication's read-only `GET /api/cap/medication/schedules`, which shares `medicationReminders` with `list_medication_reminders` so the screen and the voice cannot disagree (F6). | `capability-routes.test.ts` (11), medication tests (route iff configured, own reminders only), `server.test.ts` (404 when off; a device token as its owner; a claimed uid refused under verified) |
| 6.2 | `OpsEvent` is in **`protocol/src/events.ts`**, not `ai/src/events/`: it is a wire format the dashboard reads, and a browser may import only the protocol. `ai/src/events/bus.ts` is the in-process fan-out; producers hold a bare sink. Emitted beside the existing log lines: the session (opened, closed, degraded, recovered, and proactive speech said or refused; a session closed before it opened says nothing), and the escalation sweep plus acknowledgement through `confirm_medication` (`escalation_step` on each change of rung and on settling). Two deviations: `proactive_refused` has no log line beside it, since refusals were never logged; and `capability_registered` is not an event, because it happens at boot before anyone can subscribe, so capabilities are in the 6.3 snapshot instead. Rule 4 is an allowlist test over a sample of every event with every field (`Required<>`), plus a compile-time check that refuses `text`, `transcript`, `label`, `value` and the like (F12). | `protocol/test/events.test.ts`, `ai/test/ops-events.test.ts` (11), a medication test |
| 6.3 | ⚑ `WS /events` (`backend/src/transport/ws-events.ts`), served only when `OPERATOR_TOKEN` (32+ characters, `composition/operator-auth.ts`, constant-time) is set; otherwise the upgrade is 404 rather than falling through to the device socket. The token is the first frame, `{ type: "subscribe", token }`, never the URL; nothing is sent before it, and no frame within 10 s, a non-subscribe or a wrong token is 1008. Then one `snapshot` (live sessions and registered capabilities, from `SessionRegistry.all()`) and an `event` frame per event, in the same tick so nothing falls between them. A client more than 1 MiB behind is closed with 1013, not buffered for. Same origin check as `/chat`. The frontend's Operations panel (`frontend/src/Operations.tsx`) asks for the token, keeps it in React state only, and shows live sessions, their degradations and recent events; the frontend now imports `@sp-i/protocol`. | `events-ws.test.ts` (11), `server.test.ts` (404 without the token; a subscriber sees the medication capability, then an admitted device's `session_opened` as its owner), frontend typecheck and build |

### Phase 7 — One web client, linted and tested (M) — **done 2026-11-10**

No server change, so no boot-log change. The browser apps behave as before,
with three small differences: a device socket replaced by a reconnect no
longer marks the new connection closed when the old one's close arrives; the
dashboard's "last control message" shows only messages the protocol defines;
and the dashboard's sign-in form no longer leaves its promise unhandled.

| Step | Change | Check |
|---|---|---|
| 7.1 | `clients/web` is `@sp-i/web-client`, a workspace that imports only the protocol. Mobile's `pcmAudio.ts`, `languages.ts`, `chatApi.ts`, `chatSocket.ts`, `speechApi.ts` and the dashboard's `opsState.ts` were moved in with `git mv`, and the frontend's two forks deleted. Build configuration stays in the apps: the clients take base URLs, the uid, and (for tests) `fetch` and a socket factory as arguments; mobile binds them in `src/backend.ts`. `ChatSocket` is a class, so its socket is per instance rather than module state. `DeviceSocket` is one framework-free class (socket, player, microphone, mute, and a `subscribe`/`getState` store); each app's `useDeviceSocket` is a few lines of `useSyncExternalStore` over it. The frame re-cutting, sample conversion and odd-byte carry are pure classes now (`FrameCutter`, `EvenBytes`). A test holds the language list to `shared/src/config/languages.json`. | both apps build; 54 tests |
| 7.2 | `frontend/` and `mobile/` are no longer ignored by ESLint: they get the type-checked rules, `react-hooks` (5.2: `rules-of-hooks`, `exhaustive-deps`), and rule 5 as a boundary (a browser package imports only the protocol and the web client; the web client imports no Node and no React). It found nine things in code that had never been linted: an unhandled promise on the sign-in form, two unnecessary casts, and six memos keyed on a minute the callback does not read. Those six are deliberate (the sensor service's answer changes with the clock, which the rule cannot see) and carry a disable with that reason. The web client's tests and mobile's run under `npm test`; both packages' tests are typechecked. | `npm run check` |
| 7.3 | The web client's `SERVER_MESSAGES` is a record over every `ServerToDevice` type, so a new server message does not compile until a browser's handling of it is decided; a test drives every fixture in `protocol/fixtures/device/` through `DeviceSocket` and checks each one acts if and only if it is declared "handled". The laptop client's dispatch is typed and exhaustive, so a missing case fails the typecheck. The Pi already declared its gaps (1.4). | `device-socket.test.ts`, typecheck |
| 7.4 | ⚑ Opt-in: `VITE_SENSORS=phone` (default is still the mock, for development and desktop browsers). `PhoneSensorService` behind the existing interface: steps from `devicemotion` through a pure `StepCounter` (gravity removed from the magnitude, a rise threshold with hysteresis, a 280 ms–2 s rhythm, four in a row before any count), a `StepLog` of local hours, active minutes and which hours were watched (an unwatched hour is `null`, not 0), kept in localStorage; the battery from the Battery Status API where it exists. The snapshot's vitals are now `number \| null`, and `SensorState.source` says band or phone. With a phone the dashboard shows one card saying heart rate, SpO₂, pulse, temperature and sleep need a wearable, plus the activity it can count; the device sheet names each reading's source; and the ⋮ menu, which switches the mock's states, is not shown for a phone. iOS motion permission is asked from the card's "Allow motion" tap. **Deviation:** the step tests use synthetic traces (seeded sine plus noise), not recordings; the thresholds are judgement and untuned on a phone. | 25 mobile tests (15 step, 10 service) |

### Phase 8 — Later, when the need is real

- **8.1 Split `env.ts` by concern** into `shared/src/config/sections/*.ts`.
  `Config` keeps its shape, and the boot-log diff must show no change (F14).
  **Done 2026-11-10.** Nine sections (session, server, voice, chat,
  care-signals, tools, reminders, vitals, alerts) and `read.ts` for the env
  readers; every line moved verbatim with its comment. `env.ts` is 126 lines:
  the checks that span sections run first, as before, then the sections are
  spread in their old order, so the keys and the order of boot errors are
  unchanged. Checked by dumping `loadConfig()` under 15 environments (three
  valid, twelve that fail) before and after, byte for byte, and the boot-log
  diff for four profiles. F14 is only partly fixed: a capability's config is
  now one section file, but it is still in `shared`, because `Config` is one
  type that `shared` owns. Moving each section beside its capability would
  need `Config` assembled in `ai`, which is a larger change than this.
- **8.2 More than one replica:** `SessionRegistry` routed over Redis pub/sub
  ("say this to uid"), `RedisMemWriteStream` wired in (docs/08 §3), and the
  recent-exchange bridge moved to Redis. Until then, the boot log should say
  "single replica only" (F15). **That line is done, 2026-11-10:** every boot
  says `single replica only` and lists what lives in the process (live
  sessions; chat threads, photo notes and read-aloud tokens; the
  recent-exchange bridge; `mem:writes` and long-term memory; ops events). It
  is `info`, and `warn` with a note where `REDIS_URL` is set, since Redis
  shares sessions, schedules and escalations and none of those. The routing
  itself is not built.
- **8.3 Alert push without breaking the one-direction rule:** the companion
  opens an SSE subscription to the safety service. The connection is still
  outbound, like polling. It becomes a second `AlertFeed`, with polling kept
  as the fallback. **Done 2026-11-11, as a doorbell rather than a second
  feed.** `GET /companion/alerts/stream` on the safety service sends `ready`,
  then an `alert` event carrying only the alert's id each time one is raised
  (the telemetry bands, the SOS route, the MQTT SOS), and a comment every 15 s.
  The companion's `ElderguardAlertStream` (`ai/src/providers/alert-stream.ts`)
  holds it open and implements `AlertDoorbell`; a ring calls
  `AlertWatcher.wake()`, which runs the same `allOpen()` poll as the timer, or
  one more pass after a pass already in flight. Not a second `AlertFeed`,
  because then two paths would decide whether an alert is new, and the stream
  would carry readings and uids over a connection that lasts for hours; as a
  ring, a lost one costs one poll interval and nothing else. The stream ends
  itself every five minutes and the companion reconnects, because uvicorn's
  graceful shutdown waits for open responses (the Dockerfile also passes
  `--timeout-graceful-shutdown 5`). On by default (`VITALS_ALERT_STREAM`);
  failures back off from 1 s to a minute and are logged once per outage.
  `StreamFetch` sits beside `HttpFetch` in `shared/`, and `streamFetch` on the
  capability context is null unless composition hands one in, so no test
  opens a stream it did not ask for. The broadcaster is in-process: a safety
  service run with `--workers N` rings only the streams its own worker holds,
  and the poll covers the rest.
- **8.4 Band readings on the phone:** an `HttpSensorService` showing what the
  wearable sent to the safety service. This needs a user-facing read endpoint
  there, which does not exist yet (its routes are `companion/*`, `auth`,
  `devices`, `preferences` and telemetry ingest), and a phone credential (5.2).
  7.4 covers what the phone measures itself. **A stopgap, 2026-11-25, and not
  this item:** a device that sends `telemetry` on its voice socket (esp32/)
  has its readings kept for 24 hours in the companion's process by the
  `sensors` capability (`DEVICE_SENSORS_ENABLED`), and the phone reads them at
  `GET /api/cap/sensors/readings` with `VITE_SENSORS=device`. The readings
  never reach the safety service, so the anomaly bands and the family alerts
  do not see them. `DEVICE_SENSORS_TOOL` separately lets the voice model ask
  for the newest frame while it is fresh (the `device_readings` tool, ADR
  0016); it does not change that record/alert boundary. This item is still what would fix the safety-service gap.

## 6. Decisions (settled 2026-11-09)

1. **Checkpoint commit (0.2):** yes, with rana-jatin as the only author and no
   co-author trailer, now or on any later commit.
2. **Phone identity (5.2):** phones do not log in. The phone's own available
   sensors feed the Health tab instead (7.4).
3. **Chat streaming (4.3):** a WebSocket. The ops event stream (6.3) uses one
   as well, so there is one streaming transport.

## 7. Deliberately not in this plan

- **Splitting `Session`.** It is one machine on purpose (CLAUDE.md). This plan
  types `sendControl` and otherwise does not touch it.
- **An HTTP framework.** The router is about 100 lines, and a framework adds
  dependencies to a Node package that has no build step. Revisit past about
  15 routes.
- **Tools as an HTTP API.** A tool runs inside a conversation: it uses
  `SessionToolHost`, the language and the entitlements, and calling it from
  outside would skip the speakability gates. Capability routes (6.1) are the
  API surface instead.
- **Changing the one-direction rule with the safety service.** 8.3 keeps it.
