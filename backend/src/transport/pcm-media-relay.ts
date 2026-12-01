/**
 * Radio for a device that cannot decode it.
 *
 * `play_media` hands a device URLs and trusts it to fetch and decode them (the
 * browser, the Pi and the laptop client do). The ESP32 has no MP3 decoder, so
 * it used to drop the message and stay silent. A device that says
 * `media: "pcm"` in its hello is served here instead: ffmpeg pulls the station,
 * converts it to 24 kHz mono linear16, and the bytes go down the device socket
 * as binary frames, exactly as a spoken reply does. The device already plays
 * those, and it never has to know the difference.
 *
 * THE PCM IS PACED HERE. ffmpeg decodes far faster than real time; written to
 * the socket as it comes, a four-minute stream would be a four-minute burst
 * into a device that holds 0.7 s. So frames are sent against a clock, at most
 * AHEAD_BYTES (0.4 s) in front of what the speaker has played, and ffmpeg's
 * pipe is paused in between so TCP's own backpressure does the rest. If the
 * station stalls and the clock runs ahead of the bytes, the clock is moved back
 * rather than letting a burst "catch up" and overrun the device.
 *
 * This is transport, not product: it does not decide what plays. It carries
 * out the same three frames (`play_media`, `stop_media`, `set_media_volume`)
 * the session already sends, and reports back the one thing a session needs,
 * that the stream is over (`onEnded`, a device's `media_ended`). Without that
 * report the session would go deaf, see media-controller.ts.
 *
 * The frames themselves are still forwarded to the device, URLs and all. It
 * ignores the URLs and uses the frames only to know that what it is playing is
 * music, so the microphone stays open and "stop" can be heard.
 *
 * Radio only. A YouTube track needs the id resolved to a stream URL by a
 * command the DEVICE runs (MUSIC_YT_COMMAND), which the server does not have.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { ServerToDevice } from "@sp-i/protocol/device.ts";
import type { Log } from "@sp-i/shared/domain/log.ts";

/** 24 kHz, 16-bit, mono. */
const BYTES_PER_SECOND = 48_000;
/** 100 ms. */
const CHUNK_BYTES = 4_800;
/** How far in front of the speaker the socket may be. The device holds 0.7 s. */
const AHEAD_BYTES = 19_200;

export type SpawnFfmpeg = (path: string, args: string[]) => ChildProcess;

export type PcmMediaRelayDeps = {
  log: Log;
  ffmpegPath: string;
  sendAudio: (pcm: Buffer) => void;
  sendControl: (msg: ServerToDevice) => void;
  /** The stream is over on its own: every URL failed, or the station ended. */
  onEnded: () => void;
  /** A test hands in a fake. */
  spawnFfmpeg?: SpawnFfmpeg;
  now?: () => number;
};

export type PcmMediaRelay = {
  /** Act on a frame the session is sending the device. Other frames are ignored. */
  handle(msg: ServerToDevice): void;
  /** The connection is gone. */
  close(): void;
};

type Run = {
  proc: ChildProcess;
  stopped: boolean;
  done: boolean;
  gotAudio: boolean;
  pending: Buffer;
  sent: number;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};

const defaultSpawn: SpawnFfmpeg = (path, args) =>
  spawn(path, args, { stdio: ["ignore", "pipe", "ignore"] });

/** Scale linear16 samples by `gain`, clamped. Returns a copy; the input is not touched. */
export function applyGain(pcm: Buffer, gain: number): Buffer {
  const out = Buffer.from(pcm);
  if (gain === 1) return out;
  for (let i = 0; i + 1 < out.length; i += 2) {
    const v = Math.round(out.readInt16LE(i) * gain);
    out.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, i);
  }
  return out;
}

