"""
The alert stream: a ring the companion answers by polling.

WHAT IS BEING TESTED is the three things the companion relies on and cannot
check from its side:

  it needs the companion key, like every other companion route;
  every way an alert is raised rings, and only after the row is committed;
  a ring carries an id and nothing else — no uid, no type, no reading.

The stream ends itself after `max_seconds`, which is what lets a test read
one whole response through ASGITransport (it collects the body before it
returns), and is also why uvicorn can shut down with a companion connected.
"""

import asyncio
import json
from collections.abc import AsyncGenerator
from typing import Any
from uuid import uuid4

import pytest_asyncio
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models.device import Device, DeviceStatus
from app.models.telemetry import Alert
from app.mqtt.consumer import apply_command, parse_message
from app.services.alert_stream import (
    AlertBroadcaster,
    StreamTiming,
    alert_broadcaster,
    alert_events,
    stream_timing,
)

KEY = {"X-Companion-Key": "test-companion-key"}
STREAM = "/api/v1/companion/alerts/stream"


def parse_events(body: str) -> list[tuple[str, dict[str, Any]]]:
    """`(event, data)` pairs, with comment lines (the heartbeat) left out."""
    events = []
    for block in body.split("\n\n"):
        lines = [line for line in block.split("\n") if line and not line.startswith(":")]
        if not lines:
            continue
        fields = dict(line.split(": ", 1) for line in lines)
        events.append((fields["event"], json.loads(fields["data"])))
    return events


@pytest_asyncio.fixture
async def rings() -> AsyncGenerator["asyncio.Queue[str]", None]:
    """What the companion would hear, read straight off the broadcaster."""
    with alert_broadcaster.subscribe() as queue:
        yield queue


def drain(queue: "asyncio.Queue[str]") -> list[str]:
    out = []
    while not queue.empty():
        out.append(queue.get_nowait())
    return out


# --------------------------------------------------------------------------
# The broadcaster
# --------------------------------------------------------------------------


async def test_a_ring_reaches_every_open_stream_and_none_that_closed() -> None:
    bus = AlertBroadcaster()
    with bus.subscribe() as first, bus.subscribe() as second:
        assert bus.listeners == 2
        bus.publish("a1")
        assert drain(first) == ["a1"]
        assert drain(second) == ["a1"]
    assert bus.listeners == 0
    bus.publish("a2")  # nobody listening is the ordinary case, not an error


async def test_a_stream_that_stopped_reading_loses_rings_and_raises_nothing() -> None:
    """
    `publish` runs straight after an alert is committed. Raising there would
    turn a stored alert into a 500, so a full queue drops the ring: the
    companion's next poll finds the alert anyway.
    """
    bus = AlertBroadcaster()
    with bus.subscribe() as queue:
        for i in range(AlertBroadcaster.QUEUE_SIZE + 5):
            bus.publish(f"a{i}")
        assert queue.qsize() == AlertBroadcaster.QUEUE_SIZE


# --------------------------------------------------------------------------
# The stream's body
# --------------------------------------------------------------------------


async def test_the_stream_says_ready_then_rings_then_ends_by_itself() -> None:
    queue: asyncio.Queue[str] = asyncio.Queue()
    queue.put_nowait("a1")
    timing = StreamTiming(heartbeat_seconds=0.01, max_seconds=0.05)

    chunks = [chunk async for chunk in alert_events(queue, timing)]

    assert chunks[0] == 'event: ready\ndata: {}\n\n'
    assert chunks[1] == 'event: alert\ndata: {"id": "a1"}\n\n'
    # Nothing else happened, so the rest is heartbeat, and then it stopped.
    assert set(chunks[2:]) == {": keepalive\n\n"}


# --------------------------------------------------------------------------
# The route
# --------------------------------------------------------------------------


async def test_the_stream_needs_the_key(client: AsyncClient) -> None:
    assert (await client.get(STREAM)).status_code == 401
    assert (await client.get(STREAM, headers={"X-Companion-Key": "wrong"})).status_code == 401


async def test_the_stream_carries_a_ring_and_nothing_about_anybody(
    api: FastAPI, client: AsyncClient
) -> None:
    """
    Also proves the route is reached at all: declared after `/alerts/{uid}`,
    "stream" would be a uid and this a 404.
    """
    api.dependency_overrides[stream_timing] = lambda: StreamTiming(
        heartbeat_seconds=0.05, max_seconds=0.3
    )

    request = asyncio.create_task(client.get(STREAM, headers=KEY))
    for _ in range(200):
        if alert_broadcaster.listeners:
            break
        await asyncio.sleep(0.005)
    assert alert_broadcaster.listeners == 1, "the stream never subscribed"
    alert_broadcaster.publish("3f2b1c4e-0000-4000-8000-000000000001")

    response = await request
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.headers["cache-control"] == "no-store"

    events = parse_events(response.text)
    assert events[0] == ("ready", {})
    assert events[1] == ("alert", {"id": "3f2b1c4e-0000-4000-8000-000000000001"})
    # THE ASSERTION THIS STREAM EXISTS UNDER: an id, and no other field. The
    # companion reads the alert through the feed it already polls.
    assert all(set(data) <= {"id"} for _, data in events)
    assert alert_broadcaster.listeners == 0, "a finished stream stayed subscribed"


# --------------------------------------------------------------------------
# Every way an alert is raised rings
# --------------------------------------------------------------------------


async def test_a_reading_outside_its_band_rings_with_the_alerts_id(
    client: AsyncClient,
    paired_device: dict[str, Any],
    rings: "asyncio.Queue[str]",
    db_sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    await client.post(
        "/api/v1/telemetry/stream",
        json={"points": [{"heart_rate_bpm": 195}]},
        headers=paired_device["headers"],
    )
    async with db_sessionmaker() as db:
        alert = (await db.execute(select(Alert))).scalar_one()
    assert drain(rings) == [str(alert.id)]


async def test_a_reading_inside_its_band_rings_nothing(
    client: AsyncClient, paired_device: dict[str, Any], rings: "asyncio.Queue[str]"
) -> None:
    await client.post(
        "/api/v1/telemetry/stream",
        json={"points": [{"heart_rate_bpm": 72}]},
        headers=paired_device["headers"],
    )
    assert drain(rings) == []


async def test_an_sos_from_the_route_rings(
    client: AsyncClient, paired_device: dict[str, Any], rings: "asyncio.Queue[str]"
) -> None:
    response = await client.post(
        "/api/v1/alerts/sos", json={"source": "panic_button"}, headers=paired_device["headers"]
    )
    assert response.status_code == 201, response.text
    assert drain(rings) == [response.json()["id"]]


async def test_an_sos_from_the_button_rings(
    db_sessionmaker: async_sessionmaker[AsyncSession], rings: "asyncio.Queue[str]"
) -> None:
    device_id = uuid4()
    async with db_sessionmaker() as db:
        db.add(
            Device(
                id=device_id,
                hardware_uid="mqtt-device-stream",
                qr_token_hash="hash-of-a-consumed-token",
                status=DeviceStatus.ACTIVE,
            )
        )
        await db.commit()

    command = parse_message(f"shravaan/devices/{device_id}/sos", b'{"button": "held"}')
    assert command is not None
    async with db_sessionmaker() as db:
        assert await apply_command(db, command) is True
    async with db_sessionmaker() as db:
        alert = (await db.execute(select(Alert))).scalar_one()
    assert drain(rings) == [str(alert.id)]
