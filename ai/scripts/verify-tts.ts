/**
 * Could Deepgram be the voice when Bulbul is gone?
 *
 * ADR 0005 says no, because when it was written Flux TTS spoke English only.
 * Deepgram's voice catalogue now lists Hindi, and Bengali, Tamil, Telugu,
 * Gujarati, Kannada and Marathi in Early Access
 * (https://developers.deepgram.com/docs/flux-tts/voices): eight of our eleven
 * with English, and none of Malayalam, Punjabi or Odia. This script is the
 * first step of finding out whether that is true in practice, before any
 * provider is written against it.
 *
 *   npm run verify:tts                     # protocol probes, Hindi
 *   npm run verify:tts -- --lang ta        # the same, in Tamil (Early Access)
 *   npm run verify:tts -- --voice rahul    # a different voice
 *   npm run verify:tts -- --render         # the listening set, every language
 *   npm run verify:tts -- --render --all-voices
 *
 * The probes, cheapest first, so a dead key costs no characters:
 *   0  is the key valid at all? (REST /v1/auth/token, free)
 *   1  does /v2/speak open with this model, and does `Connected` arrive?
 *   2  Speak + Flush: SpeechStarted, audio, SpeechMetadata, Flushed. Is the
 *      audio the linear16 at TTS_SAMPLE_RATE we asked for (bytes against the
 *      server's own audio_duration_ms)? Which arrives first, SpeechMetadata or
 *      Flushed? That decides which one a TtsClient maps to `done`.
 *   3  Interrupt mid-reply, which is what `clearQueue()` would send on
 *      barge-in. Does SpeechInterrupted come back, and does any audio follow it?
 *   4  Configure speed, which is how `TTS_PACE` would carry over. The docs allow
 *      SPEED_NOT_SUPPORTED per language, so an Early Access voice may refuse.
 *   5  Close: SessionMetadata, then the socket closes.
 *   6  Does api.in.deepgram.com serve the same voice? The docs list an India
 *      endpoint for the 41 non-English languages. If it holds, a Deepgram voice
 *      need not move anybody's words out of the country, which is the reason
 *      both existing Deepgram features are off by default (docs/05 Q14).
 *
 * NOT PROBED: the 60-second idle close (NET-0004). A provider will need a
 * keepalive or a reconnect for it, as SarvamTts has for Bulbul's.
 *
 * THE LISTENING SET (--render) is the real test, and no script can pass it. It
 * writes WAVs of this repo's own spoken copy, in every language Deepgram lists,
 * to audio-out/deepgram-tts/ (gitignored), with an index.md of what each file
 * says. A native speaker listens. Two things to listen for in particular:
 *   - DIGITS. Text normalisation exists for Hindi and English and not for the
 *     six Early Access languages, which are told to receive numbers as words.
 *     The `digits` line is what a reply about a reading or a time would hand it.
 *   - GENDER. The copy is written for a masculine voice (Shubh; see the header
 *     of src/copy/refusals.ts), and Hindi, Marathi and Gujarati verbs agree with
 *     the speaker. So only the male voices are rendered unless --all-voices,
 *     and a female voice saying masculine copy is a defect, not a preference.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { MEDICATION_COPY } from "../src/copy/medication.ts";
import { COPY } from "../src/copy/refusals.ts";
import { nodeWsConnect, WS_OPEN, type WsData, type WsSocket } from "../src/providers/ws-connect.ts";

// ── The catalogue, as Deepgram published it ─────────────────────────────────
// Copied from /docs/flux-tts/voices on 2026-12-01. English lists only the
// three voices Deepgram marks with an Indian accent. If a model string here is
// wrong, probe 1 fails with a 400, which is the point of having it here.

type Voice = { name: string; gender: "m" | "f" };
type Lang = { code: string; bcp47: string; earlyAccess: boolean; voices: Voice[] };

const m = (name: string): Voice => ({ name, gender: "m" });
const f = (name: string): Voice => ({ name, gender: "f" });

const LANGS: Lang[] = [
  {
    code: "hi",
    bcp47: "hi-IN",
    earlyAccess: false,
    voices: [
      m("ajay"),
      m("arjun"),
      m("nikhil"),
      m("rahul"),
      m("rajesh"),
      m("vikram"),
      f("anjali"),
      f("divya"),
      f("jyoti"),
      f("pallavi"),
      f("prachi"),
      f("ritu"),
      f("shreya"),
      f("sunita"),
    ],
  },
  { code: "en", bcp47: "en-IN", earlyAccess: false, voices: [m("naveen"), f("meena"), f("priya")] },
  {
    code: "bn",
    bcp47: "bn-IN",
    earlyAccess: true,
    voices: [m("mamun"), m("sabbir"), m("shuvo"), f("afsana"), f("ishrat"), f("sumaiya")],
  },
  {
    code: "ta",
    bcp47: "ta-IN",
    earlyAccess: true,
    voices: [m("gokul"), m("vinoth"), f("kavya"), f("sowmya")],
  },
  { code: "te", bcp47: "te-IN", earlyAccess: true, voices: [m("pavan"), m("ravi"), f("sravani")] },
  {
    code: "gu",
    bcp47: "gu-IN",
    earlyAccess: true,
    voices: [m("jignesh"), f("bhavna"), f("hetal")],
  },
  { code: "kn", bcp47: "kn-IN", earlyAccess: true, voices: [m("manjunath")] },
  { code: "mr", bcp47: "mr-IN", earlyAccess: true, voices: [m("pratik"), f("pooja"), f("sneha")] },
];

// ── Arguments ───────────────────────────────────────────────────────────────

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const RENDER = process.argv.includes("--render");
const ALL_VOICES = process.argv.includes("--all-voices");
const LANG_CODE = flag("--lang") ?? "hi";
const VOICE_ARG = flag("--voice");

const cfg = loadConfig();
const RATE = cfg.audio.ttsSampleRate;
const GLOBAL_BASE = "wss://api.deepgram.com";
const INDIA_BASE = "wss://api.in.deepgram.com";
const OUT_DIR = "../audio-out/deepgram-tts";

/** Nothing here may hang. */
const OPEN_TIMEOUT_MS = 10_000;
const TURN_TIMEOUT_MS = 20_000;

