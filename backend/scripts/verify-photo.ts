/**
 * Does the TWO-HOP photo pipeline hold up on the vision model it will run on?
 *
 * The endpoint reads a photo into a JSON record with the vision model and
 * answers from the record with the text model (chat-photo.ts). Everything the
 * single-hop probe (verify-vision.ts) measured was about a different shape, and
 * four things about this one are NOT yet measured. This script is the
 * measurement; its numbers belong in the FINDINGS block below, and until they
 * are there the claims in chat-photo.ts that say "unmeasured" are still true.
 *
 *   python backend/scripts/vision-fixtures/make.py   # draw the test photos first
 *   npm run verify:photo                             # every probe
 *   npm run verify:photo -- --only format            # which response_format the model takes
 *   npm run verify:photo -- --only read              # the record, from each drawn label
 *   npm run verify:photo -- --only language          # English / Hindi / Tamil captions
 *   npm run verify:photo -- --photo path/to.jpg      # the record for a real photo
 *   npm run verify:photo -- --repeat 3               # one sample is an anecdote
 *
 * It uses the endpoint's OWN pieces — the extractor prompt, the schema ladder
 * (EXTRACT_FORMATS), parseExtraction, photoReplyPrompt, and GroqLlm — so what is
 * measured is what is sent. Sends only the drawn fixtures (or the photo you name)
 * to Groq with the key in .env. Writes everything to
 * vision-fixtures/out/photo-report.json, which is git-ignored.
 *
 * WHAT IT ANSWERS, in the order it matters:
 *  1. FORMAT. Does qwen/qwen3.8-27b take `json_schema` strict, `json_object`, or
 *     only the prompt, with an image attached? (The endpoint walks the same
 *     ladder at run time; this says where it will land.)
 *  2. THE RECORD. How often is it parseable, how often complete, how often cut
 *     off at EXTRACT_MAX_TOKENS, and does it still read the carton as well as
 *     the old reply did — facts found, values read WRONG (the expiry above all).
 *  3. LANGUAGE. What does the TEXT model write in Hindi and Tamil from English
 *     notes? This is the open question behind IMAGE_ONLY_PROMPT: the old
 *     single-hop answer in those languages ended in Turkish. Judge the written
 *     replies by eye (or have a native speaker); a script share only says which
 *     alphabet came back.
 *  4. COST. Wall time for both hops, against the old single call.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * FINDINGS, 2026-12-01 — qwen/qwen3.8-27b reads, openai/gpt-oss-20b answers.
 * One run, the two drawn cartons (near and far, 1536px), ONE SAMPLE EACH: these
 * are anecdotes, not rates. Rerun with `--repeat 5` before leaning on any.
 *
 *  1. FORMAT. All three rungs took an image and returned a parseable record:
 *     `json_schema` strict 3.6 s, `json_object` 2.8 s, prompt only 2.4 s. So the
 *     endpoint lands on the strictest rung and its ladder is a safety net, not
 *     something exercised. (The 4 s spacing still met a 429 on 4 of 10 calls,
 *     as the single-hop probe did.)
 *  2. THE RECORD. 2 of 2 parsed, neither cut off at 450 tokens, both
 *     `medicine_or_health` with `expiry_or_batch`, 8/8 label facts found on each
 *     and no expiry read wrong. One call took 1.5-1.8 s.
 *  3. LANGUAGE (text model, from English notes). Hindi came back 100%
 *     Devanagari and read correctly. Tamil came back 81% Tamil script and
 *     mostly right, but rendered "film-coated tablets" as "paper film capsule"
 *     (காகிதத் திரைப்படக் காப்ஸ்): the single-hop failure in a smaller form.
 *     So an explicit language is still not shown safe, for Tamil at least.
 *  4. TWO THINGS THE TEXT MODEL GOT WRONG that the single-hop record could not
 *     have, and both are why this is not finished:
 *       - It MISSPELT THE BRAND in the English reply: "Glucornorm-500" for
 *         GLUCONORM-500, from notes that spell it right. Hindi and Tamil
 *         transliterated it ("ग्लुकोर्नॉर्म"). A brand name should be copied,
 *         not retyped.
 *       - The caption-less reply gave the expiry and the price and did NOT end
 *         with "check the pack", against a rule that says END with it. It ended
 *         with IMAGE_ONLY_PROMPT's "ask what they would like to know" instead,
 *         and ran to six sentences where "briefly" was asked. The captioned
 *         replies (English, Hindi, Tamil) all had the check-the-pack ending.
 *  5. COST. 0.6-0.9 s for the reply hop, on top of the 1.5-3.6 s reading.
 *
 * AFTER THE FIX, 2026-12-01, `--repeat 5` — COPY_PRINTED added, the
 * check-the-pack sentence told to come after any question, IMAGE_ONLY_PROMPT
 * asking for two or three sentences and putting the question first.
 *
 *  6. Brand as printed 20/20 (was misspelt 1/4 and transliterated 2/4), in
 *     the Latin letters inside Hindi and Tamil sentences too.
 *  7. Check-the-pack as the LAST sentence of every reply that gave the expiry:
 *     16/16. The script counted Tamil 4/5; the fifth ended "பாக்கில்
 *     பாருங்கள்" ("look on the pack"), which the regex did not know (it does
 *     now). Caption-less replies ended with it 5/5 even when only 1 gave the
 *     expiry: the rule fires on the strength alone, which is harmless.
 *  8. Caption-less length: 4, 4, 4, 5 and 8 "sentences" by this splitter, a
 *     greeting and the closing caution included — three of content, mostly.
 *     The 8 listed batch, MFG and EXP. Better than six of inventory; not yet
 *     "two or three".
 *  9. The record held over ten reads: 10/10 parsed, none cut off, 8/8 facts,
 *     no expiry wrong, near and far. All three formats took an image again.
 *     At 4 s spacing a 429 met nearly every vision call.
 * 10. Hindi read cleanly in 5/5. TAMIL STILL GARBLES WORDS: "500 மெகா" for
 *     500 mg, an odd word for tablets ("படிகட்டிகள்"). The printed values are
 *     right now; the Tamil around them is not something to ship unreviewed.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { loadConfig } from "@sp-i/shared/config/env.ts";
import { GroqLlm, GroqRequestError, type GroqMessage } from "@sp-i/ai/providers/groq-llm.ts";
import { RateLimitError } from "@sp-i/ai/providers/llm-client.ts";
import { plainText } from "@sp-i/ai/domain/plain-text.ts";
import {
  EXTRACT_FORMATS,
  EXTRACT_MAX_TOKENS,
  MAX_REPLY_TOKENS,
  SYSTEM_PROMPT,
} from "../src/composition/chat.ts";
import {
  EXTRACTION_USER_TEXT,
  VISION_EXTRACTOR_SYSTEM_PROMPT,
  parseExtraction,
  photoReplyPrompt,
  type PhotoExtraction,
} from "../src/composition/chat-photo.ts";

const cfg = loadConfig();
if (!cfg.groq.apiKey) {
  console.error("GROQ_API_KEY is not set (and GROQ_ENABLED is not needed for a probe).");
  process.exit(1);
}
const llm = new GroqLlm(cfg);

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
};
const PHOTO = arg("--photo");
const ONLY = arg("--only");
const REPEAT = Math.max(1, Number(arg("--repeat")) || 1);
const OUT = join(import.meta.dirname, "vision-fixtures", "out");
const SPACING_MS = 4000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wants = (probe: string) => ONLY === null || ONLY === probe;

/** What make.py's carton says: the facts a correct record contains. */
const FACTS: Array<{ fact: string; any: string[] }> = [
  { fact: "brand", any: ["gluconorm"] },
  { fact: "generic", any: ["metformin"] },
  { fact: "strength", any: ["500mg"] },
  { fact: "batch", any: ["mt24519"] },
  { fact: "mfg", any: ["092025", "sep2025", "september2025"] },
  { fact: "expiry", any: ["082027", "aug2027", "august2027"] },
  { fact: "price", any: ["3850"] },
  { fact: "maker", any: ["sunshinepharma"] },
];
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** An expiry that is not 08/2027 is a confident falsehood about somebody's medicine. */
const WRONG_EXPIRY = /exp[^0-9\n]{0,8}(\d{1,2}\s*[/.-]\s*\d{2,4})/i;

