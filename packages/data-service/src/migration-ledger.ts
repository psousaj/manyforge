import { createHash, timingSafeEqual } from "node:crypto";
import { isDate } from "node:util/types";
import { deriveDataNames } from "./names";
import { projectLockKey, type LockClient } from "./project-lock";

/**
 * Read-only, bounded decisions on the project's migration ledger (ADR 0009, Block 2), for the future
 * migration runner. Given a candidate migration (its canonical id and the sha256 of its exact SQL
 * bytes) and the ledger `manyforge.migrations`, this answers one of: apply it, it is already applied,
 * it conflicts with a different migration of the same id, or it would be out of order.
 *
 * **What this is.** Three fixed `SELECT`s (nothing is ever executed from tenant text, nothing is
 * written, no savepoint or setting is changed). Every catalog and ledger reference is
 * schema-qualified, every function is `pg_catalog`-qualified and every parameter is explicitly typed.
 *
 * **What the caller must have done first (requirements, not options; not all of them can be proven
 * from here).**
 * - A **fresh connection** checked out for this unit of work, carrying no session advisory lock and no
 *   state the caller has not verified, and a **fresh top-level transaction** the caller began with
 *   `BEGIN ISOLATION LEVEL READ COMMITTED` (no savepoint open), in which the caller took the project
 *   lock with `acquireProjectTransactionLock`. The caller owns the transaction and ends it.
 * - A trusted session: `search_path` pinned to `pg_catalog, pg_temp` (see `openTrustedClient`).
 *
 * **What it checks before it believes the ledger.** Any miss is `ledger_precondition_failed` and the
 * ledger is not read. Statement 1 reads the session's search path with an operator-free query
 * (a `pg_catalog`-qualified function call, a qualified cast, no operator, no unqualified name), and the
 * path must be exactly `pg_catalog, pg_temp`. Only then does statement 2, whose comparisons resolve
 * operators through the search path, run; it checks that the transaction is READ COMMITTED, that the
 * connection is the project's own database and its `_app` login (`current_user = session_user =
 * mfd_<h>_app`), that this backend holds the project's advisory lock, and that the ledger's row-level
 * security cannot hide rows from `_app` (a permissive `SELECT` policy with the qualification `true`
 * applies to it, and no restrictive policy exists). Without the last check a dropped or narrowed
 * policy would make the ledger read as empty, and an empty read is exactly what makes a migration look
 * new. Statement 3 then reads the ledger.
 *
 * **Limits of those checks.**
 * - The lock check reads `pg_locks`, which does **not** say whether an advisory lock is a transaction
 *   lock or a session lock, nor whether this is a top-level transaction block. A session lock on the
 *   same key, or a call outside a transaction block, would satisfy or evade it. The freshness and
 *   top-level requirements above are therefore the caller's, as they are for the lock helper; they are
 *   documented and tested for the cases that can be observed, not enforced.
 * - The row-level-security check (statement 2) and the read (statement 3) are separate statements.
 *   The policies stay as checked only while every writer of the ledger's policies and of `_app`'s
 *   privileges (the provisioner's in-database stages and any operator with the owner role) takes the
 *   same project lock. A privileged writer that ignores the lock can change them in between; nothing
 *   here can detect that, and `_app` itself cannot change them.
 * - `READ COMMITTED` means each statement sees what was committed before it began. Rows other
 *   sessions add while the transaction is open (for example a forged row from a session that does not
 *   hold the lock) are seen by a later statement, which is why the decision is only as current as the
 *   moment of its read; the delta gate re-checks the ledger delta at commit time.
 *
 * **What it decides, in this order.**
 * 0. A ledger that is oversized (`ledger_too_large`) or not well-formed (`ledger_invalid`, see
 *    below) refuses everything, **including a retry of a migration it records**: validity and size
 *    take precedence over the retry rule.
 * 1. The same id with the same checksum is already applied (`already_applied`): a retry of a finished
 *    migration is not refused for its age.
 * 2. The same id with a different checksum is `migration_conflict`.
 * 3. An absent id that sorts before the newest applied id is `migration_out_of_order`. Order is the
 *    plain code-unit order of the canonical id (the 14-digit UTC timestamp, then the name); it is not
 *    locale-dependent (the comparison happens here, not in PostgreSQL's collation).
 * 4. Anything else is `apply`, provided the ledger has room (see {@link MAX_LEDGER_HISTORY}).
 *
 * **Bounds, precisely.** At most {@link MAX_LEDGER_HISTORY} rows are ever accepted. The read is one
 * `SELECT ... LIMIT MAX+1` with no sort, so **the rows returned to this process, and the work done
 * here on them, are bounded** no matter how large the table has grown, and each value is cut down
 * to at most 79 identifier bytes and a 32-byte checksum before it leaves the server. The `LIMIT`
 * does **not** bound the server's work: PostgreSQL may still read heap pages, detoast and measure
 * values for the rows it considers, and elapsed time and I/O are limited only by the connection's own
 * `statement_timeout` (which this does not set). More than the bound is `ledger_too_large`; a ledger
 * that is exactly full cannot take another row (`ledger_full`, only for an `apply`).
 *
 * **History consistency (not authorship, not order of insertion).** `_app` can insert any row it
 * likes, including ones that describe nothing that ran, and can choose the `seq` it is given
 * (ADR 0009: the ledger is what `_app` claims). So a row whose id is not canonical, whose checksum is
 * not 32 bytes, whose `seq` is not a canonical positive 64-bit integer, a repeated id, a repeated `seq`
 * or an id that does not increase along `seq` makes the ledger `ledger_invalid`, and the platform
 * cannot reason about it. `seq` is used for exactly that consistency check and is **gap-tolerant**: an
 * identity value is consumed by every rolled-back insert, so gaps are normal and nothing is inferred
 * from them. **A recorded `seq` does not prove the order in which rows were inserted, and a history
 * that passes is only well-formed.** It is not evidence that a migration ran or who wrote a row; that
 * is the job of the transactional delta gate (requirement 1), which this does not replace.
 *
 * **Errors.** Programming errors (a project id, migration id or checksum that is not valid, a
 * non-array history) throw before any query. Only a failing `query` call is reported as
 * `ledger_read_failed`, with the SQLSTATE or Node error code when there is one and never a message;
 * a bug in the decision code is never dressed up as a database error. The candidate is read from the
 * caller's object exactly once (each field, once) and then only a private copy is used, so the caller
 * mutating it while a query is pending changes nothing.
 */

