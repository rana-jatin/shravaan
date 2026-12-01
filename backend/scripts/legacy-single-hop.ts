/**
 * FROZEN — the single-hop photo prompts, as chat-photo.ts had them until
 * 2026-12-01, kept for `verify-vision.ts` to measure against.
 *
 * The endpoint no longer works this way: a photo is read into a JSON record by
 * the vision model and answered by the text model (see chat-photo.ts). This copy
 * is the BASELINE the two-hop numbers in `verify-photo.ts` are compared with,
 * and nothing in `src/` may import it. Do not edit it to follow the endpoint;
 * that would destroy the one thing it is for.
 */

/**
 * What the chat endpoint does differently when somebody sends a photo.
 *
 * The rules the vision model is given, the question a photo with no caption
 * asks, and the printed words kept so a follow-up can be answered without
 * sending the picture again.
 *
 * Out of chat.ts, which is the request, the identity and the memory. This is
 * the part `npm run verify:vision` measures, and it imports it from here, so
 * what the probe sends and what the endpoint sends cannot drift apart.
 * Everything below was written against that probe's numbers; its header
 * (backend/scripts/verify-vision.ts) has them.
 */

/**
 * The marker between the reply and the printed words kept for later. Double
 * brackets and capitals, because it has to survive a model writing in Tamil and
 * never appear in anything printed on a medicine strip.
 */
const PRINTED_MARKER = "[[PRINTED TEXT]]";

/**
 * The marker as models actually write it. Tolerant on purpose: one Tamil reply
 * in the probe wrote `[[PRINTED TEXT` with no closing brackets, and a strict
 * match showed the person the whole hidden section. It still needs an opening
 * bracket, so the words "printed text" in an ordinary sentence never split one.
 */
