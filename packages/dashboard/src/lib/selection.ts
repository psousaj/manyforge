/**
 * Row selection for bulk actions, as pure set operations (the composable in `composables/selection.ts`
 * only keeps the set in a ref). Keys are the rows' stable ids.
 */

export type SelectAllState = boolean | "indeterminate";

export function toggleKey(selected: ReadonlySet<string>, key: string, on?: boolean): Set<string> {
  const next = new Set(selected);
  const want = on ?? !next.has(key);
  if (want) next.add(key);
  else next.delete(key);
  return next;
}

/** Keeps only keys that are still listed (a row that disappeared after a refetch cannot stay selected). */
export function pruneSelection(selected: ReadonlySet<string>, available: readonly string[]): Set<string> {
  const listed = new Set(available);
  return new Set([...selected].filter((key) => listed.has(key)));
}

/** The "select all" box of the visible rows: on, off, or indeterminate when only some are selected. */
export function selectAllState(selected: ReadonlySet<string>, visible: readonly string[]): SelectAllState {
  if (visible.length === 0) return false;
  const count = visible.filter((key) => selected.has(key)).length;
  if (count === 0) return false;
  return count === visible.length ? true : "indeterminate";
}

/** Selects every visible row, or, when all of them already are, deselects them; rows not visible are left alone. */
export function toggleAllVisible(selected: ReadonlySet<string>, visible: readonly string[]): Set<string> {
  const next = new Set(selected);
  const all = selectAllState(selected, visible) === true;
  for (const key of visible) {
    if (all) next.delete(key);
    else next.add(key);
  }
  return next;
}

/** "3 selecionados" in pt-BR, with the singular. */
export function selectedLabel(count: number): string {
  return count === 1 ? "1 selecionado" : `${count} selecionados`;
}
