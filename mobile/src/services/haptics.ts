/**
 * Light haptic feedback, where the platform has any.
 *
 * WHAT THIS IS NOT. `navigator.vibrate` is a vibration motor, not the Taptic
 * Engine — it exists on Android Chrome and nowhere on iOS Safari, where a web
 * app cannot reach the haptics at all. So this module is a progressive
 * enhancement with a hard rule attached: NOTHING MAY DEPEND ON IT. Every tap
 * that calls one of these also does a visible thing, because on half the phones
 * this app opens on the vibration is a no-op and the interaction still has to
 * land. When the wrapper this UI is eventually put inside brings a real haptics
 * bridge, it replaces the body of `buzz` and nothing else changes.
 *
 * THE DURATIONS ARE SHORT ON PURPOSE. 8–14ms reads as a tick; anything past
 * about 30ms reads as a buzz, and a dashboard that buzzes at somebody for
 * opening a chart is one they turn the haptics off for. `success` is the only
 * pattern with two pulses, and it is reserved for something that completed.
 *
 * PASSIVE SENSOR UPDATES NEVER CALL IN HERE (brief §18). A reading arriving is
 * not an interaction — the band is talking to itself every three seconds, and a
 * phone that ticked each time would be unusable in a pocket.
 */

type Pattern = "selection" | "impact" | "success";

/** Short enough to read as a tick rather than a buzz. */
const PATTERNS: Record<Pattern, number | number[]> = {
  /** Changing a tab, a range, a toggle. The lightest thing available. */
  selection: 8,
  /** Opening a detail screen, reconnecting — something that moves the UI. */
  impact: 12,
  /** A sync that finished, a goal that was reached. Two ticks, not a rumble. */
  success: [10, 40, 14],
};

/**
 * Somebody who has asked their system to stop animating things has also, in
 * every case we can infer, asked it to stop poking them. It is the closest
 * signal the web gives us to "no incidental feedback, please".
 */
function wantsQuiet(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function buzz(pattern: number | number[]): void {
  try {
    // Chrome throws rather than returning false when the document has never
    // been interacted with, and Firefox has shipped a `vibrate` that is a
    // permanent no-op. Neither is worth a line in a console.
    navigator.vibrate?.(pattern);
  } catch {
    // A phone that will not buzz is not a failed interaction.
  }
}

export const haptics = {
  /** A control changed: a tab, a range, a switch. */
  selection(): void {
    if (!wantsQuiet()) buzz(PATTERNS.selection);
  },
  /** A screen or a sheet opened. */
  impact(): void {
    if (!wantsQuiet()) buzz(PATTERNS.impact);
  },
  /** Something finished: a sync landed, a goal was crossed, a band reconnected. */
  success(): void {
    if (!wantsQuiet()) buzz(PATTERNS.success);
  },
};
