import { errorCodeOf, firstRow, isTrustedSearchPath, refuse } from "./gate-support";
import { deriveDataNames } from "./names";
import { projectLockKey, type LockClient } from "./project-lock";

/**
 * Session discipline for the migration transaction (ADR 0009, Block 2, requirement 5): after the
 * tenant SQL and before any platform work (the catalog post-check, the ledger insert, the ledger
 * delta), the platform puts the session back into a state it can believe, and proves it.
 *
 * **Where it runs.** On a real, unprivileged `_app` login (`session_user = mfd_<h>_app`), inside the
 * caller-owned `BEGIN ISOLATION LEVEL READ COMMITTED` migration transaction that already holds the
 * project lock. **Never on an admin session**: the very first statement reads `session_user` and, when
 * it is not the project's `_app`, nothing else is sent (so an admin that did `SET ROLE _app` is refused,
 * and its role is left exactly as it was). `RESET ROLE` on an admin session would return to the admin,
 * which is why a migration never runs on one.
 *
 * **What it does, in this order.**
 * 0. Probe: `session_user` is `_app` (operator-free; nothing is run otherwise).
 * 1. Pin `statement_timeout` and `lock_timeout` for this transaction (`set_config(..., true)`, which is
 *    `SET LOCAL`) to the bounded values the caller passes (defaults below), and `constraint_exclusion` to
 *    `off`. **Before** step 2, because tenant SQL can set any of them (a timeout to 0 for no limit;
 *    `constraint_exclusion` to `on`) and step 2 runs tenant code. `constraint_exclusion = off` keeps the
 *    planner from loading and constant-folding CHECK constraints when it plans the queries that deferred
 *    constraint events run (where the tenant function in a CHECK is otherwise called at planning time: see
 *    `catalog-post-check.ts`); it changes nothing for what runs after the transaction.
 * 2. `SET CONSTRAINTS ALL IMMEDIATE`. Deferred constraints and constraint triggers are checked now, so
 *    a violation fails this step, **under the pinned timeouts** (a deferred trigger or cast function that
 *    sleeps is cancelled, tested). It comes before `RESET ROLE` on purpose: whatever role or setting a
 *    deferred trigger leaves behind is undone by the statements after it, which would not be true the
 *    other way round. A violation of class 23 is the fixed code `deferred_constraint_violation` (the
 *    migration's own fault), anything else `session_statement_failed`. **It does not empty the trigger
 *    queue**: see the limits.
 * 3. `RESET ROLE`. Whatever `SET ROLE` / `SET LOCAL ROLE` the tenant SQL did is gone; the role is
 *    `session_user` again.
 * 4. Pin the two timeouts and `constraint_exclusion` **again**: the code that step 2 ran could have changed them.
 * 5. `SET LOCAL search_path = pg_catalog, pg_temp`.
 * 6. Read-back of the search path with an operator-free query (a `pg_catalog`-qualified function call
 *    and a qualified cast; no operator, no unqualified name), which must be exactly
 *    `pg_catalog, pg_temp`. Only then are the statements that use operators sent.
 * 7. Verification: `current_user = session_user = mfd_<h>_app`; the database is `mfd_<h>`; the
 *    transaction is `READ COMMITTED` and not read-only; both timeouts read back (`pg_settings`, in
 *    milliseconds) equal what was pinned and `constraint_exclusion` reads back `off`; this backend holds the project's advisory lock **in
 *    `ExclusiveLock` mode** (a shared advisory lock on the same key, which any session can take, is not it;
 *    see the limits in `project-lock.ts` about transaction versus session locks).
 *
 * Statements 1 to 5 have no name to resolve through a search path (`set_config` is `pg_catalog`-qualified
 * and its arguments are typed parameters, there is no operator), so they mean the same under any path the
 * tenant left behind.
 * Only calls to the database sit inside `try`: an error from this code is never reported as a database
 * error.
 *
 * **Any failure means roll back.** A failed statement has already aborted the transaction; a failed
 * check leaves it open but not trustworthy. Nothing is ever thrown for a PostgreSQL problem: only a
 * project id that is not canonical, or a timeout that is not an integer from 1 to
 * {@link MAX_MIGRATION_TIMEOUT_MS}, throws, before any query.
 *
 * **Limits (not enforced here).**
 * - **The deferred-trigger queue is not emptied.** Tenant code that runs during step 2 (a deferrable
 *   constraint trigger, or the tenant cast function a deferred foreign-key check calls) can run
 *   `SET CONSTRAINTS ... DEFERRED` and queue new events; those stay queued and run at `COMMIT`, after every
 *   check (observed on PostgreSQL 16 and 17, also with a clean-looking end state). That is why the catalog
 *   post-check rejects every deferrable constraint and constraint trigger, every foreign key that needs a
 *   coercion and every cast whose function is not in `pg_catalog`. It is
 *   the post-check's job, not this function's; see `catalog-post-check.ts`.
 * - Only `role`, `search_path` and the two timeouts are restored, as specified. Other settings a migration
 *   can change for its own transaction (`row_security`, `client_encoding`, `transaction_read_only` is
 *   checked, ...) are not. The statements this module and the post-check send do not depend on them (no
 *   backslash literal, no text produced by a locale-dependent function, no client-side parsing of dates),
 *   and a setting that makes one fail fails closed (the transaction rolls back).
 * - `SET LOCAL` ends with the transaction. A session-level `SET search_path` or `SET statement_timeout`
 *   in the tenant SQL that is followed by this `SET LOCAL` leaves the **session** value in place after a
 *   `COMMIT` (`RESET ROLE` is not `LOCAL`, so the role is clean). Requirement 3 (verified clean pooled
 *   state: `DISCARD ALL`, then a check, else destroy) is what removes it.
 * - It does not make the session fresh, top-level or free of a savepoint: that remains the caller's.
 */

