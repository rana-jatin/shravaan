import type { ConnectionState, DeviceAlert, MetricId, VitalStatus } from "../types/sensors";

/**
 * The words the dashboard is allowed to say about a reading.
 *
 * Copy lives here rather than inline in components for one reason: the phrasing
 * rules for this screen are strict, and a rule is only keepable if there is one
 * place to keep it. What it can say is where a number sits against this
 * person's own record ("within your usual range"), how old it is, and that it
 * came from a sensor. A vital sign is judged by the anomaly bands on the server
 * and by the people who read the numbers — never by a string in the client.
 *
 * ONE EXCEPTION, DECIDED IN docs/adr/0018: `VITAL_STATUS_COPY` words the
 * server's band status as "Safe" or "Unsafe". The judgement is still the
 * server's; this only names it. Nothing else in this file says a reading is
 * fine, normal, healthy or safe.
 *
 * The screen-reader wordings matter as much as the visible ones: "74 bpm" is
 * read aloud as "74 bee pee em" by most screen readers, so every label spells
 * the unit out.
 */

export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h === 0 ? `${m}m` : `${h}h ${m}m`;
}

/** "7 hours 42 minutes" — the same duration, for a screen reader. */
export function spokenDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const hours = h === 1 ? "1 hour" : `${h} hours`;
  const mins = m === 1 ? "1 minute" : `${m} minutes`;
  if (h === 0) return mins;
  if (m === 0) return hours;
  return `${hours} ${mins}`;
}

export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** A reading older than this is presented as stale rather than current. */
export const STALE_AFTER_MS = 10 * 60_000;

export function isStale(at: number | null, now: number): boolean {
  return at === null || now - at > STALE_AFTER_MS;
}

