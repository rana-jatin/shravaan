/**
 * W-0 training audio: the help phrases, and the sentences a detector must
 * ignore, spoken by Bulbul in as many voices as the account has.
 *
 *   npm run w0:render -w ai -- --speakers=shubh,<another>,<another>
 *
 * WHY SYNTHETIC SPEECH TO TRAIN, AND ONLY REAL SPEECH TO TEST. Nobody can
 * record thousands of "bachao"s, and a detector trained on the few people who
 * will also be tested on has learned those people. So it trains on Bulbul —
 * many voices and paces, with noise and room echo added in pi/w0/train.py —
 * and is measured only on the recordings of real people in a real room. A
 * detector that scores well on voices like the ones it trained on has shown
 * nothing.
 *
 * VOICES ARE A FLAG, NOT A LIST IN HERE. Which speakers bulbul:v3 offers is
 * the account's to say; this does not guess at names. A speaker it rejects is
 * reported once and skipped. More voices is the single biggest lever on how
 * well the detector generalises, so list every one available.
 *
 * Flags: --set=help|wake (default help) · --speakers=a,b (default
 * TTS_SPEAKER) · --paces=0.85,1,1.2 · --langs=hi-IN,en-IN (wake only: the
 * accents the candidates are spoken in) · --data=../w0-data. Resumable: a clip
 * already on disk is not rendered again.
 *
 * The wake set lands in synthetic/wake/, apart from the help set, so neither
 * detector trains on the other's positives by accident.
 *
 * Needs SARVAM_API_KEY. The same REST call as render-holding-audio.ts, with
 * the same caveat: its path and header come from Sarvam's guide pages.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { withBackoff, type BackoffPolicy } from "@sp-i/shared/domain/backoff.ts";
import { dataDir, decodeToPcm, parseFlags, writeWav } from "./w0-audio.ts";
import {
  W0_NEGATIVES,
  W0_PHRASES,
  W0_WAKE_LANGS,
  W0_WAKE_NEGATIVES,
  W0_WAKE_PHRASES,
  assertPhrasesMatchTable,
} from "./w0-phrases.ts";

const cfg = loadConfig();
const flags = parseFlags(process.argv.slice(2));

/**
 * A render is thousands of short calls, and Sarvam rate-limits them: four of
 * these running side by side on 2026-09-19 got a 429 on nine calls in ten. So a
 * 429 or a 5xx waits and tries again, for up to two minutes, honouring
 * Retry-After — and one process at a time is the way to run this.
 */
const RENDER_RETRY: BackoffPolicy = {
  baseMs: 1000,
  maxDelayMs: 30_000,
  maxAttempts: 8,
  budgetMs: 120_000,
  jitter: true,
};

class HttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  constructor(status: number, retryAfterMs: number | undefined, body: string) {
    super(`${status} ${body.slice(0, 200)}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function synth(text: string, language: string, speaker: string, pace: number): Promise<Buffer> {
  return withBackoff(() => synthOnce(text, language, speaker, pace), {
    policy: RENDER_RETRY,
    retryable: (e) => e instanceof HttpError && (e.status === 429 || e.status >= 500),
    retryAfter: (e) => (e instanceof HttpError ? e.retryAfterMs : undefined),
    // A ref'd timer. withBackoff's own is unref'd so a retry never holds a
    // server open, and in a script with nothing else pending that means node
    // exits in the middle of the wait, silently — which it did, 60 clips in.
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

async function synthOnce(
  text: string,
  language: string,
  speaker: string,
  pace: number,
): Promise<Buffer> {
  const res = await fetch(new URL("/text-to-speech", cfg.sarvam.apiBase), {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-subscription-key": cfg.sarvam.apiKey },
    body: JSON.stringify({
      text,
      target_language_code: language,
      speaker,
      model: cfg.sarvam.ttsModel,
      pace,
      speech_sample_rate: cfg.audio.ttsSampleRate,
    }),
  });
  if (!res.ok) {
    const after = Number(res.headers.get("retry-after"));
    throw new HttpError(
      res.status,
      Number.isFinite(after) && after > 0 ? after * 1000 : undefined,
      await res.text().catch(() => ""),
    );
  }
  const body = (await res.json()) as { audios?: string[] };
  const b64 = body.audios?.[0];
  if (!b64) throw new Error("response contained no audio");
  // The response is a WAV at the requested rate; ffmpeg reads its header and
  // brings it to the 16 kHz everything in W-0 is kept at.
  return decodeToPcm(Buffer.from(b64, "base64"));
}

async function main(): Promise<void> {
  assertPhrasesMatchTable();
  const set = flags.get("set") ?? "help";
  if (set !== "help" && set !== "wake") throw new Error("--set must be help or wake");
  const root = join(dataDir(flags), "synthetic", ...(set === "wake" ? ["wake"] : []));
  const speakers = (flags.get("speakers") ?? cfg.audio.ttsSpeaker).split(",").filter(Boolean);
  const paces = (flags.get("paces") ?? "0.85,1,1.2").split(",").map(Number);
  const wakeLangs = (flags.get("langs") ?? W0_WAKE_LANGS.join(",")).split(",").filter(Boolean);

  // Every rendering of a phrase: [phrase id, language, text]. A help phrase has
  // one language; a wake phrase is rendered in every accent asked for.
  const positives: Array<[string, string, string[]]> =
    set === "help"
      ? W0_PHRASES.map((p) => [p.id, p.language, p.synth])
      : W0_WAKE_PHRASES.flatMap((p) =>
          wakeLangs.map((l): [string, string, string[]] => [p.id, l, p.synth]),
        );
  const negatives = set === "help" ? W0_NEGATIVES : W0_WAKE_NEGATIVES;

  type Job = { file: string; text: string; language: string; speaker: string; pace: number };
  const jobs: Job[] = [];
  for (const speaker of speakers) {
    for (const [id, language, synthTexts] of positives) {
      for (const [n, text] of synthTexts.entries()) {
        for (const pace of paces) {
          const file = join(root, "positive", language, `${id}__${speaker}__${pace}__${n}.wav`);
          jobs.push({ file, text, language, speaker, pace });
        }
      }
    }
    for (const [language, lines] of Object.entries(negatives)) {
      for (const [n, text] of lines.entries()) {
        const file = join(root, "negative", language, `${speaker}__${n}.wav`);
        jobs.push({ file, text, language, speaker, pace: 1 });
      }
    }
  }

  const todo = jobs.filter((j) => !existsSync(j.file));
  console.log(
    `${jobs.length} clips for ${speakers.length} voice(s); ${todo.length} still to render`,
  );

  const refused = new Set<string>();
  let done = 0;
  let failed = 0;
  for (const j of todo) {
    if (refused.has(j.speaker)) continue;
    try {
      writeWav(j.file, await synth(j.text, j.language, j.speaker, j.pace));
      done += 1;
      if (done % 20 === 0) console.log(`   ${done}/${todo.length}`);
    } catch (e) {
      failed += 1;
      const msg = e instanceof Error ? e.message : String(e);
      // A 400 on a voice's first clip is almost always a speaker name this
      // account or model does not have. Say so once, and move on.
      if (msg.startsWith("400")) {
        refused.add(j.speaker);
        console.log(`   speaker "${j.speaker}" refused — skipping it: ${msg}`);
      } else {
        console.log(`   ${j.file}: ${msg}`);
      }
    }
  }
  console.log(
    `rendered ${done}, failed ${failed}${refused.size ? `, refused voices: ${[...refused].join(", ")}` : ""}`,
  );
  console.log(`listen to a few in ${join(root, "positive")} before training on them.`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
