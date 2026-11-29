/**
 * Fall detection for a device that cannot run the model itself.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE PI RUNS THE SISFALL MODEL ON ITS OWN IMU (pi/pi_client/main.py
 * `fall_loop`). The ESP32 cannot: the model is a scikit-learn ensemble over
 * scipy's filters, and a C++ port would be a second copy of the preprocessing
 * that SisFall_model/src/preprocess.py exists to be the only one of. So the
 * ESP32 sends every frame its MPU-6050 samples, as `motion` on the device
 * socket, and this forwards each connection's stream, in order, to
 * `python -m pi_client.fall.serve` (FALL_DETECTOR_URL), which runs the Pi's own
 * streaming detector on it. See ../providers/fall-detector.ts.
 *
 * WHAT THE DETECTOR SAID IS SHOWN, AND NOBODY IS TOLD. A fall is a log line,
 * a row on the phone's Health tab, which reads `GET /api/cap/fall/status`
 * (admitted like the device socket, as the sensors route is), and with
 * FALL_LOG_PATH a line in a file on this machine. That is a screen
 * somebody has to be looking at. The device does not ask the person whether
 * they are all right and the family is not emailed. On the Pi a fall goes to
 * the safety service, which raises a FALL alert that the vitals capability
 * asks about in reviewed copy and escalates. Nothing on this path can do that
 * yet: the companion's routes on that service take readings a person said out
 * loud and have no way to file a fall, and the ESP32 has no credential of its
 * own there. So this is a detector somebody watches, which is what a model
 * "validated on SisFall recordings, not on this device" should be until it
 * has been watched.
 *
 * UNDER DEVICE_ALERTS_ENABLED SOMEBODY IS (docs/adr/0018). Each fall is also
 * handed to `CapabilityContext.deviceAlerts`, which opens the same ladder a
 * safety-service FALL alert opens: the device asks, asks again, and then
 * EMERGENCY_CONTACTS are emailed if nobody answers. Off, everything above
 * holds as written.
 *
 * WHAT THE PHONE GETS is the detector's decision and when it was made: a time
 * per fall, and whether the detector is watching. Not the probability, which
 * stays in the fall service's log (../providers/fall-detector.ts). Falls are
 * kept IN THE PROCESS for a day, like the sensors buffer. Without
 * FALL_LOG_PATH a restart forgets them, and they are not a record of anybody.
 *
 * WITH FALL_LOG_PATH THEY ARE ONE, on this machine's disk
 * (../store/fall-journal.ts). Each fall is written when the detector reports
 * it, and again once nothing more will be added to it (`isFinal`), so a crash
 * in between loses its "after" and not the fall. At boot the last day is read back, so
 * the phone shows after a restart what it showed before it. The file keeps
 * every fall; the process still keeps a day. Saving is not telling: nobody is
 * told about a saved fall either. A file that cannot be written costs the
 * record and is said for each fall, never the detector.
 *
 * AND, FOR EACH FALL, THE SECONDS AROUND IT AND WHY (`GET /api/cap/fall/moments`):
 * total acceleration as the model read it (its own 50 Hz signal) from
 * BEFORE_MS before the fall to AFTER_MS after, every window scored in that
 * span with its yes or no, the window the fall was reported on, and why that
 * window fired, which the fall service says in decisions and measurements
 * (pi/pi_client/fall/reasons.py). Still no probability. Motion that is not
 * around a fall is held for LOOKBACK_MS, so the "before" exists when a fall
 * arrives, and then forgotten: what is kept is the moment of a fall, never a
 * history of somebody's movement.
 *
 * A LIVE GRAPH CAME FIRST AND WAS TAKEN OUT. It drew the last fifteen seconds
 * once a second, which answered "is it hearing the device?" and not the
 * question somebody has after a fall: what happened, and why did the detector
 * call it one.
 *
 * ORDER MATTERS AND THE NETWORK DOES NOT KEEP IT. Each connection's batches go
 * one at a time, each after the last was answered. A backlog is capped rather
 * than queued without end: when the service falls behind, new batches are
 * dropped, and the service sees the hole in `seq` and starts the detector
 * again. A window across the hole is never scored.
 *
 * ONE LINE WHEN IT STOPS ANSWERING, and one when it comes back, not one per
 * batch at four a second. A fall detector that has gone quiet must be loud
 * about it once, and then let the rest of the log be read. The phone sees the
 * same thing as a state, for as long as it lasts.
 *
 * ITS THRESHOLD CAN BE RAISED, AND ONLY BY SOMEBODY SAYING YES. A fall service
 * started with `--calibrate` keeps the seconds around each moment it flags
 * (never the movement between), and after fifteen
 * minutes may offer a higher threshold from the model's own sweep; the phone
 * asks, and `calibrationRoutes` below carries the question and the answer
 * (pi/pi_client/fall/calibration.py has the rules).
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { randomUUID } from "node:crypto";
import type { Motion } from "@sp-i/protocol/device.ts";
import type { Log } from "@sp-i/shared/domain/log.ts";
import { redactUrl } from "../domain/url.ts";
import {
  CalibrationConflict,
  FallStreamRefused,
  HttpFallCalibrator,
  HttpFallScorer,
  type CalibrationReport,
  type FallCalibrator,
  type FallScorer,
  type FallWhy,
} from "../providers/fall-detector.ts";
import {
  FALL_RECORD_VERSION,
  FileFallJournal,
  type FallJournal,
  type FallRecord,
} from "../store/fall-journal.ts";
import type { Capability, CapabilityRoute, MotionSource } from "./types.ts";

export const FALL_CAPABILITY = "fall";

/** Two seconds of quarter-second batches waiting on the service, per connection. */
export const MAX_BACKLOG = 8;

