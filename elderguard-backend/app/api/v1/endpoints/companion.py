"""
The seam the companion talks through.

─────────────────────────────────────────────────────────────────────────────
WHY THESE ROUTES EXIST AT ALL, WHEN /telemetry ALREADY DOES. Those routes are
a device's: they authenticate as one device, take a batch, and are shaped for
a band streaming every few seconds. The companion is not a device. It acts for
whoever is currently talking to it, one reading at a time, and it needs to
READ — the existing API has no way to ask what somebody's last blood pressure
was, because until now nothing ever asked.

THE DIRECTION OF THE ARROW IS DELIBERATE. The companion calls this service;
this service never calls the companion. It means no inbound authentication to
build on the Node side, no webhook to retry, and — when this service is down —
a companion that simply cannot store a reading and says so, rather than one
half-holding state for a service it cannot reach. An alert raised here is seen
when the companion next polls, and the companion also holds `/alerts/stream`
open, which rings when one is raised so that poll happens at once. That
connection is the companion's too, outbound like the poll; see
services/alert_stream.py. The SOS path still sends its own email immediately,
and the companion is the second thing that also happens.

⚠ NOTHING HERE RETURNS FREE TEXT AND NOTHING HERE ACCEPTS IT. See the note at
the top of schemas/companion.py: the companion holds a transcript of somebody's
home and this service holds their health record, and the two must not be
joined by accident.
─────────────────────────────────────────────────────────────────────────────
"""

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db, get_elder, require_companion
from app.models.device import Device, DeviceStatus
from app.models.telemetry import Alert, AlertStatus, MotionState, TelemetryRecord
from app.models.user import User
from app.schemas.companion import (
    AlertAck,
    CompanionAlert,
    CompanionContext,
    CompanionDevice,
    ContextIdentity,
    FallSeen,
    HealthSnapshot,
    OwnedAlert,
    SelfReportedVital,
    VitalRead,
    VitalsAccepted,
)
from app.schemas.preferences import AgentPreferences, AgentPreferencesPatch
from app.schemas.telemetry import TelemetryPoint
from app.services.alert_stream import StreamTiming, alert_broadcaster, alert_events, stream_timing
from app.services.preferences_service import read_preferences, write_preferences
from app.services.telemetry_service import save_telemetry_batch

router = APIRouter(
    prefix="/companion",
    tags=["Companion"],
    # ON THE ROUTER, NOT PER ROUTE. A dependency added to each handler is one
    # somebody forgets on the handler they add next, and the one they forget is
    # always the one that reads somebody's vitals.
    dependencies=[Depends(require_companion)],
)


async def _devices_of(db: AsyncSession, user: User) -> list[Device]:
    rows = await db.scalars(
        select(Device)
        .where(Device.owner_id == user.id, Device.status == DeviceStatus.ACTIVE)
        .order_by(Device.last_seen_at.desc().nullslast(), Device.created_at.desc())
    )
    return list(rows)


@router.post(
    "/vitals/{uid}",
    response_model=VitalsAccepted,
    status_code=status.HTTP_201_CREATED,
    summary="Record a reading the user said out loud",
)
async def record_vital(
    reading: SelfReportedVital,
    elder: User = Depends(get_elder),
    db: AsyncSession = Depends(get_db),
) -> VitalsAccepted:
    """
    ATTRIBUTED TO THE PERSON'S OWN DEVICE, because `telemetry_records` is keyed
    by device and a reading with nowhere to hang is not storable. The device
    the companion is running on is the closest true answer available: it is
    the thing that was in the room.

    No device means a 409 rather than a silent success. The companion says it
    cannot keep the number, which is a poor answer and an honest one — the
    alternative is a person telling their device their blood sugar every
    morning for a month and nothing being there.
    """
    devices = await _devices_of(db, elder)
    if not devices:
        raise HTTPException(
            status_code=409,
            detail="This user has no active paired device to attribute the reading to",
        )

    point = TelemetryPoint(
        recorded_at=reading.recorded_at or datetime.now(UTC),
        heart_rate_bpm=reading.heart_rate_bpm,
        spo2_percent=reading.spo2_percent,
        temperature_c=reading.temperature_c,
        systolic_mmhg=reading.systolic_mmhg,
        diastolic_mmhg=reading.diastolic_mmhg,
        glucose_mgdl=reading.glucose_mgdl,
        # THE ONE FIELD THAT MAKES THIS ROW READABLE LATER. Everything else is
        # identical to what a sensor would have written.
        source="self_reported",
        raw_payload={"glucose_context": reading.glucose_context.value},
    )

    device = devices[0]
    before = await _latest_alert_id(db, device)
    await save_telemetry_batch(db, device, [point])
    after = await _latest_alert_id(db, device)

    return VitalsAccepted(stored=True, device_id=device.id, alerted=before != after)


