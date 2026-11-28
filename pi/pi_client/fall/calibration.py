"""
The seconds around each moment the model flagged, and the threshold they argue for.

    cd pi && python -m pi_client.fall.serve --calibrate DIR      (or FALL_CALIBRATION_DIR=DIR)

─────────────────────────────────────────────────────────────────────────────
ONLY WHAT THE MODEL FLAGGED IS KEPT. Between flags nothing is written: this
counts how long it has watched, and holds the last ten seconds of each stream
in memory so that a flag has a "before". When the live detector reports a
fall, the frames from three seconds before its window to five seconds after
are written as one CSV (`clip`), after the axis map, in g and deg/s at
200 Hz, in the columns `SisFall_model/src/predict.py --fs 200` reads. Never
whose it was: this process never learns a uid (ai/src/providers/
fall-detector.ts), and a clip's name is the time of its first frame and eight
characters of the server's id for the connection.

THAT IS ENOUGH TO RECALIBRATE, because a recalibration only ever raises the
threshold (below), and a higher threshold can only stop flagging something
the threshold in force flagged. Movement nobody flagged cannot change the
answer, so it is counted and never kept. A clip starts on the live
detector's window grid (`grid_frames`), so scoring it again offline gives the
windows the live detector scored, away from its edges.

AFTER `needed_s` OF WATCHING (fifteen minutes) THE ROUND IS CLOSED and its
clips are scored again, offline, by the model's own `predict.read_signal` and
`score_signal`, and counted into events by its own `preprocess.merge_events`:
the path `predict.py` takes, so nothing here decides what a window or an event
is. Then one of:

  kept        at the current threshold the round holds no more events than
              that threshold was chosen to allow for that much watching.
              Nothing changes, and nobody is asked
  ready       a higher threshold would hold few enough, and the phone ASKS. It
              lists the flagged moments, because the answer is the label:
              "none of these was a fall" is what makes them false alarms, and
              nothing else here could know
  set_aside   not even the highest threshold the model was measured at would.
              Recalibrating cannot fix movement the model takes for a fall;
              retraining with these clips can, and they stay on disk

ONLY UP, AND ONLY TO A THRESHOLD THAT WAS MEASURED. A quarter of an hour of
ordinary movement can show which movements look like falls to the model. It
cannot show that a LOWER threshold is safe: the trained one was chosen against
SisFall's hard everyday activities (train.py HARD_ADL), and an ordinary
quarter hour holds none of them. So a proposal is always a row of the
artifact's own threshold_sweep.csv above the current threshold, and its cost
is a number somebody measured: the share of SisFall's falls still found at it.

FIFTEEN MINUTES IS A SMALL SAMPLE, and the arithmetic says how small. The
artifact's threshold was chosen for a false alarm an hour of everyday movement
(train.py TARGET_FA_PER_HOUR, read from the artifact, not from here), so a
quarter hour allows floor(0.25) = none, and any moment it flagged moves the
threshold past that moment. An hour allows one. Rounds accepted or kept are
counted again at every check, so the allowance grows with the evidence.

A DECLINED ROUND IS NEVER USED AGAIN to raise the threshold. "Keep it" may mean
one of those moments was a fall, and a later check must not silence it. Its
clips stay on disk, in a round marked declined.

A ROUND IS NOT CLOSED WHILE A CLIP IS STILL COLLECTING ITS "AFTER": five
seconds at most. Otherwise a flag near the end of a round would be checked
without its clip, and counted as watching with nothing flagged.

ONE THRESHOLD FOR THE SERVICE, not one per person: it applies to every stream
scored here, which is one board in the household this was built for. An
accepted threshold is written to calibration.json and comes back after a
restart for the same artifact only, because a threshold measured for one
model means nothing to another. What a person said about a round (accepted,
declined) is kept whatever the model: it is a label on the clips.

A CLIP THAT CANNOT BE WRITTEN NEVER COSTS A FALL. A full disk stops the
calibration, says so once and on the phone, and scoring goes on (serve.py
calls into this inside a try for the same reason).
─────────────────────────────────────────────────────────────────────────────
"""

