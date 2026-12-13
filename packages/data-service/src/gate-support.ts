/**
 * Small helpers shared by the migration gate modules (`session-discipline.ts`, `catalog-post-check.ts`,
 * `ledger-delta.ts`). Internal: not exported from the package index.
 */

/** A SQLSTATE (five characters of digits and upper-case letters) or a short Node-style code such as `ECONNRESET`. */
const ERROR_CODE = /^(?:[0-9A-Z]{5}|[A-Z][A-Z0-9_]{1,31})$/;

/**
 * PostgreSQL SQLSTATE or Node error code of a failed `query` call; never a message. A `code` that is not
 * one of those two shapes (a long string, lower case, whitespace: something that could carry text) is
 * dropped, so no free text can leave through `errorCode`.
 */
export function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && ERROR_CODE.test(code) ? code : undefined;
}

/** A fixed-code refusal, with the SQLSTATE or Node code only when there is one. */
export function refuse<C extends string>(
  code: C,
  errorCode?: string,
): { readonly ok: false; readonly code: C; readonly errorCode?: string } {
  return errorCode === undefined ? { ok: false, code } : { ok: false, code, errorCode };
}

/** The result's rows, if (and only if) the driver gave an array. */
export function rowsOf(result: { rows?: unknown } | undefined): readonly unknown[] | undefined {
  const rows = result?.rows;
  return Array.isArray(rows) ? (rows as unknown[]) : undefined;
}

/** The first row as a plain record, or undefined. */
export function firstRow(result: { rows?: unknown } | undefined): Record<string, unknown> | undefined {
  const row: unknown = rowsOf(result)?.[0];
  return typeof row === "object" && row !== null ? (row as Record<string, unknown>) : undefined;
}

/** True for the exact trusted search path, `pg_catalog, pg_temp` (whitespace around the comma is not significant). */
export function isTrustedSearchPath(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const items = value.split(",").map((item) => item.trim());
  return items.length === 2 && items[0] === "pg_catalog" && items[1] === "pg_temp";
}