/** Largest number of ledger rows the platform reads or lets the ledger reach. */
export const MAX_LEDGER_HISTORY = 10_000;

/** Longest name part of a migration id. */
export const MAX_MIGRATION_NAME_LENGTH = 64;
/** `YYYYMMDDHHMMSS_<name>`: 14 digits, `_`, 1 to 64 of `[a-z0-9_]`. */
const MIGRATION_ID = /^([0-9]{14})_([a-z0-9_]{1,64})$/;
const MAX_ID_BYTES = 14 + 1 + MAX_MIGRATION_NAME_LENGTH;
const CHECKSUM_BYTES = 32;
const NAME_PART = /^[a-z0-9_]{1,64}$/;
/** Canonical positive decimal: no sign, no leading zero, at most 19 digits (then checked against int8's maximum). */
const SEQ = /^[1-9][0-9]{0,18}$/;
const MAX_SEQ = 9_223_372_036_854_775_807n;

/**
 * The part of the originating plan that fixes a migration's identity: when it was planned (a `Date`,
 * taken in UTC at whole seconds, years 1000 to 9999) and its name, already a slug of 1 to 64
 * `[a-z0-9_]`. The same plan always gives the same id; nothing is normalised for the caller (a name that
 * is not already a slug is refused, not repaired), so two different names can never collapse into one id.
 */