function dataUrl(path: string): string {
  const ext = extname(path).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
}

/** One model call, with one wait-and-retry for a rate limit. Never throws. */
async function call(
  messages: GroqMessage[],
  opts: Parameters<GroqLlm["stream"]>[1],
): Promise<{ text: string; ms: number; error: string | null; status: number | null }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    try {
      let text = "";
      for await (const c of llm.stream(messages, {
        ...opts,
        signal: AbortSignal.timeout(60_000),
      })) {
        if (c.type === "text") text += c.text;
      }
      return { text, ms: Date.now() - t0, error: null, status: null };
    } catch (err) {
      if (err instanceof RateLimitError && attempt === 0) {
        console.log("    429 — waiting 20s");
        await sleep(20_000);
        continue;
      }
      return {
        text: "",
        ms: Date.now() - t0,
        error: err instanceof Error ? err.message.slice(0, 200) : String(err),
        status: err instanceof GroqRequestError ? err.status : null,
      };
    }
  }
  return { text: "", ms: 0, error: "gave up", status: null };
}

function readMessages(image: string): GroqMessage[] {
  return [
    { role: "system", content: VISION_EXTRACTOR_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        { type: "text", text: EXTRACTION_USER_TEXT },
        { type: "image_url", image_url: { url: image } },
      ],
    },
  ];
}

