/**
 * Who this phone says it is — the same answer on the chat POST and the voice
 * hello, so the two modes share one memory on the server.
 *
 * Voice used to send a fresh `crypto.randomUUID()` on every connect, which
 * made every call a stranger to the last one, never mind to the chat.
 *
 * `VITE_UID` wins when set, so a phone can be the same person as a Pi started
 * with that `--uid`. Otherwise an id is made once and kept in localStorage.
 * Storage can throw (a private window, a browser that blocks site data), and
 * then the id lives as long as the page does: this tab stays one person, and a
 * reload is a new one, which is what the app was before any of this.
 *
 * This is a CLAIM, and the server believes it only under DEV_TRUSTED_UID. With
 * device tokens required it admits nobody on its own — see
 * backend/src/composition/chat.ts — and chat answers without memory.
 */

const STORAGE_KEY = "shravaan.uid";

let fallback: string | null = null;

export function userId(): string {
  const configured = (import.meta.env["VITE_UID"] as string | undefined)?.trim();
  if (configured) return configured;

  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) return stored;
    const made = crypto.randomUUID();
    window.localStorage.setItem(STORAGE_KEY, made);
    return made;
  } catch {
    fallback ??= crypto.randomUUID();
    return fallback;
  }
}