export type MigrationPlanIdentity = {
  readonly plannedAt: Date;
  readonly name: string;
};

/**
 * The canonical migration id of a plan. Throws `RangeError` for anything that is not a plan with a
 * valid `Date` in range and a slug name (including a `plannedAt` that is not a `Date` at all).
 */
export function canonicalMigrationId(plan: MigrationPlanIdentity): string {
  if (typeof plan !== "object" || plan === null) throw new RangeError("plan must be an object");
  // Each field is read once.
  const plannedAt: unknown = plan.plannedAt;
  const name: unknown = plan.name;
  if (!isDate(plannedAt)) throw new RangeError("plannedAt must be a Date");
  const time = plannedAt.getTime();
  if (!Number.isFinite(time)) throw new RangeError("plannedAt must be a valid date");
  const d = new Date(time);
  const year = d.getUTCFullYear();
  if (year < 1000 || year > 9999) throw new RangeError("plannedAt must be in the years 1000 to 9999");
  if (typeof name !== "string" || !NAME_PART.test(name)) {
    throw new RangeError("migration name must be 1 to 64 characters of a-z, 0-9 and _");
  }
  const two = (n: number) => String(n).padStart(2, "0");
  const stamp = `${String(year)}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
  return `${stamp}_${name}`;
}

/**
 * True for exactly the ids {@link canonicalMigrationId} can produce: the pattern, and a timestamp that
 * is a real UTC calendar instant (no month 13, no 31 February).
 */
export function isCanonicalMigrationId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  const match = MIGRATION_ID.exec(id);
  if (match === null) return false;
  const stamp = match[1] as string;
  const year = Number(stamp.slice(0, 4));
  if (year < 1000) return false;
  const date = new Date(Date.UTC(year, Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)), Number(stamp.slice(8, 10)), Number(stamp.slice(10, 12)), Number(stamp.slice(12, 14))));
  const two = (n: number) => String(n).padStart(2, "0");
  const back = `${String(date.getUTCFullYear())}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}`;
  return back === stamp;
}

/**
 * True for a canonical ledger `seq`: a decimal string for an integer from 1 to 2^63 - 1, without sign,
 * leading zeros or whitespace (what `bigint::text` gives for a positive identity value).
 */
export function isCanonicalLedgerSeq(seq: unknown): seq is string {
  return typeof seq === "string" && SEQ.test(seq) && BigInt(seq) <= MAX_SEQ;
}

/**
 * sha256 of the migration's exact UTF-8 bytes, as the ledger stores it (`bytea`, 32 bytes): no
 * normalisation of any kind (line endings, a byte-order mark, trailing whitespace and Unicode forms all
 * change it). A string that has no exact UTF-8 form (a lone surrogate, which would be silently replaced
 * by U+FFFD and so collide with another string) or that PostgreSQL could never run (a NUL) throws
 * `RangeError`.
 */
export function migrationChecksum(sql: string): Buffer {
  if (typeof sql !== "string") throw new TypeError("migration SQL must be a string");
  if (!sql.isWellFormed()) throw new RangeError("migration SQL is not well-formed UTF-16 (lone surrogate)");
  if (sql.includes("\u0000")) throw new RangeError("migration SQL contains a NUL character");
  return createHash("sha256").update(Buffer.from(sql, "utf8")).digest();
}

/** One ledger row, as the pure rule takes it. Everything in it is validated again by the rule. */
export type LedgerEntry = {
  readonly id: string;
  /** 32 bytes. */
  readonly checksum: Uint8Array;
  /** The identity value as a canonical decimal string (a bigint does not fit a JS number). */
  readonly seq: string;
};

export type MigrationCandidate = {
  /** A canonical id, see {@link canonicalMigrationId}. */
  readonly id: string;
  /** 32 bytes, from {@link migrationChecksum}. */
  readonly checksum: Uint8Array;
};

export type MigrationLedgerCode =
  | "migration_conflict"
  | "migration_out_of_order"
  | "ledger_too_large"
  | "ledger_full"
  | "ledger_invalid"
  | "ledger_precondition_failed"
  | "ledger_read_failed";

export type MigrationLedgerDecision =
  | {
      readonly ok: true;
      readonly decision: "apply" | "already_applied";
      /** Rows in the ledger when it was read (at most {@link MAX_LEDGER_HISTORY}). */
      readonly ledgerSize: number;
    }
  | {
      readonly ok: false;
      readonly code: MigrationLedgerCode;
      /** PostgreSQL SQLSTATE or Node error code of the underlying failure, when there is one. Never a message. */
      readonly errorCode?: string;
    };

type Snapshot = { readonly id: string; readonly checksum: Buffer };

/**
 * Reads the candidate's two fields once each, validates type and length, and only then copies the
 * checksum into a private buffer. Throws `TypeError`/`RangeError` for a candidate no caller can
 * legitimately build; nothing is queried first.
 */
function snapshotCandidate(candidate: MigrationCandidate): Snapshot {
  if (typeof candidate !== "object" || candidate === null) throw new TypeError("candidate must be an object");
  const id: unknown = candidate.id;
  const checksum: unknown = candidate.checksum;
  if (!isCanonicalMigrationId(id)) throw new RangeError("migration id is not canonical");
  if (!(checksum instanceof Uint8Array)) throw new TypeError("migration checksum must be a Uint8Array");
  if (checksum.length !== CHECKSUM_BYTES) throw new RangeError("migration checksum must be 32 bytes");
  const copy = Buffer.from(checksum);
  if (copy.length !== CHECKSUM_BYTES) throw new RangeError("migration checksum must be 32 bytes");
  return Object.freeze({ id, checksum: copy });
}

function refuse(code: MigrationLedgerCode, errorCode?: string): MigrationLedgerDecision {
  return errorCode === undefined ? { ok: false, code } : { ok: false, code, errorCode };
}

type CheckedEntry = { readonly id: string; readonly checksum: Buffer; readonly seq: bigint };

/**
 * The pure rule, on a history already read: validates every entry, then decides. Exported so the rule
 * can be tested exhaustively without a database; the runner calls {@link decideMigrationFromLedger}.
 *
 * `history` may be in any order (the same answer for every permutation) and must be an array: anything
 * else, or a malformed candidate, throws. More than {@link MAX_LEDGER_HISTORY} entries is
 * `ledger_too_large`, decided before any entry is looked at. Each entry is read once and copied; one
 * that is not an object with a canonical id, a 32-byte checksum and a canonical positive `seq`, or that
 * repeats an id or a `seq`, or whose id does not increase along `seq`, makes the ledger `ledger_invalid`.
 */
export function decideMigrationAgainstHistory(
  history: readonly LedgerEntry[],
  candidate: MigrationCandidate,
): MigrationLedgerDecision {
  return decideFromSnapshot(history, snapshotCandidate(candidate));
}

function decideFromSnapshot(history: readonly LedgerEntry[], candidate: Snapshot): MigrationLedgerDecision {
  if (!Array.isArray(history)) throw new TypeError("history must be an array");
  const count = history.length;
  if (count > MAX_LEDGER_HISTORY) return refuse("ledger_too_large");

  const checked: CheckedEntry[] = [];
  const ids = new Set<string>();
  const seqs = new Set<string>();
  for (let i = 0; i < count; i++) {
    const raw: unknown = history[i];
    if (typeof raw !== "object" || raw === null) return refuse("ledger_invalid");
    const { id, checksum, seq } = raw as { id?: unknown; checksum?: unknown; seq?: unknown };
    if (!isCanonicalMigrationId(id) || !isCanonicalLedgerSeq(seq)) return refuse("ledger_invalid");
    if (!(checksum instanceof Uint8Array) || checksum.length !== CHECKSUM_BYTES) return refuse("ledger_invalid");
    if (ids.has(id) || seqs.has(seq)) return refuse("ledger_invalid");
    ids.add(id);
    seqs.add(seq);
    checked.push({ id, checksum: Buffer.from(checksum), seq: BigInt(seq) });
  }
  checked.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));

  let previous: string | undefined;
  let found: CheckedEntry | undefined;
  for (const entry of checked) {
    // Along seq the ids strictly increase: the platform only ever appends in order, so anything else was not written by it.
    if (previous !== undefined && !(previous < entry.id)) return refuse("ledger_invalid");
    previous = entry.id;
    if (entry.id === candidate.id) found = entry;
  }

  const ledgerSize = checked.length;
  if (found !== undefined) {
    return timingSafeEqual(found.checksum, candidate.checksum)
      ? { ok: true, decision: "already_applied", ledgerSize }
      : refuse("migration_conflict");
  }
  if (previous !== undefined && candidate.id < previous) return refuse("migration_out_of_order");
  if (ledgerSize >= MAX_LEDGER_HISTORY) return refuse("ledger_full");
  return { ok: true, decision: "apply", ledgerSize };
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function isTrustedSearchPath(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const items = value.split(",").map((item) => item.trim());
  return items.length === 2 && items[0] === "pg_catalog" && items[1] === "pg_temp";
}

/**
 * Statement 1, fixed. Operator-free on purpose: one `pg_catalog`-qualified function call on a literal
 * and one qualified cast. It contains no operator, no keyword comparison and no unqualified name, so it
 * means the same under any search path and can be believed before the path is known to be pinned. The
 * statements below use operators (`=`, `<=`, `IN`, `ANY`, ...), which resolve through the search path,
 * and are therefore only sent after this answer is exactly the trusted path.
 */
const SEARCH_PATH_SQL = `SELECT pg_catalog.current_setting('search_path')::pg_catalog.text AS search_path`;

/**
 * Statement 2, fixed. `$1` and `$2` are the platform's two-int4 lock namespace and the project's key as
 * `pg_locks` reports them (unsigned); `$3` is the project's `_app` role name. Only catalogs are read.
 */
const PRECONDITIONS_SQL = `SELECT
  pg_catalog.current_setting('transaction_isolation')::pg_catalog.text AS isolation,
  pg_catalog.current_database()::pg_catalog.text AS database_name,
  current_user::pg_catalog.text AS current_role_name,
  session_user::pg_catalog.text AS session_role_name,
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks l
     WHERE l.locktype::pg_catalog.text = 'advisory'
       AND l.pid = pg_catalog.pg_backend_pid()
       AND l.granted
       AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname::pg_catalog.text = pg_catalog.current_database()::pg_catalog.text)
       AND l.classid::pg_catalog.int8 = $1::pg_catalog.int8
       AND l.objid::pg_catalog.int8 = $2::pg_catalog.int8
       AND l.objsubid = 2
       AND l.mode::pg_catalog.text = 'ExclusiveLock') AS lock_held,
  (
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
       WHERE p.polrelid = pg_catalog.to_regclass('manyforge.migrations')
         AND p.polpermissive
         AND p.polcmd::pg_catalog.text IN ('r', '*')
         AND pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'
         AND (p.polroles = ARRAY[0::pg_catalog.oid] OR (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname::pg_catalog.text = $3::pg_catalog.text) = ANY (p.polroles)))
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
       WHERE p.polrelid = pg_catalog.to_regclass('manyforge.migrations') AND NOT p.polpermissive)
    AND pg_catalog.to_regclass('manyforge.migrations') IS NOT NULL
  ) AS ledger_visible`;

/**
 * Statement 3, fixed. One statement (one snapshot), no `ORDER BY`. `LIMIT $1` bounds the rows **returned**
 * (and so what this process receives and processes); it does not bound the server's heap reads, detoasting,
 * elapsed time or I/O. Each value is cut down to what can be valid before it leaves the server: an id over
 * 79 bytes and a checksum that is not 32 bytes come back as NULL, and are judged invalid here. `$1` is
 * {@link MAX_LEDGER_HISTORY} + 1.
 */
const LEDGER_SQL = `SELECT
  CASE WHEN pg_catalog.octet_length(m.id) <= ${String(MAX_ID_BYTES)} THEN m.id END AS id,
  CASE WHEN pg_catalog.octet_length(m.checksum) = ${String(CHECKSUM_BYTES)} THEN pg_catalog.encode(m.checksum, 'hex') END AS checksum_hex,
  m.seq::pg_catalog.text AS seq
