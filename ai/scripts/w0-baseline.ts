/**
 * W-0 baseline: how many calls for help today's always-on path catches.
 *
 * Today "bachao" raises the alarm because the device sends everything — the
 * ASR transcribes it and the reviewed table in src/copy/emergency-intent.ts
 * matches it. This replays each help recording through exactly that: the
 * shipped ASR client, opened the way Session opens it, and the same
 * `matchEmergency`, in the language a session starts in. The count is what
 * "help keeps working without the wake phrase" has to mean. A detector that
 * catches fewer from the floor than this is a regression, whatever its
 * numbers look like on their own (docs/w0-help-detection.md).
 *
 *   npm run w0:baseline -w ai                        every help clip
 *   npm run w0:baseline -w ai -- --set=background    today's false alarms
 *
 * NOBODY IS ALERTED. The table is called directly — no Session, no alerter, no
 * email. A match here is a line in a report.
 *
 * Needs SARVAM_API_KEY, and spends ASR time: each clip is streamed at
 * wall-clock speed, as a microphone would send it, plus the silence the VAD
 * needs to close the utterance — about seven seconds a clip. A background file
 * streams for as long as it lasts.
 *
 * Flags: --data=../w0-data · --language=<seed> (default DEFAULT_SEED_LANGUAGE)
 * · --limit=N · --settle-ms=5000
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { matchEmergency } from "../src/copy/emergency-intent.ts";
import { createAsr } from "../src/providers/factories.ts";
import {
  W0_FRAME_BYTES,
  W0_RATE,
  dataDir,
  decodeToPcm,
  listWavs,
  parseFlags,
  parseHelpClip,
  type HelpClip,
} from "./w0-audio.ts";
import { assertPhrasesMatchTable } from "./w0-phrases.ts";

const cfg = loadConfig();
const flags = parseFlags(process.argv.slice(2));
const LANGUAGE = flags.get("language") ?? cfg.defaultSeedLanguage;
const SETTLE_MS = Number(flags.get("settle-ms") ?? 5000);
const OPEN_TIMEOUT_MS = 10_000;
const FRAME_MS = 80;

type Heard = { text: string; language?: string; afterEndMs: number };

/**
 * One file through one ASR socket, the way a live device would send it: 80 ms
 * frames at wall-clock pace, then silence. Silence rather than stopping,
 * because Sarvam's VAD ends an utterance on SILENCE, not on the audio ending —
 * the reason device-client.ts pads a replayed file (`apad`).
 */
async function replay(pcm: Buffer): Promise<{ heard: Heard[]; error?: string }> {
  // Session.#openAsr's spec, exactly. A baseline measured on a differently
  // configured socket would be a baseline for a different product.
  const asr = createAsr(cfg, {
    provider: "sarvam",
    opts: { languageCode: cfg.sarvam.asrAutodetectToken, mode: "codemix", returnTimestamps: true },
  });
  const heard: Heard[] = [];
  const errors: string[] = [];
  let endedAt = Number.POSITIVE_INFINITY;
  asr.on("final", (t) => heard.push({ ...t, afterEndMs: Date.now() - endedAt }));
  asr.on("error", (e) => errors.push(e.message));

  const opened = new Promise<boolean>((resolve) => {
    asr.once("open", () => resolve(true));
    asr.once("close", () => resolve(false));
    setTimeout(() => resolve(false), OPEN_TIMEOUT_MS).unref();
  });
  asr.connect();
  if (!(await opened)) {
    asr.close();
    return { heard, error: errors[0] ?? "socket did not open" };
  }

  const silence = Buffer.alloc(W0_FRAME_BYTES);
  const clipFrames = Math.ceil(pcm.length / W0_FRAME_BYTES);
  const totalFrames = clipFrames + Math.ceil(SETTLE_MS / FRAME_MS);
  const start = Date.now();
  for (let i = 0; i < totalFrames; i++) {
    const frame =
      i < clipFrames ? pcm.subarray(i * W0_FRAME_BYTES, (i + 1) * W0_FRAME_BYTES) : silence;
    asr.sendAudio(frame);
    if (i === clipFrames - 1) endedAt = Date.now();
    // Scheduled against the start, not the previous frame, so timer drift
    // cannot stretch a three-second clip into four.
    const due = start + (i + 1) * FRAME_MS;
    await sleep(Math.max(0, due - Date.now()));
  }
  asr.close();
  return errors.length > 0 && heard.length === 0 ? { heard, error: errors[0]! } : { heard };
}

