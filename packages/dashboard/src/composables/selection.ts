import { useQueryClient } from "@tanstack/vue-query";
import { computed, type MaybeRefOrGetter, ref, shallowRef, toValue, watch } from "vue";
import type { BatchResult } from "@/api/schemas";
import { type BulkSummary, runBatches, summarize } from "@/lib/bulk";
import { pruneSelection, selectAllState, toggleAllVisible, toggleKey } from "@/lib/selection";

/**
 * The selected rows of one list. `visible` are the keys of the selectable rows shown now; a key
 * that is no longer listed is dropped from the selection, so a bulk action never targets a row the
 * operator cannot see.
 */
export function useSelection(visible: MaybeRefOrGetter<readonly string[]>) {
  const selected = shallowRef<Set<string>>(new Set());
  watch(
    () => toValue(visible),
    (keys) => {
      const pruned = pruneSelection(selected.value, keys);
      if (pruned.size !== selected.value.size) selected.value = pruned;
    },
  );
  const keys = computed(() => toValue(visible).filter((key) => selected.value.has(key)));
  return {
    selected,
    /** The selected keys in the list's own order. */
    keys,
    count: computed(() => keys.value.length),
    allState: computed(() => selectAllState(selected.value, toValue(visible))),
    has: (key: string) => selected.value.has(key),
    set: (key: string, on: boolean) => (selected.value = toggleKey(selected.value, key, on)),
    toggleAll: () => (selected.value = toggleAllVisible(selected.value, toValue(visible))),
    remove: (removed: readonly string[]) => {
      const gone = new Set(removed);
      selected.value = new Set([...selected.value].filter((key) => !gone.has(key)));
    },
    clear: () => (selected.value = new Set()),
  };
}

/**
 * Runs a bulk action through a batch route and keeps what the bar shows: progress while it runs,
 * then the per-item summary. Items that succeeded leave the selection; failed ones stay selected so
 * the operator can retry them.
 */
export function useBulkRun() {
  const client = useQueryClient();
  const running = ref(false);
  const done = ref(0);
  const total = ref(0);
  const verb = ref("");
  const summary = shallowRef<BulkSummary | null>(null);

  async function run(options: {
    /** Past participle shown in the summary, for example "Apagados". */
    verb: string;
    /** Shown while the request runs, for example "Apagando". */
    progress: string;
    ids: readonly string[];
    send: (batch: string[]) => Promise<BatchResult>;
    label?: (id: string) => string;
    invalidate: readonly (readonly unknown[])[];
    onSucceeded?: (ids: string[]) => void;
  }): Promise<void> {
    if (running.value || options.ids.length === 0) return;
    running.value = true;
    verb.value = options.progress;
    summary.value = null;
    try {
      const outcome = await runBatches(options.ids, options.send, (d, t) => {
        done.value = d;
        total.value = t;
      });
      summary.value = summarize(options.verb, outcome, options.label);
      options.onSucceeded?.(outcome.succeeded);
    } finally {
      running.value = false;
      await Promise.all(options.invalidate.map((queryKey) => client.invalidateQueries({ queryKey: [...queryKey] })));
    }
  }

  return { running, done, total, verb, summary, run, dismiss: () => (summary.value = null) };
}