// ── The lines ───────────────────────────────────────────────────────────────

type Line = { id: string; text: string; reviewed: boolean };

/** What a person might call their tablet, with the digits a label often has. */
const LABEL = "Ecosprin 75";

function linesFor(lang: Lang): Line[] {
  const out: Line[] = [];
  const reminder = MEDICATION_COPY.reminder[lang.bcp47];
  if (reminder?.variants[0]) {
    out.push({
      id: "reminder",
      text: reminder.variants[0].replace("{label}", LABEL),
      reviewed: !reminder.needsNativeReview,
    });
  }
  const unavailable = COPY["degraded.voice_unavailable"][lang.bcp47];
  if (unavailable) {
    out.push({
      id: "voice_unavailable",
      text: unavailable.text,
      reviewed: !unavailable.needsNativeReview,
    });
  }
  const refusal = COPY["gate.unsupported_language"][lang.bcp47];
  if (refusal) {
    out.push({
      id: "unsupported_language",
      text: refusal.text,
      reviewed: !refusal.needsNativeReview,
    });
  }
  // Language-neutral on purpose: a time, a blood pressure, a count, a temperature,
  // as digits, the way a model's reply would hand them over. Whether each comes
  // out as words in this language is what normalisation decides.
  out.push({ id: "digits", text: "8:30, 120/80, 2, 98.6", reviewed: true });
  if (lang.code === "hi") {
    // Hinglish the way Sarvam's codemix writes it: Hindi in Devanagari, English
    // in Latin. Nothing in Deepgram's docs says how Flux reads a mixed sentence.
    out.push({
      id: "hinglish",
      text: "आज weather काफ़ी अच्छा है, evening walk पर चलें?",
      reviewed: true,
    });
  }
  return out;
}

// ── A thin socket, with no opinions ─────────────────────────────────────────
// Deliberately not a TtsClient: this records what Deepgram actually sends, so
// the client written afterwards is written against that and not against the docs.

