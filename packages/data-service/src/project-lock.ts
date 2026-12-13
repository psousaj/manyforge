import { createHash } from "node:crypto";
import type { Client } from "pg";
import { deriveDataNames } from "./names";

/**
 * Cross-process, per-project lock taken on the PROJECT database (`mfd_<h>`) for the lifetime of the
 * caller's transaction (ADR 0009, Block 2, requirement 2). It is meant for the real migration runner
 * and for the provisioner's in-database stages, so that at most one of them changes a project's
 * schema at a time across every ManyForge process.
 *
 * What it is, precisely:
 * - `pg_catalog.pg_advisory_xact_lock`-family, never a session lock: PostgreSQL releases it when the
 *   caller's transaction commits or rolls back, however it ends (including a dropped connection). There
 *   is no unlock call, no refcount and no state kept here.
 * - Taken with the two-`int4` form. That key space is distinct from the single-`int8` one, so an
 *   ordinary `pg_advisory_lock(bigint)` (the provisioner's own maintenance-database lock, or a tenant's)
 *   can never be this lock. The first key is a fixed platform namespace, the second is derived from
 *   the canonical project id only: the same key for every migration of a project, so two different
 *   migration ids on the same database contend with each other.
 * - Advisory locks are per database, so this is not the provisioner's maintenance-database lock
 *   (`manyforge-data:<projectId>`), which serialises provisioning runs and is unaffected.
 *
 * What it is not: it does not start, end or inspect a transaction for you (the caller owns it), it
 * does not stop tenant SQL from taking the same key itself (the tenant can only block itself and
 * ManyForge's work on its own database, never another project's), and it bounds a single process's
 * wait only; the number of migrations across projects is `MigrationAdmission`'s separate concern.
 */

/**
 * Platform namespace of every ManyForge advisory lock taken with the two-`int4` form (the first key).
 * A fixed constant (`sha256("manyforge:advisory-namespace:v1")`, first four bytes, as an int32); a
 * unit test pins it, because changing it would split the lock between two builds.
 */
export const PLATFORM_LOCK_NAMESPACE = -42_909_703;

/** Longest bounded wait a caller may ask for (matches the provisioner's statement bound). */
export const MAX_PROJECT_LOCK_WAIT_MS = 120_000;
/** Wait used when the caller names none. */
export const DEFAULT_PROJECT_LOCK_WAIT_MS = 30_000;
const DEFAULT_POLL_MS = 100;
const MIN_POLL_MS = 10;
const MAX_POLL_MS = 1_000;

/**
 * Fixed, value-free outcomes. `project_lock_busy`: another transaction held the lock for the whole
 * wait (retry later; says nothing about the project). `project_lock_failed`: the lock could not be
 * taken or proven held (the connection or the transaction is unusable, or the caller was not inside
 * a transaction block); the caller must roll back and discard the connection if in doubt.
 */
export type ProjectLockCode = "project_lock_busy" | "project_lock_failed";

export type ProjectLockResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: ProjectLockCode;
      /** PostgreSQL SQLSTATE or Node error code of the underlying failure, when there is one. Never a message. */
      readonly errorCode?: string;
    };

export type ProjectLockOptions = {
  /** Total time to keep trying, in ms: an integer from 0 (try once) to {@link MAX_PROJECT_LOCK_WAIT_MS}. Default {@link DEFAULT_PROJECT_LOCK_WAIT_MS}. */
  readonly waitMs?: number;
  /** Delay between attempts, in ms (10 to 1000). Default 100. */
  readonly pollMs?: number;
};

/** A connection that can run a query: a `Client`, or a checked-out `PoolClient`. */
export type LockClient = Pick<Client, "query">;

export type ProjectLockKey = {
  /** The platform namespace, as a signed int32 (what the lock function takes). */
  readonly namespace: number;
  /** The project key, as a signed int32. */
  readonly key: number;
};

