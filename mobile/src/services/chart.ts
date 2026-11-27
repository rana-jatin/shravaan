/**
 * Chart plumbing that every feed draws with: local day boundaries, the gaps in
 * a series, and where to label its x axis.
 *
 * Moved out of mockSensorService.ts when a real feed (deviceSensorService.ts)
 * needed the same axis, so the mock and the device cannot label a day
 * differently.
 */

import type { Range, SamplePoint } from "../types/sensors.ts";

const HOUR = 60 * 60_000;

/**
 * format.ts has the same one line. Not imported from there because this file
 * is imported by a service the tests run directly, and format.ts is not
 * written for the tests' stricter module settings.
 */
function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** Local midnight today. */
export function startOfToday(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Midnight of the day `offset` days back. 0 is today. */
export function startOfDay(now: number, offset: number): number {
  const d = new Date(startOfToday(now));
  d.setDate(d.getDate() - offset);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function gapsIn(points: SamplePoint[]): { from: number; to: number }[] {
  const gaps: { from: number; to: number }[] = [];
  let open: number | null = null;
  points.forEach((point, i) => {
    if (point.value === null && open === null) {
      open = points[i - 1]?.t ?? point.t;
    } else if (point.value !== null && open !== null) {
      gaps.push({ from: open, to: point.t });
      open = null;
    }
  });
  const last = points[points.length - 1];
  if (open !== null && last) gaps.push({ from: open, to: last.t });
  return gaps;
}

export function xTicksFor(
  range: Range,
  points: SamplePoint[],
  now: number,
): { at: number; label: string }[] {
  const first = points[0]?.t;
  const last = points[points.length - 1]?.t;
  if (first === undefined || last === undefined) return [];

  if (range === "today") {
    const dayStart = startOfToday(now);
    return [6, 12, 18]
      .map((h) => ({ at: dayStart + h * HOUR, label: formatClock(dayStart + h * HOUR) }))
      .filter((tick) => tick.at >= first && tick.at <= last);
  }

  const ticks: { at: number; label: string }[] = [];
  if (range === "week") {
    for (let dayOff = 6; dayOff >= 0; dayOff -= 1) {
      const at = startOfDay(now, dayOff);
      if (at < first || at > last) continue;
      ticks.push({
        at,
        label: new Date(at).toLocaleDateString([], { weekday: "short" }).slice(0, 1),
      });
    }
    return ticks;
  }
  for (let dayOff = 28; dayOff >= 0; dayOff -= 7) {
    const at = startOfDay(now, dayOff);
    if (at < first || at > last) continue;
    ticks.push({
      at,
      label: new Date(at).toLocaleDateString([], { day: "numeric", month: "short" }),
    });
  }
  return ticks;
}
