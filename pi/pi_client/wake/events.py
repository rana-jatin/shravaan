"""What the engine reports. Plain data, and no numpy, so the gate can be
imported by a device that has no detector at all."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Union


@dataclass(frozen=True)
class Wake:
    phrase: str
    score: float
    send_from: int
    voice: dict[str, object] | None
    #: A help phrase was heard on the same words, so `send_from` is the help
    #: pre-roll and the phrase goes too, for the table to read. See engine.py.
    with_help: bool = False


@dataclass(frozen=True)
class Help:
    phrase: str
    score: float
    send_from: int
    #: The frame the help head peaked on. If that frame was already sent, the
    #: server heard the words, and the gate does not send them again (gate.py).
    peak: int


@dataclass(frozen=True)
class EnrolTake:
    n: int
    of: int


@dataclass(frozen=True)
class Enrolled:
    takes: int
    #: The lowest similarity of any take to the voiceprint made from them all.
    #: A low one means a take that was somebody else, or mostly noise.
    weakest_take: float


@dataclass(frozen=True)
class EnrolFailed:
    reason: str
    takes: int


Event = Union[Wake, Help, EnrolTake, Enrolled, EnrolFailed]