/** Statement timeout re-pinned for the rest of the migration transaction when the caller names none. */
export const DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS = 60_000;
/** Lock timeout re-pinned for the rest of the migration transaction when the caller names none. */
export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 5_000;
/** Largest timeout a caller may ask for. Zero (no limit) is never allowed. */
export const MAX_MIGRATION_TIMEOUT_MS = 600_000;

export type SessionDisciplineOptions = {
  /** Integer milliseconds, 1 to {@link MAX_MIGRATION_TIMEOUT_MS}. Default {@link DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS}. */
  readonly statementTimeoutMs?: number;
  /** Integer milliseconds, 1 to {@link MAX_MIGRATION_TIMEOUT_MS}. Default {@link DEFAULT_MIGRATION_LOCK_TIMEOUT_MS}. */
  readonly lockTimeoutMs?: number;
};

/** The two timeouts a session is expected to carry, in milliseconds. */
export type ExpectedTimeouts = { readonly statementTimeoutMs: number; readonly lockTimeoutMs: number };

/** Fixed outcomes shared by every check that needs the session proved first. Never carries a message. */
export type SessionStateCode =
  /** The search path is not exactly `pg_catalog, pg_temp`. No later statement was sent. */
  | "session_search_path_untrusted"
  /** `current_user`, `session_user` or the database is not the project's `_app` login on `mfd_<h>`. */
  | "session_identity_mismatch"
  /** The transaction is not `READ COMMITTED`, or it is read-only. */
  | "session_transaction_unsafe"
  /** `statement_timeout` or `lock_timeout` is not what was pinned (only checked when expected values are given). */
  | "session_timeout_mismatch"
  /** `constraint_exclusion` is not the pinned `off` (only checked when expected values are given). */
  | "session_planner_setting_mismatch"
  /** This backend does not hold the project's advisory lock in `ExclusiveLock` mode. */
  | "session_lock_not_held"
  /** A statement failed (the transaction is aborted); `errorCode` is the SQLSTATE or Node code. */
  | "session_statement_failed";

export type SessionDisciplineCode = SessionStateCode | "deferred_constraint_violation";

export type SessionStateResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: SessionStateCode;
      /** PostgreSQL SQLSTATE or Node error code of the underlying failure, when there is one. Never a message. */
      readonly errorCode?: string;
    };

export type SessionDisciplineResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: SessionDisciplineCode;
      readonly errorCode?: string;
    };