type Json = Record<string, unknown>;
type Turn = { speechId: string; pcm: Buffer; meta: Json };

class SpeakSocket {
  readonly messages: Json[] = [];
  readonly turns: Turn[] = [];
  opened = false;
  error: Error | null = null;
  closed: { code: number; reason: string } | null = null;
  /** Audio bytes that arrived outside any SpeechStarted…SpeechMetadata span. */
  strayBytes = 0;
  totalBytes = 0;
  firstAudioAt: number | null = null;
  #ws: WsSocket;
  #turnAudio: Buffer[] | null = null;
  #turnId = "";

  constructor(base: string, model: string, key: string) {
    const url = new URL("/v2/speak", base);
    url.searchParams.set("model", model);
    url.searchParams.set("encoding", "linear16");
    url.searchParams.set("sample_rate", String(RATE));
    this.#ws = nodeWsConnect(url, { headers: { Authorization: `Token ${key}` } });
    this.#ws.on("open", () => {
      this.opened = true;
    });
    this.#ws.on("message", (raw) => this.#onMessage(raw));
    this.#ws.on("error", (err) => {
      this.error = err instanceof Error ? err : new Error(String(err));
    });
    this.#ws.on("close", (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
  }

  #onMessage(raw: WsData): void {
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw);
    // Audio frames and JSON frames share the socket. JSON always starts with `{`;
    // a PCM frame can too, so a frame is JSON only if it also parses as an object
    // with a string `type`.
    if (buf[0] === 0x7b) {
      try {
        const msg = JSON.parse(buf.toString("utf8")) as Json;
        if (typeof msg["type"] === "string") {
          this.#onJson(msg);
          return;
        }
      } catch {
        // audio that happened to begin with 0x7b
      }
    }
    this.totalBytes += buf.length;
    this.firstAudioAt ??= Date.now();
    if (this.#turnAudio) this.#turnAudio.push(buf);
    else this.strayBytes += buf.length;
  }

  #onJson(msg: Json): void {
    this.messages.push(msg);
    if (msg["type"] === "SpeechStarted") {
      this.#turnAudio = [];
      this.#turnId = String(msg["speech_id"] ?? "");
    } else if (msg["type"] === "SpeechMetadata" || msg["type"] === "SpeechInterrupted") {
      this.turns.push({
        speechId: this.#turnId,
        pcm: Buffer.concat(this.#turnAudio ?? []),
        meta: msg,
      });
      this.#turnAudio = null;
    }
  }

  send(msg: Json): void {
    if (this.#ws.readyState === WS_OPEN) this.#ws.send(JSON.stringify(msg));
  }

  close(): void {
    this.#ws.close();
  }

  /** The first message of one of `types` at or after index `from`. */
  async waitFor(types: string[], from: number, timeoutMs = TURN_TIMEOUT_MS): Promise<Json | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = this.messages.slice(from).find((m) => types.includes(String(m["type"])));
      if (hit) return hit;
      if (this.closed || (this.error && !this.opened)) return null;
      await sleep(20);
    }
    return null;
  }

  async waitOpen(): Promise<boolean> {
    const deadline = Date.now() + OPEN_TIMEOUT_MS;
    while (!this.opened && !this.error && !this.closed && Date.now() < deadline) await sleep(50);
    return this.opened;
  }
}

// ── Output helpers ──────────────────────────────────────────────────────────