/** A connection that has sent nothing this long is forgotten. A reconnect is a new one anyway. */
const IDLE_MS = 60_000;

/**
 * Motion older than this and the device is not streaming. The ESP32 sends four
 * batches a second, so ten seconds of none is a device that is off, out of
 * range, or has no motion sensor, and the same window the sensors route uses
 * for "connected".
 */
const FRESH_MS = 10_000;

/** How long a fall stays on the phone, and how many at most. */
const KEEP_FALLS_MS = 24 * 60 * 60_000;
const MAX_FALLS = 50;

/** People held at once; the least recently heard from goes first (DEV_TRUSTED_UID lets a device claim any uid). */
const MAX_PEOPLE = 200;

/**
 * What the phone draws around a fall, from the centre of the window it was
 * reported on (`at`). Before: what the person was doing. After: the impact,
 * which SisFall's labels put within half a second of a reported window's
 * centre, the 0.5 s the detector waits before scoring, and whether they lay
 * still.
 */
export const BEFORE_MS = 4_000;
export const AFTER_MS = 5_000;
/**
 * Motion held while nothing has happened, for a fall's "before". A fall
 * arrives about two seconds after `at` (the second half of its window, the
 * detector's half-second margin, a quarter-second batch), so BEFORE_MS plus
 * that, with room for a slow answer.
 */
const LOOKBACK_MS = BEFORE_MS + 4_000;
/** Caps past LOOKBACK_MS's own: a quarter-second batch each, and the windows over them. */
const MAX_SEGMENTS = Math.ceil(LOOKBACK_MS / 250) * 2;
const MAX_BUFFER_WINDOWS = 64;
/** Falls kept with their motion and reasons. Older ones in the day keep only their time. */
export const MAX_MOMENTS = 10;

/**
 * What the phone is told about the detector, for one person.
 *
 *   watching       their motion is arriving and the detector is scoring it
 *   starting       their motion is arriving and no answer has come back yet
 *   not_answering  their motion is arriving and the detector is not there
 *   refused        the detector will not score their device's stream
 *   no_motion      nothing from their device for FRESH_MS, or ever
 */
