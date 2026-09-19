/**
 * From a name somebody said to the row it means.
 *
 * The model hands over what it heard, in Latin script: "Diwali", "Deepavali",
 * "shivratri", "Guru Nanak Jayanti". Indian festival names have no single
 * romanisation — Ekadashi is also Ekadasi and Ekadshi, Shivaratri is also
 * Shivratri — so an exact match alone fails the person on spelling, which is
 * the one thing they did not choose.
 *
 * TWO PASSES, in order of trust. First the alias list, compared with case,
 * accents and punctuation stripped. Then a SKELETON of each name with the
 * letters that romanisations disagree about removed: every `h` (sh/s, th/t,
 * dh/d), every `a` (the inherent vowel that shivaratri writes and shivratri
 * drops), `w` folded into `v`, doubled letters collapsed. The skeleton is
 * deliberately coarse and used only when the first pass finds nothing — "Holi"
 * and "Hola" differ in their skeletons, but coarser folds start to collide, and
 * a wrong festival said confidently is worse than "I don't have that one".
 */

import { nameSkeleton, normaliseName } from "../spelling.ts";
import { FESTIVALS, RECURRING, type Festival, type Recurring } from "./festivals.ts";

export type NameMatch = { kind: "festival"; row: Festival } | { kind: "recurring"; row: Recurring };

function namesOf(row: Festival | Recurring): string[] {
  return [row.key.replace(/_/g, " "), ...row.aliases];
}

/**
 * Every row a spoken name could mean, best first. Empty when nothing matches —
 * and nothing is ever guessed from a fragment shorter than three letters.
 */
export function findByName(query: string): NameMatch[] {
  const q = normaliseName(query);
  if (q.length < 3) return [];

  const rows: NameMatch[] = [
    ...FESTIVALS.map((row): NameMatch => ({ kind: "festival", row })),
    ...RECURRING.map((row): NameMatch => ({ kind: "recurring", row })),
  ];

  const exact = rows.filter((m) => namesOf(m.row).some((n) => normaliseName(n) === q));
  if (exact.length > 0) return exact;

  // A name that CONTAINS what was asked, or is contained by it: "nanak" finds
  // Guru Nanak Jayanti, "raksha bandhan festival" finds Raksha Bandhan. Five
  // letters minimum, or "puja" would find half the table.
  const partial = rows.filter((m) =>
    namesOf(m.row).some((n) => {
      const c = normaliseName(n);
      return (c.length >= 5 && q.includes(c)) || (q.length >= 5 && c.includes(q));
    }),
  );
  if (partial.length > 0) return partial;

  const s = nameSkeleton(query);
  if (s.length < 3) return [];
  return rows.filter((m) => namesOf(m.row).some((n) => nameSkeleton(n) === s));
}
