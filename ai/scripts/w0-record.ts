/**
 * W-0 recorder. Prompts a person through the help phrases or the wake phrase
 * candidates, one clip at a time, or records a long stretch of ordinary
 * household sound. The protocols — who, where, how many — are
 * docs/w0-help-detection.md and docs/w0-wake-phrase.md.
 *
 *   npm run w0:record -w ai -- --speaker=s1 --position=3m --mic="Microphone (…)"
 *   npm run w0:record -w ai -- --set=wake --speaker=s1 --position=3m --mic="…"
 *   npm run w0:record -w ai -- --background=tv-evening --split=test --minutes=60
 *
 * Flags: --set=help|wake (default help) · --lang=hi-IN|en-IN (help only;
 * default both) · --takes=3 · --seconds=3 · --overwrite · --data=../w0-data ·
 * --input-format / --input to capture from something other than DirectShow or
 * ALSA. Mic names: `npm run device -w ai -- --list-devices`.
 *
 * A second sitting on another day is `--takes=6`: the first three are on disk
 * and skipped, so it records takes 4–6. Worth doing for the wake set — the
 * same voice on a different day is what speaker verification is later
 * measured on (ADR 0015, W-0 item 6).
 *
 * ONE CAPTURE FOR THE WHOLE SESSION, NOT ONE PER CLIP. Starting ffmpeg against
 * a DirectShow device takes long enough that a person who speaks on the
 * prompt loses the first syllable — which for "bachao" is most of the word.
 * The microphone runs from the start, and each clip also keeps the 300 ms
 * before Enter was pressed.
 *
 * Nothing recorded here is sent anywhere. The files stay in w0-data/, which
 * git ignores.
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { W0_RATE, dataDir, micInput, parseFlags, wavHeader, writeWav } from "./w0-audio.ts";
import {
  W0_PHRASES,
  W0_POSITIONS,
  W0_WAKE_CONFUSABLES,
  W0_WAKE_PHRASES,
  assertPhrasesMatchTable,
} from "./w0-phrases.ts";

const flags = parseFlags(process.argv.slice(2));
const PRE_ROLL_BYTES = (W0_RATE * 2 * 300) / 1000;

/** Set before we stop ffmpeg ourselves, so its complaint about the closed pipe is not shown. */
let stopping = false;

function capture(): ReturnType<typeof spawn> {
  const ff = spawn(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", ...micInput(flags)].concat([
      "-ac",
      "1",
      "-ar",
      String(W0_RATE),
      "-f",
      "s16le",
      "pipe:1",
    ]),
    // stdin ignored: it belongs to the prompts.
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let err = "";
  ff.stderr.on("data", (d: Buffer) => (err += d.toString()));
  ff.on("error", (e) => {
    console.error(`ffmpeg failed — is it on PATH? ${e.message}`);
    process.exit(1);
  });
  // A microphone that is not there ends ffmpeg at once. Say why, and stop,
  // rather than prompting somebody to speak into nothing.
  ff.on("close", () => {
    if (stopping) return;
    console.error(`\nthe microphone stopped: ${err.trim() || "ffmpeg exited"}`);
    console.error('list devices with: npm run device -w ai -- --list-devices, then --mic="<name>"');
    process.exit(1);
  });
  return ff;
}

/** One clip to prompt for. */
type Prompt = { say: string; take: number; file: string; seconds: number };

/**
 * What a sitting records, in order. Every take of every phrase first, so a
 * person who tires can stop with a complete set of first takes.
 *
 * `help/<language>/<speaker>__<phrase>__<position>__<take>.wav`, or for the
 * wake set `wake/<speaker>__<phrase>__<position>__<take>.wav` — no language
 * folder, because the phrase is the same in every language. Its near misses
 * go in the same folder under `not-…` ids, one take each, and a second longer:
 * they are sentences, not two words.
 */