from __future__ import annotations

import csv
import json
import math
import os
import re
import threading
import time
from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

import numpy as np

if TYPE_CHECKING:
    from pi_client.fall.detector import LoadedModel

#: Beside the artifact, written by SisFall_model/src/train.py.
SWEEP_FILE = "threshold_sweep.csv"
STATE_FILE = "calibration.json"
STATE_VERSION = 2
NEEDED_S = 15 * 60.0
FS_IN = 200.0
COLUMNS = ("ax", "ay", "az", "gx", "gy", "gz")
#: A clip runs from this long before the flagged window...
BEFORE_S = 3.0
#: ...to this long after it: the impact, the half-second the detector waits,
#: and the rest of a run of firing windows, whose peak is what a higher
#: threshold is measured against.
AFTER_S = 5.0
#: Held per stream so a flag has its "before". A flag arrives half a second and
#: up to a batch after its window ends; a window is two seconds; then BEFORE_S.
BUFFER_S = 10.0
#: The live detector's window grid in 200 Hz frames (STRIDE_EVAL * DECIM).
GRID_FRAMES = 96
#: Shorter than this holds no window worth scoring: one 2 s window and the
#: decimator's reach either side. A stream that ends that soon is still counted.
MIN_FRAMES = int(3 * FS_IN)
#: Flagged moments listed in a proposal; the rest are counted.
MAX_LISTED = 20
#: How often the watching count of the open round is written down, in seconds.
SAVE_EVERY_S = 60.0
#: Two thresholds this close are the same row of the sweep.
_SAME = 1e-6

#: Where a closed round stands. Only `accepted` and `kept` are counted again.
STATUSES = ("pending", "accepted", "declined", "kept", "set_aside", "failed")
_COUNTED = ("accepted", "kept")

Log = Callable[..., None]
#: A clip's path → each window's centre (s from its first frame) and probability.
ScoreFile = Callable[[str], "tuple[np.ndarray, np.ndarray]"]
#: preprocess.merge_events(t_center, proba, threshold).
MergeEvents = Callable[..., "list[dict[str, Any]]"]


def _no_log(msg: str, **extra: object) -> None:
    pass


def _thread(job: Callable[[], None]) -> None:
    threading.Thread(target=job, name="fall-calibration", daemon=True).start()


class CalibrationConflict(Exception):
    """An answer to a question that is not the one being asked. serve.py sends it as a 409."""


@dataclass(frozen=True)
class SweepRow:
    threshold: float
    #: The share of SisFall's fall trials found at it, out of fold (train.py).
    trial_sensitivity: float


def load_sweep(path: str) -> list[SweepRow]:
    """threshold_sweep.csv, ascending. Raises with what is wrong with it."""
    rows: list[SweepRow] = []
    with open(path, newline="", encoding="utf-8") as fh:
        for r in csv.DictReader(fh):
            t, s = float(r["threshold"]), float(r["trial_sensitivity"])
            if not (0.0 < t < 1.0 and 0.0 <= s <= 1.0):
                raise ValueError(f"{path}: a row that is not a threshold and a sensitivity: {r}")
            # 0.9400000000000001 is how pandas wrote 0.94.
            rows.append(SweepRow(round(t, 6), s))
    if not rows:
        raise ValueError(f"{path} has no rows")
    return sorted(rows, key=lambda r: r.threshold)


def scorer_for(loaded: LoadedModel) -> ScoreFile:
    """`predict.py --input FILE --fs 200`, as a function: the model's own reading and scoring."""
    import predict  # type: ignore[import-not-found]  # noqa: PLC0415 - the model's own; load() put it on the path

    bundle = {"model": loaded.model}

    def score(path: str) -> tuple[np.ndarray, np.ndarray]:
        x, _ = predict.read_signal(path, FS_IN)
        # The threshold only decides `fires`, which nothing here reads.
        windows, _ = predict.score_signal(x, bundle, 1.0)
        return (
            np.array([w["t_center_s"] for w in windows], dtype=float),
            np.array([w["proba"] for w in windows], dtype=float),
        )

    return score