export type FallDetectorState = "watching" | "starting" | "not_answering" | "refused" | "no_motion";

/** `GET /api/cap/fall/status`. Times are epoch ms on this server's clock, which `now` is. */
export type FallStatus = {
  now: number;
  state: FallDetectorState;
  /** The artifact that last scored their motion, or null if none has. */
  model: string | null;
  last_scored_at: number | null;
  /** Newest first, the last day's. */
  falls: { at: number }[];
};

/**
 * Total acceleration in g, one run of values per batch: value k of n was
 * measured at `end - (n - 1 - k) * 1000 / hz`. `restarted` means the detector
 * began again before this batch (a hole in the stream), so the line breaks
 * there.
 */
type Segment = { end: number; hz: number; restarted: boolean; values: number[] };
type ScoredSpan = { start: number; end: number; fire: boolean };

/** One fall and the motion around it. Times are epoch ms on this server's clock. */
export type FallMoment = {
  at: number;
  /** The window the fall was reported on; null from a fall service from before reasons. */
  window: { start: number; end: number } | null;
  /** Why that window fired; null when the fall service could not say. */
  why: FallWhy | null;
  /** The AFTER_MS after the fall has all arrived, or the device stopped sending before it did. */
  complete: boolean;
  /** From BEFORE_MS before `at` to AFTER_MS after it, oldest first. */
  trace: Segment[];
  /** Every window scored in that span, and whether it fired. */
  windows: ScoredSpan[];
};

/** `GET /api/cap/fall/moments`: the last day's newest MAX_MOMENTS falls, newest first. */
export type FallMoments = {
  now: number;
  model: string | null;
  before_ms: number;
  after_ms: number;
  moments: FallMoment[];
};

type Moment = Omit<FallMoment, "complete"> & {
  /** The newest motion seen since the fall, kept or not: past `at + AFTER_MS`, the after has all arrived. */
  reached: number;
  /** The start of the newest window scored since the fall, kept or not. */
  scoredPast: number;
  /** Both of its lines in the fall log carry it. */
  id: string;
  /** The artifact that reported it, for the fall log. */
  model: string | null;
  /** Read back from the fall log at boot: nothing more will arrive for it. */
  closed: boolean;
  /** Its complete line is in the fall log, or there is no log, or it came from one. */
  settled: boolean;
};

type Stream = {
  uid: string;
  /** The batch in flight, and every one queued behind it. */
  tail: Promise<void>;
  backlog: number;
  lastAt: number;
  /** The service will not score this connection; every batch on it would be refused again. */
  refused: boolean;
  /** Dropping batches now; logged once when it starts. */
  dropping: boolean;
  /** The first answer has been logged. */
  announced: boolean;
};

type Person = {
  lastMotionAt: number;
  lastScoredAt: number | null;
  model: string | null;
  refused: boolean;
  /** Oldest first. */
  falls: number[];
  /** The last LOOKBACK_MS, oldest first, for the next fall's "before". */
  segments: Segment[];
  windows: ScoredSpan[];
  /** Oldest first, MAX_MOMENTS at most. */
  moments: Moment[];
};

export type FallForwarder = {
  push(from: MotionSource, batch: Motion): void;
  /** What the phone is shown for this person. */
  status(uid: string): FallStatus;
  /** This person's falls, each with the seconds around it and why. */
  moments(uid: string): FallMoments;
  /** Resolves once every batch already pushed has been answered. For tests and shutdown. */
  settled(): Promise<void>;
  stop(): void;
};

