/**
 * Laptop device client — the other half of the slice 1 demo.
 *
 * `src/server.ts` is device-facing, but nothing in this repo has ever been the
 * device. This is that: microphone in, speaker out, speaking the protocol
 * documented at the top of the server.
 *
 *   device -> server   binary  : linear16 PCM @ ASR_SAMPLE_RATE, mono
 *   device -> server   json    : hello { device_token, uid?, sid?, locale_hint?, listen?, voice_id? }
 *                                wake { trigger, phrase?, voice? } | media_ended
 *                                voice_enrolment | voice_forgotten
 *   server -> device   binary  : linear16 PCM @ TTS_SAMPLE_RATE, mono
 *   server -> device   json    : ready | notice | clear_audio | session_closed
 *                                play_media | stop_media | set_media_volume
 *                                listen | sleep | enrol_voice | forget_voice
 *
 * (backend/src/server.ts carries the same list with each message's fields.)
 *
 * `--device-token=` (or DEVICE_TOKEN) is what the safety service returned when
 * a device was paired. A server that requires tokens — every one that is not
 * running with DEV_TRUSTED_UID — opens the session as that device's owner and
 * refuses a hello without one; `--uid` is only believed under DEV_TRUSTED_UID.
 *
 * `--push-to-talk` is the stand-in for a wake word until there is one. It says
 * `listen: "on_wake"` in its hello and sends no audio until Enter is pressed,
 * then streams until the server says `sleep`. Nothing reaches Sarvam before
 * the key — which is the whole point of a wake word, testable today.
 *
 * `--voice=match|nomatch` is the stand-in for speaker verification, the same
 * way: every wake carries that verdict, labelled `model: "stand-in"` so it can
 * never be mistaken for a measured one in the logs. With `nomatch`, the
 * companion still talks and still hears "help", and writes nothing down that
 * ADR 0015 §8 withholds — a confirmation, a reading, a setting, a memory.
 * Only with --push-to-talk, because only a wake carries a verdict.
 *
 * `--wake` is the real thing (ADR 0015 W-2): the wake word and the help
 * phrases, detected here by `python -m pi_client.wake` from the repo's .venv
 * (`--python=` to use another). Nothing is sent until somebody says "Hey
 * Shravaan", or a help phrase, or the server opens the microphone for the
 * answer to a reminder. With a speaker model and an enrolled voice, each wake
 * carries a real verdict (W-3b), and "remember my voice" / "forget my voice"
 * work by voice. If the detector will not load, this says why and streams all
 * day. `--push-to-talk` still works beside it.
 *
 * Audio is moved by ffmpeg (capture) and ffplay (playback) rather than a native
 * binding, so this runs on a stock laptop with no build step.
 *
 * USE HEADPHONES. There is no AEC here — the device half of slice 2 is the part
 * that needs real hardware (docs/04-milestones.md). On open-air playback the bot
 * hears itself; the server's echo guard is a second layer of defence, not a
 * substitute for the first, and it was tuned assuming AEC exists. Testing
 * barge-in on laptop speakers measures the wrong thing.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyGain, rampPerSample, rms } from "../src/audio/gain.ts";
import { WebSocket } from "ws";

type Args = {
  url: string;
  mic: string | null;
  /** Replay an audio file as the microphone, for a turn that repeats exactly. */
  file: string | null;
  fileRate: number;
  uid: string;
  /** The pairing token. Required unless the server runs with DEV_TRUSTED_UID. */
  deviceToken: string | null;
  sid: string | null;
  locale: string | null;
  asrRate: number;
  ttsRate: number;
  frameMs: number;
  /** Turns a YouTube id into a playable URL. See MediaPlayer.playVideo. */
  mediaResolver: string;
  /** Level the music drops to under a voice, 0-100. See DUCKING below. */
  duckVolume: number;
  listDevices: boolean;
  /** Hold the microphone until Enter — the wake word's stand-in. */
  pushToTalk: boolean;
  /** The verdict every wake carries — speaker verification's stand-in. */
  voice: "match" | "nomatch" | null;
  /** Run the wake word and help phrases (pi_client/wake) as a child process. */
  wake: boolean;
  /** The interpreter that has the `pi[wake,voice]` extras installed. */
  python: string;
};

function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string>();
  for (const arg of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (m) flags.set(m[1]!, m[2] ?? "true");
  }
  const num = (name: string, envName: string, fallback: number): number => {
    const raw = flags.get(name) ?? process.env[envName];
    const n = raw ? Number(raw) : fallback;
    if (!Number.isFinite(n)) throw new Error(`--${name} must be a number, got "${raw}"`);
    return n;
  };

  const port = process.env["PORT"]?.trim() || "8080";
  return {
    url: flags.get("url") ?? `ws://127.0.0.1:${port}`,
    duckVolume: Number(flags.get("duck-volume") ?? process.env["MUSIC_DUCK_VOLUME"] ?? 15),
    mediaResolver:
      flags.get("media-resolver") ?? process.env["MEDIA_RESOLVER"] ?? "yt-dlp -f bestaudio -g",
    mic: flags.get("mic") ?? null,
    file: flags.get("file") ?? null,
    // Raw .pcm carries no header, so its rate has to be asserted. Defaults to
    // the TTS rate because the obvious file to replay is something we rendered.
    fileRate: num("file-rate", "TTS_SAMPLE_RATE", 24000),
    uid: flags.get("uid") ?? "laptop-dev",
    deviceToken: flags.get("device-token") ?? (process.env["DEVICE_TOKEN"]?.trim() || null),
    sid: flags.get("sid") ?? null,
    locale: flags.get("locale") ?? null,
    // The rates are the server's, not ours to pick: it decodes what we send at
    // ASR_SAMPLE_RATE and encodes what it sends at TTS_SAMPLE_RATE. Reading the
    // same .env is what keeps the two ends agreeing.
    asrRate: num("asr-rate", "ASR_SAMPLE_RATE", 16000),
    ttsRate: num("tts-rate", "TTS_SAMPLE_RATE", 24000),
    frameMs: num("frame-ms", "DEVICE_FRAME_MS", 80),
    listDevices: flags.has("list-devices"),
    pushToTalk: flags.has("push-to-talk"),
    voice: parseVoiceFlag(flags.get("voice")),
    wake: flags.has("wake"),
    python: flags.get("python") ?? process.env["WAKE_PYTHON"] ?? defaultPython(),
  };
}