async def _latest_alert_id(db: AsyncSession, device: Device) -> UUID | None:
    """
    Which alert was newest before and after the write.

    Cheaper and more honest than re-running the bands here: the same reading
    can be inside them, outside them but inside the cooldown, or genuinely new,
    and only the save path knows which. Comparing the newest id across the call
    answers "did this reading raise something" without duplicating that logic.
    """
    return await db.scalar(
        select(Alert.id).where(Alert.device_id == device.id).order_by(Alert.created_at.desc()).limit(1)
    )


@router.get(
    "/vitals/{uid}",
    response_model=list[VitalRead],
    summary="The user's most recent readings",
)
async def recent_vitals(
    elder: User = Depends(get_elder),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(default=10, ge=1, le=100),
) -> list[TelemetryRecord]:
    """
    Newest first, across every device this person has.

    Bounded low on purpose. This answers "what was my blood pressure on
    Tuesday", which is a question with a short answer; it is not an export, and
    a companion that could pull a thousand rows into a prompt would eventually
    do so.
    """
    devices = await _devices_of(db, elder)
    if not devices:
        return []

    rows = await db.scalars(
        select(TelemetryRecord)
        .where(TelemetryRecord.device_id.in_([d.id for d in devices]))
        .order_by(TelemetryRecord.recorded_at.desc())
        .limit(limit)
    )
    return list(rows)


#: The column that stands for each kind of reading. Diastolic is absent on
#: purpose: a blood pressure is a pair, `check_blood_pressure` guarantees the
#: two arrive together, and asking for the newest systolic finds the pair.
_SNAPSHOT_METRICS = (
    TelemetryRecord.heart_rate_bpm,
    TelemetryRecord.spo2_percent,
    TelemetryRecord.temperature_c,
    TelemetryRecord.systolic_mmhg,
    TelemetryRecord.glucose_mgdl,
)


@router.get(
    "/snapshot/{uid}",
    response_model=HealthSnapshot,
    summary="The newest reading of each kind, and the newest fall",
)
async def health_snapshot(
    elder: User = Depends(get_elder),
    db: AsyncSession = Depends(get_db),
    max_age_hours: int = Query(default=24, ge=1, le=72),
) -> HealthSnapshot:
    """
    What a companion that opted in renders into its prompt every turn.

    NEWEST PER METRIC, NOT NEWEST ROWS. `/vitals` answers "what did I say on
    Tuesday" and is newest-rows-first, which is the wrong question here: a Pi
    publishing every five seconds would push a band's oxygen reading from ten
    minutes ago off the end of any limit worth sending. One indexed query per
    metric asks the right one.

    WINDOWED, because a reading's age is part of what it is. An oxygen level
    from last month, rendered beside today's pulse with nothing to set it
    apart, reads as current. Older than the window is absent, and absent is a
    true answer: nothing recent was measured.

    The window is capped at three days so that this cannot become the export
    `/vitals` refuses to be.
    """
    generated_at = datetime.now(UTC)
    devices = await _devices_of(db, elder)
    if not devices:
        return HealthSnapshot(
            generated_at=generated_at, max_age_hours=max_age_hours, rows=[], last_fall=None
        )

    device_ids = [d.id for d in devices]
    cutoff = generated_at - timedelta(hours=max_age_hours)
    recent = (
        TelemetryRecord.device_id.in_(device_ids),
        TelemetryRecord.recorded_at >= cutoff,
    )

    found: dict[UUID, TelemetryRecord] = {}
    for column in _SNAPSHOT_METRICS:
        row = await db.scalar(
            select(TelemetryRecord)
            .where(*recent, column.is_not(None))
            .order_by(TelemetryRecord.recorded_at.desc())
            .limit(1)
        )
        if row is not None:
            found[row.id] = row

    fall = await db.scalar(
        select(TelemetryRecord)
        .where(*recent, TelemetryRecord.motion_state == MotionState.FALL)
        .order_by(TelemetryRecord.recorded_at.desc())
        .limit(1)
    )

    # Newest first, which the companion relies on: it keeps the first reading
    # of each kind it meets, and a row fetched for oxygen can also carry an
    # older pulse than the row fetched for pulse.
    rows = sorted(found.values(), key=lambda r: r.recorded_at, reverse=True)
    return HealthSnapshot(
        generated_at=generated_at,
        max_age_hours=max_age_hours,
        rows=[VitalRead.model_validate(row, from_attributes=True) for row in rows],
        last_fall=(
            FallSeen(recorded_at=fall.recorded_at, source=fall.source) if fall is not None else None
        ),
    )