export function relativeTime(at: number | null, now: number): string {
  if (at === null) return "never";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export type StatusTone = "live" | "muted" | "notice";

export type StatusCopy = { label: string; tone: StatusTone };

/**
 * A disconnected band is an everyday thing — it is on a charger, or the phone is
 * in another room — so it reads muted, not alarmed. `notice` is reserved for the
 * one case where the person may want to do something: no device paired at all.
 */
export function statusCopy(
  status: ConnectionState,
  lastSyncedAt: number | null,
  now: number,
): StatusCopy {
  switch (status) {
    // A sync in flight is NOT a connection state, and saying so here was making
    // the screen report one event in three places at once: the header chip, the
    // "Live" marker over the vitals, and the floating pill all read "Syncing…"
    // simultaneously. The pill owns that report (§11) because it is the one that
    // goes away afterwards. These two keep answering the standing question — is
    // the band talking, and how fresh is this — which does not change just
    // because a refresh is in progress. The chip still swaps its dot for a
    // turning ring, which is the in-place cue without the third sentence.
    case "connected":
    case "syncing":
      return isStale(lastSyncedAt, now)
        ? { label: `Last synced ${relativeTime(lastSyncedAt, now)}`, tone: "muted" }
        : { label: "Device connected", tone: "live" };
    case "disconnected":
      return { label: `Last synced ${relativeTime(lastSyncedAt, now)}`, tone: "muted" };
    case "no-device":
      return { label: "No device connected", tone: "notice" };
  }
}

/** How fresh the live readings are, for the small indicator above the grid. */
export function livelinessCopy(
  status: ConnectionState,
  lastSyncedAt: number | null,
  now: number,
): StatusCopy {
  // Deliberately says nothing about a sync in flight — see `statusCopy` above.
  if (status === "no-device") return { label: "No sensor connected", tone: "muted" };
  if (status === "disconnected" || isStale(lastSyncedAt, now)) {
    return { label: `Last reading ${relativeTime(lastSyncedAt, now)}`, tone: "muted" };
  }
  return { label: "Live", tone: "live" };
}

export const METRIC_LABEL: Record<MetricId, string> = {
  heartRate: "Heart rate",
  spo2: "SpO₂",
  pulseRate: "Pulse",
  temperature: "Temperature",
};

/** Units as a screen reader should say them. */
const SPOKEN_UNIT: Record<MetricId, string> = {
  heartRate: "beats per minute",
  spo2: "percent",
  pulseRate: "beats per minute",
  temperature: "degrees Celsius",
};

export function spokenMetric(metric: MetricId, value: number | null): string {
  const name = metric === "spo2" ? "Blood oxygen" : METRIC_LABEL[metric];
  if (value === null) return `${name}, no reading available`;
  return `${name}, ${value} ${SPOKEN_UNIT[metric]}`;
}

/**
 * Where a reading sits against this person's own day — not against a clinical
 * band, which this client does not hold and must not imply it holds.
 */
export function comparisonCopy(value: number, dayAverage: number | null, unit: string): string {
  if (dayAverage === null) return "No comparison yet";
  const delta = value - dayAverage;
  const rounded = unit === "°C" ? Math.round(delta * 10) / 10 : Math.round(delta);
  const threshold = unit === "°C" ? 0.2 : unit === "%" ? 1 : 2;
  if (Math.abs(delta) < threshold) return "Steady today";
  const arrow = rounded > 0 ? "↑" : "↓";
  return `${arrow} ${Math.abs(rounded)}${unit === "%" ? "%" : ` ${unit}`} vs today's average`;
}

/** The same comparison, spelled out, so the arrow is never the only carrier. */
export function spokenComparison(value: number, dayAverage: number | null, unit: string): string {
  if (dayAverage === null) return "no comparison available yet";
  const delta = value - dayAverage;
  const rounded = unit === "°C" ? Math.round(delta * 10) / 10 : Math.round(delta);
  const threshold = unit === "°C" ? 0.2 : unit === "%" ? 1 : 2;
  if (Math.abs(delta) < threshold) return "steady against today's average";
  const spokenUnit = unit === "bpm" ? "beats per minute" : unit === "%" ? "percent" : "degrees";
  return `${Math.abs(rounded)} ${spokenUnit} ${rounded > 0 ? "above" : "below"} today's average`;
}

/**
 * Where a reading sits against this person's own baseline, in words rather than
 * in arrows.
 *
 * THIS IS THE ONE THE BRIEF ASKED FOR, AND THE REASON IS NOT DECORATION. The
 * alternative phrasing — "Normal" — is a claim about a population, and the
 * moment a client says it, it has asserted a band. This app holds no bands
 * (CLAUDE.md: "the anomaly bands live in the Python service and nowhere else").
 * "Within your usual range" asserts something we can actually back: we have this
 * person's own recent readings, and this one sits among them. When it does not,
 * we say by how much and against what, and we stop.
 *
 * `comparisonCopy` above is the same comparison in its compact form — an arrow
 * and a delta, for a card with 90px of width. This one is the sentence, for the
 * hero and the detail screens, where there is room to be read rather than
 * decoded. Both are here so the two can never drift into saying different things
 * about the same two numbers: they share `deltaBand` below.
 */
export type BaselineCopy = { text: string; tone: "steady" | "notice" };

/** The size a difference has to reach before it is worth a sentence. */
function deltaThreshold(unit: string): number {
  return unit === "°C" ? 0.2 : unit === "%" ? 1 : 2;
}

export function baselineCopy(
  value: number | null,
  baseline: number | null,
  unit: string,
  /**
   * A half-width card cannot hold "22 bpm above your recent average" on one
   * line, and a comparison that wraps to two makes two cards side by side
   * different heights for no reason the reader can see. The short form says the
   * same thing in four words. It is only ever the VISIBLE text — `spokenBaseline`
   * always returns the full phrase, because a screen reader has no column width
   * to run out of and "above usual" is vaguer read aloud than seen.
   */
  form: "full" | "short" = "full",
): BaselineCopy {
  if (value === null) return { text: "No recent reading", tone: "steady" };
  if (baseline === null) return { text: "Building your baseline", tone: "steady" };

  const delta = value - baseline;
  if (Math.abs(delta) < deltaThreshold(unit)) {
    return {
      text: form === "short" ? "Within usual range" : "Within your usual range",
      tone: "steady",
    };
  }
  const size = unit === "°C" ? Math.abs(delta).toFixed(1) : `${Math.round(Math.abs(delta))}`;
  const named = unit === "%" ? `${size}%` : `${size} ${unit}`;
  const direction = delta > 0 ? "above" : "below";
  return {
    text:
      form === "short"
        ? `${named} ${direction} usual`
        : `${named} ${direction} your recent average`,
    tone: "notice",
  };
}

/** The same sentence with the unit spelled out, for a screen reader. */
export function spokenBaseline(
  value: number | null,
  baseline: number | null,
  unit: string,
): string {
  const copy = baselineCopy(value, baseline, unit);
  if (copy.tone === "steady") return copy.text.toLowerCase();
  const spoken = unit === "bpm" ? "beats per minute" : unit === "%" ? "percent" : "degrees";
  return copy.text.replace(unit === "%" ? "%" : ` ${unit}`, ` ${spoken}`).toLowerCase();
}

/**
 * How the day's record reads so far. One line, on the hero, and it describes the
 * record rather than the person — "your readings have been steady", never "you
 * are well". The distinction is the whole reason this function exists instead of
 * a ternary at the call site.
 */
export function dayDescriptor(
  status: ConnectionState,
  hasReadings: boolean,
  deviating: boolean,
): string {
  if (status === "no-device") return "Readings appear once a device is connected";
  if (status === "disconnected")
    return hasReadings ? "Showing your last readings" : "Not recording";
  if (!hasReadings) return "Waiting for the first reading";
  return deviating ? "One reading stands out today" : "Your readings look steady today";
}

/**
 * The floating sync indicator's two words (brief §11). `settled` is what it says
 * for a few seconds after a sync lands, and then the pill goes away — the state
 * is in the header chip from then on, and a permanent "Updated" badge is a badge
 * that stops being read.
 */
export function syncCopy(phase: "syncing" | "settled", at: number | null, now: number): string {
  return phase === "syncing" ? "Syncing…" : `Updated ${relativeTime(at, now)}`;
}

/**
 * A description of the sleep record, in the register a companion app is allowed
 * to use. Not a grade, and never presented beside a medical-looking badge.
 */
export function sleepDescriptor(quality: number): string {
  if (quality >= 85) return "Restful";
  if (quality >= 70) return "Good";
  if (quality >= 55) return "Mixed";
  return "Broken";
}

export const SLEEP_STAGE_LABEL = {
  deep: "Deep",
  light: "Light",
  rem: "REM",
  awake: "Awake",
} as const;

export function formatCount(value: number): string {
  return value.toLocaleString();
}

/** Morning, afternoon or evening, for the header greeting. */
export function greeting(now: number): string {
  const hour = new Date(now).getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

/**
 * What a screen reader is told in place of a chart.
 *
 * A line's shape carries min, max, drift and the holes in the record, and none of
 * that survives being described as "chart". So the summary states the figures
 * outright and says plainly when part of the window has no reading — the gap is
 * information, and a summary that quietly averaged over it would be worse than no
 * summary at all.
 */
export function seriesSummary(
  name: string,
  rangeLabel: string,
  series: { min: number | null; max: number | null; average: number | null; gaps: unknown[] },
  unit: string,
): string {
  if (series.average === null) return `${name}, ${rangeLabel}: no readings recorded.`;
  const spoken = unit === "bpm" ? "beats per minute" : unit === "%" ? "percent" : "degrees";
  const decimals = unit === "°C" ? 1 : 0;
  const parts = [
    `${name}, ${rangeLabel}`,
    `between ${series.min?.toFixed(decimals)} and ${series.max?.toFixed(decimals)} ${spoken}`,
    `average ${series.average.toFixed(decimals)}`,
  ];
  if (series.gaps.length > 0) parts.push("part of this period has no reading");
  return `${parts.join(", ")}.`;
}

export const RANGE_LABEL = {
  today: "Today",
  week: "Last 7 days",
  month: "Last 30 days",
} as const;

/**
 * The server's band status for a reading, in the words the product chose
 * (docs/adr/0018).
 *
 * ⚠ "SAFE" MEANS "NOT OUTSIDE ITS BAND", AND THE BANDS ARE WIDE ON PURPOSE:
 * a pulse of 40–180, SpO₂ of 90 and up, 35–39 °C. A resting pulse of 175 is
 * "Safe" here. The spoken form says what was checked, so a screen reader
 * hears the band rather than a clinical claim.
 */
export const VITAL_STATUS_COPY: Record<
  VitalStatus,
  { label: string; tone: "live" | "notice"; spoken: string }
> = {
  in_range: { label: "Safe", tone: "live", spoken: "safe, inside its alert range" },
  out_of_range: { label: "Unsafe", tone: "notice", spoken: "unsafe, outside its alert range" },
};

/**
 * What the banner says about one open alert: what happened, and how far the
 * ladder has got. The stages are the server's (ai/src/escalation/types.ts):
 * nothing said yet, asked once, asked twice, the family emailed.
 */
export function deviceAlertCopy(
  alert: DeviceAlert,
  now: number,
): { title: string; detail: string } {
  const title =
    alert.kind === "fall"
      ? "Possible fall"
      : `Unsafe reading${alert.metrics.length > 0 ? `: ${alert.metrics.map((m) => METRIC_LABEL[m]).join(", ")}` : ""}`;
  const when = relativeTime(alert.observedAt, now);
  const where =
    alert.familyTold || alert.stage === "escalated"
      ? "No reply, so the family has been emailed."
      : alert.stage === "nudged"
        ? "The device asked twice with no reply. The family is emailed next."
        : alert.stage === "reminded"
          ? "The device asked if everything is all right, and is waiting for a reply."
          : "The device is about to ask if everything is all right.";
  return { title, detail: `${when === "just now" ? "Just now" : `Detected ${when}`}. ${where}` };
}
