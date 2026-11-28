/**
 * What a refused input says about itself, and the few checks every schema here shares.
 *
 * AN OUTCOME, NOT AN EXCEPTION, as everywhere in this repo: a device sending a
 * pulse of 400 is a device we refuse, and refusing is ordinary. The Python
 * service raised pydantic's ValidationError and FastAPI turned it into a 422;
 * the HTTP layer here (stage 4 of docs/adr/0017) turns a `FieldError[]` into
 * the same status.
 */

export type FieldError = {
  /** The input key that was wrong, or "" for a rule that spans fields. */
  field: string;
  message: string;
};

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: FieldError[] };

/** A JSON object, as pydantic's `dict` means it: not an array, not null. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A JSON number that is a number. Booleans are refused, though JavaScript and
 * Python would both call `true` a 1: a sensor field holding `true` is a
 * malformed message, not a reading of one.
 */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Python's truthiness, for the two places the service wrote `x or default`.
 *
 * JavaScript's `||` treats `{}` and `[]` as true. Python treats them as false,
 * and the MQTT consumer relied on that: a payload with `"raw_payload": {}` got
 * `{"source": "mqtt"}` instead. A port that used `||` would store the empty
 * object and lose the only field saying where the reading came from.
 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  if (Number.isNaN(value)) return true; // float("nan") is truthy in Python
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

/**
 * Unicode categories Cc (controls), Cf (format), Zl and Zp (line and paragraph
 * separators): what `_clean_name` refuses in the Python service.
 *
 * ⚠ Cf INCLUDES THE ZERO-WIDTH JOINER AND NON-JOINER (U+200D, U+200C), which
 * Malayalam, Devanagari and other Indic scripts use to choose a conjunct's
 * form. The Python service refused them, and this keeps parity. A name written
 * with one is refused with a reason. Allowing those two is a product change and
 * belongs on both sides at once, not in a port.
 */
export const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Length in characters (code points), as Python's `len` counts a str. */
export function charLength(value: string): number {
  return Array.from(value).length;
}