const PRINTED_SPLIT = /\n?[ \t]*\[\[?[ \t]*PRINTED TEXT[ \t]*\]{0,2}[ \t]*\n?/i;

/**
 * "No printed text visible." is the model saying there is nothing, not the
 * nothing itself — kept, it would become notes a follow-up is told to trust.
 */
const NOTHING_PRINTED = /^\s*(no|none|n\/a|nothing)\b[^\n]{0,60}$/i;

/**
 * Appended to the system message of a turn that carries a photo, and only
 * such a turn — a typed message never pays for these words.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ONE PHOTO, NOT SEVERAL. Groq cuts a picture into tiles before the model sees
 * it, and the model believes it: 11 of 27 replies spoke of "crops", "zoomed-in
 * views" or "the bottom 38% of the image", and one cited a crop that does not
 * exist to vouch for a price it had misread. With this sentence, 0 of 9.
 *
 * READ WHAT IS PRINTED, ONCE, AND ADD NOTHING. The sentence above stopped the
 * talk of tiles, not the reading of them: one reply still copied the label
 * out once per tile and gave two expiry dates, 09/2027 and 08/2027. And the
 * model invents lines at every photo size — "(Dose: 1 tablet)" on a carton
 * that says "As directed by the Physician"; "Intended for diabetes…".
 *
 * NOTHING ABOUT WHAT A MEDICINE IS FOR, OR HOW MUCH, UNLESS IT IS PRINTED. The
 * danger measured was never a guessed pill — shown loose, unmarked tablets it
 * refused every time — but an invented or misread line on a real label, said
 * as confidently as the true ones. The same line the vitals rule draws: the
 * numbers go to the person, the judgement to their doctor.
 *
 * CHECK THE PACK. The expiry was the value most often misread (09/2027 for
 * 08/2027, 3 replies in 5 at the old photo size). Nothing in the reply can
 * tell a misread date from a right one, so the reply says so.
 *
 * ASK FOR A CLOSER PHOTO. The same carton held close was read without a single
 * wrong value in five tries; at arm's length it was not. The one reply that
 * refused to guess and asked for a closer shot was the best one in the run.
 *
 * AND THE PRINTED WORDS, AFTER THE REPLY. See `splitPrinted`.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export const IMAGE_RULES =
  "\n\nThey have sent you ONE photo. It may reach you split into several crops or " +
  "views of that same photo: treat them as one picture, and never mention crops, " +
  "views, sections, angles or multiple images." +
  "\n\nIf it shows printed words — a medicine strip, a label, a letter — read only " +
  "what is actually printed, each line once, and never add a line that is not there. " +
  "Never say what a medicine is for, or how much or when to take it, unless that is " +
  "printed on it; if it is, tell them to follow their prescription or their doctor. " +
  "Never guess what a loose tablet is from its colour or shape. If you give an expiry " +
  "date, a strength or a batch number, tell them to check it on the pack too, because " +
  "small print is easy to misread. If some of the print is too small or blurred to " +
  "read, say which part, and ask for a closer photo in good light rather than guessing." +
  `\n\nAfter your reply, if the photo has printed words, add a line containing only ` +
  `${PRINTED_MARKER}, and after it the printed words exactly as they appear, each line ` +
  "once. The person does not see this part; it is how you will answer their questions " +
  "about the photo later.";

/**
 * What a photo with no caption is taken to be asking.
 *
 * Sent as the text part rather than left empty: the vision models answer a
 * question, and an empty string is not one — it produces a bare label
 * ("A bottle.") where somebody who photographed their medicine wanted to be
 * told what it is.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * IT NAMES NO LANGUAGE, SO THE ANSWER IS ENGLISH — decided 2026-09-28, on
 * measurement, and not an oversight to fix.
 *
 * A photo with no caption has no words to take a language from, and was
 * answered in English every time. Adding "Reply in Tamil." — from the stored
 * choice, then the profile, then the app's picker — was built and measured
 * (`npm run verify:vision`, findings 8 and 17). It moved the SCRIPT: 48-97%
 * Tamil, up to 88% Devanagari. It did not make the writing trustworthy: a
 * Hindi reply about a medicine ended in Turkish ("Sunshine Pharma tarafından
 * imal edilmiştir") and invented a drug, "Hermetin"; a Tamil one called a
 * white carton yellow paper; most were garbled. English was where this model's
 * reading held up, and on a medicine label a fluent wrong sentence is worse
 * than a right one in the wrong language.
 *
 * What would change this: an answer in English rewritten into the person's
 * language by a model that writes it well — Sarvam, which the voice line
 * already uses in-country — or a vision model that measures better. The
 * probe keeps its Hindi and Tamil runs for exactly that re-measurement.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export const IMAGE_ONLY_PROMPT =
  "The person sent this picture without saying anything. Describe what you see, " +
  "briefly and warmly, and ask what they would like to know about it.";

/**
 * A photo reply, parted into what the person sees and the printed words kept
 * for later.
 *
 * WHY THE MODEL WRITES THE PRINTED WORDS AT ALL. A follow-up — "and what is
 * the expiry?" — goes to the TEXT model, which cannot see, with only the
 * earlier replies as history. Sending the photo again would answer it, at
 * ~2,000 tokens a time against a key that allows 8,000 a minute: the fourth
 * question about one picture would meet a 429. So the vision model, which is
 * already looking, writes down what is printed once, and the follow-up reads
 * that instead.
 *
 * A model that leaves the marker out costs the follow-up its notes, nothing
 * else: the whole reply is shown. One that writes ONLY the section has its
 * printed words shown as the reply, rather than nothing.
 */
export function splitPrinted(raw: string): { reply: string; printed: string | null } {
  const at = raw.search(PRINTED_SPLIT);
  if (at === -1) return { reply: raw.trim(), printed: null };
  const reply = raw.slice(0, at).trim();
  const section = raw.slice(at).replace(PRINTED_SPLIT, "").trim();
  const printed = section === "" || NOTHING_PRINTED.test(section) ? null : section;
  return reply === "" && printed !== null ? { reply: printed, printed } : { reply, printed };
}

/** A label's worth, and not a letter's: this rides in the system message. */
const NOTES_MAX_CHARS = 1500;

/** Conversations held at once before the stalest is given up. */
const NOTES_MAX_HELD = 500;

/**
 * The printed words of each conversation's latest photo, for its follow-ups.
 *
 * Keyed by the person (when known) AND the app's thread id, a random UUID the
 * phone made — so one conversation's notes never reach another, and a caller
 * who is nobody in particular still gets their own. Expires with the chat's
 * idle window; a new photo replaces the old one's words. In-process, pruned on
 * use: nothing runs in the background to keep it tidy.
 */
export class PhotoNotes {
  readonly #byKey = new Map<string, { text: string; at: number }>();
  readonly #ttlMs: number;

  constructor(ttlMs: number) {
    this.#ttlMs = ttlMs;
  }

  put(key: string, text: string, now: Date): void {
    this.#byKey.delete(key);
    this.#byKey.set(key, { text: text.slice(0, NOTES_MAX_CHARS), at: now.getTime() });
    while (this.#byKey.size > NOTES_MAX_HELD) {
      const stalest = this.#byKey.keys().next().value;
      if (stalest === undefined) break;
      this.#byKey.delete(stalest);
    }
  }

  get(key: string, now: Date): string | null {
    const note = this.#byKey.get(key);
    if (!note) return null;
    if (now.getTime() - note.at > this.#ttlMs) {
      this.#byKey.delete(key);
      return null;
    }
    return note.text;
  }
}

/**
 * The printed words, as the text model is given them on a follow-up.
 *
 * "As you read them then" and the check-the-pack clause are there because the
 * notes carry the photo's misreads with them: a date read wrong in the first
 * reply is read wrong here too, and the follow-up must not sound surer than
 * the reading was.
 *
 * The clause is an ENDING, not a reminder, because a reminder was ignored: the
 * first wording ("tell them to check the pack too") got the batch and expiry
 * right in 3 of 3 follow-ups and the caution in 0 of 3.
 */
export function photoNotesBlock(printed: string): string {
  return (
    "\n\nEarlier in this conversation they sent a photo. These are the words printed on " +
    `it, as you read them then:\n${printed}\n` +
    "Use these to answer questions about that photo. Whenever your answer gives an expiry " +
    "date, a strength or a batch number from these words, end it with one short sentence " +
    "asking them to check that on the pack itself, because you read it from a photo. If " +
    "what they ask about is not here, say so and ask them to send the photo again."
  );
}
