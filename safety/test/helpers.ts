/**
 * Shared fixtures. Not a `*.test.ts` file, so `npm test` does not run it twice.
 */

import type { PointDefaults, TelemetryPoint } from "../src/domain/telemetry.ts";
import { parseTelemetryPoint } from "../src/domain/telemetry.ts";

/** A fixed clock and a counting id source: no test here reads the real ones. */
export function fixedDefaults(now = new Date("2026-11-28T10:00:00Z")): PointDefaults {
  let n = 0;
  return {
    now,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  };
}

/** A point that must parse, for tests about what happens after parsing. */
export function point(input: Record<string, unknown>): TelemetryPoint {
  const parsed = parseTelemetryPoint(input, fixedDefaults());
  if (!parsed.ok) throw new Error(`fixture did not parse: ${JSON.stringify(parsed.errors)}`);
  return parsed.value;
}