let failed = false;
const show = (label: string, value: unknown): void =>
  console.log(`   ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const fail = (msg: string): void => {
  failed = true;
  console.log(`   ✖ ${msg}`);
};

function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const ms = (bytes: number): number => Math.round((bytes / 2 / RATE) * 1000);

function pickVoice(lang: Lang): Voice {
  if (VOICE_ARG) {
    const v = lang.voices.find((x) => x.name === VOICE_ARG.toLowerCase());
    if (!v) throw new Error(`no voice "${VOICE_ARG}" for ${lang.code}`);
    return v;
  }
  return lang.voices.find((v) => v.gender === "m") ?? lang.voices[0]!;
}

/** Speak one line on an open socket and wait for its turn to finish. */
async function speakLine(s: SpeakSocket, text: string): Promise<Turn | null> {
  const from = s.messages.length;
  const before = s.turns.length;
  s.send({ type: "Speak", text });
  s.send({ type: "Flush" });
  const end = await s.waitFor(["SpeechMetadata", "Error"], from);
  if (!end || end["type"] === "Error") return null;
  return s.turns[before] ?? null;
}

// ── Probes ──────────────────────────────────────────────────────────────────

async function probes(key: string): Promise<void> {
  const lang = LANGS.find((l) => l.code === LANG_CODE);
  if (!lang) {
    console.error(
      `--lang ${LANG_CODE}: Deepgram lists no voice for it. Have: ${LANGS.map((l) => l.code).join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }
  const voice = pickVoice(lang);
  const model = `flux-${voice.name}-${lang.code}`;
  const lines = linesFor(lang);
  const outDir = join(OUT_DIR, "probes");
  mkdirSync(outDir, { recursive: true });

  // ── 1 ──
  console.log(`\n-- 1  does /v2/speak open? (${GLOBAL_BASE}, ${model}, linear16 @ ${RATE} Hz)`);
  const s = new SpeakSocket(GLOBAL_BASE, model, key);
  if (!(await s.waitOpen())) {
    fail("never opened");
    if (s.error) show("error", s.error.message);
    if (s.closed) show("close", s.closed);
    console.log("     401: the key. 400: the model string or a query parameter.");
    return;
  }
  const connected = await s.waitFor(["Connected"], 0, 5_000);
  if (connected) {
    console.log("   ✔ open, Connected");
    show("model", `${String(connected["model_name"])} ${String(connected["model_version"])}`);
  } else {
    console.log("   ⚠ open, but no Connected message within 5 s");
  }

  // ── 2 ──
  const line = lines[0]!;
  console.log(`\n-- 2  Speak + Flush: does a turn come back as audio?`);
  show("text", line.text);
  const sentAt = Date.now();
  const from2 = s.messages.length;
  const turn = await speakLine(s, line.text);
  if (!turn) {
    fail("no SpeechMetadata");
    for (const m2 of s.messages.slice(from2)) show("got", m2);
  } else {
    const flushed = await s.waitFor(["Flushed"], from2, 3_000);
    const order = s.messages
      .slice(from2)
      .map((m2) => String(m2["type"]))
      .filter((t) => ["SpeechStarted", "SpeechMetadata", "Flushed"].includes(t));
    const claimed = Number(turn.meta["audio_duration_ms"]);
    const got = ms(turn.pcm.length);
    console.log(`   ✔ ${turn.pcm.length} bytes`);
    show("first audio after", `${(s.firstAudioAt ?? sentAt) - sentAt} ms`);
    show("order", order.join(" → "));
    show("audio_duration_ms (server)", claimed);
    show("bytes as linear16 @ RATE", `${got} ms`);
    if (!Number.isFinite(claimed) || Math.abs(got - claimed) > Math.max(60, claimed * 0.05)) {
      fail("the byte count does not match the server's duration: wrong rate or encoding?");
    }
    if (!flushed) console.log("   ⚠ no Flushed. A client mapping `done` to Flushed would hang.");
    if (s.strayBytes > 0) {
      console.log(`   ⚠ ${s.strayBytes} audio bytes outside a SpeechStarted…SpeechMetadata span`);
    }
    show("billable chars", turn.meta["billable_character_count"]);
    const file = join(outDir, `${model}.${line.id}.wav`);
    writeFileSync(file, wav(turn.pcm));
    show("wrote", file);
  }

  // ── 3 ──
  console.log(`\n-- 3  Interrupt mid-reply: what barge-in would send`);
  const long = lines.map((l) => l.text).join(" ");
  const from3 = s.messages.length;
  const bytesBefore = s.totalBytes;
  s.send({ type: "Speak", text: long });
  s.send({ type: "Flush" });
  const started = await s.waitFor(["SpeechStarted"], from3);
  // Let some audio arrive, as it would have reached the device before the person spoke.
  const deadline3 = Date.now() + 5_000;
  while (s.totalBytes - bytesBefore < RATE * 2 * 0.5 && Date.now() < deadline3) await sleep(10);
  if (!started || s.totalBytes === bytesBefore) {
    fail("no audio to interrupt");
  } else {
    // playback_offset counts from the start of the SESSION's audio, and the
    // person has heard turn 2 plus a little of this one. Half of what arrived
    // here stands in for "what the device had played".
    const heardMs = ms(bytesBefore) + Math.floor(ms(s.totalBytes - bytesBefore) / 2);
    s.send({ type: "Interrupt", playback_offset: { type: "time_ms", value: heardMs } });
    const answer = await s.waitFor(
      ["SpeechInterrupted", "SpeechMetadata", "Warning", "Error"],
      from3,
    );
    const bytesAtAnswer = s.totalBytes;
    await sleep(1_000);
    if (answer?.["type"] === "SpeechInterrupted") {
      console.log("   ✔ SpeechInterrupted");
      show("audio_played_ms", answer["audio_played_ms"]);
      show("text_spoken", answer["text_spoken"] ?? "(absent)");
      show("text_remaining", answer["text_remaining"] ?? "(absent)");
    } else {
      fail(`expected SpeechInterrupted, got ${answer ? JSON.stringify(answer) : "nothing"}`);
    }
    const after = s.totalBytes - bytesAtAnswer;
    if (after > 0) fail(`${after} audio bytes arrived AFTER the interrupt was acknowledged`);
    else console.log("   ✔ no audio after it: an interrupted reply stays interrupted");
  }

  // ── 4 ──
  console.log(`\n-- 4  Configure speed 0.85: can TTS_PACE carry over?`);
  const from4 = s.messages.length;
  s.send({ type: "Configure", speed: 0.85 });
  const conf = await s.waitFor(["ConfigureSuccess", "ConfigureFailure", "Error"], from4, 5_000);
  if (conf?.["type"] === "ConfigureSuccess") {
    console.log("   ✔ ConfigureSuccess");
    show("applied", conf["applied"]);
  } else if (conf?.["type"] === "ConfigureFailure") {
    console.log(`   ⚠ ${String(conf["code"])}: pace cannot be changed mid-stream for ${lang.code}`);
    show("description", conf["description"]);
  } else {
    fail(`no answer to Configure (${conf ? JSON.stringify(conf) : "timeout"})`);
  }

  // ── 5 ──
  console.log(`\n-- 5  Close: SessionMetadata, then the socket closes`);
  const from5 = s.messages.length;
  s.send({ type: "Close" });
  const sessionMeta = await s.waitFor(["SessionMetadata"], from5, 5_000);
  const closeDeadline = Date.now() + 5_000;
  while (!s.closed && Date.now() < closeDeadline) await sleep(50);
  if (sessionMeta) show("SessionMetadata", sessionMeta);
  else console.log("   ⚠ no SessionMetadata");
  if (s.closed) show("closed", s.closed);
  else {
    fail("the socket did not close after Close");
    s.close();
  }
  const warnings = s.messages.filter((x) => x["type"] === "Warning" || x["type"] === "Error");
  for (const w of warnings) show("⚠ server said", w);

  // ── 6 ──
  console.log(`\n-- 6  the same voice from India? (${INDIA_BASE})`);
  const india = new SpeakSocket(INDIA_BASE, model, key);
  if (!(await india.waitOpen())) {
    console.log(
      "   ✖ did not open: there is no India endpoint for this voice, or not for this key",
    );
    if (india.error) show("error", india.error.message);
    if (india.closed) show("close", india.closed);
  } else {
    const t0 = Date.now();
    const indiaTurn = await speakLine(india, line.text);
    if (indiaTurn && indiaTurn.pcm.length > 0) {
      console.log(`   ✔ open and speaking: ${indiaTurn.pcm.length} bytes`);
      show("first audio after", `${(india.firstAudioAt ?? t0) - t0} ms`);
      console.log("     A voice that need not leave India. This changes docs/05 Q14 for TTS.");
    } else {
      console.log("   ✖ opened, but produced no turn");
      for (const x of india.messages) show("got", x);
    }
    india.send({ type: "Close" });
    await sleep(500);
    india.close();
  }
}

