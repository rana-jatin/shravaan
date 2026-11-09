"""The engine as a child process, for the laptop client (ADR 0015 §6).

    python -m pi_client.wake            serve on stdin/stdout (what the client runs)
    python -m pi_client.wake status     what loads, and whether a voice is enrolled
    python -m pi_client.wake forget     delete the voiceprint

Configured by the same variables as the Pi client: WAKE_MODEL_DIR,
WAKE_PHRASES, WAKE_THRESHOLD, HELP_THRESHOLD, VOICE_MODEL_PATH,
VOICEPRINT_PATH, VOICE_MATCH_THRESHOLD.

STDIN IS FRAMED, because it carries two things: one tag byte, a 4-byte
big-endian length, and that many bytes.

  A  one 80 ms frame of 16 kHz s16le audio (2560 bytes)
  C  a JSON control message:
       { type: "enrol", takes, timeout_s } | { type: "cancel_enrolment" }
       { type: "forget" }
       { type: "playback", bytes, rate }   speech handed to the player
       { type: "playback_cleared" }        barge-in: the player was flushed

STDOUT is one JSON object per line:

  { type: "ready", phrases, help, provenance, voice }
  { type: "unavailable", reason }          then exit 3: the client streams all day
  { type: "wake", phrase, score, send_from, voice, with_help }
  { type: "help", phrase, score, send_from, peak }
                                           never ends an enrolment: the client
                                           decides, from what it sent (gate.py)
  { type: "enrol_take", n, of } | { type: "enrolled", takes, weakest_take }
  { type: "enrol_failed", reason, takes }
  { type: "forgotten", existed }
  { type: "error", msg }                   then exit 1: the client streams all day

`send_from` is a frame number, counted from 0 in the order frames arrived on
stdin. The client keeps its own numbered copy of what it sent, so no audio
comes back this way. Logs go to stderr.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from typing import BinaryIO

from . import WakeOptions, WakeUnavailable, build_engine
from .events import EnrolFailed, EnrolTake, Enrolled, Event, Help, Wake


def log(msg: str, **extra: object) -> None:
    line = {"t": datetime.now(timezone.utc).isoformat(), "src": "wake", "msg": msg, **extra}
    print(json.dumps(line), file=sys.stderr, flush=True)


def emit(obj: dict[str, object]) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def event_json(ev: Event) -> dict[str, object]:
    if isinstance(ev, Wake):
        return {
            "type": "wake",
            "phrase": ev.phrase,
            "score": ev.score,
            "send_from": ev.send_from,
            "voice": ev.voice,
            "with_help": ev.with_help,
        }
    if isinstance(ev, Help):
        return {"type": "help", "phrase": ev.phrase, "score": ev.score, "send_from": ev.send_from, "peak": ev.peak}
    if isinstance(ev, EnrolTake):
        return {"type": "enrol_take", "n": ev.n, "of": ev.of}
    if isinstance(ev, Enrolled):
        return {"type": "enrolled", "takes": ev.takes, "weakest_take": ev.weakest_take}
    if isinstance(ev, EnrolFailed):
        return {"type": "enrol_failed", "reason": ev.reason, "takes": ev.takes}
    raise TypeError(f"unknown event {ev!r}")


def read_exact(stream: BinaryIO, n: int) -> bytes | None:
    buf = b""
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def control(engine, msg: dict[str, object]) -> list[dict[str, object]]:
    kind = msg.get("type")
    if kind == "enrol":
        refused = engine.start_enrolment(
            takes=int(msg.get("takes") or 3), timeout_s=float(msg.get("timeout_s") or 60)
        )
        return [] if refused is None else [{"type": "enrol_failed", "reason": refused, "takes": 0}]
    if kind == "cancel_enrolment":
        ended = engine.cancel_enrolment(str(msg.get("reason") or "cancelled"))
        return [event_json(ended)] if ended else []
    if kind == "forget":
        existed = engine.forget_voice()
        return [{"type": "forgotten", "existed": bool(existed), "verifies": existed is not None}]
    if kind == "playback":
        engine.note_playback(int(msg.get("bytes") or 0), int(msg.get("rate") or 24000))
        return []
    if kind == "playback_cleared":
        engine.playback_cleared()
        return []
    log("unknown control message", type=kind)
    return []


def serve(stdin: BinaryIO) -> int:
    try:
        engine, report = build_engine(WakeOptions.from_env(), log)
    except WakeUnavailable as err:
        emit({"type": "unavailable", "reason": str(err)})
        return 3
    emit({"type": "ready", **report})
    while True:
        head = read_exact(stdin, 5)
        if head is None:
            return 0
        tag, n = head[:1], int.from_bytes(head[1:], "big")
        payload = read_exact(stdin, n)
        if payload is None:
            return 0
        try:
            if tag == b"A":
                for ev in engine.feed(payload):
                    emit(event_json(ev))
            elif tag == b"C":
                for out in control(engine, json.loads(payload)):
                    emit(out)
            else:
                raise ValueError(f"unknown frame tag {tag!r}")
        except Exception as err:  # noqa: BLE001 - reported, then the client fails open
            emit({"type": "error", "msg": f"{type(err).__name__}: {err}"})
            return 1


def main(argv: list[str]) -> int:
    cmd = argv[0] if argv else "serve"
    if cmd == "serve":
        return serve(sys.stdin.buffer)
    if cmd in ("status", "forget"):
        try:
            engine, report = build_engine(WakeOptions.from_env(), log)
        except WakeUnavailable as err:
            print(json.dumps({"available": False, "reason": str(err)}, indent=2))
            return 3
        if cmd == "forget":
            report["forgotten"] = engine.forget_voice()
        print(json.dumps({"available": True, **report}, indent=2))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
