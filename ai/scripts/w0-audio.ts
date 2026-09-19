/**
 * Files, names and formats shared by the W-0 scripts. See
 * docs/w0-help-detection.md for the layout this reads and writes.
 *
 * Everything W-0 keeps is 16 kHz, 16-bit, mono WAV — the rate the ASR is fed
 * and the rate the detector reads — so nothing a script measures has been
 * through a resampler the device would not use.
 */

import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export const W0_RATE = 16000;
/** The device's frame. Also what the detector steps by. */
export const W0_FRAME_BYTES = (W0_RATE * 2 * 80) / 1000;

/** `--name=value` and bare `--flag`. The device client's convention. */
export function parseFlags(argv: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (const arg of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (m) flags.set(m[1]!, m[2] ?? "true");
  }
  return flags;
}

/**
 * Where the recordings live. Outside git, always: they are people's voices, in
 * their homes (see .gitignore). Relative to ai/, which is where `npm run -w ai`
 * starts a script.
 */
export function dataDir(flags: Map<string, string>): string {
  return flags.get("data") ?? "../w0-data";
}

/**
 * Any audio ffmpeg can read — a file, or the bytes of one — as 16 kHz mono
 * s16le PCM.
 */
export function decodeToPcm(input: string | Buffer): Promise<Buffer> {
  const label = typeof input === "string" ? input : "audio";
  return new Promise((resolve, reject) => {
    const ff = spawn(
      "ffmpeg",
      ["-hide_banner", "-loglevel", "error"]
        .concat(["-i", typeof input === "string" ? input : "pipe:0"])
        .concat(["-ac", "1", "-ar", String(W0_RATE), "-f", "s16le", "pipe:1"]),
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const out: Buffer[] = [];
    let err = "";
    ff.stdout.on("data", (d: Buffer) => out.push(d));
    ff.stderr.on("data", (d: Buffer) => (err += d.toString()));
    ff.on("error", (e) => reject(new Error(`ffmpeg failed — is it on PATH? ${e.message}`)));
    ff.on("close", (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${label}: ${err.trim()}`)),
    );
    ff.stdin.end(typeof input === "string" ? undefined : input);
  });
}

/** The 44-byte header for `dataBytes` of 16 kHz mono s16le PCM. */
export function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(W0_RATE, 24);
  h.writeUInt32LE(W0_RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** 16 kHz mono s16le PCM, as a WAV file. */
export function writeWav(path: string, pcm: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.concat([wavHeader(pcm.length), pcm]));
}

/** Every `.wav` under `root`, sorted, so two runs visit files in the same order. */
export function listWavs(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.toLowerCase().endsWith(".wav")) out.push(p);
    }
  };
  walk(root);
  return out.sort();
}

/**
 * What a help recording's path says about it:
 * `help/<language>/<speaker>__<phrase>__<position>__<take>.wav`. Null for a
 * file that does not follow the convention, which a script reports and skips
 * rather than guessing at.
 */
export type HelpClip = {
  path: string;
  language: string;
  speaker: string;
  phrase: string;
  position: string;
  take: string;
};

export function parseHelpClip(root: string, path: string): HelpClip | null {
  const parts = relative(root, path).split(/[\\/]/);
  if (parts.length !== 2) return null;
  const [language, file] = parts as [string, string];
  const m = /^([^_]+)__([^_]+)__([^_]+)__([^_]+)\.wav$/i.exec(file);
  if (!m) return null;
  return { path, language, speaker: m[1]!, phrase: m[2]!, position: m[3]!, take: m[4]! };
}

/** The capture input for ffmpeg: DirectShow on Windows, ALSA elsewhere. */
export function micInput(flags: Map<string, string>): string[] {
  const format = flags.get("input-format") ?? (process.platform === "win32" ? "dshow" : "alsa");
  const mic = flags.get("mic") ?? "default";
  const input = flags.get("input") ?? (format === "dshow" ? `audio=${mic}` : mic);
  return format === "dshow"
    ? ["-f", "dshow", "-audio_buffer_size", "50", "-i", input]
    : ["-f", format, "-i", input];
}
