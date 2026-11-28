/**
 * The settings a person chose, validated and merged.
 *
 * Ported from elderguard-backend/app/schemas/preferences.py and
 * app/services/preferences_service.py, rules unchanged (docs/adr/0017).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT A PERSON CHOSE, AS DISTINCT FROM WHAT THE COMPANION WORKED OUT. "Call
 * me Amma", "speak slower" and "stop remembering things" are decisions, and a
 * decision that evaporates when a process restarts is not one the product ever
 * really honoured. So these are rows beside the identity they belong to, and
 * the companion reads them at the top of a session. Explicit beats learned
 * beats detected, and this is what gives the companion something to enforce.
 *
 * ⚠ THE ONE FREE-TEXT FIELD THE SAFETY RECORD ACCEPTS, AND IT IS FENCED. The
 * rule elsewhere is that no free text sits next to a health record, because the
 * companion holds a transcript of somebody's home and a `note` field would join
 * the two. `preferred_name` is identity, not that: it arrives because somebody
 * said "call me Amma" to a device with no screen. So it is accepted, stripped,
 * capped, and refused outright if it holds a control character or a line
 * break. Everything else here is a number in a range or a token from a closed
 * set.
 *
 * ⚠ NO HEALTH DATA, EVER. This object is rendered into the system prompt as
 * standing instructions on every turn, so whatever is in it shapes every
 * sentence the device says.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  CONTROL_OR_FORMAT,
  charLength,
  isFiniteNumber,
  isPlainObject,
  type Checked,
  type FieldError,
} from "./validation.ts";

/**
 * A pace outside this is not a preference, it is a typo. The bound mirrors the
 * clamp in the companion's `setPace`, which stays authoritative: below 0.6 the
 * voice drags enough to sound broken, above 1.4 it stops being restful, and
 * those are facts about a TTS voice this package never hears.
 */
export const PACE_MIN = 0.6;
export const PACE_MAX = 1.4;
export const MAX_NAME = 80;
export const MAX_PRONOUNS = 32;

export const RESPONSE_LENGTHS = ["brief", "normal"] as const;
export type ResponseLength = (typeof RESPONSE_LENGTHS)[number];

/**
 * A BCP-47 SHAPE, NOT A WHITELIST. Which languages can be SPOKEN is the
 * companion's speakability gate, and that list lives in its config and moves.
 * A second copy here would be the one that goes stale, and refusing a language
 * the companion had just learned to speak is worse than storing a tag it then
 * declines for itself.
 */
const BCP47 = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;
/** IANA zone names, "Asia/Kolkata" or "UTC". Shape only, for the same reason. */
const IANA = /^[A-Za-z][A-Za-z0-9+_-]*(?:\/[A-Za-z0-9+._-]+){0,2}$/;

export type Preferences = {
  /** What they asked to be called, which is not always their name. */
  preferred_name: string | null;
  /** As stated by them. Null means they/them: see JsonContext in shared/. */
  pronouns: string | null;
  /** BCP-47, stored as given. Whether it can be spoken is the companion's call. */
  preferred_language: string | null;
  /** IANA zone. */
  timezone: string | null;
  speech_pace: number | null;
  response_length: ResponseLength | null;
  /**
   * The off switch. Never null, and true by default, because a null here
   * would have to be read as consent by anything that forgot to handle it.
   */
  memory_enabled: boolean;
  /** When any of this last changed, so somebody can tell "never set" from "overwritten". */
  updated_at: Date | null;
};

/**
 * No row is not an error and not an empty object: it is the defaults. A
 * session must open for somebody who never touched a setting, without telling
 * "we have no preferences" from "they prefer the defaults".
 */
export const DEFAULT_PREFERENCES: Readonly<Preferences> = Object.freeze({
  preferred_name: null,
  pronouns: null,
  preferred_language: null,
  timezone: null,
  speech_pace: null,
  response_length: null,
  memory_enabled: true,
  updated_at: null,
});

/**
 * A partial update. ABSENT AND NULL ARE DIFFERENT, deliberately: an absent
 * key leaves the setting alone, and null clears it. Clearing is how a person
 * un-sets a preferred name and goes back to the name on their account, and
 * without the distinction no setting could ever be undone through the API.
 */
export type PreferencesPatch = {
  preferred_name?: string | null;
  pronouns?: string | null;
  preferred_language?: string | null;
  timezone?: string | null;
  speech_pace?: number | null;
  response_length?: ResponseLength | null;
  memory_enabled?: boolean | null;
};

const PATCH_KEYS = [
  "preferred_name",
  "pronouns",
  "preferred_language",
  "timezone",
  "speech_pace",
  "response_length",
  "memory_enabled",
] as const satisfies readonly (keyof PreferencesPatch)[];

/**
 * Validate a patch as both doors (the companion's and the dashboard's) send it.
 *
 * A KEY THIS SCHEMA DOES NOT NAME IS REFUSED, NOT IGNORED. A `note` arriving
 * here and being silently dropped looks identical to one being stored, and
 * what the person said stays on the companion's side of this boundary. A
 * caller sending something unnamed should be told so.
 */