function parseVoiceFlag(raw: string | undefined): Args["voice"] {
  if (raw === undefined) return null;
  if (raw === "match" || raw === "nomatch") return raw;
  throw new Error(`--voice must be match or nomatch, got "${raw}"`);
}

function log(msg: string, extra: Record<string, unknown> = {}): void {
  const line = { t: new Date().toISOString(), src: "device", msg, ...extra };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

/** DirectShow names are per-machine and not guessable. Print them, do not assume. */
function listDevices(): void {
  const p = spawn("ffmpeg", [
    "-hide_banner",
    "-list_devices",
    "true",
    "-f",
    "dshow",
    "-i",
    "dummy",
  ]);
  // ffmpeg prints the device list on stderr and always exits non-zero here,
  // because "dummy" is not a real input. Expected, not a failure.
  p.stderr.on("data", (d: Buffer) => process.stderr.write(d));
  p.on("close", () => process.exit(0));
}

class Player {
  readonly #rate: number;
  #proc: ChildProcess | null = null;

  constructor(rate: number) {
    this.#rate = rate;
  }

  write(pcm: Buffer): void {
    if (this.#proc === null) this.#spawn();
    // Write failures are handled on the pipe itself, in #spawn. This callback
    // does not absorb them, whatever it looks like.
    this.#proc?.stdin?.write(pcm, () => {});
  }

  /**
   * Barge-in. Buffered audio lives on the device, so only the device can drop
   * it — killing the player is the bluntest way to do that, and it is honest
   * about the cost: the next chunk pays ffplay's start-up again. Real hardware
   * drops from a ring buffer instead, and this method goes away.
   */
  flush(): void {
    this.#proc?.kill();
    this.#proc = null;
  }

  #spawn(): void {
    const proc = spawn(
      "ffplay",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nodisp",
        "-autoexit",
        // Play what arrives rather than waiting to fill a buffer. The defaults
        // add hundreds of milliseconds to a budget with none to spare
        // (docs/03-latency-budget.md).
        "-probesize",
        "32",
        "-analyzeduration",
        "0",
        "-fflags",
        "nobuffer",
        "-flags",
        "low_delay",
        "-f",
        "s16le",
        "-ar",
        String(this.#rate),
        "-ac",
        "1",
        "-i",
        "pipe:0",
      ],
      { stdio: ["pipe", "ignore", "inherit"] },
    );
    this.#proc = proc;
    proc.on("error", (err) => log("ffplay failed — is ffmpeg on PATH?", { err: err.message }));

    // ⚠ THE BARGE-IN PATH ENDS HERE OR IT ENDS THE PROCESS. flush() kills the
    // player with PCM still queued in this pipe, and those queued writes fail
    // with EPIPE. The callback in write() does NOT swallow that: node invokes
    // it AND emits 'error' on the stream, and an unhandled 'error' event is
    // fatal — measured, twice, as the whole device dying mid-conversation and
    // the server closing the session as device_disconnected.
    proc.stdin?.on("error", () => {});

    // ffplay can also exit on its own: a decode error, or -autoexit. Only
    // flush() ever cleared the field, so without this it keeps pointing at a
    // corpse and every later write walks into the same dead pipe. Guarded on
    // identity because a flush-and-respawn races the old process's exit.
    proc.on("exit", () => {
      if (this.#proc === proc) this.#proc = null;
    });
  }
}

/** Media is decoded to this, scaled, and handed to the player. */
const MEDIA_RATE = 48000;
const MEDIA_CHANNELS = 2;

/**
 * Below this, a stream is considered dead rather than finished. See the exit
 * handler in #attempt for why a duration and not an exit code.
 */
const DEAD_STATION_MS = 4000;

/** Ramp a gain change over this long, so ducking does not click. */
const RAMP_MS = 40;

/**
 * Music playback: decode → GAIN → play, as three stages we control.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY NOT SIMPLY `ffplay -volume`.
 *
 * It used to be exactly that, and the volume was fixed at spawn, because ffplay
 * exposes no runtime volume control under -nodisp. Changing it meant killing
 * the process and starting again: about a second of silence, and for live radio
 * a jump back to the live edge.
 *
 * That is survivable for "turn it down", which happens once. It is NOT
 * survivable for DUCKING, which has to happen at the start of every single
 * thing the user says. Restarting the stream per utterance would make the music
 * unlistenable — so ducking was never built, and the result is the bug this
 * replaces: with the music at any real volume, the microphone hears the speaker
 * rather than the person, the ASR never reports speech, and the companion
 * appears to have stopped listening.
 *
 * So ffmpeg decodes to raw PCM, WE multiply the samples, and ffplay plays the
 * result. Volume becomes a number in this process — instant, sample-accurate,
 * no restart and no lost audio. mpv with --input-ipc-server is the other
 * answer; this one needs nothing that is not already installed for the mic.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Still a SECOND player, separate from `Player`. That one is a PCM sink tuned
 * for minimum latency because it carries speech; this one is left to run for
 * four minutes. Sharing a process would mean either the song's buffering
 * applies to speech, or every reply kills the music.
 */
class MediaPlayer {
  #decoder: ChildProcess | null = null;
  #sink: ChildProcess | null = null;
  /** Told when playback ends on its own, so the server can leave media mode. */
  onEnded: (() => void) | null = null;
  /** Rejects a late exit from a player we already replaced. */
  #generation = 0;
  #resolverCmd: string;

  /** What the user asked for, 0-100. Ducking never overwrites this. */
  #volume = 100;
  /** Where the gain is heading, and where it is now. Ramped between samples. */
  #targetGain = 1;
  #gain = 1;
  #ducked = false;
  readonly #duckLevel: number;

  constructor(resolverCmd: string, duckLevel = 20) {
    this.#resolverCmd = resolverCmd;
    this.#duckLevel = duckLevel;
  }

  get playing(): boolean {
    return this.#decoder !== null;
  }

  get ducked(): boolean {
    return this.#ducked;
  }

  /** Radio: try each URL until one plays. */
  playUrls(urls: string[], title: string, volume = 100): void {
    this.stop("replaced");
    this.#resetVolume(volume);
    const generation = ++this.#generation;
    this.#attempt(urls, 0, title, generation);
  }

  #resetVolume(volume: number): void {
    this.#volume = Math.max(0, Math.min(100, volume));
    this.#ducked = false;
    this.#targetGain = this.#volume / 100;
    this.#gain = this.#targetGain; // no ramp into a fresh stream
  }

  #attempt(urls: string[], index: number, title: string, generation: number): void {
    if (generation !== this.#generation) return;
    const url = urls[index];
    if (url === undefined) {
      log("every station URL failed", { title, tried: urls.length });
      this.onEnded?.();
      return;
    }

    const startedAt = Date.now();
    log("playing", { title, url: url.slice(0, 60), attempt: index + 1, volume: this.#volume });

    // Stage 1: decode anything to raw PCM. The reconnect flags belong here and
    // not on the sink, because this is the stage that touches the network.
    const decoder = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-reconnect",
        "1",
        "-reconnect_streamed",
        "1",
        "-reconnect_delay_max",
        "5",
        "-i",
        url,
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "-ar",
        String(MEDIA_RATE),
        "-ac",
        String(MEDIA_CHANNELS),
        "-",
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );

    // Stage 3: a dumb sink. No decoding, no network, nothing that can stall.
    const sink = spawn(
      "ffplay",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nodisp",
        "-autoexit",
        "-f",
        "s16le",
        "-ar",
        String(MEDIA_RATE),
        "-ac",
        String(MEDIA_CHANNELS),
        "-i",
        "pipe:0",
      ],
      { stdio: ["pipe", "ignore", "inherit"] },
    );

    this.#decoder = decoder;
    this.#sink = sink;

    // Stage 2: us. The whole point of the pipeline.
    decoder.stdout?.on("data", (chunk: Buffer) => {
      if (generation !== this.#generation) return;
      const ok = sink.stdin?.write(this.#applyGain(chunk));
      // Backpressure: ffplay's buffer is full, so stop reading until it drains.
      // Without this the decoder races ahead of playback and memory grows for
      // the length of the song.
      if (ok === false) {
        decoder.stdout?.pause();
        sink.stdin?.once("drain", () => decoder.stdout?.resume());
      }
    });

    decoder.on("error", (err) => log("ffmpeg failed — is it on PATH?", { err: err.message }));
    sink.on("error", (err) => log("ffplay failed — is it on PATH?", { err: err.message }));
    // A closed pipe when the sink goes first must not crash the device; the
    // decoder's exit is the authority on whether the song ended.
    sink.stdin?.on("error", () => {});

    decoder.on("exit", (code) => {
      if (generation !== this.#generation) return;
      this.#decoder = null;
      try {
        sink.stdin?.end();
      } catch {
        // Already gone.
      }
      const livedMs = Date.now() - startedAt;

      // ⚠ DURATION, NOT EXIT CODE. A dead URL exits 0 with nothing played —
      // measured: an unresolvable host, and an HTML page served instead of
      // audio, both did. Keying the fallback on the exit code meant it never
      // fired, and the first broken station silently ended playback.
      if (livedMs < DEAD_STATION_MS) {
        log("station failed, trying the next", { title, code, livedMs });
        this.#attempt(urls, index + 1, title, generation);
        return;
      }
      log("media ended", { title, livedMs });
      // MUST reach the server. It holds a media flag that gates listening, and
      // a stream that dies without saying so leaves the session deaf.
      this.onEnded?.();
    });
  }

  /**
   * Scale one buffer toward the target gain, keeping the ramp position.
   *
   * The maths is in src/audio/gain.ts so it can be tested — a fault here is
   * silence, or a crack at full scale played next to somebody's ear.
   */
  #applyGain(chunk: Buffer): Buffer {
    const { out, gain } = applyGain(
      chunk,
      this.#gain,
      this.#targetGain,
      rampPerSample(RAMP_MS, MEDIA_RATE, MEDIA_CHANNELS),
    );
    this.#gain = gain;
    return out;
  }

  /**
   * YouTube: a video id is not a playable URL, so an external resolver turns it
   * into one. Kept as a COMMAND rather than built in, because how a device
   * obtains that audio is exactly the decision that should stay swappable — an
   * official embedded player, or a licensed source, replaces this one string.
   */
  playVideo(videoId: string, title: string, volume = 100): void {
    this.stop("replaced");
    this.#resetVolume(volume);
    const generation = ++this.#generation;

    const [cmd, ...rest] = this.#resolverCmd.split(" ");
    if (!cmd) {
      log("no media resolver configured — cannot play a video", { videoId });
      return;
    }
    const resolver = spawn(cmd, [...rest, `https://www.youtube.com/watch?v=${videoId}`], {
      stdio: ["ignore", "pipe", "inherit"],
    });

    let out = "";
    resolver.stdout?.on("data", (c: Buffer) => (out += c.toString()));
    resolver.on("error", (err) =>
      log("media resolver failed to start", {
        cmd,
        err: err.message,
        hint: "install it, or pass --media-resolver",
      }),
    );
    resolver.on("exit", (code) => {
      if (generation !== this.#generation) return;
      const url = out.trim().split("\n")[0] ?? "";
      if (code !== 0 || url === "") {
        log("could not resolve a playable URL", { videoId, code });
        return;
      }
      this.#attempt([url], 0, title, generation);
    });
  }

  /**
   * What the user asked for. Instant now: no restart, no gap, no lost audio.
   *
   * If the stream is currently ducked the new level is remembered and takes
   * effect when the duck lifts, so "turn it up" mid-sentence does not shout
   * over the sentence that asked for it.
   */
  setVolume(volume: number): void {
    this.#volume = Math.max(0, Math.min(100, volume));
    if (!this.#ducked) this.#targetGain = this.#volume / 100;
    log("volume changed", { volume: this.#volume, ducked: this.#ducked });
  }

  /**
   * Drop under a voice, and come back after it.
   *
   * This is the whole reason for the pipeline above. It runs at the start of
   * every utterance, so it has to be free — a number changing, not a process
   * restarting.
   */
  duck(): void {
    if (this.#ducked || !this.playing) return;
    this.#ducked = true;
    this.#targetGain = this.#duckLevel / 100;
  }

  unduck(): void {
    if (!this.#ducked) return;
    this.#ducked = false;
    this.#targetGain = this.#volume / 100;
  }

  stop(reason: string): void {
    if (!this.#decoder && !this.#sink) return;
    // Invalidate first: the exit handler must not treat a deliberate kill as a
    // dead station and start walking the fallback list.
    this.#generation++;
    this.#decoder?.kill();
    this.#sink?.kill();
    this.#decoder = null;
    this.#sink = null;
    this.#ducked = false;
    log("media stopped", { reason });
  }
}

/** What the wake engine reports, one JSON object per line on its stdout. */
type WakeEvent =
  | {
      type: "ready";
      phrases: Array<{ name: string; say: string; threshold: number }>;
      voice: WakeVoice;
    }
  | { type: "unavailable"; reason: string }
  | {
      type: "wake";
      phrase: string;
      score: number;
      send_from: number;
      voice: unknown;
      /** A help phrase on the same words: send_from is the help pre-roll. */
      with_help: boolean;
    }
  | {
      type: "help";
      phrase: string;
      score: number;
      send_from: number;
      /** Where the help head peaked. Already sent means already heard. */
      peak: number;
    }
  | { type: "enrol_take"; n: number; of: number }
  | { type: "enrolled"; takes: number; weakest_take: number }
  | { type: "enrol_failed"; reason: string; takes: number }
  | { type: "forgotten"; existed: boolean; verifies: boolean }
  | { type: "error"; msg: string };

type WakeVoice = { on: true; enrolled: boolean; model: string } | { on: false; why: string };

/** Frames kept for a wake to send from: a help pre-roll and a detection's lag. */
const WAKE_RING_FRAMES = 60;

/**
 * Which frames went to the server: stretches [start, end), newest last, with
 * no end while the stream is open. A help whose peak is in one was heard, and
 * is not sent again — see "A HELP THE SERVER ALREADY HEARD" in
 * pi/pi_client/wake/gate.py, which this follows.
 */
class SentFrames {
  static readonly KEEP = 8;
  readonly #spans: Array<[number, number | null]> = [];

  opened(start: number): void {
    this.#spans.push([start, null]);
    if (this.#spans.length > SentFrames.KEEP) this.#spans.shift();
  }

  closed(end: number): void {
    const last = this.#spans.at(-1);
    if (last && last[1] === null) last[1] = end;
  }

  has(index: number): boolean {
    return this.#spans.some(([s, e]) => s <= index && (e === null || index < e));
  }
}

/**
 * The wake word, as a child process: `python -m pi_client.wake` (ADR 0015 §6).
 *
 * The same engine the Pi client runs in-process, driven the way this client
 * already drives ffmpeg and ffplay: audio in on stdin, events out on stdout.
 * No native binding, no build step. Its stdin is framed, because it carries
 * two things — a tag byte ("A" audio, "C" control), a 4-byte big-endian
 * length, and the bytes. pi/pi_client/wake/__main__.py documents both ends.
 *
 * FRAMES ARE NUMBERED, NOT RETURNED. Frame n is the n-th frame written to the
 * child, and a detection names the frame to send from. This side keeps its own
 * copy of the last few seconds (the ring), so no audio comes back up the pipe.
 * pi/pi_client/wake/gate.py is the same logic in Python, and is the one with
 * the tests.
 */
class WakeChild {
  readonly #proc: ChildProcess;
  readonly #ring: Buffer[] = [];
  #next = 0;
  #pending = "";
  onEvent: (e: WakeEvent) => void = () => {};
  /** The child died or reported an error: the device must fail open. */
  onDown: (why: string) => void = () => {};
  #down = false;

  private constructor(proc: ChildProcess) {
    this.#proc = proc;
  }

  /** Resolves once the engine is ready, or with why it is not. */
  static start(
    python: string,
  ): Promise<{ child: WakeChild; ready: WakeEvent & { type: "ready" } } | { why: string }> {
    const piDir = fileURLToPath(new URL("../../pi/", import.meta.url));
    const proc = spawn(python, ["-m", "pi_client.wake"], {
      cwd: piDir,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const child = new WakeChild(proc);
    return new Promise((resolve) => {
      let settled = false;
      const settle = (v: Parameters<typeof resolve>[0]) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      // Loading openWakeWord and the speaker model takes seconds; fetching the
      // feature models on a first run takes longer. Past this, stream all day.
      const timer = setTimeout(() => {
        proc.kill();
        settle({ why: "the wake engine did not start within 90 s" });
      }, 90_000);
      proc.on("error", (err) => {
        clearTimeout(timer);
        settle({ why: `could not run ${python}: ${err.message}` });
      });
      proc.stdin?.on("error", () => {});
      proc.on("exit", (code) => {
        clearTimeout(timer);
        settle({ why: `the wake engine exited (${code}) before it was ready` });
        child.#fail(`the wake engine exited (${code})`);
      });
      child.onEvent = (e) => {
        if (e.type === "ready") {
          clearTimeout(timer);
          child.onEvent = () => {};
          settle({ child, ready: e });
        } else if (e.type === "unavailable") {
          clearTimeout(timer);
          settle({ why: e.reason });
        }
      };
      proc.stdout?.setEncoding("utf8");
      proc.stdout?.on("data", (chunk: string) => child.#read(chunk));
    });
  }

  #read(chunk: string): void {
    this.#pending += chunk;
    let nl: number;
    while ((nl = this.#pending.indexOf("\n")) >= 0) {
      const line = this.#pending.slice(0, nl).trim();
      this.#pending = this.#pending.slice(nl + 1);
      if (line === "") continue;
      let e: WakeEvent;
      try {
        e = JSON.parse(line) as WakeEvent;
      } catch {
        log("wake engine printed something that is not JSON", { line: line.slice(0, 120) });
        continue;
      }
      if (e.type === "error") this.#fail(e.msg);
      else this.onEvent(e);
    }
  }

  #fail(why: string): void {
    if (this.#down) return;
    this.#down = true;
    this.onDown(why);
  }

  get down(): boolean {
    return this.#down;
  }

  /** Write one microphone frame, and keep it under its number. */
  feed(frame: Buffer): void {
    this.#ring.push(frame);
    if (this.#ring.length > WAKE_RING_FRAMES) this.#ring.shift();
    this.#next += 1;
    this.#write("A", frame);
  }

  /** The number the next frame fed will have. */
  get next(): number {
    return this.#next;
  }

  /** Frames from `index` up to the newest, clamped to what is kept. */
  since(index: number): Buffer[] {
    const oldest = this.#next - this.#ring.length;
    return this.#ring.slice(Math.max(0, index - oldest));
  }

  control(msg: Record<string, unknown>): void {
    this.#write("C", Buffer.from(JSON.stringify(msg)));
  }

  #write(tag: "A" | "C", body: Buffer): void {
    if (this.#down || !this.#proc.stdin?.writable) return;
    const head = Buffer.alloc(5);
    head.write(tag, 0, "ascii");
    head.writeUInt32BE(body.length, 1);
    this.#proc.stdin.write(Buffer.concat([head, body]));
  }

  kill(): void {
    this.#down = true;
    this.#proc.kill();
  }
}

/** The repo's .venv, where pi/README.md installs the device package. */
function defaultPython(): string {
  const exe = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";
  return fileURLToPath(new URL(`../../.venv/${exe}`, import.meta.url));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.listDevices) return listDevices();

  // The wake engine loads BEFORE the socket opens, because the hello says
  // whether this device waits for a wake. One that cannot load says why and
  // streams all day — ADR 0015 §5: help wins over "nothing leaves the house".
  let wake: WakeChild | null = null;
  let wakeSay: string | null = null;
  let wakeVoice: WakeVoice | null = null;
  if (args.wake) {
    if (args.asrRate !== 16000 || args.frameMs !== 80) {
      log("WAKE WORD OFF — streaming everything", {
        why: `the detector needs 16000 Hz in 80 ms frames, not ${args.asrRate} Hz in ${args.frameMs} ms`,
      });
    } else {
      log("loading the wake word", { python: args.python });
      const started = await WakeChild.start(args.python);
      if ("why" in started) {
        log("WAKE WORD OFF — streaming everything, as before", { why: started.why });
      } else {
        wake = started.child;
        wakeSay = started.ready.phrases[0]?.say ?? null;
        wakeVoice = started.ready.voice;
        log("wake word ON — nothing is sent until the phrase", {
          phrases: started.ready.phrases.map((p) => `${p.say} (${p.threshold})`),
          voice: wakeVoice,
        });
      }
    }
  }
  const gated = args.pushToTalk || wake !== null;

  const bytesPerFrame = Math.round((args.asrRate * 2 * args.frameMs) / 1000);
  const player = new Player(args.ttsRate);
  const media = new MediaPlayer(args.mediaResolver, args.duckVolume);
  // Playback ending is a fact only the device has. Without it the server never
  // leaves media mode and stops answering the user entirely.
  media.onEnded = () => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "media_ended" }));
  };

  // ───────────────────────────────────────────────────────────────────────────
  // DUCKING — why this lives on the DEVICE and not on the server.
  //
  // The bug it fixes: with the music at any real volume, the microphone hears
  // the loudspeaker rather than the person. Sarvam's VAD never reports speech,
  // no transcript is ever produced, and the companion looks like it has stopped
  // listening. Turning the music down by hand fixes it, which is not a fix.
  //
  // The server cannot solve this, and not because of latency. It is a
  // CHICKEN-AND-EGG: the server only learns that someone is speaking from the
  // ASR, and the ASR is the thing that cannot hear them. Whatever the round
  // trip cost, the trigger never arrives.
  //
  // The device can, because it knows something the server does not — what it is
  // playing. Music through a loudspeaker is a fairly steady level at the mic;
  // a person talking near the mic is a RISE above it. So we track the quiet
  // baseline and duck on the rise, which is a far more sensitive test than "is
  // this speech", and it is the only one available before the ASR can hear.
  //
  // Both voices duck the music: the user's, so they can be heard, and the
  // companion's own, so its reply can be heard. At volume 55 the second was
  // just as broken as the first — the reply was being spoken underneath the
  // song.
  // ───────────────────────────────────────────────────────────────────────────

  /** How long the music stays down after the last sign of a voice. */
  const DUCK_HOLD_MS = 1200;
  /** Longer after our own speech: TTS arrives in bursts with gaps between. */
  const TTS_DUCK_HOLD_MS = 1500;
  /** Mic energy this far above the quiet baseline is taken as a voice. */
  const SPEECH_RISE = 2.2;
  /** Absolute floor, so room noise in a silent room can never trigger. */
  const SPEECH_FLOOR_RMS = 260;
  /** Baseline follows the music slowly, so a voice cannot drag it upward. */
  const BASELINE_ALPHA = 0.02;

  let unduckTimer: NodeJS.Timeout | null = null;
  const duckFor = (ms: number): void => {
    if (!media.playing) return;
    media.duck();
    if (unduckTimer) clearTimeout(unduckTimer);
    unduckTimer = setTimeout(() => {
      media.unduck();
      unduckTimer = null;
    }, ms);
  };

  let baselineRms = 0;

  /** Called for every mic frame while media plays. */
  const watchForVoice = (frame: Buffer): void => {
    if (!media.playing) {
      baselineRms = 0;
      return;
    }
    const level = rms(frame);
    if (baselineRms === 0) {
      baselineRms = level;
      return;
    }
    const speaking = level > SPEECH_FLOOR_RMS && level > baselineRms * SPEECH_RISE;
    if (speaking) {
      duckFor(DUCK_HOLD_MS);
      // Do NOT fold a voice into the baseline — that is how a ducking gate
      // slowly deafens itself over a long conversation.
      return;
    }
    baselineRms += (level - baselineRms) * BASELINE_ALPHA;
  };
  const ws = new WebSocket(args.url);
  let mic: ChildProcess | null = null;

  // THE GATE. Every mic frame is still captured, watched for ducking and fed to
  // the wake engine — all local — but none is SENT while this is shut. Always
  // open without --push-to-talk or --wake, which is every run of this client
  // before either flag existed. With them, Enter or the phrase opens it, and
  // after that the server's word is final: `listen` opens, `sleep` shuts (see
  // the protocol note at the top of server.ts). pi/pi_client/wake/gate.py is
  // the same gate, with the tests.
  let micOpen = !gated;
  /** The wake engine died: open for good, and answer every sleep with a wake. */
  let detectorDown = false;
  let enrolling = false;
  const sent = new SentFrames();

  const shutdown = (reason: string): void => {
    log("shutting down", { reason });
    wake?.kill();
    mic?.kill();
    player.flush();
    if (ws.readyState === ws.OPEN) ws.close();
    setTimeout(() => process.exit(0), 100).unref();
  };

  ws.on("open", () => {
    log("connected", { url: args.url });
    if (args.voice && !args.pushToTalk) {
      log("--voice does nothing without --push-to-talk: only a wake carries a verdict");
    }
    if (!args.deviceToken) {
      log("no device token — the server will refuse this device unless it runs DEV_TRUSTED_UID");
    }
    ws.send(
      JSON.stringify({
        type: "hello",
        ...(args.deviceToken ? { device_token: args.deviceToken } : {}),
        uid: args.uid,
        // Reconnecting with a previous sid resumes that thread if the idle
        // window has not lapsed — the continuity slice 4 built.
        ...(args.sid ? { sid: args.sid } : {}),
        ...(args.locale ? { locale_hint: args.locale } : {}),
        ...(gated ? { listen: "on_wake" } : {}),
        // Only a device that can verify says so; the server offers "remember
        // my voice" to nobody else.
        ...(wake && wakeVoice?.on
          ? { voice_id: { enrolled: wakeVoice.enrolled, phrase: wakeSay } }
          : {}),
      }),
    );

    if (wake) {
      const w = wake;
      const send = (m: Record<string, unknown>): void => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
      };
      // A detection arrives a few frames after the frame it names; every frame
      // since then is in the ring and none of it was sent, because the gate
      // was shut. So: the message, the backlog, then live.
      const openFrom = (m: Record<string, unknown>, from: number): void => {
        send(m);
        const backlog = w.since(from);
        if (ws.readyState === ws.OPEN) for (const f of backlog) ws.send(f, { binary: true });
        sent.opened(w.next - backlog.length);
        micOpen = true;
      };
      w.onEvent = (e) => {
        switch (e.type) {
          case "wake": {
            const m = {
              type: "wake",
              trigger: "wake_word",
              phrase: e.phrase,
              ...(e.voice ? { voice: e.voice } : {}),
            };
            if (!micOpen) {
              openFrom(m, e.send_from);
              log("woken — speak now", {
                phrase: e.phrase,
                score: e.score,
                voice: e.voice,
                with_help: e.with_help,
              });
            } else if (e.voice) {
              // Already streaming; the wake still says whose voice it was.
              send(m);
            }
            break;
          }
          case "help":
            if (micOpen) break;
            if (sent.has(e.peak)) {
              log("help phrase already sent — the server heard it", { score: e.score });
              break;
            }
            if (enrolling) {
              // The stream is opening, so the takes would be streamed.
              enrolling = false;
              w.control({ type: "cancel_enrolment", reason: "help" });
            }
            openFrom({ type: "wake", trigger: "help_phrase", phrase: e.phrase }, e.send_from);
            log("help phrase heard — opening the stream", { phrase: e.phrase, score: e.score });
            break;
          case "enrol_take":
            send({ type: "voice_enrolment", status: "take", n: e.n, of: e.of });
            log(`enrolment: take ${e.n} of ${e.of}`);
            break;
          case "enrolled":
            enrolling = false;
            send({
              type: "voice_enrolment",
              status: "done",
              takes: e.takes,
              weakest_take: e.weakest_take,
            });
            log("voice enrolled", { takes: e.takes, weakest_take: e.weakest_take });
            break;
          case "enrol_failed":
            enrolling = false;
            send({ type: "voice_enrolment", status: "failed", reason: e.reason, takes: e.takes });
            log("enrolment failed", { reason: e.reason, takes: e.takes });
            break;
          case "forgotten":
            send({ type: "voice_forgotten", existed: e.existed, verifies: e.verifies });
            log("voiceprint deleted", { existed: e.existed });
            break;
        }
      };
      w.onDown = (why) => {
        log("WAKE DETECTOR FAILED — streaming everything so help is still heard", { why });
        detectorDown = true;
        if (!micOpen) send({ type: "wake", trigger: "detector_down" });
        micOpen = true;
      };
    }

    if (args.pushToTalk) {
      // Any line on stdin is the key. The wake goes out BEFORE the gate opens —
      // the socket is ordered, so the server hears "woken" before the first
      // frame of what the person says next, and holds that frame while its ASR
      // connects rather than dropping it.
      process.stdin.on("data", () => {
        if (micOpen || ws.readyState !== ws.OPEN) return;
        ws.send(
          JSON.stringify({
            type: "wake",
            trigger: "push_to_talk",
            ...(args.voice
              ? {
                  voice: {
                    match: args.voice === "match",
                    score: args.voice === "match" ? 1 : 0,
                    model: "stand-in",
                  },
                }
              : {}),
          }),
        );
        micOpen = true;
        log("microphone open — speak now");
      });
    }

    // Either a real microphone, or a file replayed in its place. The file path
    // exists so a turn can be repeated exactly: the same utterance, the same
    // timings, every run. `-re` paces it at wall-clock speed, because feeding a
    // VAD three seconds of speech in one burst tells you nothing about how the
    // VAD behaves on speech.
    // A file ends the instant the speech does. Sarvam's VAD closes an utterance
    // on silence_duration_ms of SILENCE, not on the audio stopping, so an
    // unpadded replay produces endless partials and no final — the turn never
    // completes. A real microphone always keeps sending; `apad` emulates that.
    const filePad = ["-af", "apad=pad_dur=2"];
    const input = args.file
      ? [
          "-re",
          "-f",
          "s16le",
          "-ar",
          String(args.fileRate),
          "-ac",
          "1",
          "-i",
          args.file,
          ...filePad,
        ]
      : [
          "-f",
          "dshow",
          // dshow's default capture buffer is a latency floor we would never
          // see in the budget, because it is spent before our first line of code.
          "-audio_buffer_size",
          "50",
          "-i",
          `audio=${args.mic ?? "default"}`,
        ];

    mic = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        ...input,
        "-ac",
        "1",
        "-ar",
        String(args.asrRate),
        "-acodec",
        "pcm_s16le",
        "-f",
        "s16le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    mic.on("error", (err) => log("ffmpeg failed — is ffmpeg on PATH?", { err: err.message }));
    mic.on("close", (code) => {
      if (code !== 0) {
        log("microphone capture stopped", {
          code,
          hint: 'run with --list-devices, then pass --mic="<name>"',
        });
      }
    });

    // The server expects DEVICE_FRAME_MS frames. ffmpeg hands us whatever the
    // pipe happens to deliver, so re-cut it: an ASR socket fed ragged frames
    // reports timings that belong to the pipe, not to the speaker.
    let pending: Buffer = Buffer.alloc(0);
    mic.stdout?.on("data", (chunk: Buffer) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      while (pending.length >= bytesPerFrame) {
        const frame = pending.subarray(0, bytesPerFrame);
        pending = pending.subarray(bytesPerFrame);
        // Before sending, not after: ducking has to start while the user is
        // still speaking, or the rest of the sentence is lost too.
        watchForVoice(frame);
        // The engine hears every frame, sent or not: it cannot hear the phrase
        // in a room it is not listening to.
        if (wake && !wake.down) wake.feed(frame);
        if (micOpen && ws.readyState === ws.OPEN) ws.send(frame, { binary: true });
      }
    });

    log(
      wake
        ? `microphone held — say "${wakeSay ?? "the wake phrase"}", and use headphones`
        : args.pushToTalk
          ? "microphone held — press Enter to talk, and use headphones"
          : args.file
            ? "replaying file as microphone"
            : "listening — speak when ready, and use headphones",
      {
        source: args.file ?? `mic: ${args.mic ?? "default"}`,
        frame_bytes: bytesPerFrame,
        asr_rate: args.asrRate,
        tts_rate: args.ttsRate,
      },
    );
  });

  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      // Our own voice ducks the music too. Without this the reply is spoken
      // underneath the song and the user hears neither properly.
      duckFor(TTS_DUCK_HOLD_MS);
      // So the companion saying "Shravan" through the speaker is not a wake.
      wake?.control({ type: "playback", bytes: data.length, rate: args.ttsRate });
      player.write(data);
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      log("server sent a non-JSON control frame");
      return;
    }
    switch (msg["type"]) {
      case "clear_audio":
        // Speech only. A barge-in interrupts the REPLY, not the music — the
        // user talking over a song is not asking for the song to stop, and the
        // server sends stop_media when they actually are.
        player.flush();
        wake?.control({ type: "playback_cleared" });
        log("barge-in — playback dropped");
        break;
      case "play_media": {
        const title = String(msg["title"] ?? "music");
        const volume = Number(msg["volume"] ?? 100);
        if (msg["source"] === "radio") {
          media.playUrls((msg["urls"] as string[]) ?? [], title, volume);
        } else if (msg["source"] === "youtube") {
          media.playVideo(String(msg["video_id"] ?? ""), title, volume);
        } else {
          log("unknown media source", { source: msg["source"] });
        }
        break;
      }
      case "set_media_volume":
        media.setVolume(Number(msg["volume"] ?? 100));
        break;
      case "stop_media":
        media.stop("server_asked");
        break;
      case "ready":
        // Worth printing: passing it back as --sid is how resume gets tested.
        log("session ready", { sid: msg["sid"] });
        break;
      case "notice":
        log("notice", { key: msg["key"], language: msg["language"] });
        break;
      // Sent only to a device that asked for `listen: "on_wake"`. The server's
      // word is final either way: a `listen` after a reminder is how the answer
      // gets heard without anybody pressing anything.
      case "listen":
        if (!micOpen) {
          log("microphone open — the server is listening");
          if (wake) sent.opened(wake.next);
        }
        micOpen = true;
        if (enrolling) {
          // The conversation took the microphone back: the takes would now be
          // streamed, so stop taking them.
          wake?.control({ type: "cancel_enrolment", reason: "interrupted" });
        }
        break;
      case "sleep":
        if (!gated) break;
        if (detectorDown) {
          log("asked to sleep with the detector down — waking straight back up");
          ws.send(JSON.stringify({ type: "wake", trigger: "detector_down" }));
          break;
        }
        if (micOpen && wake) sent.closed(wake.next);
        micOpen = false;
        log(
          wake
            ? `microphone held — say "${wakeSay ?? "the wake phrase"}"`
            : "microphone held — press Enter to talk",
        );
        break;
      // Spoken enrolment (ADR 0015 W-3b). The voiceprint is made here and kept
      // here; only "done" or "failed" goes back.
      case "enrol_voice":
        if (wake && !wake.down) {
          enrolling = true;
          wake.control({ type: "enrol", takes: Number(msg["takes"] ?? 3) });
          log(
            `enrolling — say "${wakeSay ?? "the wake phrase"}" ${Number(msg["takes"] ?? 3)} times`,
          );
        } else {
          ws.send(
            JSON.stringify({
              type: "voice_enrolment",
              status: "failed",
              reason: "no_detector",
              takes: 0,
            }),
          );
        }
        break;
      case "forget_voice":
        if (wake && !wake.down) wake.control({ type: "forget" });
        else ws.send(JSON.stringify({ type: "voice_forgotten", existed: false, verifies: false }));
        break;
      case "session_closed":
        log("session closed by server", { reason: msg["reason"] });
        media.stop("session_closed");
        shutdown("session_closed");
        break;
      default:
        log("unhandled control message", { type: msg["type"] });
    }
  });

  ws.on("close", () => shutdown("socket_closed"));
  ws.on("error", (err: Error) => log("socket error", { err: err.message }));
  process.on("SIGINT", () => shutdown("sigint"));
}

main().catch((err: unknown) => {
  log("device client failed", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
