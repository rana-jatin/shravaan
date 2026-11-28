/**
 * When a reading was taken, from what a device or a spreadsheet wrote.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE FORMS ARE PYDANTIC'S, because existing devices were written against
 * them. They are an RFC 3339 / ISO 8601 date and time, with `T` or a space
 * between the two, optional seconds and fraction, and an optional `Z` or
 * `±HH[:]MM` offset. A bare date means midnight. A JSON number is Unix time,
 * in seconds, or in milliseconds once it is past 2e10, which is pydantic's own
 * rule for telling the two apart.
 *
 * ⚠ A TIME WITH NO OFFSET IS READ AS UTC. The Python service handed a naive
 * time to Postgres, which applied the session zone, and that zone was UTC
 * everywhere this ran. So the old behaviour was UTC by accident. Here it is UTC
 * on purpose (docs/adr/0017, "Deliberate differences"). That is the same
 * trap `_assume_utc` in schemas/companion.py documents: JavaScript's
 * `Date.parse` reads an offset-less time as the RECEIVER's local time, so a
 * server in India would have aged every such reading by five and a half hours.
 * That is why this does not use `Date.parse`.
 *
 * MILLISECONDS, NOT MICROSECONDS. A `Date` holds milliseconds, so a fraction
 * finer than that is truncated. Postgres would have kept it, and nothing here
 * reads a reading's time more finely than a second.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?$/;

/** Unix time past this is milliseconds: pydantic's threshold. */
const MS_THRESHOLD = 2e10;

export function parseTimestamp(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : new Date(value);

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const ms = Math.abs(value) > MS_THRESHOLD ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  if (typeof value !== "string") return null;
  const m = ISO.exec(value.trim());
  if (!m) return null;

  const [, y, mo, d, h = "0", mi = "0", s = "0", frac = "", , sign, oh, om] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  const millis = Number(frac.slice(0, 3).padEnd(3, "0"));

  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  // Date.UTC rolls 31 February over into March without complaint. A calendar
  // that does not have the day is a malformed time, not a later one.
  if (new Date(utc).getUTCDate() !== day) return null;

  let offsetMinutes = 0;
  if (sign) {
    const oHours = Number(oh);
    const oMinutes = Number(om);
    if (oHours > 23 || oMinutes > 59) return null;
    offsetMinutes = (sign === "-" ? -1 : 1) * (oHours * 60 + oMinutes);
  }
  return new Date(utc - offsetMinutes * 60_000);
}