FROM "manyforge"."migrations" AS m
LIMIT $1::pg_catalog.int4`;

type PreconditionRow = {
  isolation?: unknown;
  database_name?: unknown;
  current_role_name?: unknown;
  session_role_name?: unknown;
  lock_held?: unknown;
  ledger_visible?: unknown;
};
type LedgerRow = { id?: unknown; checksum_hex?: unknown; seq?: unknown };

/**
 * Reads the project's migration ledger (read-only, bounded) and decides what the runner may do with
 * `candidate`. See the module comment for what the caller must have done first and what the answer
 * does and does not establish.
 */
export async function decideMigrationFromLedger(
  client: LockClient,
  projectId: string,
  candidate: MigrationCandidate,
): Promise<MigrationLedgerDecision> {
  // Everything that can only be a programming error happens here, before the first await.
  const names = deriveDataNames(projectId);
  const snapshot = snapshotCandidate(candidate);
  const { namespace, key } = projectLockKey(projectId);

  // Only the calls to the database sit inside `try`: an error from our own code must not become a database error.
  let search: { rows?: unknown };
  try {
    search = await client.query<{ search_path?: unknown }>(SEARCH_PATH_SQL);
  } catch (error) {
    return refuse("ledger_read_failed", errorCodeOf(error));
  }
  if (!isTrustedSearchPath((rowOf(search) as { search_path?: unknown } | undefined)?.search_path)) {
    return refuse("ledger_precondition_failed");
  }

  let pre: { rows?: unknown };
  try {
    pre = await client.query<PreconditionRow>(PRECONDITIONS_SQL, [namespace >>> 0, key >>> 0, names.appRole]);
  } catch (error) {
    return refuse("ledger_read_failed", errorCodeOf(error));
  }
  const row = rowOf(pre) as PreconditionRow | undefined;
  if (
    row === undefined ||
    row.isolation !== "read committed" ||
    row.database_name !== names.database ||
    row.current_role_name !== names.appRole ||
    row.session_role_name !== names.appRole ||
    row.lock_held !== true ||
    row.ledger_visible !== true
  ) {
    return refuse("ledger_precondition_failed");
  }

  let read: { rows?: unknown };
  try {
    read = await client.query<LedgerRow>(LEDGER_SQL, [MAX_LEDGER_HISTORY + 1]);
  } catch (error) {
    return refuse("ledger_read_failed", errorCodeOf(error));
  }
  const rows: unknown = read?.rows;
  if (!Array.isArray(rows)) return refuse("ledger_read_failed");
  if (rows.length > MAX_LEDGER_HISTORY) return refuse("ledger_too_large");

  // Convert only the driver's representation (text and hex); every semantic rule lives in the pure decision.
  const history: LedgerEntry[] = [];
  for (const raw of rows) {
    const { id, checksum_hex: checksumHex, seq } = (typeof raw === "object" && raw !== null ? raw : {}) as LedgerRow;
    if (typeof id !== "string" || typeof checksumHex !== "string" || !/^[0-9a-f]{64}$/.test(checksumHex) || typeof seq !== "string") {
      return refuse("ledger_invalid");
    }
    history.push({ id, checksum: Buffer.from(checksumHex, "hex"), seq });
  }
  return decideFromSnapshot(history, snapshot);
}

function rowOf(result: { rows?: unknown } | undefined): unknown {
  const rows = result?.rows;
  return Array.isArray(rows) ? (rows as unknown[])[0] : undefined;
}
