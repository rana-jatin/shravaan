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
 * and a row on the phone's Health tab, which reads `GET /api/cap/fall/status`
 * (admitted like the device socket, as the sensors route is). That is a screen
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
 * WHAT THE PHONE GETS is the detector's decision and when it was made: a time
 * per fall, and whether the detector is watching. Not the probability, which
 * stays in the fall service's log (../providers/fall-detector.ts). Falls are
 * kept IN THE PROCESS for a day, like the sensors buffer: a restart forgets
 * them, and they are not a record of anybody.
 *
 * AND, FOR THE LIVE GRAPH, THE LAST LIVE_MS OF IT (`GET /api/cap/fall/live`):
 * total acceleration at 50 Hz, every window scored with its yes or no, and
 * the falls in that span. Still no probability: a window is drawn as flagged
 * or not, which is what the detector decided, and nothing about how sure it
 * was. Fifteen seconds and then gone, so it is a picture of now and never a
 * history of somebody's movement.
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
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { Motion } from "@sp-i/protocol/device.ts";
import type { Log } from "@sp-i/shared/domain/log.ts";
import { redactUrl } from "../domain/url.ts";
import { FallStreamRefused, HttpFallScorer, type FallScorer } from "../providers/fall-detector.ts";
import type { Capability, MotionSource } from "./types.ts";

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
 * What the live graph shows: long enough to hold a fall, the windows that saw
 * it and the 0.5 s the detector waits before scoring, with room either side.
 */
export const LIVE_MS = 15_000;
/** Caps on the live buffer, past LIVE_MS's own: a quarter-second batch each, and the windows over it. */
const MAX_SEGMENTS = Math.ceil(LIVE_MS / 250) * 2;
const MAX_LIVE_WINDOWS = 64;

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
 * `GET /api/cap/fall/live`: the last LIVE_MS, oldest first. Times are epoch
 * ms on this server's clock, which `now` is.
 */
export type FallLive = {
  now: number;
  state: FallDetectorState;
  model: string | null;
  span_ms: number;
  /**
   * Total acceleration in g, one run of values per batch: value k of n was
   * measured at `end - (n - 1 - k) * 1000 / hz`. `restarted` means the
   * detector began again before this batch (a hole in the stream), so the
   * line breaks there.
   */
  trace: { end: number; hz: number; restarted: boolean; values: number[] }[];
  /** Every window scored, and whether it fired. */
  windows: { start: number; end: number; fire: boolean }[];
  falls: { at: number }[];
};

type Segment = FallLive["trace"][number];
type LiveWindow = FallLive["windows"][number];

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
  /** The live graph's last LIVE_MS, oldest first. */
  segments: Segment[];
  windows: LiveWindow[];
};

export type FallForwarder = {
  push(from: MotionSource, batch: Motion): void;
  /** What the phone is shown for this person. */
  status(uid: string): FallStatus;
  /** The live graph's last LIVE_MS for this person. */
  live(uid: string): FallLive;
  /** Resolves once every batch already pushed has been answered. For tests and shutdown. */
  settled(): Promise<void>;
  stop(): void;
};

export function createFallForwarder(deps: {
  scorer: FallScorer;
  log: Log;
  now: () => number;
}): FallForwarder {
  const { scorer, log, now } = deps;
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

  const personFor = (uid: string, t: number): Person => {
    const person = people.get(uid) ?? {
      lastMotionAt: t,
      lastScoredAt: null,
      model: null,
      refused: false,
      falls: [],
      segments: [],
      windows: [],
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
        if (trace !== null && trace.values.length > 0) {
          person.segments.push({
            end: Math.round(at - trace.endAgoS * 1000),
            hz: trace.hz,
            restarted: result.restarted,
            values: trace.values,
          });
        }
        for (const w of result.windows) {
          person.windows.push({
            start: Math.round(at - w.startAgoS * 1000),
            end: Math.round(at - w.endAgoS * 1000),
            fire: w.fire,
          });
        }
        trimLive(person, now());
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
        if (person) {
          person.falls.push(fellAt);
          if (person.falls.length > MAX_FALLS) person.falls.shift();
        }
        log("warn", "FALL detected", {
          uid: s.uid,
          at: new Date(fellAt).toISOString(),
          model: result.model,
          told: "nobody: logged and shown on the phone only (see ai/src/capabilities/fall.ts)",
        });
      }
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

    live(uid) {
      const t = now();
      const person = people.get(uid);
      if (!person) {
        return {
          now: t,
          state: "no_motion",
          model: null,
          span_ms: LIVE_MS,
          trace: [],
          windows: [],
          falls: [],
        };
      }
      trimLive(person, t);
      return {
        now: t,
        state: stateOf(person, t),
        model: person.model,
        span_ms: LIVE_MS,
        trace: person.segments.map((s) => ({ ...s, values: [...s.values] })),
        windows: person.windows.map((w) => ({ ...w })),
        falls: person.falls.filter((at) => t - at <= LIVE_MS).map((at) => ({ at })),
      };
    },

    async settled() {
      await Promise.all([...streams.values()].map((s) => s.tail));
    },

    stop() {
      streams.clear();
      people.clear();
    },
  };
}

/** Forget what has scrolled off the live graph. */
function trimLive(person: Person, t: number): void {
  const from = t - LIVE_MS;
  while (person.segments.length > 0 && (person.segments[0]?.end ?? t) < from) {
    person.segments.shift();
  }
  while (person.windows.length > 0 && (person.windows[0]?.end ?? t) < from) {
    person.windows.shift();
  }
  if (person.segments.length > MAX_SEGMENTS)
    person.segments.splice(0, person.segments.length - MAX_SEGMENTS);
  if (person.windows.length > MAX_LIVE_WINDOWS) {
    person.windows.splice(0, person.windows.length - MAX_LIVE_WINDOWS);
  }
}

export const fallCapability: Capability = {
  name: FALL_CAPABILITY,

  isConfigured: (cfg) => cfg.fallDetector.url !== null,

  register(_registry, { cfg, log, fetch, now }) {
    const url = cfg.fallDetector.url ?? "";
    const forwarder = createFallForwarder({
      scorer: new HttpFallScorer({ url, fetch }),
      log,
      now,
    });

    log("info", "fall detection ARMED", {
      service: redactUrl(url),
      reads: "`motion` from devices that send it (the ESP32), not the Pi, which runs its own",
      // Said at boot because it is the gap an operator would assume was not
      // there: a detector exists, so surely somebody hears about a fall.
      on_a_fall:
        "a log line and a row on the phone's Health tab, nothing else: " +
        "nobody is told and the device does not ask",
      caveat: "validated on SisFall recordings, not on this device",
    });

    return {
      name: FALL_CAPABILITY,
      registered: true,
      tools: [],
      detail: {
        fall_detection: "motion forwarded to the fall service; falls are logged and shown only",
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
          path: "live",
          handler: async (principal) => ({ ok: true, body: forwarder.live(principal.uid) }),
        },
      ],
      dispose: () => forwarder.stop(),
    };
  },
};
