import { and, asc, eq, lte } from "drizzle-orm";
import type { DeploymentStatus } from "@manyforge/domain";
import type { StorageDb } from "./database";
import { StorageIntegrityError } from "./deployment-store";
import { deployments, preparationJobs, type JOB_STATES } from "./schema";

/**
 * Durable record of the single preparation job of a deployment: enqueue,
 * exclusive time-bounded leases, completion, cancellation and recovery of
 * orphaned leases. It records job state only. It does not run work, does not
 * touch the deployment state machine, and applies no retry or scheduling
 * policy; callers decide what to do with `attempts` and with each outcome.
 *
 * Contracts:
 * - One job per deployment, ever. Re-enqueueing returns the existing job in
 *   its current state, including terminal ones; retries are not modelled.
 * - Order is FIFO by enqueue sequence, not by clock. A recovered job keeps its
 *   original position.
 * - Time comes from one injectable clock (`options.clock`, default
 *   `Date.now`, epoch milliseconds). Every operation samples it once, inside
 *   its write transaction and after the SQLite write lock is held, so time
 *   spent waiting for the lock can never make an operation act on a stale
 *   reading. Callers cannot supply times. A lease is valid while
 *   `now < leaseExpiresAt`. The clock is trusted wall time: a backwards step
 *   can lengthen a lease.
 * - A lease token is an opaque bearer credential returned only by
 *   `claimNext`. It embeds the job sequence and the persisted claim number
 *   (`attempts` after the claim) in front of a generated nonce, and migration
 *   0001 enforces that binding, so a token from an earlier claim can never
 *   equal the current one, even if the nonce source restarts and repeats.
 *   Callers must treat it as an opaque string.
 * - Malformed arguments (duration, token or reason) and an invalid clock
 *   reading or nonce throw `RangeError`; races and state conflicts are typed
 *   results.
 */

export type EpochMs = number;
export type PreparationJobState = (typeof JOB_STATES)[number];

/** Safety ceiling for one lease grant, mirrored by a CHECK in migration 0001. */
export const MAX_LEASE_DURATION_MS = 86_400_000;
/** Bound on a failure reason in Unicode code points, mirrored by migration 0001. */
export const MAX_JOB_FAILURE_REASON_LENGTH = 1000;
const MAX_LEASE_NONCE_LENGTH = 64;
const LEASE_TOKEN_PATTERN = /^mf1\.\d{1,16}\.\d{1,16}\.[A-Za-z0-9_-]{1,64}$/;
const LEASE_NONCE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

type JobBase = {
  readonly deploymentId: string;
  /** FIFO position assigned at enqueue; never reused or changed. */
  readonly sequence: number;
  readonly enqueuedAt: EpochMs;
  /** Number of leases ever granted. Informational; no limit is enforced. */
  readonly attempts: number;
};

export type PreparationJob =
  | (JobBase & { readonly state: "queued" })
  | (JobBase & {
      readonly state: "leased";
      readonly leasedAt: EpochMs;
      readonly leaseExpiresAt: EpochMs;
    })
  | (JobBase & { readonly state: "succeeded"; readonly finishedAt: EpochMs })
  | (JobBase & {
      readonly state: "failed";
      readonly finishedAt: EpochMs;
      readonly reason: string;
    })
  | (JobBase & {
      readonly state: "cancelled";
      readonly finishedAt: EpochMs;
      /** True when a worker held a lease at the moment of cancellation. */
      readonly whileLeased: boolean;
    });

export type LeasedJob = Extract<PreparationJob, { state: "leased" }>;

export type EnqueueResult =
  | { readonly ok: true; readonly created: boolean; readonly job: PreparationJob }
  | {
      readonly ok: false;
      readonly error:
        | { readonly code: "deployment_not_found"; readonly deploymentId: string }
        | {
            readonly code: "deployment_not_queued";
            readonly deploymentId: string;
            readonly status: DeploymentStatus;
          };
    };