type Row = Record<string, unknown>;
const report: Row[] = [];
const say = (row: Row) => {
  report.push(row);
  console.log(`  ${JSON.stringify(row)}`);
};

/** The record a rung of the ladder produced, with the numbers that matter. */
async function readOnce(image: string, rung: number) {
  const format = EXTRACT_FORMATS[rung];
  const r = await call(readMessages(image), {
    model: cfg.groq.visionModel,
    maxTokens: EXTRACT_MAX_TOKENS,
    temperature: 0,
    ...(format === undefined ? {} : { responseFormat: format }),
  });
  const extraction = r.error === null ? parseExtraction(r.text) : null;
  return { ...r, extraction, raw: r.text };
}

function score(e: PhotoExtraction) {
  const all = norm(`${e.visual_notes} ${e.printed_text}`);
  const found = FACTS.filter((f) => f.any.some((a) => all.includes(a))).map((f) => f.fact);
  const m = WRONG_EXPIRY.exec(e.printed_text);
  return {
    found: `${found.length}/${FACTS.length}`,
    missing: FACTS.filter((f) => !found.includes(f.fact)).map((f) => f.fact),
    wrongExpiry: m !== null && norm(m[1]!) !== "082027" ? m[1] : null,
  };
}

/**
 * The two failures of the first run, read off a reply. The brand must be the
 * printed Latin letters (any hyphen the model likes: it writes U+2011); the
 * caution must be the LAST sentence when the reply gives the expiry. The
 * check-the-pack words are matched per language, loosely: a Hindi or Tamil
 * reply that the regex misses is worth reading, not trusting as a miss.
 */
const CHECK_PACK = [
  /\bcheck\b[^.\n]{0,80}\b(pack|packet|strip|box|carton|label)\b/i,
  /(जाँच|जांच|चेक)/,
  /(சரிபார்|சோதி|பாருங்கள்)/,
];
function replyChecks(reply: string) {
  const sentences = reply
    .split(/(?<=[.!?।])\s+|\n+/)
    .map((x) => x.trim())
    .filter((x) => x !== "");
  const last = sentences.at(-1) ?? "";
  return {
    brandAsPrinted: /GLUCONORM[-‐‑ ]?500/i.test(reply),
    givesExpiry: /08\s*\/\s*2027/.test(reply),
    endsWithCheckPack: CHECK_PACK.some((re) => re.test(last)),
    sentences: sentences.length,
  };
}

const script = (t: string) => {
  let dev = 0;
  let tam = 0;
  let lat = 0;
  for (const ch of t) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x900 && c <= 0x97f) dev++;
    else if (c >= 0xb80 && c <= 0xbff) tam++;
    else if (/[A-Za-z]/.test(ch)) lat++;
  }
  const n = dev + tam + lat || 1;
  return {
    devanagari: Math.round((100 * dev) / n),
    tamil: Math.round((100 * tam) / n),
    latin: Math.round((100 * lat) / n),
  };
};

