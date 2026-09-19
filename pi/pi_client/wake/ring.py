"""The last few seconds the microphone heard, numbered.

A detection fires AFTER its phrase has ended (ADR 0015 §3), so whatever a wake
sends has to come from before the moment it fired. Every frame is numbered as
it is heard, and a detection names frames by number: send from here, verify
this stretch. Both clients number the same way: the Pi client numbers the
frames it hands the engine, and the laptop client numbers the frames it pipes
to the detector's process in the order it pipes them. So a number means the
same 80 ms at both ends, and no audio has to travel back.
"""

from __future__ import annotations

from collections import deque


class FrameRing:
    def __init__(self, capacity: int) -> None:
        if capacity < 1:
            raise ValueError("a ring holds at least one frame")
        self._frames: deque[bytes] = deque(maxlen=capacity)
        self._next = 0

    def push(self, frame: bytes) -> int:
        """Keep `frame`, and return its number."""
        self._frames.append(frame)
        self._next += 1
        return self._next - 1

    @property
    def next_index(self) -> int:
        """The number the next frame will get."""
        return self._next

    @property
    def oldest_index(self) -> int:
        return self._next - len(self._frames)

    def since(self, index: int) -> list[bytes]:
        """Every frame from `index` to the newest. A frame already dropped is
        gone, so this starts at the oldest one kept."""
        start = max(index, self.oldest_index)
        return list(self._frames)[start - self.oldest_index :]

    def between(self, start: int, end: int) -> bytes:
        """Frames `start` up to, not including, `end`, joined. Clamped to what is
        kept, so a stretch that began before the ring did comes back short."""
        lo = max(start, self.oldest_index)
        hi = min(end, self._next)
        if hi <= lo:
            return b""
        frames = list(self._frames)
        return b"".join(frames[lo - self.oldest_index : hi - self.oldest_index])