export function createFallForwarder(deps: {
  scorer: FallScorer;
  log: Log;
  now: () => number;
  /** Where each fall is written, and the last day read back from now. Absent: the process only. */
  journal?: FallJournal | undefined;
  /**
   * Told of each fall as it is detected, never of one read back at boot.
   * DEVICE_ALERTS_ENABLED wires it to the alert ladder (docs/adr/0018).
   * Absent: nobody is told.
   */
  onFall?: ((uid: string, at: number, id: string) => void) | undefined;
}): FallForwarder {
  const { scorer, log, now, journal, onFall } = deps;
  const streams = new Map<string, Stream>();
  /** Insertion order is recency: a person is moved to the end whenever their device sends. */
  const people = new Map<string, Person>();
  /** Unknown until the first answer, so the first failure is said even at boot. */
  let answering: boolean | null = null;

  const stateOf = (person: Person, t: number): FallDetectorState => {
    const streaming = t - person.lastMotionAt <= FRESH_MS;
    return !streaming
      ? "no_motion"
      : person.refused
        ? "refused"
        : answering === false
          ? "not_answering"
          : person.lastScoredAt !== null && t - person.lastScoredAt <= FRESH_MS
            ? "watching"
            : "starting";
  };

  const forget = (t: number): void => {
    for (const [id, s] of streams) {
      if (s.backlog === 0 && t - s.lastAt > IDLE_MS) streams.delete(id);
    }
  };

  /** `lastMotionAt` -Infinity for somebody read back from the fall log: never heard from by this process. */
  const personFor = (uid: string, t: number, lastMotionAt = t): Person => {
    const person = people.get(uid) ?? {
      lastMotionAt,
      lastScoredAt: null,
      model: null,
      refused: false,
      falls: [],
      segments: [],
      windows: [],
      moments: [],
    };
    people.delete(uid);
    people.set(uid, person);
    while (people.size > MAX_PEOPLE) {
      const oldest = people.keys().next().value;
      if (oldest === undefined) break;
      people.delete(oldest);
    }
    return person;
  };

  const quiet = (person: Person, t: number): boolean => t - person.lastMotionAt > FRESH_MS;

  /** What the phone is told: the seconds after it are in, or will not come. */
  const isComplete = (m: Moment, person: Person, t: number): boolean =>
    m.closed || m.reached >= m.at + AFTER_MS || quiet(person, t);

  /**
   * Nothing more will be added to it, which is when the fall log gets its
   * last line. Later than `isComplete`: the motion runs to AFTER_MS, but a
   * window that starts inside the span ends two seconds later and is scored
   * after that. Windows arrive in order, so the first to start past the span
   * is the last word on it.
   */
  const isFinal = (m: Moment, person: Person, t: number): boolean =>
    m.closed || m.scoredPast > m.at + AFTER_MS || quiet(person, t);

  /** True when it is in the log, or there is no log to put it in. */
  const save = (uid: string, m: Moment, complete: boolean): boolean => {
    if (!journal) return true;
    try {
      journal.append(recordOf(uid, m, complete));
      return true;
    } catch (err) {
      // Every time, not once: each is a fall a restart will forget, and this
      // line is then the only place it is written down.
      log("error", "could not save a fall to FALL_LOG_PATH: a restart will forget it", {
        uid,
        at: new Date(m.at).toISOString(),
        path: journal.where,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };

  /** Write the last line of each of their falls that nothing more will be added to. */
  const settle = (uid: string, person: Person, t: number): void => {
    for (const m of person.moments) {
      if (m.settled || !isFinal(m, person, t)) continue;
      save(uid, m, true);
      m.settled = true;
    }
  };

  if (journal) {
    // At creation, so the first poll after a restart already has them.
    const t = now();
    try {
      const { records, skipped } = journal.load();
      const lastDay = records.filter((r) => t - r.at <= KEEP_FALLS_MS);
      for (const r of lastDay) {
        const person = personFor(r.uid, t, -Infinity);
        person.falls.push(r.at);
        if (person.falls.length > MAX_FALLS) person.falls.shift();
        person.moments.push({ ...momentOf(r), closed: true, settled: true });
        if (person.moments.length > MAX_MOMENTS) person.moments.shift();
      }
      log(skipped > 0 ? "warn" : "info", "fall log read", {
        path: journal.where,
        falls: records.length,
        shown_from_the_last_day: lastDay.length,
        ...(skipped > 0 ? { skipped_unreadable_lines: skipped } : {}),
      });
    } catch (err) {
      log("error", "could not read FALL_LOG_PATH: the phone starts with no falls", {
        path: journal.where,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const send = async (s: Stream, connection: string, batch: Motion, at: number): Promise<void> => {
    try {
      const result = await scorer.score({
        stream: connection,
        seq: batch.seq,
        hz: batch.hz,
        frames: batch.frames,
      });
      if (answering === false) log("info", "fall detector answering again");
      answering = true;
      const person = people.get(s.uid);
      if (person) {
        person.lastScoredAt = now();
        person.model = result.model;
        // Counted back from when the batch arrived, as the falls are below.
        const trace = result.trace;
        const segment: Segment | null =
          trace !== null && trace.values.length > 0
            ? {
                end: Math.round(at - trace.endAgoS * 1000),
                hz: trace.hz,
                restarted: result.restarted,
                values: trace.values,
              }
            : null;
        const windows = result.windows.map((w) => ({
          start: Math.round(at - w.startAgoS * 1000),
          end: Math.round(at - w.endAgoS * 1000),
          fire: w.fire,
        }));
        if (segment !== null) person.segments.push(segment);
        person.windows.push(...windows);
        trimBuffer(person, now());
        // Falls already kept are still waiting for their "after".
        for (const m of person.moments) extend(m, segment, windows);
      }
      if (!s.announced) {
        s.announced = true;
        log("info", "fall detection streaming", {
          uid: s.uid,
          model: result.model,
          threshold: result.threshold,
        });
      }
      for (const fall of result.falls) {
        // The batch arrived when its newest frame was sampled, give or take
        // the quarter second the device batches for.
        const fellAt = Math.round(at - fall.agoS * 1000);
        let saved = false;
        const fallId = randomUUID();
        if (person) {
          person.falls.push(fellAt);
          if (person.falls.length > MAX_FALLS) person.falls.shift();
          const m: Moment = {
            at: fellAt,
            window: fall.window && {
              start: Math.round(at - fall.window.startAgoS * 1000),
              end: Math.round(at - fall.window.endAgoS * 1000),
            },
            why: fall.why,
            trace: [],
            windows: [],
            reached: 0,
            scoredPast: 0,
            id: fallId,
            model: result.model,
            closed: false,
            settled: journal === undefined,
          };
          for (const seg of person.segments) extend(m, seg, []);
          extend(m, null, person.windows);
          person.moments.push(m);
          if (person.moments.length > MAX_MOMENTS) person.moments.shift();
          // Now, with its "before", in case the process dies before its after.
          saved = journal !== undefined && save(s.uid, m, false);
        }
        log("warn", "FALL detected", {
          uid: s.uid,
          at: new Date(fellAt).toISOString(),
          model: result.model,
          told: onFall
            ? "the alert ladder: the device asks, then EMERGENCY_CONTACTS (docs/adr/0018)"
            : "nobody: logged and shown on the phone only (see ai/src/capabilities/fall.ts)",
          saved_to: saved ? journal?.where : null,
        });
        onFall?.(s.uid, fellAt, fallId);
      }
      if (person) settle(s.uid, person, now());
    } catch (err) {
      if (err instanceof FallStreamRefused) {
        s.refused = true;
        const person = people.get(s.uid);
        if (person) person.refused = true;
        log("error", "fall detector refused this device's motion; none of it is scored", {
          uid: s.uid,
          status: err.status,
          detail: err.message,
        });
        return;
      }
      if (answering !== false) {
        log("error", "fall detector not answering: falls are NOT being detected", {
          err: err instanceof Error ? err.message : String(err),
          fix: "start it: cd pi && python -m pi_client.fall.serve",
        });
      }
      answering = false;
    } finally {
      s.backlog -= 1;
    }
  };

  return {
    push({ uid, connection }, batch) {
      const t = now();
      forget(t);
      const person = personFor(uid, t);
      person.lastMotionAt = t;
      let s = streams.get(connection);
      if (!s) {
        s = {
          uid,
          tail: Promise.resolve(),
          backlog: 0,
          lastAt: t,
          refused: false,
          dropping: false,
          announced: false,
        };
        streams.set(connection, s);
        // A new connection is a new chance: a refusal was about the old one.
        person.refused = false;
      }
      s.lastAt = t;
      if (s.refused) return;
      if (s.backlog >= MAX_BACKLOG) {
        if (!s.dropping) {
          s.dropping = true;
          log("warn", "fall detector is behind; dropping motion until it catches up", {
            uid,
            backlog: s.backlog,
          });
        }
        return;
      }
      s.dropping = false;
      s.backlog += 1;
      const stream = s;
      s.tail = s.tail.then(() => send(stream, connection, batch, t));
    },

    status(uid) {
      const t = now();
      const person = people.get(uid);
      if (!person) {
        return { now: t, state: "no_motion", model: null, last_scored_at: null, falls: [] };
      }
      // A device that went quiet before a fall's after arrived sends no batch
      // to settle it on: the phone asking is the next chance.
      settle(uid, person, t);
      while (person.falls.length > 0 && t - (person.falls[0] ?? t) > KEEP_FALLS_MS) {
        person.falls.shift();
      }
      return {
        now: t,
        state: stateOf(person, t),
        model: person.model,
        last_scored_at: person.lastScoredAt,
        falls: [...person.falls].reverse().map((at) => ({ at })),
      };
    },

    moments(uid) {
      const t = now();
      const person = people.get(uid);
      // Before the day is trimmed, so a fall is written complete before it is forgotten.
      if (person) settle(uid, person, t);
      const kept = (person?.moments ?? []).filter((m) => t - m.at <= KEEP_FALLS_MS);
      if (person) person.moments = kept;
      return {
        now: t,
        model: person?.model ?? null,
        before_ms: BEFORE_MS,
        after_ms: AFTER_MS,
        // Field by field, so what is kept for the fall log never reaches the phone.
        moments: [...kept].reverse().map((m) => ({
          at: m.at,
          window: m.window && { ...m.window },
          why: m.why && {
            reasons: m.why.reasons.map((r) => ({ ...r })),
            evidence: m.why.evidence.map((e) => ({ ...e, falls: [...e.falls] })),
          },
          // A device that went quiet before a fall's "after" arrived will not
          // send it: done waiting once its motion is stale, as the state says.
          complete: person === undefined || isComplete(m, person, t),
          trace: m.trace.map((s) => ({ ...s, values: [...s.values] })),
          windows: m.windows.map((w) => ({ ...w })),
        })),
      };
    },

    async settled() {
      await Promise.all([...streams.values()].map((s) => s.tail));
    },

    stop() {
      // Nothing more will arrive for a fall still waiting on its after, so its
      // last line is written as it stands, complete or not.
      const t = now();
      for (const [uid, person] of people) {
        for (const m of person.moments) {
          if (m.settled) continue;
          save(uid, m, isComplete(m, person, t));
          m.settled = true;
        }
      }
      streams.clear();
      people.clear();
    },
  };
}

function recordOf(uid: string, m: Moment, complete: boolean): FallRecord {
  return {
    v: FALL_RECORD_VERSION,
    id: m.id,
    uid,
    at: m.at,
    time: new Date(m.at).toISOString(),
    model: m.model,
    complete,
    window: m.window,
    why: m.why,
    trace: m.trace,
    windows: m.windows,
  };
}

/** A fall read back from the log, as this process would have kept it. */
function momentOf(r: FallRecord): Omit<Moment, "closed" | "settled"> {
  return {
    at: r.at,
    window: r.window,
    why: r.why,
    trace: r.trace,
    windows: r.windows,
    reached: r.at,
    scoredPast: r.at,
    id: r.id,
    model: r.model,
  };
}

/** A file that cannot be opened costs the record, never the detector. */
function openJournal(path: string | null, log: Log): FallJournal | undefined {
  if (path === null) return undefined;
  try {
    return new FileFallJournal(path);
  } catch (err) {
    log("error", "cannot open FALL_LOG_PATH: falls are detected and shown, and NOT saved", {
      path,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** Forget motion older than any fall still to come could need. */
function trimBuffer(person: Person, t: number): void {
  const from = t - LOOKBACK_MS;
  while (person.segments.length > 0 && (person.segments[0]?.end ?? t) < from) {
    person.segments.shift();
  }
  while (person.windows.length > 0 && (person.windows[0]?.end ?? t) < from) {
    person.windows.shift();
  }
  if (person.segments.length > MAX_SEGMENTS)
    person.segments.splice(0, person.segments.length - MAX_SEGMENTS);
  if (person.windows.length > MAX_BUFFER_WINDOWS) {
    person.windows.splice(0, person.windows.length - MAX_BUFFER_WINDOWS);
  }
}

/**
 * Add to a moment what falls inside its span, once. A moment made from the
 * buffer and then handed the same batch again keeps one copy.
 */
function extend(m: Moment, segment: Segment | null, windows: ScoredSpan[]): void {
  const from = m.at - BEFORE_MS;
  const to = m.at + AFTER_MS;
  if (segment !== null) {
    m.reached = Math.max(m.reached, segment.end);
    const first = segment.end - ((segment.values.length - 1) * 1000) / segment.hz;
    if (segment.end >= from && first <= to && !m.trace.some((s) => s.end === segment.end)) {
      m.trace.push(segment);
    }
  }
  for (const w of windows) {
    m.scoredPast = Math.max(m.scoredPast, w.start);
    if (w.end >= from && w.start <= to && !m.windows.some((x) => x.start === w.start)) {
      m.windows.push(w);
    }
  }
}

export const fallCapability: Capability = {
  name: FALL_CAPABILITY,

  isConfigured: (cfg) => cfg.fallDetector.url !== null,

  register(_registry, { cfg, log, fetch, now, deviceAlerts }) {
    const url = cfg.fallDetector.url ?? "";
    const token = cfg.fallDetector.token;
    const journal = openJournal(cfg.fallDetector.logPath, log);
    const alerts = deviceAlerts ?? null;
    const forwarder = createFallForwarder({
      scorer: new HttpFallScorer({ url, fetch, token }),
      log,
      now,
      journal,
      onFall: alerts ? (uid, at, id) => alerts.observeFall(uid, at, id) : undefined,
    });

    log("info", "fall detection ARMED", {
      service: redactUrl(url),
      // Whether, never what: the secret is in no log line.
      authenticated: token !== null,
      reads: "`motion` from devices that send it (the ESP32), not the Pi, which runs its own",
      // Said at boot because it is the gap an operator would assume was not
      // there: a detector exists, so surely somebody hears about a fall.
      on_a_fall:
        (journal
          ? "a log line, a row on the phone's Health tab and a line in the fall log"
          : "a log line and a row on the phone's Health tab") +
        (alerts
          ? ", and the alert ladder: the device asks, then EMERGENCY_CONTACTS (docs/adr/0018)"
          : ", nothing else: nobody is told and the device does not ask"),
      saved_to: journal?.where ?? "nowhere: a restart forgets every fall (FALL_LOG_PATH)",
      caveat: "validated on SisFall recordings, not on this device",
    });

    return {
      name: FALL_CAPABILITY,
      registered: true,
      tools: [],
      detail: {
        fall_detection: journal
          ? "motion forwarded to the fall service; falls are logged, shown and saved"
          : "motion forwarded to the fall service; falls are logged and shown only",
        fall_log: journal?.where ?? null,
      },
      onMotion: (from, batch) => forwarder.push(from, batch),
      routes: [
        {
          method: "GET",
          path: "status",
          handler: async (principal) => ({ ok: true, body: forwarder.status(principal.uid) }),
        },
        {
          method: "GET",
          path: "moments",
          handler: async (principal) => ({ ok: true, body: forwarder.moments(principal.uid) }),
        },
        ...calibrationRoutes(new HttpFallCalibrator({ url, fetch, token }), log, now),
      ],
      dispose: () => forwarder.stop(),
    };
  },
};

/**
 * `GET` and `POST /api/cap/fall/calibration`: where recalibrating the
 * threshold stands, and the answer to it (pi/pi_client/fall/calibration.py).
 *
 * THE SERVICE DECIDES WHAT TO OFFER; THIS ONLY CARRIES. Its times are moved
 * onto this server's clock, which the phone already moves onto its own, and a
 * service started without `--calibrate` is `state: "off"`, which draws no card.
 *
 * ANYBODY THE DEVICE SOCKET WOULD ADMIT MAY ANSWER, and the threshold is the
 * fall service's, for every stream it scores: one board in one household,
 * which is what this was built for. Who answered is logged.
 */
export function calibrationRoutes(
  calibrator: FallCalibrator,
  log: Log,
  now: () => number,
): CapabilityRoute[] {
  return [
    {
      method: "GET",
      path: "calibration",
      handler: async () => {
        const report = await calibrator.status();
        return { ok: true, body: calibrationBody(report, now()) };
      },
    },
    {
      method: "POST",
      path: "calibration",
      handler: async (principal, body) => {
        const decision = body["decision"];
        const threshold = body["threshold"];
        if (
          (decision !== "accept" && decision !== "decline") ||
          typeof threshold !== "number" ||
          !Number.isFinite(threshold)
        ) {
          return {
            ok: false,
            error: "invalid_request",
            message: 'the body must be {"decision": "accept" | "decline", "threshold": number}',
          };
        }
        try {
          const report = await calibrator.decide(decision, threshold);
          // Warn for an accept: from here the detector flags less, and an
          // operator reading the log should not have to infer that.
          log(
            decision === "accept" ? "warn" : "info",
            decision === "accept" ? "fall threshold RAISED" : "fall recalibration declined",
            { uid: principal.uid, offered: threshold, threshold: report.threshold },
          );
          return { ok: true, body: { decided: true, ...calibrationBody(report, now()) } };
        } catch (err) {
          // An answer to a screen that is out of date is a domain outcome:
          // the phone is handed the question as it stands now.
          if (!(err instanceof CalibrationConflict)) throw err;
          const report = await calibrator.status();
          return {
            ok: true,
            body: { decided: false, detail: err.message, ...calibrationBody(report, now()) },
          };
        }
      },
    },
  ];
}

/** The phone's body: snake_case like the other fall routes, every time on this server's clock. */
function calibrationBody(r: CalibrationReport | null, t: number): Record<string, unknown> {
  if (r === null) return { now: t, state: "off" };
  const shift = t - r.now;
  return {
    now: t,
    state: r.state,
    watched_s: r.watchedS,
    needed_s: r.neededS,
    threshold: r.threshold,
    trained_threshold: r.trainedThreshold,
    model: r.model,
    proposal: r.proposal && {
      from: r.proposal.from,
      threshold: r.proposal.threshold,
      watched_s: r.proposal.watchedS,
      allowed: r.proposal.allowed,
      flagged: r.proposal.flagged.map((at) => at + shift),
      flagged_count: r.proposal.flaggedCount,
      sensitivity: { ...r.proposal.sensitivity },
    },
    last: r.last && {
      outcome: r.last.outcome,
      at: r.last.at + shift,
      threshold: r.last.threshold,
      offered: r.last.offered,
      watched_s: r.last.watchedS,
      flagged_count: r.last.flaggedCount,
    },
    problem: r.problem,
  };
}