function planSitting(set: string, speaker: string, position: string): Prompt[] {
  const takes = Number(flags.get("takes") ?? 3);
  const seconds = Number(flags.get("seconds") ?? 3);
  const data = dataDir(flags);
  const rounds = Array.from({ length: takes }, (_, t) => t + 1);
  if (set === "help") {
    const langs = (flags.get("lang") ?? "hi-IN,en-IN").split(",");
    const phrases = W0_PHRASES.filter((p) => langs.includes(p.language));
    return rounds.flatMap((take) =>
      phrases.map((p) => ({
        say: p.say,
        take,
        seconds,
        file: join(data, "help", p.language, `${speaker}__${p.id}__${position}__${take}.wav`),
      })),
    );
  }
  if (set === "wake") {
    const clip = (id: string, take: number) =>
      join(data, "wake", `${speaker}__${id}__${position}__${take}.wav`);
    return [
      ...rounds.flatMap((take) =>
        W0_WAKE_PHRASES.map((p) => ({ say: p.say, take, seconds, file: clip(p.id, take) })),
      ),
      ...W0_WAKE_CONFUSABLES.map((c) => ({
        say: c.say,
        take: 1,
        seconds: seconds + 1,
        file: clip(c.id, 1),
      })),
    ];
  }
  throw new Error("--set must be help or wake");
}

async function recordPrompts(): Promise<void> {
  const set = flags.get("set") ?? "help";
  const speaker = flags.get("speaker");
  const position = flags.get("position");
  if (!speaker || !/^[a-z0-9-]+$/i.test(speaker)) {
    throw new Error("--speaker=<id> is required: letters, digits and dashes (s1, amma, …)");
  }
  if (!position || !(W0_POSITIONS as readonly string[]).includes(position)) {
    throw new Error(`--position must be one of ${W0_POSITIONS.join(", ")}`);
  }
  const overwrite = flags.has("overwrite");
  const plan = planSitting(set, speaker, position);

  // Everything captured since the clip in progress began, plus a rolling
  // pre-roll while none is.
  let recent: Buffer[] = [];
  let recentBytes = 0;
  let clip: { chunks: Buffer[]; bytes: number; need: number; done: () => void } | null = null;

  const ff = capture();
  const ready = new Promise<void>((r) => ff.stdout!.once("data", () => r()));
  ff.stdout!.on("data", (chunk: Buffer) => {
    if (clip) {
      clip.chunks.push(chunk);
      clip.bytes += chunk.length;
      if (clip.bytes >= clip.need) clip.done();
      return;
    }
    recent.push(chunk);
    recentBytes += chunk.length;
    while (recentBytes - recent[0]!.length >= PRE_ROLL_BYTES) recentBytes -= recent.shift()!.length;
  });

  // A queue of lines, started now: a line typed (or piped) before its prompt
  // is kept for it, not dropped, and the end of input reads as "q".
  const rl = createInterface({ input: process.stdin });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (prompt: string): Promise<string> => {
    process.stdout.write(prompt);
    const next = await lines.next();
    if (next.done) process.stdout.write("\n");
    return next.done ? "q" : next.value;
  };
  await ready;
  console.log(`\nMicrophone open. ${plan.length} clips, from ${position}.`);
  console.log(
    set === "wake"
      ? "Say each one the way you would to the device — an ordinary voice, no need to shout."
      : "Say each one the way you would if you needed help. Loud is fine; shaky is better.",
  );
  console.log("Enter records · r + Enter redoes the last one · q + Enter stops.\n");

  // Set by "r": the previous clip is re-recorded even though its file exists.
  let redo = false;
  for (let i = 0; i < plan.length; i++) {
    const { say, take, file, seconds } = plan[i]!;
    if (existsSync(file) && !overwrite && !redo) {
      console.log(`   exists, skipping: ${file}`);
      continue;
    }
    redo = false;

    const answer = (await ask(`[${i + 1}/${plan.length}] say  “${say}”  (take ${take})  `))
      .trim()
      .toLowerCase();
    if (answer === "q") break;
    if (answer === "r" && i > 0) {
      i -= 2;
      redo = true;
      continue;
    }

    const pcm = await new Promise<Buffer>((resolve) => {
      const pre = Buffer.concat(recent).subarray(-PRE_ROLL_BYTES);
      recent = [];
      recentBytes = 0;
      const need = W0_RATE * 2 * seconds;
      clip = {
        chunks: [],
        bytes: 0,
        need,
        done: () => {
          const body = Buffer.concat(clip!.chunks).subarray(0, need);
          clip = null;
          resolve(Buffer.concat([pre, body]));
        },
      };
    });
    writeWav(file, pcm.subarray(0, pcm.length - (pcm.length % 2)));
    console.log(`   saved ${file}`);
  }

  rl.close();
  stopping = true;
  ff.kill();
}