@router.get(
    "/alerts",
    response_model=list[OwnedAlert],
    summary="Every open alert, with the person each belongs to",
)
async def all_open_alerts(
    db: AsyncSession = Depends(get_db),
    limit: int = Query(default=50, ge=1, le=200),
) -> list[OwnedAlert]:
    """
    THE FEED THE COMPANION ACTUALLY POLLS, and the per-uid one below is for
    answering a question about one person.

    The companion has no list of users — it learns a uid when a device says
    hello — so a per-uid feed can only surface alerts for somebody already in a
    conversation. The reading that raised the alert came off a band, which does
    not need the companion device switched on, and the person nobody can reach
    is exactly the one whose family should hear about it. So this is joined
    through the device to its owner and returned whole.

    Alerts on an unowned device are skipped rather than returned with a null
    uid: there is nobody to ask and nobody to tell, and a row the caller cannot
    act on is worse than one it never saw.
    """
    rows = await db.execute(
        select(Alert, Device.owner_id)
        .join(Device, Device.id == Alert.device_id)
        .where(Alert.status == AlertStatus.OPEN, Device.owner_id.is_not(None))
        .order_by(Alert.created_at)
        .limit(limit)
    )
    return [
        OwnedAlert(**{c.name: getattr(alert, c.name) for c in Alert.__table__.columns}, uid=owner_id)
        for alert, owner_id in rows.all()
    ]


