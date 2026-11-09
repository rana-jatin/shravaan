/**
 * Which speakable language a piece of WRITTEN text is in, from its script.
 *
 * For text nobody spoke: a typed-chat reply read aloud by the phone's 🔊 button
 * (backend/src/composition/chat-speech.ts). The voice line never needs this —
 * it knows its language from the ASR and the gates, and a reply it composed is
 * in the language it asked for.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * SCRIPT, NOT LANGUAGE, and the two differ in exactly one place that matters:
 * Devanagari is Hindi AND Marathi. The caller breaks that tie with what it
 * knows about the person; without it, Hindi, which is also the refusal
 * ladder's first choice. Bengali script is Assamese too, but Assamese is not
 * speakable, so there is no tie to break.
 *
 * MOST LETTERS WIN, against Latin as well. A Hindi reply naming "DOLO-650" is
 * Hindi, and an English reply quoting one Tamil word is English: a voice
 * reading its own script with a few foreign words is how Bulbul is used on
 * every code-mixed call, and a voice reading a script it does not know is
 * noise. Digits and punctuation count for nobody.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import type { LanguageCode } from "@sp-i/shared/domain/types.ts";

/** The Unicode block of each speakable script, and who speaks it. */
const SCRIPTS: readonly { from: number; to: number; code: LanguageCode }[] = [
  { from: 0x0900, to: 0x097f, code: "hi-IN" }, // Devanagari — or Marathi, see above
  { from: 0x0980, to: 0x09ff, code: "bn-IN" }, // Bengali
  { from: 0x0a00, to: 0x0a7f, code: "pa-IN" }, // Gurmukhi
  { from: 0x0a80, to: 0x0aff, code: "gu-IN" }, // Gujarati
  { from: 0x0b00, to: 0x0b7f, code: "or-IN" }, // Odia
  { from: 0x0b80, to: 0x0bff, code: "ta-IN" }, // Tamil
  { from: 0x0c00, to: 0x0c7f, code: "te-IN" }, // Telugu
  { from: 0x0c80, to: 0x0cff, code: "kn-IN" }, // Kannada
  { from: 0x0d00, to: 0x0d7f, code: "ml-IN" }, // Malayalam
];

/** Every language written in Devanagari that Bulbul speaks. */
const DEVANAGARI: ReadonlySet<LanguageCode> = new Set(["hi-IN", "mr-IN"]);

const LATIN_LETTER = /[A-Za-z]/;

/**
 * The language to read `text` aloud in.
 *
 * `preferred` is the person's own language, if known. It is used ONLY to tell
 * Hindi from Marathi; it never overrides what the text is written in, because
 * a Tamil voice reading an English sentence is worse than an English one.
 */
export function languageOfScript(text: string, preferred?: LanguageCode | null): LanguageCode {
  const counts = new Map<LanguageCode, number>();
  let latin = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const script = SCRIPTS.find((s) => cp >= s.from && cp <= s.to);
    if (script) counts.set(script.code, (counts.get(script.code) ?? 0) + 1);
    else if (LATIN_LETTER.test(ch)) latin++;
  }

  let best: LanguageCode | null = null;
  let bestCount = 0;
  for (const [code, n] of counts) {
    if (n > bestCount) {
      best = code;
      bestCount = n;
    }
  }

  if (best === null || bestCount <= latin) return "en-IN";
  if (best === "hi-IN" && preferred && DEVANAGARI.has(preferred)) return preferred;
  return best;
}
