/**
 * The deterministic half of keeping somebody's identity out of a photo's notes.
 *
 * WHY CODE AND NOT THE MODEL. The vision model is asked to call an ID or a card
 * "sensitive_pii" and to blank what it read, and it will usually do so. "Usually"
 * is not a property to build a privacy promise on, so every extraction is also
 * run through the patterns below, after parsing and before anything is stored or
 * handed to the text model.
 *
 * WHAT THIS CANNOT DO. The photo has already reached Groq by the time this runs;
 * nothing here un-sends it. What it decides is what THIS server keeps and says.
 * The reply must not claim more than that (see the `sensitive_pii` rule in
 * chat-photo.ts), and the app's photo notice is where the sending is disclosed.
 *
 * TWO TIERS, because a bill is not an Aadhaar card.
 *  - BLOCK — an identity document or a payment card. The whole photo is treated
 *    as private: nothing read from it is kept, said, or remembered.
 *  - REDACT — a one-time code, a CVV or a PIN. Those are secrets, but a bank's
 *    SMS or a courier slip that contains one is still a document the person may
 *    want read, so the digits are replaced and the rest stays.
 * An account or consumer number on a utility bill is neither, and is let
 * through: decided 2026-12-01. Blanking every bill that prints one would make
 * "read me this bill" — most of what a document photo is for — fail. The old
 * pattern in the proposal that matched `account|a/c|ifsc` followed by twelve
 * digits would have done exactly that.
 *
 * ONE KNOWN CROSSING: a bill number printed in groups of four ("5234 5678 9012")
 * is shaped exactly like an Aadhaar number and is blocked as one. Nothing in the
 * text can tell them apart, and the two errors are not the same size — an
 * unread bill is a retake, a kept Aadhaar number is not undoable.
 *
 * FALSE POSITIVES ARE THE COST OF EACH PATTERN, so each is as narrow as it can
 * be and has a case in chat-photo.test.ts that must not trip it:
 *  - A card number must pass the Luhn check and be 15-19 digits. A 13-digit EAN
 *    barcode — on nearly every medicine carton, and 890… in India — is under
 *    the length and would otherwise pass Luhn one time in ten.
 *  - Passport, voter and licence numbers are only matched next to their name,
 *    because their shapes (a letter and seven digits) are also what a batch
 *    number looks like.
 *  - PAN and a grouped 12-digit Aadhaar are specific enough to match alone.
 */

/** Marks where a secret was; kept so a line still reads as a sentence. */
export const REDACTED = "[hidden]";

/** Luhn, over digits only. */
function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** A run of 15-19 digits, spaces or hyphens allowed between groups. */
const CARD_CANDIDATE = /(?<![\d-])(?:\d[ -]?){14,18}\d(?![\d-])/g;

function containsCardNumber(text: string): boolean {
  for (const m of text.matchAll(CARD_CANDIDATE)) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length >= 15 && digits.length <= 19 && luhn(digits)) return true;
  }
  return false;
}

/** Identity documents. Each entry is one reason to treat the photo as private. */
const IDENTITY_PATTERNS: RegExp[] = [
  // PAN: five letters, four digits, a letter.
  /\b[A-Z]{5}\d{4}[A-Z]\b/,
  // Aadhaar as printed: 4-4-4, first digit 2-9, spaced or hyphenated, and not the
  // tail of a longer run of groups (a 16-digit card number ends in one).
  /(?<!\d[ -]?)[2-9]\d{3}[ -]\d{4}[ -]\d{4}(?![ -]?\d)/,
  // Aadhaar or its virtual id, named, in any grouping.
  /\b(?:aadhaar|aadhar|uidai|vid)\b[\s:.#-]*(?:(?:no|number|id|card)\b[\s:.#-]*)?\d{4}[ -]?\d{4}[ -]?\d{4}/i,
  // Passport, voter (EPIC) and driving licence numbers, only beside their name.
  /\bpassport\b[^\n]{0,24}\b[A-Z]\d{7}\b/i,
  /\b(?:epic|voter|election)\b[^\n]{0,24}\b[A-Z]{3}\d{7}\b/i,
  /\b(?:driving|licen[cs]e|d\.?l\.?)\b[^\n]{0,24}\b[A-Z]{2}[ -]?\d{2}[ -]?\d{4,11}\b/i,
];

/**
 * A one-time code, CVV or PIN, with the digits that follow it.
 *
 * A bare "PIN" is NOT here: on a courier slip or a bill it is the postal code
 * ("PIN: 560001"), and hiding it would break reading an address. Only a PIN
 * that says whose secret it is — UPI, ATM, card, M-PIN — is a secret.
 */
const SECRET_CODE =
  /\b(cvv2?|cvc|otp|one[- ]time (?:password|code)|(?:upi|atm|card|debit|credit|secret|m)[ -]?pin)\b([\s:.#-]*(?:is\s+)?)\d{3,8}\b/gi;

/** Whether the text reads as an identity document or carries a payment card number. */
export function containsSensitivePii(text: string): boolean {
  return IDENTITY_PATTERNS.some((re) => re.test(text)) || containsCardNumber(text);
}

/** The text with one-time codes, CVVs and PINs replaced. Nothing else is touched. */
export function redactSecrets(text: string): string {
  return text.replace(SECRET_CODE, (_all, word: string, sep: string) => `${word}${sep}${REDACTED}`);
}