async function recordBackground(label: string): Promise<void> {
  const split = flags.get("split") ?? "test";
  if (split !== "train" && split !== "test") throw new Error("--split must be train or test");
  if (!/^[a-z0-9-]+$/i.test(label))
    throw new Error("--background=<label>: letters, digits, dashes");
  const minutes = Number(flags.get("minutes") ?? 60);
  const dir = join(dataDir(flags), "background", split);

  // ONE FILE AN HOUR. A false wake per day is only measured on days of audio,
  // which is a recording left running overnight — and a single file that long
  // passes WAV's 4 GB limit at about 37 hours, and would be read into memory
  // whole by every script after this one. An hour or less keeps the old name.
  const parts = Math.ceil(minutes / 60);
  const files =
    parts === 1
      ? [join(dir, `${label}.wav`)]
      : Array.from({ length: parts }, (_, i) =>
          join(dir, `${label}-${String(i + 1).padStart(2, "0")}.wav`),
        );
  const clash = files.find((f) => existsSync(f));
  if (clash && !flags.has("overwrite")) throw new Error(`${clash} exists; --overwrite`);
  mkdirSync(dir, { recursive: true });

  // Streamed to disk with the sizes patched as each file closes, so an hour is
  // not held in memory and Ctrl+C still leaves a playable file.
  const HOUR_BYTES = W0_RATE * 2 * 3600;
  const need = W0_RATE * 2 * 60 * minutes;
  let total = 0;
  let part = 0;
  let fd = openSync(files[0]!, "w+");
  writeSync(fd, Buffer.alloc(44));
  let bytes = 0;
  const closePart = (): void => {
    writeSync(fd, wavHeader(bytes), 0, 44, 0);
    closeSync(fd);
  };

  const ff = capture();
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    stopping = true;
    ff.kill();
    closePart();
    const saved = files.slice(0, part + 1);
    console.log(
      `\nsaved ${saved.length === 1 ? saved[0] : `${saved.length} files, ${saved[0]} …`} — ` +
        `${(total / (W0_RATE * 2) / 60).toFixed(1)} min`,
    );
    process.exit(0);
  };
  process.on("SIGINT", finish);
  console.log(
    `Recording ${minutes} min of household sound to ${files.length === 1 ? files[0] : `${dir} (${files.length} hourly files)`}. Ctrl+C stops early.`,
  );
  ff.stdout!.on("data", (chunk: Buffer) => {
    let rest = chunk;
    while (rest.length > 0 && total < need) {
      const room = Math.min(HOUR_BYTES - bytes, need - total);
      const take = rest.subarray(0, room);
      writeSync(fd, take);
      bytes += take.length;
      total += take.length;
      rest = rest.subarray(take.length);
      if (bytes === HOUR_BYTES && total < need) {
        closePart();
        part += 1;
        fd = openSync(files[part]!, "w+");
        writeSync(fd, Buffer.alloc(44));
        bytes = 0;
      }
    }
    if (total >= need) finish();
  });
}

assertPhrasesMatchTable();
const background = flags.get("background");
(background ? recordBackground(background) : recordPrompts()).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