export type ClaimedJob = { readonly job: LeasedJob; readonly leaseToken: string };

export type LeaseError =
  | { readonly code: "job_not_found"; readonly deploymentId: string }
  | {
      readonly code: "not_leased";
      readonly deploymentId: string;
      readonly state: PreparationJobState;
    }
  | { readonly code: "stale_lease_token"; readonly deploymentId: string }
  | {
      readonly code: "lease_expired";
      readonly deploymentId: string;
      readonly leaseExpiresAt: EpochMs;
    };

export type LeaseResult =
  | { readonly ok: true; readonly job: PreparationJob }
  | { readonly ok: false; readonly error: LeaseError };

export type RenewLeaseResult =
  | { readonly ok: true; readonly job: LeasedJob }
  | { readonly ok: false; readonly error: LeaseError };

export type JobOutcome =
  | { readonly status: "succeeded" }
  | { readonly status: "failed"; readonly reason: string };

export type CancelJobResult =
  | {
      readonly ok: true;
      /** False when the job was already cancelled (idempotent replay). */
      readonly changed: boolean;
      readonly job: PreparationJob;
    }
  | {
      readonly ok: false;
      readonly error:
        | { readonly code: "job_not_found"; readonly deploymentId: string }
        | {
            readonly code: "already_finished";
            readonly deploymentId: string;
            readonly state: "succeeded" | "failed";
          };
    };

export type PreparationJobStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. Injectable for tests. */
  readonly clock?: () => EpochMs;
  /**
   * Source of the unguessable part of a lease token, 1-64 characters of
   * `[A-Za-z0-9_-]`; defaults to a random UUID. Uniqueness across claims does
   * not depend on it, only secrecy does.
   */
  readonly generateLeaseNonce?: () => string;
};

type JobRow = typeof preparationJobs.$inferSelect;

