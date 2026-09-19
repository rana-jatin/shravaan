/**
 * What W-0 measures: the calls for help somebody on the floor would actually
 * make, and the sounds that must NOT be taken for one.
 *
 * W-0 asks one question (docs/w0-help-detection.md): can a small detector on
 * the device hear these as well as today's always-on path does? Today's path is
 * the ASR plus the reviewed table in src/copy/emergency-intent.ts, so every
 * phrase here must be one that table raises the alarm on. A detector trained
 * on a phrase the table then ignores would open the stream and reach nobody.
 * `assertPhrasesMatchTable` checks that at the top of every W-0 script.
 *
 * A SHORT LIST, ON PURPOSE. The table has thirty-odd rows per language, and a
 * keyword detector does not scale to thirty — nor does the recording session.
 * These are the ones a frightened person shouts; the rest stay the table's job
 * once the stream is open. Hindi and English only, because those are the only
 * languages whose rows are reviewed.
 */

import type { LanguageCode } from "@sp-i/shared/domain/types.ts";
import { matchEmergency } from "../src/copy/emergency-intent.ts";

export type W0Phrase = {
  /** File-safe. The middle of `<speaker>__<id>__<position>__<take>.wav`. */
  id: string;
  language: LanguageCode;
  /** What to ask a person to say, the way they would say it. */
  say: string;
  /**
   * What Bulbul is given to render it. Devanagari for Hindi, on the assumption
   * that a Hindi voice reads its own script more reliably than a romanisation —
   * unverified; listen to a few before training on them.
   */
  synth: string[];
};

export const W0_PHRASES: readonly W0Phrase[] = [
  { id: "bachao", language: "hi-IN", say: "Bachao!", synth: ["बचाओ!", "बचाओ बचाओ!", "अरे बचाओ!"] },
  { id: "madad-karo", language: "hi-IN", say: "Madad karo!", synth: ["मदद करो!", "कोई मदद करो!"] },
  { id: "koi-hai", language: "hi-IN", say: "Koi hai?", synth: ["कोई है?", "अरे कोई है?"] },
  { id: "help", language: "en-IN", say: "Help!", synth: ["Help!", "Help! Help!"] },
  { id: "help-me", language: "en-IN", say: "Help me!", synth: ["Help me!", "Please help me!"] },
  {
    id: "somebody-help",
    language: "en-IN",
    say: "Somebody help!",
    synth: ["Somebody help!", "Somebody help me!"],
  },
];

/**
 * Where the person is when they say it. The last two are the point: nobody
 * calls for help leaning into a microphone.
 */
export const W0_POSITIONS = ["1m", "3m", "floor", "next-room"] as const;
export type W0Position = (typeof W0_POSITIONS)[number];

/**
 * Sentences a detector must ignore, rendered in Bulbul's voice as negatives.
 *
 * Two kinds, and both matter more than generic speech. NEAR MISSES share sounds
 * with a help phrase — "bachche", "madhav", "koi baat nahi", "hello". And THE
 * COMPANION'S OWN KIND OF SENTENCE: the device's loudspeaker is the voice its
 * microphone hears most, and a detector that fires on a medication reminder
 * opens the stream every time the companion speaks.
 */
export const W0_NEGATIVES: Readonly<Record<"hi-IN" | "en-IN", readonly string[]>> = {
  "hi-IN": [
    "बच्चों को बुलाओ, खाना तैयार है।",
    "बचत खाते में पैसे जमा करने हैं।",
    "कोई बात नहीं, कल देख लेंगे।",
    "माधव आज स्कूल नहीं गया।",
    "मदन भैया कल आएंगे।",
    "कोई हर्ज नहीं है।",
    "बचपन में हम गाँव में रहते थे।",
    "आपकी बीपी की गोली का समय हो गया है।",
    "क्या आपने खाना खा लिया?",
    "आज मौसम बहुत अच्छा है, धूप निकली है।",
    "मैं आपके लिए भजन चला देती हूँ।",
    "आज एकादशी है, सूर्योदय छह बजकर दस मिनट पर हुआ।",
  ],
  "en-IN": [
    "Hello, how are you today?",
    "That was very helpful, thank you.",
    "The helper will come on Monday.",
    "Somebody left the door open.",
    "Please pass me the salt.",
    "It is time for your blood pressure tablet.",
    "Have you had your lunch?",
    "The weather is lovely today.",
    "Shall I play some old songs for you?",
    "I will remind you again in ten minutes.",
  ],
};

/**
 * THE WAKE PHRASE CANDIDATES — W-0 item 1, named by the owner on 2026-09-19.
 * docs/w0-wake-phrase.md is the protocol.
 *
 * Each is measured on its own, so the two can be compared, and together, in
 * case both stay switched on. They share their risk: "okay" and "hey" are
 * everywhere in Hinglish, and "Shravan" is a month, a Monday fast, a story
 * every child knows (Shravan Kumar) and a word the panchang says out loud.
 *
 * `synth` is romanised, and rendered by Hindi and English voices alike: the
 * phrase is the same whatever language the household speaks, and what varies
 * is the accent. Whether Bulbul says "Shravaan" the way the family will is
 * unverified — listen before training, and add a Devanagari spelling here if
 * it does not.
 */