// ── The listening set ───────────────────────────────────────────────────────

async function render(key: string): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  const index: string[] = [
    "# Deepgram Flux TTS: listening set",
    "",
    `Rendered ${new Date().toISOString()} from this repo's own copy, linear16 @ ${RATE} Hz.`,
    "",
    "Listen for: does it sound like a person; are the digits words, in this language;",
    "is the copy's grammatical gender (masculine, written for Shubh) right for the voice.",
    "`draft` copy is machine-translated and itself unreviewed: judge the voice, not the words.",
    "",
  ];
  let ok = 0;
  const problems: string[] = [];

  for (const lang of LANGS) {
    const voices = ALL_VOICES ? lang.voices : lang.voices.filter((v) => v.gender === "m");
    const lines = linesFor(lang);
    index.push(
      `## ${lang.bcp47}${lang.earlyAccess ? " (Early Access: no number normalisation)" : ""}`,
      "",
    );
    for (const l of lines) index.push(`- \`${l.id}\`${l.reviewed ? "" : " (draft)"}: ${l.text}`);
    index.push("");
    mkdirSync(join(OUT_DIR, lang.code), { recursive: true });

    for (const voice of voices) {
      const model = `flux-${voice.name}-${lang.code}`;
      const s = new SpeakSocket(GLOBAL_BASE, model, key);
      if (!(await s.waitOpen())) {
        problems.push(`${model}: did not open (${s.error?.message ?? JSON.stringify(s.closed)})`);
        continue;
      }
      const files: string[] = [];
      for (const l of lines) {
        const turn = await speakLine(s, l.text);
        if (!turn || turn.pcm.length === 0) {
          problems.push(`${model} ${l.id}: no audio`);
          continue;
        }
        const name = `${voice.name}.${l.id}.wav`;
        writeFileSync(join(OUT_DIR, lang.code, name), wav(turn.pcm));
        files.push(`[${l.id}](${lang.code}/${name})`);
        ok += 1;
      }
      const warned = s.messages.filter((x) => x["type"] === "Warning");
      for (const w of warned)
        problems.push(`${model}: ${String(w["code"])} ${String(w["description"])}`);
      s.send({ type: "Close" });
      await sleep(300);
      s.close();
      const gender = voice.gender === "f" ? " ⚠ female voice, masculine copy" : "";
      index.push(`- **${voice.name}**${gender}: ${files.join(" · ")}`);
      process.stdout.write(`  ${model}: ${files.length}/${lines.length}\n`);
    }
    index.push("");
  }

  writeFileSync(join(OUT_DIR, "index.md"), `${index.join("\n")}\n`);
  console.log(`\n${ok} clip(s) and index.md written to ${OUT_DIR}`);
  if (problems.length > 0) {
    failed = true;
    console.log(`\n${problems.length} problem(s):`);
    for (const p of problems) console.log(`  - ${p}`);
  }
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const key = cfg.deepgram.apiKey;
  if (!key) {
    console.error("DEEPGRAM_API_KEY is unset. Nothing to verify.");
    process.exitCode = 1;
    return;
  }

  console.log(`\n-- 0  is the key valid? (REST, before any characters are billed)`);
  const auth = await fetch("https://api.deepgram.com/v1/auth/token", {
    headers: { Authorization: `Token ${key}` },
  });
  if (!auth.ok) {
    fail(`HTTP ${auth.status}: ${(await auth.text()).slice(0, 200)}`);
    process.exitCode = 1;
    return;
  }
  console.log("   ✔ 200");

  if (RENDER) await render(key);
  else await probes(key);

  console.log(
    failed
      ? "\nDone, with ✖ above. Each one contradicts something a Deepgram TTS client would assume."
      : "\nDone. Nothing here judges how it sounds: that is --render and a native speaker.",
  );
  if (failed) process.exitCode = 1;
}

await main();