export function parsePreferencesPatch(input: unknown): Checked<PreferencesPatch> {
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ field: "", message: "preferences are a JSON object" }] };
  }
  const errors: FieldError[] = [];
  const patch: PreferencesPatch = {};

  for (const key of Object.keys(input)) {
    if (!(PATCH_KEYS as readonly string[]).includes(key)) {
      errors.push({ field: key, message: "is not a setting this service stores" });
    }
  }

  const text = (key: "preferred_name" | "pronouns" | "preferred_language" | "timezone") => {
    const value = input[key];
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value === "string") return value;
    errors.push({ field: key, message: "must be text or null" });
    return undefined;
  };

  const name = text("preferred_name");
  if (name === null) patch.preferred_name = null;
  else if (name !== undefined) {
    const cleaned = cleanName(name);
    if (typeof cleaned === "string") patch.preferred_name = cleaned;
    else errors.push({ field: "preferred_name", message: cleaned.refused });
  }

  const pronouns = text("pronouns");
  if (pronouns === null) patch.pronouns = null;
  else if (pronouns !== undefined) {
    // The length is the raw value's, before stripping: pydantic checked
    // `max_length` before the validator ran.
    const cleaned = pronouns.trim();
    if (charLength(pronouns) > MAX_PRONOUNS) {
      errors.push({ field: "pronouns", message: `is at most ${MAX_PRONOUNS} characters` });
    } else if (cleaned === "") {
      errors.push({
        field: "pronouns",
        message: "cannot be blank — omit the field, or send null to clear it",
      });
    } else if (CONTROL_OR_FORMAT.test(cleaned)) {
      errors.push({
        field: "pronouns",
        message: "cannot contain control characters or line breaks",
      });
    } else patch.pronouns = cleaned;
  }

  const language = text("preferred_language");
  if (language === null) patch.preferred_language = null;
  else if (language !== undefined) {
    if (BCP47.test(language.trim())) patch.preferred_language = language.trim();
    else errors.push({ field: "preferred_language", message: "is not a BCP-47 language tag" });
  }

  const timezone = text("timezone");
  if (timezone === null) patch.timezone = null;
  else if (timezone !== undefined) {
    if (IANA.test(timezone.trim())) patch.timezone = timezone.trim();
    else errors.push({ field: "timezone", message: "is not an IANA timezone name" });
  }

  const pace = input["speech_pace"];
  if (pace === null) patch.speech_pace = null;
  else if (pace !== undefined) {
    if (isFiniteNumber(pace) && pace >= PACE_MIN && pace <= PACE_MAX) patch.speech_pace = pace;
    else
      errors.push({ field: "speech_pace", message: `must be between ${PACE_MIN} and ${PACE_MAX}` });
  }

  const length = input["response_length"];
  if (length === null) patch.response_length = null;
  else if (length !== undefined) {
    if (typeof length === "string" && (RESPONSE_LENGTHS as readonly string[]).includes(length)) {
      patch.response_length = length as ResponseLength;
    } else {
      errors.push({
        field: "response_length",
        message: `must be one of ${RESPONSE_LENGTHS.join(", ")}`,
      });
    }
  }

  const memory = input["memory_enabled"];
  if (memory === null) patch.memory_enabled = null;
  else if (memory !== undefined) {
    if (typeof memory === "boolean") patch.memory_enabled = memory;
    else errors.push({ field: "memory_enabled", message: "must be true, false or null" });
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: patch };
}

/**
 * A name, or a refusal that says which rule it broke.
 *
 * Control characters are refused rather than stripped. A name arriving with a
 * newline in it did not come from somebody saying their name, and quietly
 * repairing it would store something the user never chose while telling the
 * caller everything was fine. The cap is in characters, not bytes: a name in
 * Devanagari is not penalised for its encoding.
 */
export function cleanName(value: string): string | { refused: string } {
  const cleaned = value.trim();
  if (cleaned === "") return { refused: "a name cannot be blank" };
  if (charLength(cleaned) > MAX_NAME)
    return { refused: `a name is at most ${MAX_NAME} characters` };
  if (CONTROL_OR_FORMAT.test(cleaned)) {
    return { refused: "a name cannot contain control characters or line breaks" };
  }
  return cleaned;
}

/**
 * Merge a validated patch into what is stored.
 *
 * `memory_enabled` is the one field with no meaningful null. A caller that
 * clears it is asking for the default, not for an undefined memory policy.
 * The whole merged object is what the caller gets back: the companion patches
 * one setting mid-conversation and has to keep talking with a correct picture
 * of the person, and a re-fetch would be a second round trip inside a turn.
 *
 * `updated_at` MOVES ONLY WHEN SOMETHING DID, as it did in Python, where the
 * column was `onupdate=now()` and SQLAlchemy sends no UPDATE for a value set to
 * what it already was. A person saying "slower" twice has changed their pace
 * once. `current.updated_at` null means no row exists yet, and creating one is
 * a change.
 */
export function applyPreferencesPatch(
  current: Readonly<Preferences>,
  patch: PreferencesPatch,
  now: Date,
): Preferences {
  const next: Preferences = { ...current };
  let changed = current.updated_at === null;
  for (const key of PATCH_KEYS) {
    if (!(key in patch)) continue;
    const value = key === "memory_enabled" ? (patch.memory_enabled ?? true) : (patch[key] ?? null);
    if (next[key] !== value) changed = true;
    (next as Record<string, unknown>)[key] = value;
  }
  next.updated_at = changed ? new Date(now) : current.updated_at;
  return next;
}
