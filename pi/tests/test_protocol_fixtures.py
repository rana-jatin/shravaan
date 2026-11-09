"""The Pi against the device protocol's own examples.

`protocol/fixtures/device/server-to-device/` holds one example of every message
the server sends (`protocol/src/device.ts` is the spec). Each one goes through
the Pi's real dispatcher here, so a message added to the protocol and not
handled on the Pi fails this test, instead of first appearing on somebody's
device as an "unhandled control message" log line.

The Pi is a separate Python package and imports nothing from the TypeScript
side; the JSON files are the whole contract between the two.
"""

from __future__ import annotations

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from pi_client import main

FIXTURES = Path(__file__).resolve().parents[2] / "protocol" / "fixtures" / "device"

# What this device knows it does not do, said out loud rather than discovered:
# media playback is not built on the Pi (device-client.ts has it). Each of these
# must still reach its own branch and be logged as not implemented, which is
# different from not being recognised at all.
NOT_IMPLEMENTED = {"play_media", "stop_media", "set_media_volume"}


def server_fixtures() -> list[tuple[str, dict[str, object]]]:
    files = sorted((FIXTURES / "server-to-device").glob("*.json"))
    return [(f.name, json.loads(f.read_text(encoding="utf-8"))) for f in files]


class FakeWs:
    """Yields the frames it was given, then ends, as a closed socket does."""

    def __init__(self, frames: list[str | bytes]) -> None:
        self.frames = frames
        self.sent: list[object] = []

    def __aiter__(self):  # noqa: ANN204 - an async generator
        return self._frames()

    async def _frames(self):  # noqa: ANN202
        for frame in self.frames:
            yield frame

    async def send(self, data: object) -> None:
        self.sent.append(data)


class FakePlayer:
    def __init__(self) -> None:
        self.flushed = 0

    async def write(self, pcm: bytes) -> None:
        pass

    def flush(self) -> None:
        self.flushed += 1


class FakeGate:
    open = False

    def on_server(self, msg: dict[str, object]) -> list:
        return []

    def on_playback(self, n: int) -> None:
        return None


def dispatch(frames: list[str | bytes], capsys: pytest.CaptureFixture[str]) -> list[dict]:
    """Run the Pi's dispatcher over `frames` and return what it logged."""
    pool = ThreadPoolExecutor(max_workers=1)
    try:
        asyncio.run(main.handle_messages(FakeWs(frames), FakePlayer(), FakeGate(), pool))  # type: ignore[arg-type]
    finally:
        pool.shutdown()
    return [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.strip()]


def test_there_are_fixtures_to_check() -> None:
    # A path that moved would otherwise pass every parametrised case below by
    # having no cases at all.
    assert len(server_fixtures()) >= 11


@pytest.mark.parametrize(("name", "msg"), server_fixtures(), ids=lambda v: v if isinstance(v, str) else "")
def test_every_server_message_reaches_a_branch(
    name: str, msg: dict[str, object], capsys: pytest.CaptureFixture[str]
) -> None:
    lines = dispatch([json.dumps(msg)], capsys)
    unhandled = [line for line in lines if line["msg"] == "unhandled control message"]
    assert unhandled == [], f"{name}: the Pi does not handle {msg['type']!r}"

    if msg["type"] in NOT_IMPLEMENTED:
        assert any(line["msg"].startswith("media control received but not implemented") for line in lines)


def test_not_implemented_names_only_real_messages() -> None:
    types = {msg["type"] for _, msg in server_fixtures()}
    assert NOT_IMPLEMENTED <= types


def test_a_message_the_protocol_lacks_is_reported(capsys: pytest.CaptureFixture[str]) -> None:
    # The negative case, so the test above is known to be able to fail.
    lines = dispatch([json.dumps({"type": "selfie"})], capsys)
    assert any(line["msg"] == "unhandled control message" for line in lines)