export function createPcmMediaRelay(d: PcmMediaRelayDeps): PcmMediaRelay {
  const spawnFfmpeg = d.spawnFfmpeg ?? defaultSpawn;
  const now = d.now ?? Date.now;
  let run: Run | null = null;
  let volume = 70;

  function halt(): boolean {
    const r = run;
    if (!r) return false;
    run = null;
    r.stopped = true;
    if (r.timer) clearTimeout(r.timer);
    r.proc.stdout?.pause();
    r.proc.kill();
    return true;
  }

  /** The stream ended without anybody asking. Tell the device, and the session. */
  function ended(): void {
    run = null;
    d.sendControl({ type: "stop_media" });
    d.onEnded();
  }

  function pump(r: Run): void {
    if (r.stopped || run !== r) return;
    while (r.pending.length >= CHUNK_BYTES) {
      let played = ((now() - r.startedAt) / 1000) * BYTES_PER_SECOND;
      if (played > r.sent) {
        // Starved: the station was slow. Never burst to make it up.
        r.startedAt = now() - (r.sent / BYTES_PER_SECOND) * 1000;
        played = r.sent;
      }
      const ahead = r.sent - played;
      if (ahead > AHEAD_BYTES) {
        r.proc.stdout?.pause();
        const wait = Math.max(10, ((ahead - AHEAD_BYTES) / BYTES_PER_SECOND) * 1000);
        r.timer = setTimeout(() => {
          r.timer = null;
          r.proc.stdout?.resume();
          pump(r);
        }, wait);
        return;
      }
      const chunk = r.pending.subarray(0, CHUNK_BYTES);
      r.pending = r.pending.subarray(CHUNK_BYTES);
      d.sendAudio(applyGain(chunk, volume / 100));
      r.sent += CHUNK_BYTES;
    }
  }

  function launch(urls: readonly string[], index: number): void {
    const url = urls[index];
    if (url === undefined) {
      d.log("warn", "media relay: no station would play");
      ended();
      return;
    }
    let proc: ChildProcess;
    try {
      proc = spawnFfmpeg(d.ffmpegPath, [
        "-nostdin",
        "-loglevel",
        "error",
        // A radio stream drops now and then; a dropped one should come back
        // before the next URL is tried.
        "-reconnect",
        "1",
        "-reconnect_streamed",
        "1",
        "-reconnect_delay_max",
        "5",
        "-i",
        url,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-f",
        "s16le",
        "pipe:1",
      ]);
    } catch (err) {
      d.log("error", "media relay: ffmpeg would not start", { err: String(err) });
      ended();
      return;
    }
    const r: Run = {
      proc,
      stopped: false,
      done: false,
      gotAudio: false,
      pending: Buffer.alloc(0),
      sent: 0,
      startedAt: now(),
      timer: null,
    };
    run = r;

    const finish = (why: string): void => {
      if (r.done) return;
      r.done = true;
      if (r.stopped || run !== r) return;
      d.log("warn", "media relay: station ended", {
        why,
        played_bytes: r.sent,
        next: index + 1 < urls.length,
      });
      run = null;
      launch(urls, index + 1);
    };

    proc.on("error", (err) => {
      // ENOENT is the usual one: no ffmpeg on this machine.
      d.log("error", "media relay: ffmpeg failed", { err: err.message });
      finish("error");
    });
    proc.on("close", () => finish("closed"));
    proc.stdout?.on("data", (data: Buffer) => {
      if (r.stopped) return;
      r.gotAudio = true;
      r.pending = r.pending.length ? Buffer.concat([r.pending, data]) : data;
      pump(r);
    });
    d.log("info", "media relay started", { host: safeHost(url), attempt: index + 1 });
  }

  return {
    handle(msg) {
      switch (msg.type) {
        case "play_media":
          halt();
          volume = msg.volume;
          if (msg.source !== "radio") {
            d.log("warn", "media relay: only radio can be relayed", { source: msg.source });
            ended();
            return;
          }
          launch(msg.urls, 0);
          return;
        case "stop_media":
          // Drop what the device has queued too, or the stream keeps playing
          // for the ~0.7 s it was already holding.
          if (halt()) d.sendControl({ type: "clear_audio" });
          return;
        case "set_media_volume":
          volume = msg.volume;
          return;
        default:
          return;
      }
    },
    close() {
      halt();
    },
  };
}

/** A station URL can carry a token; the log gets the host and nothing else. */
function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "unparseable";
  }
}