/** The int4 pair this project's lock uses. Throws `InvalidProjectIdError` for an id that is not canonical. */
export function projectLockKey(projectId: string): ProjectLockKey {
  const { hex } = deriveDataNames(projectId);
  const digest = createHash("sha256").update(`manyforge-data:project-lock:v1:${hex}`).digest();
  return { namespace: PLATFORM_LOCK_NAMESPACE, key: digest.readInt32BE(0) };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function integerOption(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Takes the project's transaction-scoped advisory lock on `client`. The caller owns the transaction:
 * it ends it (commit or rollback), and that is what releases the lock.
 *
 * **What the caller must provide (requirements, not options).**
 * - A **fresh connection**: one checked out for this unit of work, whose session has taken no
 *   advisory lock of its own on this key and carries no state the caller has not verified. It is the
 *   caller's job to discard or reset it afterwards (ADR 0009, requirement 3).
 * - A **top-level transaction** that was begun for this purpose: `BEGIN ISOLATION LEVEL READ COMMITTED`,
 *   not aborted, with this call before any `SAVEPOINT` and before the statements it protects.
 *   PostgreSQL releases a lock acquired after a savepoint if that savepoint is rolled back to; nothing
 *   here can detect a subtransaction, so this is documented and tested, not enforced.
 * - **READ COMMITTED.** The platform's statements after the lock must each see what the previous
 *   holder committed, which a REPEATABLE READ or SERIALIZABLE transaction (whose snapshot predates
 *   the lock) would not. This one **is enforced**: at any other level the call answers
 *   `project_lock_failed` and takes no lock. A plain `BEGIN` takes the session's
 *   `default_transaction_isolation`, which an operator or a URL option may set, so name the level.
 *
 * **What `{ ok: true }` establishes.**
 * - This backend holds an advisory lock on this project's key at the moment of a read-back from
 *   `pg_locks`, and the lock is held by a transaction block (a call made outside one would have its
 *   lock dropped at the end of the acquiring statement, so it is reported as `project_lock_failed`).
 *   The read-back **cannot tell a transaction lock from a session lock** (`pg_locks` does not
 *   record which it is): a session lock on the same key that the caller or an earlier user of the
 *   connection took would satisfy it and would outlive the transaction. That is why the connection
 *   must be fresh; the helper itself takes only the transaction form and never an unlock.
 * - From then on, the lock lasts until the transaction ends. PostgreSQL also releases it the moment
 *   the transaction aborts on an error, before any `ROLLBACK`; an aborted transaction runs no further
 *   statement and its `COMMIT` is a rollback, so nothing is done or committed outside the lock.
 * - Calling it again in the same transaction succeeds at once and does not count (no refcount); one
 *   transaction end releases it.
 * - Tenant SQL must not end the transaction (`manyforge.apply` already refuses `COMMIT`, `ROLLBACK`,
 *   `END` and `ABORT`).
 *
 * **Waiting.** Polls `pg_try_advisory_xact_lock` every `pollMs` until `waitMs` has elapsed (at least
 * one attempt is always made; `waitMs: 0` is one immediate try), then answers `project_lock_busy`.
 * Polling rather than a blocking call and `lock_timeout`, because a timed-out blocking call aborts the
 * caller's transaction and `SET LOCAL lock_timeout` would stay in force for the caller's own statements
 * afterwards. A busy answer leaves the transaction healthy; the caller decides whether to roll back.
 * The wait holds the caller's connection (a migration login has only two), for at most
 * {@link MAX_PROJECT_LOCK_WAIT_MS}.
 *
 * Anything else (a failed query, an aborted transaction, a dead connection, a refused isolation level)
 * is `project_lock_failed`, with the SQLSTATE or Node error code only when there is one. Nothing is
 * ever thrown for a PostgreSQL problem; only a programming error (a non-canonical project id, an
 * out-of-range option) throws, before any query.
 */
export async function acquireProjectTransactionLock(
  client: LockClient,
  projectId: string,
  options: ProjectLockOptions = {},
): Promise<ProjectLockResult> {
  const waitMs = options.waitMs ?? DEFAULT_PROJECT_LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  integerOption("waitMs", waitMs, 0, MAX_PROJECT_LOCK_WAIT_MS);
  integerOption("pollMs", pollMs, MIN_POLL_MS, MAX_POLL_MS);
  const { namespace, key } = projectLockKey(projectId);

  const deadline = performance.now() + waitMs;
  for (;;) {
    let acquired: boolean;
    try {
      // One statement: the lock is only asked for when the transaction is READ COMMITTED.
      const { rows } = await client.query<{ read_committed: boolean; got: boolean | null }>(
        `SELECT pg_catalog.current_setting('transaction_isolation')::pg_catalog.text = 'read committed' AS read_committed,
                CASE WHEN pg_catalog.current_setting('transaction_isolation')::pg_catalog.text = 'read committed'
                     THEN pg_catalog.pg_try_advisory_xact_lock($1::pg_catalog.int4, $2::pg_catalog.int4) END AS got`,
        [namespace, key],
      );
      if (rows[0]?.read_committed !== true) return failed();
      acquired = rows[0]?.got === true;
    } catch (error) {
      return failed(errorCodeOf(error));
    }
    if (acquired) return verifyHeld(client, namespace, key);
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { ok: false, code: "project_lock_busy" };
    await sleep(Math.min(pollMs, Math.ceil(remaining)));
  }
}

function failed(errorCode?: string): ProjectLockResult {
  return errorCode === undefined ? { ok: false, code: "project_lock_failed" } : { ok: false, code: "project_lock_failed", errorCode };
}

/**
 * Reads the lock back in a second statement. Outside a transaction block the acquiring statement was
 * its own transaction, so its lock is already gone here; inside one it is still held. (It shows that
 * this backend holds the key, not by which kind of lock: see the caller requirements above.) `pg_locks`
 * reports the two int4 keys as unsigned (`oid`) values with `objsubid = 2`. The mode must be
 * `ExclusiveLock`, which is what `pg_try_advisory_xact_lock` takes: a shared advisory lock on the same
 * key (`pg_advisory_xact_lock_shared`, which any session may take) is `ShareLock` and is not the project lock.
 */
async function verifyHeld(client: LockClient, namespace: number, key: number): Promise<ProjectLockResult> {
  try {
    const { rows } = await client.query<{ held: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks l
          WHERE l.locktype::pg_catalog.text = 'advisory'
            AND l.pid = pg_catalog.pg_backend_pid()
            AND l.granted
            AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname::pg_catalog.text = pg_catalog.current_database()::pg_catalog.text)
            AND l.classid::pg_catalog.int8 = $1::pg_catalog.int8
            AND l.objid::pg_catalog.int8 = $2::pg_catalog.int8
            AND l.objsubid = 2
            AND l.mode::pg_catalog.text = 'ExclusiveLock') AS held`,
      [namespace >>> 0, key >>> 0],
    );
    return rows[0]?.held === true ? { ok: true } : failed();
  } catch (error) {
    return failed(errorCodeOf(error));
  }
}