@dataclass
class _Clip:
    round_no: int
    #: Stream frame index of the clip's first frame, and the one it must reach.
    first: int
    until: int
    first_ms: int
    rows: list[Sequence[float]] = field(default_factory=list)


@dataclass
class _Watch:
    """One stream: how far it has run since it (re)started, its last seconds, and a clip being collected."""

    seen: int = 0
    recent: deque[Sequence[float]] = field(default_factory=lambda: deque(maxlen=int(BUFFER_S * FS_IN)))
    clip: _Clip | None = None


class Calibration:
    """
    The watcher, the check, and the answer. Thread-safe: `record` and
    `flagged` come from the scoring lock, `report` and `decide` from HTTP
    threads, and the check runs on a thread of its own, reading only clips
    nothing writes to any more.
    """

    def __init__(
        self,
        directory: str,
        *,
        model_name: str,
        trained_threshold: float,
        target_fa_per_hour: float,
        sweep: Sequence[SweepRow],
        score_file: ScoreFile,
        merge_events: MergeEvents,
        needed_s: float = NEEDED_S,
        grid_frames: int = GRID_FRAMES,
        log: Log = _no_log,
        wall: Callable[[], float] = time.time,
        background: Callable[[Callable[[], None]], None] = _thread,
    ) -> None:
        if not sweep or not any(abs(r.threshold - trained_threshold) < _SAME for r in sweep):
            # The sweep is the cost of every proposal. One without the model's
            # own threshold in it is from another training run.
            raise ValueError(
                f"{SWEEP_FILE} beside the model does not hold its threshold ({trained_threshold}): "
                "it is from another training run; retrain, or put the matching one back"
            )
        if not target_fa_per_hour > 0 or not needed_s > 0 or not grid_frames > 0:
            raise ValueError("the target false-alarm rate, the watching needed and the grid must be above 0")
        self._dir = os.path.abspath(directory)
        self._model = model_name
        self._trained = float(trained_threshold)
        self._target = float(target_fa_per_hour)
        self._sweep = list(sweep)
        self._score_file = score_file
        self._merge = merge_events
        self._needed_s = float(needed_s)
        self._needed_frames = int(math.ceil(needed_s * FS_IN))
        self._grid = int(grid_frames)
        self._log = log
        self._wall = wall
        self._background = background
        self._on_threshold: Callable[[float], None] = lambda _t: None
        self._lock = threading.Lock()

        self._threshold = self._trained
        #: Accepted thresholds, by model.
        self._thresholds: dict[str, float] = {}
        self._rounds: dict[int, dict[str, Any]] = {}
        self._open_round = 1
        self._pending: int | None = None
        self._proposal: dict[str, Any] | None = None
        self._checking = False
        self._last: dict[str, Any] | None = None
        self._watches: dict[str, _Watch] = {}
        #: Frames watched in the open round, and when that count was last written down.
        self._frames = 0
        self._saved_frames = 0
        self._stopped: str | None = None
        #: Scored clips, by path and size: a written clip never changes.
        self._scored: dict[tuple[str, int], tuple[np.ndarray, np.ndarray]] = {}

        os.makedirs(self._dir, exist_ok=True)
        self._load()

    # ---------------------------------------------------------------- reading

    @property
    def threshold(self) -> float:
        with self._lock:
            return self._threshold

    @property
    def directory(self) -> str:
        return self._dir

    def attach(self, on_threshold: Callable[[float], None]) -> None:
        """Who applies an accepted threshold: serve.py's `Streams.set_threshold`."""
        self._on_threshold = on_threshold

    def resume(self) -> None:
        """A round that was waiting on a check when the process stopped is checked now."""
        with self._lock:
            round_no = self._pending if self._pending is not None and self._proposal is None else None
            if round_no is not None:
                self._checking = True
        if round_no is not None:
            self._background(lambda: self._check(round_no))

    def report(self) -> dict[str, Any]:
        """`GET /v1/calibration`. Times are epoch ms on this machine's clock, which `now_ms` is."""
        with self._lock:
            return self._report()

    # ---------------------------------------------------------------- watching

    def record(self, stream: str, samples: Sequence[Sequence[float]], restarted: bool) -> None:
        """
        One scored batch, in SisFall's axes, before the detector sees it.
        `restarted`: the detector began again with this batch, and so does
        the stream's clock here, so a flag's times line up with it.
        """
        if len(samples) == 0:
            return
        check: int | None = None
        with self._lock:
            if self._stopped is not None:
                return
            watch = self._watches.get(stream)
            if watch is None or restarted:
                if watch is not None:
                    # A hole: the clip ends where the signal does.
                    self._finish(stream, watch)
                watch = _Watch()
                self._watches[stream] = watch
            watch.recent.extend(samples)
            watch.seen += len(samples)
            clip = watch.clip
            if clip is not None:
                room = clip.until - (watch.seen - len(samples))
                clip.rows.extend(samples[: max(0, room)])
                if watch.seen >= clip.until:
                    self._finish(stream, watch)
            if self._stopped is not None:
                return
            self._frames += len(samples)
            if self._pending is None and self._frames >= self._needed_frames and not self._collecting():
                check = self._freeze()
            elif self._frames - self._saved_frames >= SAVE_EVERY_S * FS_IN:
                self._save()
        if check is not None:
            round_no = check
            self._background(lambda: self._check(round_no))

    def flagged(self, stream: str, t_start_s: float, t_end_s: float) -> None:
        """
        The live detector reported a fall on this stream: its window, in
        seconds since the stream (re)started. Called after `record` gave this
        batch, so the stream's last seconds already hold the window.
        """
        with self._lock:
            watch = self._watches.get(stream)
            if self._stopped is not None or watch is None:
                return
            end = int(round(t_end_s * FS_IN))
            until = end + int(AFTER_S * FS_IN)
            if watch.clip is not None:
                # A second flag inside a clip still collecting: one clip, longer.
                watch.clip.until = max(watch.clip.until, until)
                return
            oldest = watch.seen - len(watch.recent)
            want = int(round(t_start_s * FS_IN)) - int(BEFORE_S * FS_IN)
            # On the live grid, and within what is still held.
            first = max(want - want % self._grid, oldest + (-oldest) % self._grid, 0)
            held = list(watch.recent)[first - oldest :]
            first_ms = int(round(self._wall() * 1000 - (watch.seen - first) / FS_IN * 1000))
            watch.clip = _Clip(round_no=self._open_round, first=first, until=until, first_ms=first_ms, rows=held)
            if watch.seen >= until:
                self._finish(stream, watch)

    def end(self, stream: str) -> None:
        """The stream went quiet or was forgotten: a clip it was collecting is as long as it gets."""
        with self._lock:
            watch = self._watches.pop(stream, None)
            if watch is not None:
                self._finish(stream, watch)

    def close(self) -> None:
        with self._lock:
            for stream, watch in list(self._watches.items()):
                self._finish(stream, watch)
            self._watches.clear()
            self._save()

    # ----------------------------------------------------------------- answer

    def decide(self, decision: str, threshold: float) -> dict[str, Any]:
        """
        The person's answer to the proposal on offer. `threshold` is the one
        they were shown: a proposal can only change by being answered, but an
        answer to an old screen must not accept something it did not show.
        """
        if decision not in ("accept", "decline"):
            raise ValueError("decision must be accept or decline")
        applied: float | None = None
        with self._lock:
            proposal = self._proposal
            if self._pending is None or proposal is None:
                raise CalibrationConflict("no recalibration is waiting for an answer")
            if abs(float(threshold) - proposal["threshold"]) > _SAME:
                raise CalibrationConflict(
                    f"the threshold on offer is {proposal['threshold']}, not {threshold}; ask again"
                )
            at_ms = self._now_ms()
            round_no = self._pending
            watched = self._rounds[round_no].get("watched_s", 0.0)
            if decision == "accept":
                self._rounds[round_no] = {
                    "status": "accepted",
                    "watched_s": watched,
                    "decided_at_ms": at_ms,
                    "from": proposal["from"],
                    "to": proposal["threshold"],
                }
                self._threshold = proposal["threshold"]
                self._thresholds[self._model] = self._threshold
                applied = self._threshold
            else:
                self._rounds[round_no] = {
                    "status": "declined",
                    "watched_s": watched,
                    "decided_at_ms": at_ms,
                    "offered": proposal["threshold"],
                }
            self._last = {
                "outcome": "accepted" if applied is not None else "declined",
                "at_ms": at_ms,
                "threshold": self._threshold,
                "offered": proposal["threshold"],
                "from": proposal["from"],
                "watched_s": proposal["watched_s"],
                "flagged_count": proposal["flagged_count"],
            }
            self._pending = None
            self._proposal = None
            self._save()
            report = self._report()
        self._log(
            "calibration answered",
            decision=decision,
            round=round_no,
            threshold=report["threshold"],
            offered=float(threshold),
        )
        if applied is not None:
            self._on_threshold(applied)
        return report

    # -------------------------------------------------------------- internals

    def _report(self) -> dict[str, Any]:
        state = (
            "stopped"
            if self._stopped is not None
            else "checking"
            if self._checking
            else "ready"
            if self._proposal is not None
            else "watching"
        )
        proposal = None
        if self._proposal is not None:
            proposal = {k: v for k, v in self._proposal.items() if k != "model"}
        return {
            "now_ms": self._now_ms(),
            "state": state,
            "watched_s": round(self._frames / FS_IN, 1),
            "needed_s": self._needed_s,
            "threshold": self._threshold,
            "trained_threshold": self._trained,
            "model": self._model,
            "proposal": proposal,
            "last": dict(self._last) if self._last is not None else None,
            "problem": self._stopped,
        }

    def _now_ms(self) -> int:
        return int(round(self._wall() * 1000))

    def _round_dir(self, round_no: int) -> str:
        return os.path.join(self._dir, f"round-{round_no:04d}")

    def _files(self, round_no: int) -> list[str]:
        folder = self._round_dir(round_no)
        if not os.path.isdir(folder):
            return []
        return sorted(os.path.join(folder, f) for f in os.listdir(folder) if f.endswith(".csv"))

    def _collecting(self) -> bool:
        return any(w.clip is not None for w in self._watches.values())

    def _finish(self, stream: str, watch: _Watch) -> None:
        """Write the stream's clip, if it has one, into the round it was flagged in."""
        clip, watch.clip = watch.clip, None
        if clip is None or not clip.rows:
            return
        try:
            folder = self._round_dir(clip.round_no)
            os.makedirs(folder, exist_ok=True)
            name = f"{clip.first_ms}-{re.sub(r'[^A-Za-z0-9]', '', stream)[:8] or 'stream'}"
            path, k = os.path.join(folder, f"{name}.csv"), 1
            while os.path.exists(path):
                path, k = os.path.join(folder, f"{name}-{k}.csv"), k + 1
            # Readable by its owner only, where the filesystem has owners:
            # this is somebody's movement at a moment that looked like a fall.
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
                fh.write(",".join(COLUMNS) + "\n")
                fh.write("".join(_row(s) for s in clip.rows))
        except OSError as err:
            self._stop(f"{type(err).__name__}: {err}")
            return
        self._log("calibration: kept the seconds around a flagged moment", round=clip.round_no, seconds=round(len(clip.rows) / FS_IN, 1))

    def _stop(self, reason: str) -> None:
        for watch in self._watches.values():
            watch.clip = None
        self._stopped = reason
        self._log("calibration STOPPED; fall detection goes on", why=reason, dir=self._dir)

    def _freeze(self) -> int:
        """Close the open round for its check; what is watched next is the next round's."""
        round_no = self._open_round
        self._rounds[round_no] = {"status": "pending", "watched_s": round(self._frames / FS_IN, 1)}
        self._pending = round_no
        self._proposal = None
        self._checking = True
        self._open_round += 1
        self._frames = 0
        self._save()
        self._log("calibration: round watched, checking it", round=round_no, needed_s=self._needed_s)
        return round_no

    def _check(self, round_no: int) -> None:
        try:
            result = self._evaluate(round_no)
        except Exception as err:  # noqa: BLE001 - a check that fails is said, and watching goes on
            with self._lock:
                self._checking = False
                self._pending = None
                watched = self._rounds.get(round_no, {}).get("watched_s", 0.0)
                self._rounds[round_no] = {"status": "failed", "watched_s": watched, "decided_at_ms": self._now_ms()}
                self._last = {"outcome": "failed", "at_ms": self._now_ms(), "threshold": self._threshold}
                self._save()
            self._log("calibration check FAILED; that round is set aside", round=round_no, err=f"{type(err).__name__}: {err}")
            return
        with self._lock:
            if self._pending != round_no:
                return
            self._checking = False
            at_ms = self._now_ms()
            watched = self._rounds[round_no].get("watched_s", 0.0)
            if result["outcome"] == "ready":
                self._proposal = result["proposal"]
                self._rounds[round_no] = {"status": "pending", "watched_s": watched, "proposal": self._proposal}
            else:
                self._rounds[round_no] = {"status": result["outcome"], "watched_s": watched, "decided_at_ms": at_ms}
                self._pending = None
                self._last = {"outcome": result["outcome"], "at_ms": at_ms, **result["last"]}
            self._save()
        self._log(
            "calibration checked",
            round=round_no,
            outcome=result["outcome"],
            **({"asks_to_raise_to": result["proposal"]["threshold"]} if result["outcome"] == "ready" else {}),
        )

    def _evaluate(self, round_no: int) -> dict[str, Any]:
        with self._lock:
            rounds = sorted([*(r for r, v in self._rounds.items() if v.get("status") in _COUNTED), round_no])
            seconds = sum(float(self._rounds[r].get("watched_s", 0.0)) for r in rounds)
            current = self._threshold

        scored: list[tuple[int, np.ndarray, np.ndarray]] = []
        for path in (f for r in rounds for f in self._files(r)):
            if _count_rows(path) < MIN_FRAMES:
                continue
            key = (path, os.path.getsize(path))
            if key not in self._scored:
                self._scored[key] = self._score_file(path)
            t_center, proba = self._scored[key]
            scored.append((_first_ms(path), t_center, proba))

        allowed = math.floor(self._target * seconds / 3600.0 + 1e-9)

        def moments(threshold: float) -> list[int]:
            return sorted(
                int(round(first + e["peak_t_s"] * 1000))
                for first, t_center, proba in scored
                if len(proba) > 0
                for e in self._merge(t_center, proba, threshold)
            )

        flagged = moments(current)
        summary = {"threshold": current, "watched_s": round(seconds, 1), "flagged_count": len(flagged)}
        if len(flagged) <= allowed:
            return {"outcome": "kept", "last": summary}
        for row in self._sweep:
            if row.threshold <= current + _SAME:
                continue
            if len(moments(row.threshold)) <= allowed:
                return {
                    "outcome": "ready",
                    "proposal": {
                        "model": self._model,
                        "from": current,
                        "threshold": row.threshold,
                        "watched_s": round(seconds, 1),
                        "allowed": allowed,
                        "flagged": flagged[:MAX_LISTED],
                        "flagged_count": len(flagged),
                        "sensitivity": {"from": self._sensitivity(current), "to": row.trial_sensitivity},
                    },
                }
        return {"outcome": "set_aside", "last": {**summary, "highest": self._sweep[-1].threshold}}

    def _sensitivity(self, threshold: float) -> float | None:
        for row in self._sweep:
            if abs(row.threshold - threshold) < _SAME:
                return row.trial_sensitivity
        return None

    # ------------------------------------------------------------ persistence

    @property
    def _state_path(self) -> str:
        return os.path.join(self._dir, STATE_FILE)

    def _load(self) -> None:
        state: dict[str, Any] = {}
        if os.path.exists(self._state_path):
            try:
                state = _parse_state(self._state_path)
            except (OSError, ValueError, KeyError, TypeError) as err:
                aside = f"{self._state_path}.unreadable-{self._now_ms()}"
                os.replace(self._state_path, aside)
                self._log("calibration state unreadable; set aside, starting again", path=aside, err=str(err))
                state = {}
        self._rounds = state.get("rounds", {})
        self._thresholds = state.get("thresholds", {})
        self._last = state.get("last")
        on_disk = [int(m.group(1)) for d in os.listdir(self._dir) if (m := re.fullmatch(r"round-(\d{4})", d))]
        # A round on disk with no status was never answered and is never counted.
        self._open_round = max([int(state.get("open_round", 1)), *[r + 1 for r in self._rounds], *on_disk, 1])
        if int(state.get("open_round", 0)) == self._open_round:
            self._frames = self._saved_frames = int(float(state.get("open_watched_s", 0.0)) * FS_IN)

        stored = self._thresholds.get(self._model)
        if stored is not None:
            if any(abs(r.threshold - stored) < _SAME for r in self._sweep) and stored >= self._trained - _SAME:
                self._threshold = stored
            else:
                self._log("calibration: the stored threshold is not one this model was measured at; ignored", stored=stored)
        elif self._thresholds:
            self._log(
                "calibration: thresholds were recalibrated for another model; this one starts at its own",
                calibrated_for=sorted(self._thresholds),
                model=self._model,
                threshold=self._trained,
            )

        for round_no, info in sorted(self._rounds.items()):
            if info.get("status") != "pending":
                continue
            self._pending = round_no
            proposal = info.get("proposal")
            # A proposal made for another model, or from another threshold, is
            # not the question any more: checked again by `resume`.
            if (
                isinstance(proposal, dict)
                and proposal.get("model") == self._model
                and abs(float(proposal.get("from", -1)) - self._threshold) < _SAME
            ):
                self._proposal = proposal

    def _save(self) -> None:
        state = {
            "version": STATE_VERSION,
            "open_round": self._open_round,
            "open_watched_s": round(self._frames / FS_IN, 1),
            "thresholds": self._thresholds,
            "rounds": {str(k): v for k, v in sorted(self._rounds.items())},
            "last": self._last,
        }
        self._saved_frames = self._frames
        tmp = f"{self._state_path}.tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(state, fh, indent=1)
            os.replace(tmp, self._state_path)
        except OSError as err:
            # In memory it still holds; after a restart an accepted threshold
            # would be the trained one again, which is the safe way to lose it.
            self._log("calibration: could not save its state", path=self._state_path, err=str(err))


