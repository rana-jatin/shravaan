/**
 * Folding a spoken Indian name to something two spellings of it agree on.
 *
 * Shared by the festival lookup (panchang/lookup.ts) and the place table
 * (places.ts), and kept apart from both so weather can match a city without
 * loading every festival rule in the calendar.
 *
 * Indian names have no single romanisation — Ekadashi is also Ekadasi,
 * Varanasi is also Varanashi, Bengaluru is also Bangaluru — so an exact match
 * alone fails the person on spelling, which is the one thing they did not
 * choose. The skeleton removes the letters romanisations disagree about: every
 * `h` (sh/s, th/t, dh/d), every `a` (the inherent vowel one spelling writes and
 * another drops), `w` folded into `v`, doubled letters collapsed. It is
 * deliberately coarse and only ever a second pass — coarser folds start to
 * collide, and a wrong answer said confidently is worse than "I don't have
 * that one".
 */

/** Lowercase letters and digits only, accents removed. */
export function normaliseName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** The coarse second-pass key. See the header for why each fold is there. */
export function nameSkeleton(name: string): string {
  return normaliseName(name)
    .replace(/w/g, "v")
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/[ha]/g, "")
    .replace(/(.)\1+/g, "$1");
}