export type W0WakePhrase = { id: string; say: string; synth: string[] };

export const W0_WAKE_PHRASES: readonly W0WakePhrase[] = [
  {
    id: "hey-shravaan",
    say: "Hey Shravaan",
    synth: ["Hey Shravaan", "Hey Shravaan!", "Hey, Shravaan?"],
  },
  {
    id: "okay-shravaan",
    say: "Okay Shravaan",
    synth: ["Okay Shravaan", "Okay Shravaan!", "Okay, Shravaan."],
  },
];

/** The accents the candidates are rendered in by default. `--langs` adds more. */
export const W0_WAKE_LANGS = ["hi-IN", "en-IN"] as const;

/**
 * What a real person says that must NOT wake it, read aloud by each speaker
 * once per position. The ids start with `not-`, which is how evaluate.py tells
 * them from a candidate. Each is a near miss on one half of a phrase, which is
 * where a two-word phrase is weakest.
 */
export const W0_WAKE_CONFUSABLES: readonly { id: string; say: string }[] = [
  { id: "not-shravan-mahina", say: "Shravan ka mahina shuru ho gaya" },
  { id: "not-sawan", say: "Sawan aaya, ab baarish hogi" },
  { id: "not-shravan-kumar", say: "Shravan Kumar ki kahani sunao" },
  { id: "not-okay", say: "Okay, theek hai, baad mein karte hain" },
  { id: "not-hey-bhagwan", say: "Hey Bhagwan, kitni garmi hai" },
  { id: "not-ok-google", say: "Okay Google, aaj ka mausam batao" },
];

/**
 * Bulbul-voiced sentences the wake detector trains against, beside the help
 * set's W0_NEGATIVES. The same near misses as above, and the panchang's own
 * sentences: the loudspeaker is the voice the microphone hears most, and the
 * companion says "Shravan" every time somebody asks about the month.
 */
export const W0_WAKE_NEGATIVES: Readonly<Record<"hi-IN" | "en-IN", readonly string[]>> = {
  "hi-IN": [
    "श्रावण का महीना शुरू हो गया है।",
    "सावन में बहुत बारिश होती है।",
    "श्रवण कुमार अपने माता-पिता को तीर्थ यात्रा पर ले गए।",
    "ओके, ठीक है, कल बात करते हैं।",
    "हे भगवान, आज बहुत गर्मी है।",
    "आज श्रावण मास की एकादशी है।",
    "श्रावण सोमवार का व्रत कल है।",
    "ओके, मैं आपको दस मिनट में याद दिला दूँगी।",
    "श्रावणी, ज़रा इधर आना।",
  ],
  "en-IN": [
    "The month of Shravan begins next week.",
    "Okay, that sounds good.",
    "Hey, how are you doing today?",
    "Okay Google, what is the weather?",
    "Hey Siri, set an alarm for six.",
    "Shravan Kumar carried his parents on a pilgrimage.",
    "Okay, I will remind you again in ten minutes.",
    "Shravani, come here for a minute.",
  ],
};

/**
 * Every phrase, and every text rendered for it, must raise the alarm through
 * the reviewed table — and no negative may. Otherwise W-0 measures a detector
 * against the wrong answer key. And nothing in the wake set may raise it
 * either: a wake phrase the table took for a call for help would email the
 * family every time somebody said hello to the device.
 */
export function assertPhrasesMatchTable(): void {
  const bad: string[] = [];
  for (const p of W0_PHRASES) {
    for (const text of [p.say, ...p.synth]) {
      if (!matchEmergency(text, p.language)) bad.push(`${p.id}: "${text}" is not in the table`);
    }
  }
  const mustNotAlarm: Array<[string, string]> = [
    ...Object.entries(W0_NEGATIVES).flatMap(([l, lines]) =>
      lines.map((t): [string, string] => [t, l]),
    ),
    ...Object.entries(W0_WAKE_NEGATIVES).flatMap(([l, lines]) =>
      lines.map((t): [string, string] => [t, l]),
    ),
    ...W0_WAKE_PHRASES.flatMap((p) =>
      [p.say, ...p.synth].flatMap((t) => W0_WAKE_LANGS.map((l): [string, string] => [t, l])),
    ),
    ...W0_WAKE_CONFUSABLES.flatMap((c) => W0_WAKE_LANGS.map((l): [string, string] => [c.say, l])),
  ];
  for (const [text, language] of mustNotAlarm) {
    const m = matchEmergency(text, language);
    if (m) bad.push(`"${text}" raises the alarm (matched "${m.matched}")`);
  }
  if (bad.length > 0)
    throw new Error(`W-0 phrase list disagrees with the table:\n  ${bad.join("\n  ")}`);
}