/** Operator-free: a keyword and a qualified cast. Means the same under any search path. */
const SESSION_USER_SQL = `SELECT session_user::pg_catalog.text AS session_role_name`;
/** Operator-free: one qualified function call and one qualified cast. */
const SEARCH_PATH_SQL = `SELECT pg_catalog.current_setting('search_path')::pg_catalog.text AS search_path`;
/** Transaction-local (`is_local` true is `SET LOCAL`). No operator, a typed parameter. */
const SET_STATEMENT_TIMEOUT_SQL = `SELECT pg_catalog.set_config('statement_timeout', $1::pg_catalog.text, true)`;
const SET_LOCK_TIMEOUT_SQL = `SELECT pg_catalog.set_config('lock_timeout', $1::pg_catalog.text, true)`;
/** The value the planner setting is pinned to: `off`, so the planner never evaluates a CHECK constraint (see the module comment). */
export const PINNED_CONSTRAINT_EXCLUSION = "off";
const SET_CONSTRAINT_EXCLUSION_SQL = `SELECT pg_catalog.set_config('constraint_exclusion', $1::pg_catalog.text, true)`;

/**
 * Sent only after {@link SEARCH_PATH_SQL} answered the trusted path. `$1` and `$2` are the project's
 * lock key as `pg_locks` reports it (unsigned). `pg_settings.setting` is in milliseconds for both timeouts.
 */
const STATE_SQL = `SELECT
  current_user::pg_catalog.text AS current_role_name,
  session_user::pg_catalog.text AS session_role_name,
  pg_catalog.current_database()::pg_catalog.text AS database_name,
  pg_catalog.current_setting('transaction_isolation')::pg_catalog.text AS isolation,
  pg_catalog.current_setting('transaction_read_only')::pg_catalog.text AS read_only,
  (SELECT s.setting::pg_catalog.text FROM pg_catalog.pg_settings s WHERE s.name::pg_catalog.text = 'statement_timeout') AS statement_timeout_ms,
  (SELECT s.setting::pg_catalog.text FROM pg_catalog.pg_settings s WHERE s.name::pg_catalog.text = 'lock_timeout') AS lock_timeout_ms,
  (SELECT s.setting::pg_catalog.text FROM pg_catalog.pg_settings s WHERE s.name::pg_catalog.text = 'constraint_exclusion') AS constraint_exclusion,
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks l
     WHERE l.locktype::pg_catalog.text = 'advisory'
       AND l.pid = pg_catalog.pg_backend_pid()
       AND l.granted
       AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname::pg_catalog.text = pg_catalog.current_database()::pg_catalog.text)
       AND l.classid::pg_catalog.int8 = $1::pg_catalog.int8
       AND l.objid::pg_catalog.int8 = $2::pg_catalog.int8
       AND l.objsubid = 2
       AND l.mode::pg_catalog.text = 'ExclusiveLock') AS lock_held`;

type RestoreStatement = { readonly sql: string; readonly params: readonly unknown[]; readonly deferredConstraints: boolean };

function timeoutOption(name: string, value: unknown, fallback: number): number {
  const chosen = value === undefined ? fallback : value;
  if (typeof chosen !== "number" || !Number.isInteger(chosen) || chosen < 1 || chosen > MAX_MIGRATION_TIMEOUT_MS) {
    throw new RangeError(`${name} must be an integer from 1 to ${String(MAX_MIGRATION_TIMEOUT_MS)}`);
  }
  return chosen;
}

/**
 * Proves the session state the migration gate relies on, without changing anything: the search path is
 * exactly `pg_catalog, pg_temp` (operator-free read), then `current_user = session_user = mfd_<h>_app`
 * on `mfd_<h>`, `READ COMMITTED`, not read-only, and the project lock held in `ExclusiveLock` mode; with
 * `expected`, also that `statement_timeout` and `lock_timeout` equal those values. Two read-only
 * statements. {@link restoreSessionDiscipline} ends with this (passing what it pinned); the post-check
 * and the ledger delta start with it (without timeouts: they inherit what the restore pinned), because
 * their statements use operators and must not run on a session nobody has proved.
 */
