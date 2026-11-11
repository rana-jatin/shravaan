# Shravaan Safety API

Async FastAPI backend for elder profiles, device pairing, sensor telemetry, and emergency escalation.

## Run locally

```powershell
Copy-Item .env.example .env
cd ..
.\.venv\Scripts\Activate.ps1
pip install -r elderguard-backend\requirements-dev.txt
cd elderguard-backend
alembic upgrade head
uvicorn app.main:app --reload --timeout-graceful-shutdown 5
```

Interactive API documentation is available at `http://localhost:8000/docs`; OpenAPI JSON is at `/openapi.json`.

## Run with Docker

```powershell
Copy-Item .env.example .env
docker compose up --build
```

The device provisioning workflow expects a pre-created `devices` row whose `qr_token_hash` is `sha256(qr_token)`. Device telemetry uses the JWT returned by `/api/v1/devices/pair` as a Bearer token.

## The companion seam

The voice companion (`ai/` + `backend/` in the parent repo) reaches this
service over `/api/v1/companion/*`, authenticating with a shared secret in
`X-Companion-Key`. Set `COMPANION_API_KEY` here and to the same value on the
companion side; leave it unset and those routes answer 503 naming the
variable, rather than falling open.

| Route | What it is for |
|---|---|
| `POST /companion/vitals/{uid}` | A reading the person said out loud. Stored as `source="self_reported"`. |
| `GET /companion/vitals/{uid}` | The last few readings, newest first, across their devices. |
| `GET /companion/snapshot/{uid}` | The newest reading of each kind and the newest fall, within `max_age_hours` (≤ 72). Numbers and times only — rendered into the prompt by a companion that opted in. See `docs/adr/0014-health-snapshot-in-prompt.md`. |
| `GET /companion/alerts` | Every open alert, each with the uid it belongs to. What the companion polls. |
| `GET /companion/alerts/stream` | Server-sent events: `ready`, then one `alert` carrying only an id each time an alert is raised, and a comment every 15 s. Ends itself after 5 minutes; the companion reconnects. |
| `GET /companion/alerts/{uid}` | Alerts nobody has dealt with, oldest first. |
| `POST /companion/alerts/{uid}/{alert_id}/ack` | Settle one, once the companion has asked. |
| `GET /companion/context/{uid}` | Who the device is talking to. Carries no health data. |
| `GET /companion/devices/{device_id}` | Whose device this is — `{device_id, uid}` — or a 404 if it is unknown, revoked, unpaired or ownerless. How the companion turns a verified device token into a uid. |

**The arrow points one way.** The companion calls this service and this service
never calls back — no inbound authentication to build on the Node side, no
webhook to retry, and a companion that simply says it cannot store a reading
when this service is down. An alert raised here is seen on the companion's next
poll, and the companion also holds `/companion/alerts/stream` open, which rings
when one is raised so that poll happens within about a second. The connection
is the companion's, outbound like the poll, and the ring carries an id and
nothing else (`app/services/alert_stream.py`); when the stream is down the poll
still finds everything. `POST /alerts/sos` still emails immediately, and the
companion's ladder is the second thing that also happens.

**Stop it with a timeout.** uvicorn's graceful shutdown waits for open
responses, and the companion's stream is one. Each stream ends itself after
five minutes, and the Dockerfile passes `--timeout-graceful-shutdown 5`; pass
the same when running locally with `--reload` and a companion connected, or a
reload waits for the stream.

**`uid` is this service's user id, because pairing says so.** A device's
`hello` to the companion carries the token `/devices/pair` returned. The
companion verifies it under this service's `JWT_SECRET_KEY` (its
`DEVICE_TOKEN_SECRET`) and asks `/companion/devices/{device_id}` who owns the
device, and that owner is the uid every other route here receives. So the
companion needs the same `JWT_SECRET_KEY` — which also signs caregiver
sessions, so it is a second place that secret lives. The exception is a
companion started with `DEV_TRUSTED_UID`, for local work, which still believes
whatever uid the device sends; an unknown one is a 404 and it degrades to
saying it cannot keep the reading.
