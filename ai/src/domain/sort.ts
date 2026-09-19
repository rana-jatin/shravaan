/**
 * Ordering records that have no natural order of their own.
 *
 * `scheduler/types.ts` and `escalation/types.ts` each need "oldest [some
 * timestamp] first, `id` breaking ties" — the same rule, on `createdAt` in one
 * and `dueAt` in the other. Both live here rather than in two copies.
 */

/**
 * Oldest `timeOf` first; `id` breaks a tie so two records timestamped in the
 * same millisecond still sort deterministically.
 */
export function compareByThenId<T extends { id: string }>(
  a: T,
  b: T,
  timeOf: (item: T) => string,
): number {
  const at = timeOf(a);
  const bt = timeOf(b);
  if (at !== bt) return at < bt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
