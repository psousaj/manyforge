import { isApiError } from "@/api";
import type { BatchResult } from "@/api/schemas";

/**
 * Bulk actions through the API's batch routes (`.../batch`): one request carries up to
 * {@link BATCH_MAX} ids and answers one outcome per id, in request order (not atomic). A selection
 * larger than that is sent as consecutive batches. A batch that fails as a whole (401, 400, network)
 * marks each of its ids failed with that error's code.
 */

export const BATCH_MAX = 50;

export type BulkFailure = { id: string; code: string };
export type BulkOutcome = { succeeded: string[]; failed: BulkFailure[] };

export function chunk<T>(items: readonly T[], size = BATCH_MAX): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The fixed API code of a failure, or a local one when there was no API answer. */
export function failureCode(error: unknown): string {
  if (isApiError(error)) return error.code;
  if (error instanceof DOMException && error.name === "AbortError") return "aborted";
  return "unexpected_error";
}

/**
 * Pairs the ids sent with the per-item results. The server answers in request order; an entry whose
 * id does not match, or a missing one, counts as a failure (`invalid_response`) rather than a success.
 */
export function outcomeOf(requested: readonly string[], results: BatchResult["results"]): BulkOutcome {
  const outcome: BulkOutcome = { succeeded: [], failed: [] };
  requested.forEach((id, index) => {
    const result = results[index];
    if (!result || result.id !== id) outcome.failed.push({ id, code: "invalid_response" });
    else if (result.ok) outcome.succeeded.push(id);
    else outcome.failed.push({ id, code: result.error?.code ?? "unexpected_error" });
  });
  return outcome;
}

export async function runBatches(
  ids: readonly string[],
  send: (batch: string[]) => Promise<BatchResult>,
  onProgress?: (done: number, total: number) => void,
): Promise<BulkOutcome> {
  const outcome: BulkOutcome = { succeeded: [], failed: [] };
  let done = 0;
  onProgress?.(0, ids.length);
  for (const batch of chunk(ids)) {
    try {
      const { results } = await send(batch);
      const part = outcomeOf(batch, results);
      outcome.succeeded.push(...part.succeeded);
      outcome.failed.push(...part.failed);
    } catch (error) {
      const code = failureCode(error);
      outcome.failed.push(...batch.map((id) => ({ id, code })));
    }
    done += batch.length;
    onProgress?.(done, ids.length);
  }
  return outcome;
}

/** What the result panel shows: the verb, the labels that worked and each failure with its code. */
export type BulkSummary = { verb: string; succeeded: string[]; failed: { label: string; code: string }[] };

export function summarize(verb: string, outcome: BulkOutcome, label: (id: string) => string = (id) => id): BulkSummary {
  return {
    verb,
    succeeded: outcome.succeeded.map(label),
    failed: outcome.failed.map((f) => ({ label: label(f.id), code: f.code })),
  };
}

/** The list of selected items in a confirmation: at most `max` lines, then "e mais N". */
export function listForConfirm(labels: readonly string[], max = 12): string {
  const shown = labels.slice(0, max).map((l) => `• ${l}`);
  if (labels.length > max) shown.push(`e mais ${labels.length - max}`);
  return shown.join("\n");
}