@router.get(
    "/alerts/stream",
    response_class=StreamingResponse,
    summary="A ring each time an alert is raised, as server-sent events",
)
async def alert_stream(timing: StreamTiming = Depends(stream_timing)) -> StreamingResponse:
    """
    WHAT THE COMPANION HOLDS OPEN so it can poll `/alerts` the moment there is
    something to find, instead of up to thirty seconds later. See
    services/alert_stream.py for why it carries an id and nothing more.

    DECLARED BEFORE `/alerts/{uid}`, and that order is load-bearing: routes
    match in the order they are added, and the other way round "stream" is a
    uid and this is a 404 from `get_elder`.

    The key is checked by the router before the stream opens, like every route
    here; a refused caller gets a 401 and never a stream.
    """

    async def body() -> AsyncIterator[str]:
        # Subscribed BEFORE `ready` is written, so the poll the companion makes
        # on `ready` and the rings after it leave no gap between them.
        with alert_broadcaster.subscribe() as queue:
            async for chunk in alert_events(queue, timing):
                yield chunk

    return StreamingResponse(
        body(),
        media_type="text/event-stream",
        # No cache, and no buffering in an nginx in front: a ring held in a
        # proxy's buffer until it fills is a ring that never arrives.
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@router.get(
    "/alerts/{uid}",
    response_model=list[CompanionAlert],
    summary="Alerts nobody has dealt with yet",
)
async def open_alerts(
    elder: User = Depends(get_elder),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(default=20, ge=1, le=100),
) -> list[Alert]:
    """
    OPEN ONLY, OLDEST FIRST. The companion opens an escalation ladder per alert
    it sees here, and it acknowledges each one as it deals with it — so an
    alert that is still `open` on the next poll is one still waiting, and the
    ordering means a backlog is worked through in the order it happened rather
    than newest-first, which would leave the oldest unattended forever.
    """
    devices = await _devices_of(db, elder)
    if not devices:
        return []

    rows = await db.scalars(
        select(Alert)
        .where(Alert.device_id.in_([d.id for d in devices]), Alert.status == AlertStatus.OPEN)
        .order_by(Alert.created_at)
        .limit(limit)
    )
    return list(rows)


@router.post(
    "/alerts/{uid}/{alert_id}/ack",
    response_model=CompanionAlert,
    summary="Record what asking about an alert produced",
)
async def acknowledge_alert(
    alert_id: UUID,
    ack: AlertAck,
    elder: User = Depends(get_elder),
    db: AsyncSession = Depends(get_db),
) -> Alert:
    """
    THE UID IS IN THE PATH AND IS CHECKED, even though the alert id alone would
    find the row. An id is a bearer of authority when nothing else is checked,
    and this endpoint is reached with a key that acts for every user at once —
    so the row has to belong to the person named, or it is a 404.

    Acknowledging is idempotent. The ladder can settle the same alert twice
    (the person answered, and the sweep had already queued a retry), and the
    second call must not be an error the companion has to reason about.
    """
    devices = await _devices_of(db, elder)
    alert = await db.scalar(
        select(Alert).where(Alert.id == alert_id, Alert.device_id.in_([d.id for d in devices]))
    )
    if alert is None:
        raise HTTPException(status_code=404, detail="No such alert for this user")

    alert.status = ack.status
    await db.commit()
    await db.refresh(alert)
    return alert


@router.get(
    "/devices/{device_id}",
    response_model=CompanionDevice,
    summary="Who a device belongs to, if it may still open a session",
)
async def resolve_device(
    device_id: str,
    db: AsyncSession = Depends(get_db),
) -> CompanionDevice:
    """
    The second half of checking a device token, and the half only this service
    can do.

    The companion verifies the token's signature and type itself — it holds
    the same JWT secret — and learns a DEVICE id. The uid it then acts for is
    `owner_id`, which lives here and can change: a device is revoked, or
    re-paired, long before the year-long token that names it runs out. So the
    signature says the token is ours and this says whether it still means
    anything.

    ONE ANSWER FOR EVERY REFUSAL, A 404. Unknown, revoked, not yet paired, no
    owner: the companion rejects the connection in every case and needs nothing
    to branch on. The detail differs so that its log says which. A device id
    that is not a UUID is the same 404 as `get_elder` gives a uid that is not
    one — a signed token with a malformed subject is a bug, not a new status.
    """
    try:
        parsed = UUID(device_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="No such device") from None
    device = await db.get(Device, parsed)
    if device is None:
        raise HTTPException(status_code=404, detail="No such device")
    if device.status != DeviceStatus.ACTIVE:
        raise HTTPException(status_code=404, detail=f"Device is {device.status.value}")
    if device.owner_id is None:
        raise HTTPException(status_code=404, detail="Device has no owner")
    return CompanionDevice(device_id=device.id, uid=device.owner_id)


@router.get(
    "/context/{uid}",
    response_model=CompanionContext,
    summary="Who the companion is talking to",
)
async def companion_context(
    elder: User = Depends(get_elder),
    db: AsyncSession = Depends(get_db),
) -> CompanionContext:
    """
    What goes into the model's prompt at the top of a session.

    ⚠ NO HEALTH DATA, DELIBERATELY, and the schema says why at length. This is
    the one payload the companion reads without being asked to, so anything in
    it is something the device may raise unprompted — and a companion that
    opens with yesterday's alarming pulse reading is the exact product nobody
    should build. Vitals are behind a tool the person has to ask for, and —
    where a deployment opted in — behind `/snapshot`, which is a separate call
    precisely so that this one never has to carry them.

    Preferences ride along on this rather than on a second call, because the
    companion already fetches this once per session and caches it. A separate
    endpoint would mean two round trips before the first word, to assemble one
    picture of one person.
    """
    prefs = await read_preferences(db, elder)
    return CompanionContext(
        uid=str(elder.id),
        fetched_at=datetime.now(UTC),
        identity=ContextIdentity(
            display_name=elder.full_name,
            preferred_name=prefs.preferred_name,
            pronouns=prefs.pronouns,
            # The same value reaches the companion twice, and both readings are
            # used: as a locale HINT for the opening turn, and as the stored
            # choice that outranks anything the distiller inferred. The gate
            # treats those two differently, so it is handed both.
            locale_hint=prefs.preferred_language,
            timezone=prefs.timezone,
        ),
        entitlements=[],
        preferences=prefs,
    )


@router.put(
    "/preferences/{uid}",
    response_model=AgentPreferences,
    summary="Record a setting the person asked for out loud",
)
async def set_companion_preferences(
    patch: AgentPreferencesPatch,
    elder: User = Depends(get_elder),
    db: AsyncSession = Depends(get_db),
) -> AgentPreferences:
    """
    The companion writing down a choice, not a guess.

    ⚠ ONLY EVER CALLED FROM A TOOL THE USER TRIGGERED. Language detection,
    the distiller and every other inference on the companion side stop at its
    own memory; what reaches this table is what somebody actually asked for.
    That is the entire distinction the table exists to hold, and it can only be
    kept on the calling side — this route cannot tell a choice from a guess, so
    the rule is written down at both ends.

    A partial update: fields that are absent are left alone, fields sent as
    null are cleared. The full merged object comes back so the companion can
    keep talking without a second round trip.
    """
    return await write_preferences(db, elder, patch)