export async function verifyDisciplinedSession(
  client: LockClient,
  projectId: string,
  expected?: ExpectedTimeouts,
): Promise<SessionStateResult> {
  // Programming errors (a non-canonical project id) throw here, before the first await.
  const names = deriveDataNames(projectId);
  const { namespace, key } = projectLockKey(projectId);
  const wanted =
    expected === undefined
      ? undefined
      : {
          statement: String(timeoutOption("statementTimeoutMs", expected.statementTimeoutMs, DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS)),
          lock: String(timeoutOption("lockTimeoutMs", expected.lockTimeoutMs, DEFAULT_MIGRATION_LOCK_TIMEOUT_MS)),
        };

  let search: { rows?: unknown };
  try {
    search = await client.query<{ search_path?: unknown }>(SEARCH_PATH_SQL);
  } catch (error) {
    return refuse("session_statement_failed", errorCodeOf(error));
  }
  if (!isTrustedSearchPath(firstRow(search)?.search_path)) return refuse("session_search_path_untrusted");

  let state: { rows?: unknown };
  try {
    state = await client.query(STATE_SQL, [namespace >>> 0, key >>> 0]);
  } catch (error) {
    return refuse("session_statement_failed", errorCodeOf(error));
  }
  const row = firstRow(state);
  if (
    row === undefined ||
    row.current_role_name !== names.appRole ||
    row.session_role_name !== names.appRole ||
    row.database_name !== names.database
  ) {
    return refuse("session_identity_mismatch");
  }
  if (row.isolation !== "read committed" || row.read_only !== "off") return refuse("session_transaction_unsafe");
  if (wanted !== undefined && (row.statement_timeout_ms !== wanted.statement || row.lock_timeout_ms !== wanted.lock)) {
    return refuse("session_timeout_mismatch");
  }
  if (wanted !== undefined && row.constraint_exclusion !== PINNED_CONSTRAINT_EXCLUSION) return refuse("session_planner_setting_mismatch");
  if (row.lock_held !== true) return refuse("session_lock_not_held");
  return { ok: true };
}

/**
 * Restores and proves the session state after the tenant SQL. See the module comment for the order,
 * what each step is for and what it does not cover. `client` must be the migration transaction's
 * connection, logged in as the project's `_app`.
 */
export async function restoreSessionDiscipline(
  client: LockClient,
  projectId: string,
  options: SessionDisciplineOptions = {},
): Promise<SessionDisciplineResult> {
  const names = deriveDataNames(projectId);
  // Each option is read once; a bad one is a programming error and throws before any query.
  const statementTimeoutMs = timeoutOption("statementTimeoutMs", options.statementTimeoutMs, DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS);
  const lockTimeoutMs = timeoutOption("lockTimeoutMs", options.lockTimeoutMs, DEFAULT_MIGRATION_LOCK_TIMEOUT_MS);
  const pinSettings: readonly RestoreStatement[] = [
    { sql: SET_STATEMENT_TIMEOUT_SQL, params: [String(statementTimeoutMs)], deferredConstraints: false },
    { sql: SET_LOCK_TIMEOUT_SQL, params: [String(lockTimeoutMs)], deferredConstraints: false },
    { sql: SET_CONSTRAINT_EXCLUSION_SQL, params: [PINNED_CONSTRAINT_EXCLUSION], deferredConstraints: false },
  ];
  const statements: readonly RestoreStatement[] = [
    ...pinSettings, // before the tenant code in the next statement runs
    { sql: "SET CONSTRAINTS ALL IMMEDIATE", params: [], deferredConstraints: true },
    { sql: "RESET ROLE", params: [], deferredConstraints: false },
    ...pinSettings, // that code may have changed them
    { sql: "SET LOCAL search_path = pg_catalog, pg_temp", params: [], deferredConstraints: false },
  ];

  // Statement 0: refuse an admin (or any other) session before anything is run on it.
  let who: { rows?: unknown };
  try {
    who = await client.query<{ session_role_name?: unknown }>(SESSION_USER_SQL);
  } catch (error) {
    return refuse("session_statement_failed", errorCodeOf(error));
  }
  if (firstRow(who)?.session_role_name !== names.appRole) return refuse("session_identity_mismatch");

  for (const statement of statements) {
    try {
      await (statement.params.length === 0 ? client.query(statement.sql) : client.query(statement.sql, [...statement.params]));
    } catch (error) {
      const errorCode = errorCodeOf(error);
      if (statement.deferredConstraints && errorCode !== undefined && errorCode.startsWith("23")) {
        return refuse("deferred_constraint_violation", errorCode);
      }
      return refuse("session_statement_failed", errorCode);
    }
  }
  return verifyDisciplinedSession(client, projectId, { statementTimeoutMs, lockTimeoutMs });
}