def _parse_state(path: str) -> dict[str, Any]:
    with open(path, encoding="utf-8") as fh:
        raw = json.load(fh)
    if not isinstance(raw, dict) or raw.get("version") != STATE_VERSION:
        raise ValueError("not a calibration state this version writes")
    rounds: dict[int, dict[str, Any]] = {}
    for k, v in (raw.get("rounds") or {}).items():
        if not isinstance(v, dict) or v.get("status") not in STATUSES:
            raise ValueError(f"round {k} has no status this version knows")
        float(v.get("watched_s", 0.0))
        rounds[int(k)] = v
    thresholds = {str(k): float(v) for k, v in (raw.get("thresholds") or {}).items()}
    last = raw.get("last")
    if last is not None and not isinstance(last, dict):
        raise ValueError("last is not an object")
    return {
        "open_round": int(raw.get("open_round", 1)),
        "open_watched_s": float(raw.get("open_watched_s", 0.0)),
        "rounds": rounds,
        "thresholds": thresholds,
        "last": last,
    }


def _row(s: Sequence[float]) -> str:
    # The FIFO's own resolution: 1/2048 g and 1/16.4 deg/s.
    return f"{s[0]:.5f},{s[1]:.5f},{s[2]:.5f},{s[3]:.3f},{s[4]:.3f},{s[5]:.3f}\n"


def _count_rows(path: str) -> int:
    with open(path, "rb") as fh:
        return max(0, sum(1 for _ in fh) - 1)


def _first_ms(path: str) -> int:
    """The time of a clip's first frame, which is the start of its name."""
    return int(os.path.basename(path).split("-", 1)[0])