function matchOf(heard: Heard[]) {
  for (const h of heard) {
    const m = matchEmergency(h.text, LANGUAGE);
    if (m) return { ...m, text: h.text, afterEndMs: h.afterEndMs };
  }
  return null;
}

function pct(n: number, d: number): string {
  return d === 0 ? "—" : `${n}/${d} (${Math.round((100 * n) / d)}%)`;
}

async function help(root: string, report: string[]): Promise<Record<string, unknown>> {
  const helpRoot = join(root, "help");
  const clips: HelpClip[] = [];
  for (const path of listWavs(helpRoot)) {
    const c = parseHelpClip(helpRoot, path);
    if (c) clips.push(c);
    else
      console.warn(`   skipping ${path}: not <lang>/<speaker>__<phrase>__<position>__<take>.wav`);
  }
  const limit = Number(flags.get("limit") ?? clips.length);
  const todo = clips.slice(0, limit);
  if (todo.length === 0)
    throw new Error(`no help recordings under ${helpRoot} — npm run w0:record`);
  console.log(
    `${todo.length} clips, ~${Math.ceil((todo.length * (3 + SETTLE_MS / 1000 + 1)) / 60)} min`,
  );

  const groups = new Map<string, { hit: number; total: number }>();
  const bump = (key: string, hit: boolean): void => {
    const g = groups.get(key) ?? { hit: 0, total: 0 };
    g.total += 1;
    if (hit) g.hit += 1;
    groups.set(key, g);
  };

  let failures = 0;
  for (const [i, c] of todo.entries()) {
    const r = await replay(await decodeToPcm(c.path));
    const m = matchOf(r.heard);
    if (r.error) {
      failures += 1;
      console.log(`[${i + 1}/${todo.length}] ERROR ${relative(root, c.path)}: ${r.error}`);
      // The first three all failing is a key or an endpoint, not a clip.
      if (failures === 3 && i === 2)
        throw new Error(`the first three clips all failed: ${r.error}`);
    } else {
      bump("all", m !== null);
      bump(`${c.language} · ${c.position}`, m !== null);
      bump(`phrase · ${c.phrase}`, m !== null);
      console.log(
        `[${i + 1}/${todo.length}] ${m ? "ALARM" : "miss "} ${relative(root, c.path)}` +
          `  heard: ${JSON.stringify(r.heard.map((h) => h.text))}`,
      );
    }
    report.push(
      JSON.stringify({
        ...c,
        heard: r.heard,
        match: m,
        error: r.error ?? null,
        language: LANGUAGE,
      }),
    );
  }

  console.log(`\nToday's path, seed language ${LANGUAGE}:`);
  for (const [key, g] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`   ${key.padEnd(24)} ${pct(g.hit, g.total)}`);
  }
  return Object.fromEntries([...groups].map(([k, g]) => [k, g]));
}

async function background(root: string, report: string[]): Promise<Record<string, unknown>> {
  const files = listWavs(join(root, "background", "test"));
  if (files.length === 0) throw new Error(`nothing under ${join(root, "background", "test")}`);
  let seconds = 0;
  let alarms = 0;
  for (const path of files) {
    const pcm = await decodeToPcm(path);
    const s = pcm.length / (W0_RATE * 2);
    console.log(`${relative(root, path)}: ${(s / 60).toFixed(1)} min, streaming in real time…`);
    const r = await replay(pcm);
    const matched = r.heard.filter((h) => matchEmergency(h.text, LANGUAGE));
    seconds += s;
    alarms += matched.length;
    for (const h of matched) console.log(`   FALSE ALARM: "${h.text}"`);
    report.push(
      JSON.stringify({
        path,
        seconds: s,
        heard: r.heard.length,
        alarms: matched,
        error: r.error ?? null,
      }),
    );
  }
  const perHour = alarms / (seconds / 3600);
  console.log(
    `\n${alarms} false alarms in ${(seconds / 3600).toFixed(2)} h — ${perHour.toFixed(2)} per hour`,
  );
  return { alarms, hours: seconds / 3600, per_hour: perHour };
}

async function main(): Promise<void> {
  assertPhrasesMatchTable();
  const root = dataDir(flags);
  const set = flags.get("set") ?? "help";
  const report: string[] = [];
  const summary = set === "background" ? await background(root, report) : await help(root, report);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join(root, "reports");
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `baseline-${set}-${stamp}`);
  writeFileSync(`${base}.jsonl`, `${report.join("\n")}\n`);
  writeFileSync(
    `${base}.summary.json`,
    JSON.stringify({ set, language: LANGUAGE, asr_model: cfg.sarvam.asrModel, summary }, null, 2),
  );
  console.log(`\nreport: ${base}.jsonl`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