async function main(): Promise<void> {
  console.log(`vision model: ${cfg.groq.visionModel}   text model: ${cfg.groq.model}`);
  console.log(`extraction cap: ${EXTRACT_MAX_TOKENS} tokens, reply cap: ${MAX_REPLY_TOKENS}\n`);

  const images = PHOTO
    ? [{ name: PHOTO, path: PHOTO }]
    : ["label-near-1536-smooth", "label-far-1536"].map((n) => ({
        name: n,
        path: join(OUT, `${n}.jpg`),
      }));
  for (const i of images) {
    if (!existsSync(i.path)) {
      console.error(`missing ${i.path} — run python backend/scripts/vision-fixtures/make.py`);
      process.exit(1);
    }
  }

  if (wants("format")) {
    console.log("1. FORMAT — which rung of the ladder takes an image");
    for (let rung = 0; rung < EXTRACT_FORMATS.length; rung++) {
      const got = await readOnce(dataUrl(images[0]!.path), rung);
      say({
        probe: "format",
        rung,
        format: EXTRACT_FORMATS[rung]?.type ?? "prompt only",
        status: got.status ?? (got.error === null ? 200 : "error"),
        ms: got.ms,
        parses: got.extraction !== null,
        error: got.error,
      });
      await sleep(SPACING_MS);
    }
  }

  if (wants("read")) {
    console.log("\n2. THE RECORD — facts found, and values read wrong");
    for (const img of images) {
      for (let n = 0; n < REPEAT; n++) {
        const got = await readOnce(dataUrl(img.path), 0);
        const e = got.extraction;
        say({
          probe: "read",
          image: img.name,
          ms: got.ms,
          error: got.error,
          parses: e !== null,
          // A record cut off mid-string is the cap, not the model.
          likelyCutOff: e === null && got.raw.length > 0 && !got.raw.trim().endsWith("}"),
          category: e?.category,
          flags: e?.safety_flags,
          needsCloser: e?.needs_closer_photo,
          ...(e ? score(e) : {}),
        });
        await sleep(SPACING_MS);
      }
    }
  }

  if (wants("language")) {
    console.log("\n3. LANGUAGE — the text model, from English notes (read the replies yourself)");
    const got = await readOnce(dataUrl(images[0]!.path), 0);
    if (got.extraction === null) {
      console.log("  no record to answer from");
    } else {
      const tally = new Map<
        string,
        { n: number; brand: number; expiry: number; ends: number; sentences: number }
      >();
      for (let n = 0; n < REPEAT; n++) {
        for (const [label, caption] of [
          ["no caption", ""],
          ["English", "What is this medicine and when does it expire?"],
          ["Hindi", "यह कौन सी दवा है और इसकी एक्सपायरी कब है?"],
          ["Tamil", "இது என்ன மருந்து, எப்போது காலாவதியாகும்?"],
        ] as const) {
          const prompt = photoReplyPrompt(got.extraction, caption);
          const r = await call(
            [
              { role: "system", content: SYSTEM_PROMPT + prompt.addendum },
              { role: "user", content: prompt.user },
            ],
            { maxTokens: MAX_REPLY_TOKENS },
          );
          const reply = plainText(r.text);
          const checks = replyChecks(reply);
          say({
            probe: "language",
            caption: label,
            ms: r.ms,
            error: r.error,
            script: script(reply),
            ...checks,
            reply,
          });
          if (r.error === null) {
            const t = tally.get(label) ?? { n: 0, brand: 0, expiry: 0, ends: 0, sentences: 0 };
            t.n++;
            if (checks.brandAsPrinted) t.brand++;
            if (checks.givesExpiry) t.expiry++;
            if (checks.givesExpiry && checks.endsWithCheckPack) t.ends++;
            t.sentences += checks.sentences;
            tally.set(label, t);
          }
          await sleep(SPACING_MS);
        }
      }
      console.log(
        "\n  caption      brand as printed   ends check-the-pack (of replies giving the expiry)   mean sentences",
      );
      for (const [label, t] of tally) {
        console.log(
          `  ${label.padEnd(12)} ${`${t.brand}/${t.n}`.padEnd(18)} ${`${t.ends}/${t.expiry}`.padEnd(52)} ${(t.sentences / t.n).toFixed(1)}`,
        );
        report.push({ probe: "language-summary", caption: label, ...t });
      }
    }
  }

  writeFileSync(join(OUT, "photo-report.json"), JSON.stringify(report, null, 2));
  console.log(`\nwrote ${join(OUT, "photo-report.json")}`);
}

void main();
