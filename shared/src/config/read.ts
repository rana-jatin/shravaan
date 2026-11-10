/**
 * Reading the environment: the helpers every config section uses.
 *
 * Each one either returns a usable value or throws an error naming the
 * variable, so a bad value fails the boot with the fix in the message rather
 * than surfacing later as a dropped connection.
 */

export function req(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    throw new Error(`Missing required env var: ${name}. Copy .env.example to .env.`);
  }
  return v.trim();
}

export function opt(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() !== "" ? v.trim() : fallback;
}

export function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v || v.trim() === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env var ${name} must be a number, got "${v}"`);
  return n;
}

/** `num`, refusing zero and below — for a duration where zero would mean "never". */
export function positive(name: string, fallback: number): number {
  const n = num(name, fallback);
  if (n <= 0) throw new Error(`Env var ${name} must be greater than 0, got ${n}`);
  return n;
}

/** A number, or null when unset. Malformed still throws, as `num` does. */
export function optNum(name: string): number | null {
  const v = process.env[name];
  return !v || v.trim() === "" ? null : num(name, 0);
}

/** `a, b,,c` → `["a","b","c"]`. Lowercased: these are tokens, not labels. */
export function list(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
}

/** What `parsePairs` returns: the pairs, and the segments that were not one. */
export type Pairs = ReturnType<typeof parsePairs>;

/**
 * `a=1,b=2` → `{a:"1", b:"2"}`, plus whatever could not be read as a pair.
 *
 * Split on the FIRST `=` only, because a URL query string contains more of them
 * and splitting on all would truncate every feed at its first parameter. `&` is
 * untouched, so `?hl=en-IN&gl=IN` survives.
 *
 * `,` is the one character a value cannot contain. `?ids=1,2,3` splits into a
 * still-valid `?ids=1` plus two orphan segments — which is why the orphans are
 * RETURNED rather than skipped. They are the only evidence that truncation
 * happened: the surviving half parses as a URL and looks entirely healthy.
 * Percent-encode a literal comma as %2C.
 */
export function parsePairs(raw: string | undefined): {
  pairs: Record<string, string>;
  dropped: string[];
} {
  const pairs: Record<string, string> = {};
  const dropped: string[] = [];
  if (!raw || raw.trim() === "") return { pairs, dropped };

  for (const segment of raw.split(",")) {
    if (segment.trim() === "") continue;
    const eq = segment.indexOf("=");
    if (eq <= 0) {
      dropped.push(segment.trim());
      continue;
    }
    const key = segment.slice(0, eq).trim();
    const value = segment.slice(eq + 1).trim();
    if (key !== "" && value !== "") pairs[key] = value;
    else dropped.push(segment.trim());
  }
  return { pairs, dropped };
}