function assertEpochMs(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer of epoch milliseconds`);
  }
}

function assertLeaseDuration(leaseMs: number): void {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > MAX_LEASE_DURATION_MS) {
    throw new RangeError(`leaseMs must be an integer between 1 and ${MAX_LEASE_DURATION_MS}`);
  }
}

function assertSafeExpiry(now: number, leaseMs: number): void {
  if (!Number.isSafeInteger(now + leaseMs)) {
    throw new RangeError("clock() + leaseMs exceeds the safe integer range");
  }
}

function assertLeaseToken(token: string): void {
  if (typeof token !== "string" || !LEASE_TOKEN_PATTERN.test(token)) {
    throw new RangeError("leaseToken is not a well-formed lease token");
  }
}

function mintLeaseToken(sequence: number, attempt: number, nonce: string): string {
  if (typeof nonce !== "string" || !LEASE_NONCE_PATTERN.test(nonce)) {
    throw new RangeError(
      `lease nonce must be 1-${MAX_LEASE_NONCE_LENGTH} characters of [A-Za-z0-9_-]`,
    );
  }
  const token = `mf1.${sequence}.${attempt}.${nonce}`;
  assertLeaseToken(token);
  return token;
}

function assertFailureReason(reason: string): void {
  let valid = reason.length >= 1 && reason.length <= MAX_JOB_FAILURE_REASON_LENGTH * 2;
  if (valid) valid = !reason.includes("\0") && reason.isWellFormed();
  if (valid) {
    let codePoints = 0;
    for (const _ of reason) codePoints++;
    valid = codePoints <= MAX_JOB_FAILURE_REASON_LENGTH;
  }
  if (!valid) {
    throw new RangeError(
      `failure reason must be 1-${MAX_JOB_FAILURE_REASON_LENGTH} well-formed code points without NUL`,
    );
  }
}

function defaultGenerateLeaseNonce(): string {
  return crypto.randomUUID();
}

function toJob(row: JobRow): PreparationJob {
  const base: JobBase = {
    deploymentId: row.deploymentId,
    sequence: row.seq,
    enqueuedAt: row.enqueuedAt,
    attempts: row.attempts,
  };
  const broken = (what: string): never => {
    throw new StorageIntegrityError(`preparation job ${row.deploymentId} is ${row.state} ${what}`);
  };
  switch (row.state) {
    case "queued":
      return Object.freeze({ ...base, state: "queued" as const });
    case "leased":
      if (row.leasedAt === null || row.leaseExpiresAt === null || row.leaseToken === null) {
        return broken("without a lease");
      }
      return Object.freeze({
        ...base,
        state: "leased" as const,
        leasedAt: row.leasedAt,
        leaseExpiresAt: row.leaseExpiresAt,
      });
    case "succeeded":
      if (row.finishedAt === null) return broken("without finishedAt");
      return Object.freeze({ ...base, state: "succeeded" as const, finishedAt: row.finishedAt });
    case "failed":
      if (row.finishedAt === null || row.failureReason === null) return broken("without context");
      return Object.freeze({
        ...base,
        state: "failed" as const,
        finishedAt: row.finishedAt,
        reason: row.failureReason,
      });
    case "cancelled":
      if (row.finishedAt === null) return broken("without finishedAt");
      return Object.freeze({
        ...base,
        state: "cancelled" as const,
        finishedAt: row.finishedAt,
        whileLeased: row.cancelledWhileLeased === 1,
      });
  }
}

export class PreparationJobStore {
  readonly #db: StorageDb;
  readonly #clock: () => EpochMs;
  readonly #generateLeaseNonce: () => string;

  constructor(db: StorageDb, options: PreparationJobStoreOptions = {}) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
    this.#generateLeaseNonce = options.generateLeaseNonce ?? defaultGenerateLeaseNonce;
  }

  /** Call only from inside a transaction callback, after the write lock is held. */
  #now(): EpochMs {
    const now = this.#clock();
    assertEpochMs("clock()", now);
    return now;
  }

  /**
   * Idempotent per deployment. A new job is accepted only while the deployment
   * is `queued`; a replay returns the existing job regardless of the
   * deployment's later state.
   */
  enqueue(input: { readonly deploymentId: string }): EnqueueResult {
    return this.#db.transaction(
      (tx): EnqueueResult => {
        const now = this.#now();
        const existing = tx
          .select()
          .from(preparationJobs)
          .where(eq(preparationJobs.deploymentId, input.deploymentId))
          .get();
        if (existing) return { ok: true, created: false, job: toJob(existing) };

        const deployment = tx
          .select({ status: deployments.status })
          .from(deployments)
          .where(eq(deployments.id, input.deploymentId))
          .get();
        if (!deployment) {
          return {
            ok: false,
            error: { code: "deployment_not_found", deploymentId: input.deploymentId },
          };
        }
        if (deployment.status !== "queued") {
          return {
            ok: false,
            error: {
              code: "deployment_not_queued",
              deploymentId: input.deploymentId,
              status: deployment.status,
            },
          };
        }

        const row = tx
          .insert(preparationJobs)
          .values({
            deploymentId: input.deploymentId,
            state: "queued",
            enqueuedAt: now,
            attempts: 0,
            cancelledWhileLeased: 0,
          })
          .returning()
          .get();
        return { ok: true, created: true, job: toJob(row) };
      },
      { behavior: "immediate" },
    );
  }

  get(deploymentId: string): PreparationJob | undefined {
    const row = this.#db
      .select()
      .from(preparationJobs)
      .where(eq(preparationJobs.deploymentId, deploymentId))
      .get();
    return row ? toJob(row) : undefined;
  }

  /**
   * Grants an exclusive lease on the oldest queued job, or returns undefined
   * when none is queued. Selection and update happen in one immediate
   * transaction guarded by `state = 'queued'`, so two connections can never
   * lease the same job. Expired leases are not reclaimed here; call
   * `recoverExpired` first.
   */
  claimNext(input: { readonly leaseMs: number }): ClaimedJob | undefined {
    assertLeaseDuration(input.leaseMs);
    return this.#db.transaction(
      (tx): ClaimedJob | undefined => {
        const now = this.#now();
        assertSafeExpiry(now, input.leaseMs);
        const next = tx
          .select({ seq: preparationJobs.seq, attempts: preparationJobs.attempts })
          .from(preparationJobs)
          .where(eq(preparationJobs.state, "queued"))
          .orderBy(asc(preparationJobs.seq))
          .limit(1)
          .get();
        if (!next) return undefined;

        // The token is bound to the claim number persisted by this same update.
        const leaseToken = mintLeaseToken(next.seq, next.attempts + 1, this.#generateLeaseNonce());
        const rows = tx
          .update(preparationJobs)
          .set({
            state: "leased",
            attempts: next.attempts + 1,
            leaseToken,
            leasedAt: now,
            leaseExpiresAt: now + input.leaseMs,
          })
          .where(
            and(
              eq(preparationJobs.seq, next.seq),
              eq(preparationJobs.state, "queued"),
              eq(preparationJobs.attempts, next.attempts),
            ),
          )
          .returning()
          .all();
        const row = rows[0];
        if (rows.length !== 1 || !row) {
          throw new StorageIntegrityError(`claim guard matched ${rows.length} rows`);
        }
        const job = toJob(row);
        if (job.state !== "leased") throw new StorageIntegrityError("claim produced a non-leased job");
        return { job, leaseToken };
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Replaces the lease expiry with `now + leaseMs`. Only the current token
   * holder may renew, and only before its lease expires.
   */
  renewLease(input: {
    readonly deploymentId: string;
    readonly leaseToken: string;
    readonly leaseMs: number;
  }): RenewLeaseResult {
    assertLeaseDuration(input.leaseMs);
    assertLeaseToken(input.leaseToken);
    return this.#db.transaction(
      (tx): RenewLeaseResult => {
        const now = this.#now();
        assertSafeExpiry(now, input.leaseMs);
        const checked = this.#checkLease(tx, input.deploymentId, input.leaseToken, now);
        if (!checked.ok) return checked;
        const rows = tx
          .update(preparationJobs)
          .set({ leasedAt: now, leaseExpiresAt: now + input.leaseMs })
          .where(
            and(
              eq(preparationJobs.seq, checked.row.seq),
              eq(preparationJobs.state, "leased"),
              eq(preparationJobs.leaseToken, input.leaseToken),
            ),
          )
          .returning()
          .all();
        const row = rows[0];
        if (rows.length !== 1 || !row) {
          throw new StorageIntegrityError(`renew guard matched ${rows.length} rows`);
        }
        const job = toJob(row);
        if (job.state !== "leased") throw new StorageIntegrityError("renew produced a non-leased job");
        return { ok: true, job };
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Finishes the job as succeeded or failed. Rejected, with nothing written,
   * unless the caller holds the current unexpired lease token. A failed
   * outcome is terminal: no retry is scheduled.
   */
  complete(input: {
    readonly deploymentId: string;
    readonly leaseToken: string;
    readonly outcome: JobOutcome;
  }): LeaseResult {
    assertLeaseToken(input.leaseToken);
    if (input.outcome.status === "failed") assertFailureReason(input.outcome.reason);
    return this.#db.transaction(
      (tx): LeaseResult => {
        const now = this.#now();
        const checked = this.#checkLease(tx, input.deploymentId, input.leaseToken, now);
        if (!checked.ok) return checked;
        const rows = tx
          .update(preparationJobs)
          .set({
            state: input.outcome.status,
            leaseToken: null,
            leasedAt: null,
            leaseExpiresAt: null,
            finishedAt: now,
            failureReason: input.outcome.status === "failed" ? input.outcome.reason : null,
          })
          .where(
            and(
              eq(preparationJobs.seq, checked.row.seq),
              eq(preparationJobs.state, "leased"),
              eq(preparationJobs.leaseToken, input.leaseToken),
            ),
          )
          .returning()
          .all();
        const row = rows[0];
        if (rows.length !== 1 || !row) {
          throw new StorageIntegrityError(`complete guard matched ${rows.length} rows`);
        }
        return { ok: true, job: toJob(row) };
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Records cancellation of a queued or leased job. A held lease is revoked
   * immediately: the worker's token becomes stale and its later renew or
   * complete is rejected. `whileLeased` on the result records that a worker
   * may still have work in flight to clean up; the store does not stop it.
   * Replaying on a cancelled job is a no-op; a succeeded or failed job cannot
   * be cancelled.
   */
  cancel(input: { readonly deploymentId: string }): CancelJobResult {
    return this.#db.transaction(
      (tx): CancelJobResult => {
        const now = this.#now();
        const row = tx
          .select()
          .from(preparationJobs)
          .where(eq(preparationJobs.deploymentId, input.deploymentId))
          .get();
        if (!row) {
          return { ok: false, error: { code: "job_not_found", deploymentId: input.deploymentId } };
        }
        if (row.state === "cancelled") return { ok: true, changed: false, job: toJob(row) };
        if (row.state === "succeeded" || row.state === "failed") {
          return {
            ok: false,
            error: {
              code: "already_finished",
              deploymentId: input.deploymentId,
              state: row.state,
            },
          };
        }
        const updated = tx
          .update(preparationJobs)
          .set({
            state: "cancelled",
            leaseToken: null,
            leasedAt: null,
            leaseExpiresAt: null,
            finishedAt: now,
            cancelledWhileLeased: row.state === "leased" ? 1 : 0,
          })
          .where(and(eq(preparationJobs.seq, row.seq), eq(preparationJobs.state, row.state)))
          .returning()
          .all();
        const next = updated[0];
        if (updated.length !== 1 || !next) {
          throw new StorageIntegrityError(`cancel guard matched ${updated.length} rows`);
        }
        return { ok: true, changed: true, job: toJob(next) };
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Returns every lease with `leaseExpiresAt <= now` to the queue, revoking
   * its token, and reports them in FIFO order. Attempts are kept. This is the
   * only path that recovers an orphaned claim; it applies no attempt limit.
   */
  recoverExpired(): readonly PreparationJob[] {
    return this.#db.transaction(
      (tx) => {
        const now = this.#now();
        return tx
          .update(preparationJobs)
          .set({ state: "queued", leaseToken: null, leasedAt: null, leaseExpiresAt: null })
          .where(and(eq(preparationJobs.state, "leased"), lte(preparationJobs.leaseExpiresAt, now)))
          .returning()
          .all()
          .sort((a, b) => a.seq - b.seq)
          .map(toJob);
      },
      { behavior: "immediate" },
    );
  }

  #checkLease(
    tx: StorageDb,
    deploymentId: string,
    leaseToken: string,
    now: EpochMs,
  ): { readonly ok: true; readonly row: JobRow } | { readonly ok: false; readonly error: LeaseError } {
    const row = tx
      .select()
      .from(preparationJobs)
      .where(eq(preparationJobs.deploymentId, deploymentId))
      .get();
    if (!row) return { ok: false, error: { code: "job_not_found", deploymentId } };
    if (row.state !== "leased" || row.leaseExpiresAt === null) {
      return { ok: false, error: { code: "not_leased", deploymentId, state: row.state } };
    }
    if (row.leaseToken !== leaseToken) {
      return { ok: false, error: { code: "stale_lease_token", deploymentId } };
    }
    if (now >= row.leaseExpiresAt) {
      return {
        ok: false,
        error: { code: "lease_expired", deploymentId, leaseExpiresAt: row.leaseExpiresAt },
      };
    }
    return { ok: true, row };
  }
}
