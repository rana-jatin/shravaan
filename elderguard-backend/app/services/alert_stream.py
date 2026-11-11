"""
"An alert was just raised", for whoever holds the stream open: the companion.

─────────────────────────────────────────────────────────────────────────────
WHY THIS EXISTS. The companion learns about an alert by polling
`/companion/alerts`, every thirty seconds by default. For a reading outside
its band that is fine. For a fall it is up to half a minute before the device
in the room asks whether the person is all right, for no reason anybody could
explain to them. This stream is how that half minute becomes about a second.

A DOORBELL, NOT A FEED. What crosses the stream is an alert's id and nothing
else: no uid, no type, no reading. The companion answers a ring by making the
same poll it makes every thirty seconds anyway, so `/companion/alerts` stays
the one place an alert is read from, and the logic that decides whether one
is new stays in one place on the other side. A ring that is lost (a full
queue, a stream reconnecting, a second worker this process cannot see) costs
at most one poll interval, which is exactly what it cost before the stream.

THE ARROW STILL POINTS ONE WAY. The companion opens the connection and this
service writes down it, the same direction as the poll. Nothing here calls
the companion, holds a URL for it, or retries a delivery.

ONE PROCESS. The Dockerfile runs one uvicorn process, and the broadcaster is
in it. Run with `--workers N` and a ring raised in one worker reaches only the
streams that worker holds; a companion connected to another finds the alert
on its next poll. Redis pub/sub would close that gap and is not needed yet.
─────────────────────────────────────────────────────────────────────────────
"""

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from uuid import UUID

logger = logging.getLogger(__name__)


class AlertBroadcaster:
    """
    Fans one ring out to every open stream.

    ⚠ CALL `publish` ON THE APPLICATION'S EVENT LOOP. Every caller does: the
    routes run there, and the MQTT consumer hands its work to that loop with
    `run_coroutine_threadsafe` rather than running it on paho's thread. An
    `asyncio.Queue` touched from another thread is not safe and would not say so.
    """

    #: Rings a stream may have waiting before more are dropped. A ring only
    #: means "poll now", so one waiting is as good as sixty-four; the bound is
    #: there so a stream that has stopped reading cannot grow without limit.
    QUEUE_SIZE = 64

    def __init__(self) -> None:
        self._queues: set[asyncio.Queue[str]] = set()

    @property
    def listeners(self) -> int:
        return len(self._queues)

    def publish(self, alert_id: UUID | str) -> None:
        """
        Ring every open stream. Never blocks and never raises.

        It runs straight after an alert is committed, so a failure here would
        turn a stored alert into an error response, or into an SOS whose email
        was never sent. Nobody listening is the ordinary case, not an error.
        """
        for queue in tuple(self._queues):
            try:
                queue.put_nowait(str(alert_id))
            except asyncio.QueueFull:
                logger.warning("alert_stream_ring_dropped", extra={"alert_id": str(alert_id)})

    @contextmanager
    def subscribe(self) -> Iterator["asyncio.Queue[str]"]:
        """One stream's rings, for as long as the `with` block runs."""
        queue: asyncio.Queue[str] = asyncio.Queue(maxsize=self.QUEUE_SIZE)
        self._queues.add(queue)
        try:
            yield queue
        finally:
            self._queues.discard(queue)


#: The one broadcaster in this process. Module-level because the three places
#: an alert is raised (telemetry, the SOS route, the MQTT SOS) are a service
#: function, a route and a consumer, and threading a dependency through all
#: three would be ceremony for a single in-process object.
alert_broadcaster = AlertBroadcaster()


@dataclass(frozen=True)
class StreamTiming:
    #: A comment line this often while nothing happens. It keeps proxies from
    #: closing an idle connection, and it is how each end finds out the other
    #: has gone: the companion treats three missed heartbeats as a dead
    #: connection, and a write to a client that has left is what ends the
    #: stream here.
    heartbeat_seconds: float = 15.0
    #: How long one stream lasts before this end closes it and the companion
    #: reconnects. Bounded because uvicorn's graceful shutdown waits for open
    #: responses: an endless stream would hold a deploy until the companion
    #: hung up (the Dockerfile also sets `--timeout-graceful-shutdown`). A
    #: reconnect costs the companion one poll, every five minutes.
    max_seconds: float = 300.0


def stream_timing() -> StreamTiming:
    """A dependency, so a test can end a stream in milliseconds."""
    return StreamTiming()


def _event(name: str, data: dict[str, str]) -> str:
    return f"event: {name}\ndata: {json.dumps(data)}\n\n"


async def alert_events(queue: "asyncio.Queue[str]", timing: StreamTiming) -> AsyncIterator[str]:
    """
    The stream's body, in server-sent events.

    `ready` first, so the companion knows the stream is this service's and
    not a proxy's error page, and polls once to catch anything raised while it
    was not connected. Then one `alert` per ring, and a comment line whenever
    nothing has happened for a heartbeat.
    """
    yield _event("ready", {})
    loop = asyncio.get_running_loop()
    ends_at = loop.time() + timing.max_seconds
    while (remaining := ends_at - loop.time()) > 0:
        try:
            alert_id = await asyncio.wait_for(queue.get(), min(timing.heartbeat_seconds, remaining))
        except TimeoutError:
            yield ": keepalive\n\n"
            continue
        yield _event("alert", {"id": alert_id})
