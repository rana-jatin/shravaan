/**
 * A UUID as the Python service accepted one, in the one form this side writes.
 *
 * The forms accepted are Python's `uuid.UUID(str)`: dashed, undashed, braced,
 * `urn:uuid:`-prefixed, any case. Every id leaves here lowercase and dashed,
 * which is what `str(UUID)` printed and what Postgres's `uuid` type prints, so
 * two ids for the same row always compare equal as strings.
 */

const HEX32 = /^[0-9a-f]{32}$/i;

/** The canonical form, or null when `value` is not a UUID at all. */
export function parseUuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Step for step what `uuid.UUID.__init__` does to a string.
  const hex = value
    .replaceAll("urn:", "")
    .replaceAll("uuid:", "")
    .replace(/^[{}]+|[{}]+$/g, "")
    .replaceAll("-", "");
  if (!HEX32.test(hex)) return null;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
