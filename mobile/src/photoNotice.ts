/**
 * Whether this person has been told, once, where their photos go. The boot
 * log tells the operator (docs/05 Q14); this tells the person whose kitchen
 * table is in the picture. Shown until their first photo is sent, from either
 * tab — the Chat tab's 📷 and the Voice tab's send to the same place.
 */

const PHOTO_NOTICE_KEY = "shravaan.photoNoticeSeen";

export const PHOTO_NOTICE = "Photos are read by Groq, a service outside India.";

export function photoNoticeSeen(): boolean {
  try {
    return window.localStorage.getItem(PHOTO_NOTICE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markPhotoNoticeSeen(): void {
  try {
    window.localStorage.setItem(PHOTO_NOTICE_KEY, "1");
  } catch {
    // Then it is shown again next time, which errs the right way.
  }
}
