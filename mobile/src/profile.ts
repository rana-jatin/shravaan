import { useSyncExternalStore } from "react";

/**
 * What to call the person holding this phone, for the greetings on Chat and
 * Health. It replaces a hard-coded "Jatin".
 *
 * WHERE THE NAME COMES FROM, IN ORDER. The name they typed in Settings, kept in
 * this browser; else `VITE_USER_NAME`, for a build made for one household;
 * else NOTHING, and the greeting is just "Good morning". There is deliberately
 * no third fallback: a made-up name on somebody's health screen is worse than
 * none, and the uid (`identity.ts`) is an id, not a name.
 *
 * NOT THE SERVER'S NAME, YET. A person's chosen name does exist on the server —
 * "call me Amma", a row in Postgres on the care service, returned on
 * `JsonContext.preferences` to a voice session (CLAUDE.md). This app has no
 * route that reads it, because the phone has no credential to read it with
 * (docs/09 5.2). Until one exists the phone keeps its own, and the two can
 * differ. Nothing here is sent anywhere.
 */

const STORAGE_KEY = "shravaan.displayName";

/** Long enough for any real name, short enough that the greeting still fits. */
export const NAME_MAX = 40;

const listeners = new Set<() => void>();

function configured(): string | null {
  const raw = (import.meta.env["VITE_USER_NAME"] as string | undefined)?.trim();
  return raw ? raw : null;
}

function stored(): string | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)?.trim();
    return raw ? raw : null;
  } catch {
    return null;
  }
}

/** Kept for the page's life when storage throws, so a private window still remembers it until reload. */
let fallback: string | null = null;

export function displayName(): string | null {
  return stored() ?? fallback ?? configured();
}

/** An empty name clears it, back to the build's name or none. */
export function setDisplayName(name: string): void {
  const clean = name.trim().slice(0, NAME_MAX);
  try {
    if (clean) window.localStorage.setItem(STORAGE_KEY, clean);
    else window.localStorage.removeItem(STORAGE_KEY);
    fallback = null;
  } catch {
    fallback = clean || null;
  }
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The name, kept current: Settings on Health changes the greeting on Chat too. */
export function useDisplayName(): string | null {
  return useSyncExternalStore(subscribe, displayName);
}

/** "Good morning, Meera" or "Good morning". */
export function greet(greeting: string, name: string | null): string {
  return name ? `${greeting}, ${name}` : greeting;
}
