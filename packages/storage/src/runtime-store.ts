import { sql } from "drizzle-orm";
import { clientOf, type StorageDb } from "./database";
import type { ReleaseChangeError, ReleaseChangeResult, ReleaseTx } from "./release-store";

/**
 * Desired state of the hosting supervisor (ADR 0012, migrations 0012-0014): instances, rollouts and the
 * per-project runtime policy. Plain synchronous stores like the others; all tenant-visible text is a fixed code
 * (events and failure reasons never hold tenant data, an exit code is a number).
 */
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const INSTANCE_ID = /^rin_[A-Za-z0-9_-]{1,36}$/;
const ROLLOUT_ID = /^rol_[A-Za-z0-9_-]{1,36}$/;
const CODE = /^[a-z][a-z0-9_.:-]{0,63}$/;

export const INSTANCE_KINDS = ["production", "preview"] as const;
export type InstanceKind = (typeof INSTANCE_KINDS)[number];
export const INSTANCE_STATUSES = ["provisioning", "ready", "restarting", "draining", "failed", "lost", "destroyed"] as const;
export type InstanceStatus = (typeof INSTANCE_STATUSES)[number];
/** An instance in one of these is gone for good; nothing else about it changes. */
export const TERMINAL_INSTANCE_STATUSES: readonly InstanceStatus[] = ["failed", "lost", "destroyed"];
export const INSTANCE_EVENTS = [
  "created", "ready", "exited", "restarting", "health_failed", "crashloop", "fresh_vm",
  "failed", "lost", "evicted", "expired", "draining", "destroyed",
] as const;
export type InstanceEvent = (typeof INSTANCE_EVENTS)[number];

export const ROLLOUT_KINDS = ["publish", "rollback", "env_change", "recycle"] as const;
export type RolloutKind = (typeof ROLLOUT_KINDS)[number];
export const ROLLOUT_STATUSES = ["starting", "candidate_ready", "switched", "completed", "failed"] as const;
export type RolloutStatus = (typeof ROLLOUT_STATUSES)[number];
export const UNFINISHED_ROLLOUT_STATUSES: readonly RolloutStatus[] = ["starting", "candidate_ready", "switched"];
export const ROLLOUT_EVENTS = [
  "admitted", "candidate_started", "health_gate_passed", "route_pending", "switched", "promoted", "drained",
  "completed", "failed",
] as const;
export type RolloutEvent = (typeof ROLLOUT_EVENTS)[number];

export type InstanceRecord = {
  readonly id: string;
  readonly projectId: string;
  readonly kind: InstanceKind;
  readonly digest: string;
  readonly previewIdHash: string | null;
  readonly previewGenerationId: number | null;
  readonly envRevision: number;
  readonly status: InstanceStatus;
  readonly wasReady: boolean;
  readonly failureReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
};

export type RolloutRecord = {
  readonly id: string;
  readonly projectId: string;
  readonly kind: RolloutKind;
  readonly fromDigest: string | null;
  readonly targetDigest: string;
  readonly envRevision: number;
  readonly status: RolloutStatus;
  readonly failureReason: string | null;
  readonly candidateInstanceId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type RuntimeEventRecord = { readonly seq: number; readonly at: number; readonly event: string; readonly detail: string | null };

/** A second unfinished rollout for a project was refused by the unique index. */
export class RolloutConflictError extends Error {
  override readonly name = "RolloutConflictError";
  constructor() {
    super("the project already has an unfinished rollout");
  }
}

export type RuntimeStoreOptions = { readonly clock?: () => number };

type Row = Record<string, unknown>;

function check(ok: boolean, message: string): void {
  if (!ok) throw new RangeError(message);
}

function instanceOf(row: Row): InstanceRecord {
  return Object.freeze({
    id: row.id as string,
    projectId: row.project_id as string,
    kind: row.kind as InstanceKind,
    digest: row.digest as string,
    previewIdHash: (row.preview_id_hash as string | null) ?? null,
    previewGenerationId: (row.preview_generation_id as number | null) ?? null,
    envRevision: row.env_revision as number,
    status: row.status as InstanceStatus,
    wasReady: row.was_ready === 1,
    failureReason: (row.failure_reason as string | null) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    expiresAt: row.expires_at as number,
  });
}

function rolloutOf(row: Row): RolloutRecord {
  return Object.freeze({
    id: row.id as string,
    projectId: row.project_id as string,
    kind: row.kind as RolloutKind,
    fromDigest: (row.from_digest as string | null) ?? null,
    targetDigest: row.target_digest as string,
    envRevision: row.env_revision as number,
    status: row.status as RolloutStatus,
    failureReason: (row.failure_reason as string | null) ?? null,
    candidateInstanceId: (row.candidate_instance_id as string | null) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  });
}

type Tx = Parameters<Parameters<StorageDb["transaction"]>[0]>[0];

class ClockedStore {
  protected readonly db: StorageDb;
  readonly #client: ReturnType<typeof clientOf>;
  readonly #clock: () => number;
  constructor(db: StorageDb, options: RuntimeStoreOptions) {
    this.db = db;
    this.#client = clientOf(db);
    this.#clock = options.clock ?? Date.now;
  }
  /**
   * Row reads go through the underlying bun:sqlite handle (objects keyed by column name): drizzle's raw `sql`
   * reads return value arrays. It is the same connection, so a read inside `db.transaction` sees that
   * transaction's own writes.
   */
  protected rows<T = Row>(text: string, ...params: Array<string | number | null>): T[] {
    return this.#client.query<T, Array<string | number | null>>(text).all(...params);
  }
  protected row<T = Row>(text: string, ...params: Array<string | number | null>): T | undefined {
    return this.#client.query<T, Array<string | number | null>>(text).get(...params) ?? undefined;
  }
  /**
   * An immediate transaction. Drizzle wraps a failing statement in a generic error; the SQLite error under it
   * (a constraint or one of the triggers' messages) is what callers and tests need, so that is what is thrown.
   */
  protected tx<T>(work: (tx: Tx) => T): T {
    try {
      return this.db.transaction(work, { behavior: "immediate" });
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause instanceof Error && /^SQLITE_/.test(String((cause as { code?: unknown }).code ?? ""))) throw cause;
      throw error;
    }
  }
  protected now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    return now;
  }
}

/** Instances of dynamic workloads (migration 0012). */
export class RuntimeInstanceStore extends ClockedStore {
  constructor(db: StorageDb, options: RuntimeStoreOptions = {}) {
    super(db, options);
  }

  /** Inserts a `provisioning` instance and its `created` event. The caller supplies the id (`rin_...`). */
  create(input: {
    readonly id: string;
    readonly projectId: string;
    readonly kind: InstanceKind;
    readonly digest: string;
    readonly previewIdHash?: string | undefined;
    readonly previewGenerationId?: number | undefined;
    readonly envRevision: number;
    readonly expiresAt: number;
  }): InstanceRecord {
    check(INSTANCE_ID.test(input.id), "instance id must be rin_<id>");
    check(PROJECT_ID.test(input.projectId), "projectId is not a valid identifier");
    check(SHA256_HEX.test(input.digest), "digest must be 64 lowercase hex characters");
    const now = this.now();
    return this.tx(
      (tx) => {
        tx.run(sql`INSERT INTO runtime_instances (id, project_id, kind, digest, preview_id_hash, preview_generation_id, env_revision, status, was_ready, created_at, updated_at, expires_at)
          VALUES (${input.id}, ${input.projectId}, ${input.kind}, ${input.digest}, ${input.previewIdHash ?? null}, ${input.previewGenerationId ?? null}, ${input.envRevision}, 'provisioning', 0, ${now}, ${now}, ${input.expiresAt})`);
        this.#event(tx, input.id, "created", null, now);
        return this.#get(tx, input.id) as InstanceRecord;
      },
    );
  }

  get(id: string): InstanceRecord | undefined {
    return this.#get(this.db, id);
  }

  #get(_tx: unknown, id: string): InstanceRecord | undefined {
    const row = this.row("SELECT * FROM runtime_instances WHERE id = ?", id);
    return row === undefined ? undefined : instanceOf(row);
  }

  /** Every instance that is not terminal, oldest first. */
  unfinished(): InstanceRecord[] {
    return this.rows("SELECT * FROM runtime_instances WHERE status NOT IN ('failed', 'lost', 'destroyed') ORDER BY created_at, id").map(instanceOf);
  }

  list(projectId: string, options: { readonly kind?: InstanceKind; readonly limit?: number } = {}): InstanceRecord[] {
    check(PROJECT_ID.test(projectId), "projectId is not a valid identifier");
    const limit = options.limit ?? 50;
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 500, "limit must be 1 to 500");
    const rows =
      options.kind === undefined
        ? this.rows("SELECT * FROM runtime_instances WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", projectId, limit)
        : this.rows("SELECT * FROM runtime_instances WHERE project_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT ?", projectId, options.kind, limit);
    return rows.map(instanceOf);
  }

  /** Instances of one preview, newest first. */
  forPreview(previewIdHash: string): InstanceRecord[] {
    check(SHA256_HEX.test(previewIdHash), "previewIdHash must be 64 lowercase hex characters");
    return this.rows("SELECT * FROM runtime_instances WHERE preview_id_hash = ? ORDER BY created_at DESC, id DESC", previewIdHash).map(instanceOf);
  }

  /**
   * Moves an instance to `status`, optionally recording an event in the same transaction. A terminal status is
   * final (the database refuses any change after it). `failed` needs a `reason` (a fixed code).
   */
  setStatus(
    id: string,
    status: InstanceStatus,
    options: { readonly reason?: string; readonly event?: InstanceEvent; readonly detail?: string | number } = {},
  ): InstanceRecord {
    check(INSTANCE_ID.test(id), "instance id must be rin_<id>");
    check(options.reason === undefined || CODE.test(options.reason), "reason must be a fixed code");
    check(status !== "failed" || options.reason !== undefined, "a failed instance needs a reason");
    const now = this.now();
    return this.tx(
      (tx) => {
        const before = this.#get(tx, id);
        if (before === undefined) throw new RangeError("unknown instance");
        const wasReady = before.wasReady || status === "ready" ? 1 : 0;
        tx.run(sql`UPDATE runtime_instances SET status = ${status}, was_ready = ${wasReady},
          failure_reason = ${status === "failed" ? (options.reason as string) : null}, updated_at = ${Math.max(now, before.updatedAt)} WHERE id = ${id}`);
        if (options.event !== undefined) this.#event(tx, id, options.event, options.detail ?? null, now);
        return this.#get(tx, id) as InstanceRecord;
      },
    );
  }

  /** Appends an event to the instance's history. */
  event(id: string, event: InstanceEvent, detail?: string | number): void {
    check(INSTANCE_ID.test(id), "instance id must be rin_<id>");
    const now = this.now();
    this.tx((tx) => this.#event(tx, id, event, detail ?? null, now));
  }

  #event(tx: Tx, id: string, event: InstanceEvent, detail: string | number | null, at: number): void {
    const text = detail === null ? null : String(detail);
    check(text === null || CODE.test(text) || /^-?[0-9]{1,6}$/.test(text), "detail must be a fixed code or a number");
    const last = this.row<{ seq: number | null }>("SELECT max(seq) AS seq FROM runtime_instance_events WHERE instance_id = ?", id);
    tx.run(sql`INSERT INTO runtime_instance_events (instance_id, seq, at, event, detail) VALUES (${id}, ${(last?.seq ?? 0) + 1}, ${at}, ${event}, ${text})`);
  }

  events(id: string): RuntimeEventRecord[] {
    return this.rows("SELECT seq, at, event, detail FROM runtime_instance_events WHERE instance_id = ? ORDER BY seq", id)
      .map((row) => ({ seq: row.seq as number, at: row.at as number, event: row.event as string, detail: (row.detail as string | null) ?? null }));
  }

  /**
   * Startup reconciliation: every instance that was not terminal is `lost` (a controller restart ends every VM;
   * instances are recreated, never resumed). Returns them as they were, so the caller can see which were ready.
   */
  markUnfinishedLost(): InstanceRecord[] {
    const now = this.now();
    return this.tx(
      (tx) => {
        const before = this.rows("SELECT * FROM runtime_instances WHERE status NOT IN ('failed', 'lost', 'destroyed') ORDER BY created_at, id").map(instanceOf);
        for (const instance of before) {
          tx.run(sql`UPDATE runtime_instances SET status = 'lost', updated_at = ${Math.max(now, instance.updatedAt)} WHERE id = ${instance.id}`);
          this.#event(tx, instance.id, "lost", null, now);
        }
        return before;
      },
    );
  }

  /** Previews whose live VM was lost in a controller crash and were once ready. */
  lostPreviews(): InstanceRecord[] {
    return this.rows(
      `SELECT i.* FROM runtime_instances i WHERE i.kind = 'preview'
        AND i.id = (SELECT j.id FROM runtime_instances j WHERE j.preview_id_hash = i.preview_id_hash AND j.preview_generation_id IS i.preview_generation_id ORDER BY j.created_at DESC, j.id DESC LIMIT 1)
        AND i.status = 'lost'
        AND EXISTS (SELECT 1 FROM runtime_instances prior WHERE prior.preview_id_hash = i.preview_id_hash AND prior.preview_generation_id IS i.preview_generation_id AND prior.was_ready = 1)
        ORDER BY i.created_at DESC, i.id DESC`,
    ).map(instanceOf);
  }

  /** Failed replacement instances kept only for explicit managed-credential convergence retries. */
  failedPreviewReplacements(): InstanceRecord[] {
    return this.rows(
      `SELECT i.* FROM runtime_instances i WHERE i.kind = 'preview'
        AND i.id = (SELECT j.id FROM runtime_instances j WHERE j.preview_id_hash = i.preview_id_hash AND j.preview_generation_id IS i.preview_generation_id ORDER BY j.created_at DESC, j.id DESC LIMIT 1)
        AND i.status = 'failed'
        AND EXISTS (SELECT 1 FROM runtime_instances prior WHERE prior.preview_id_hash = i.preview_id_hash AND prior.preview_generation_id IS i.preview_generation_id AND prior.was_ready = 1)
        ORDER BY i.created_at DESC, i.id DESC`,
    ).map(instanceOf);
  }

  /** Persist an explicit managed-credential replacement target, separate from crash-lost recovery. */
  setManagedPreviewRetry(input: { readonly previewIdHash: string; readonly previewGenerationId: number; readonly projectId: string; readonly digest: string; readonly expiresAt: number }): void {
    check(SHA256_HEX.test(input.previewIdHash), "previewIdHash must be 64 lowercase hex characters");
    check(PROJECT_ID.test(input.projectId), "projectId is not a valid identifier");
    check(SHA256_HEX.test(input.digest), "digest must be 64 lowercase hex characters");
    check(Number.isSafeInteger(input.previewGenerationId) && input.previewGenerationId >= 1, "previewGenerationId must be positive");
    check(Number.isSafeInteger(input.expiresAt) && input.expiresAt >= 0, "expiresAt must be a non-negative safe integer");
    const now = this.now();
    this.db.run(sql`INSERT INTO managed_preview_retries (preview_id_hash, preview_generation_id, project_id, digest, expires_at, updated_at)
      VALUES (${input.previewIdHash}, ${input.previewGenerationId}, ${input.projectId}, ${input.digest}, ${input.expiresAt}, ${now})
      ON CONFLICT (preview_id_hash) DO UPDATE SET preview_generation_id = excluded.preview_generation_id, project_id = excluded.project_id, digest = excluded.digest,
        expires_at = excluded.expires_at, updated_at = max(excluded.updated_at, managed_preview_retries.updated_at)`);
  }

  managedPreviewRetries(projectId?: string): Array<{ readonly previewIdHash: string; readonly previewGenerationId: number; readonly projectId: string; readonly digest: string; readonly expiresAt: number }> {
    const rows = projectId === undefined
      ? this.rows("SELECT * FROM managed_preview_retries ORDER BY updated_at")
      : this.rows("SELECT * FROM managed_preview_retries WHERE project_id = ? ORDER BY updated_at", projectId);
    return rows.map((row) => ({
      previewIdHash: row.preview_id_hash as string,
      previewGenerationId: row.preview_generation_id as number,
      projectId: row.project_id as string,
      digest: row.digest as string,
      expiresAt: row.expires_at as number,
    }));
  }

  clearManagedPreviewRetry(previewIdHash: string, previewGenerationId?: number): void {
    check(SHA256_HEX.test(previewIdHash), "previewIdHash must be 64 lowercase hex characters");
    if (previewGenerationId === undefined) this.db.run(sql`DELETE FROM managed_preview_retries WHERE preview_id_hash = ${previewIdHash}`);
    else this.db.run(sql`DELETE FROM managed_preview_retries WHERE preview_id_hash = ${previewIdHash} AND preview_generation_id = ${previewGenerationId}`);
  }
}

/** Production rollouts (migration 0013). */
export class RolloutStore extends ClockedStore {
  constructor(db: StorageDb, options: RuntimeStoreOptions = {}) {
    super(db, options);
  }

  /** Starts a rollout in `starting`; `RolloutConflictError` when the project already has an unfinished one. */
  begin(input: {
    readonly id: string;
    readonly projectId: string;
    readonly kind: RolloutKind;
    readonly fromDigest: string | null;
    readonly targetDigest: string;
    readonly envRevision: number;
  }): RolloutRecord {
    check(ROLLOUT_ID.test(input.id), "rollout id must be rol_<id>");
    check(PROJECT_ID.test(input.projectId), "projectId is not a valid identifier");
    check(SHA256_HEX.test(input.targetDigest), "targetDigest must be 64 lowercase hex characters");
    check(input.fromDigest === null || SHA256_HEX.test(input.fromDigest), "fromDigest must be 64 lowercase hex characters");
    const now = this.now();
    try {
      return this.tx(
        (tx) => {
          tx.run(sql`INSERT INTO runtime_rollouts (id, project_id, kind, from_digest, target_digest, env_revision, status, created_at, updated_at)
            VALUES (${input.id}, ${input.projectId}, ${input.kind}, ${input.fromDigest}, ${input.targetDigest}, ${input.envRevision}, 'starting', ${now}, ${now})`);
          this.#event(tx, input.id, "admitted", null, now);
          return this.#get(tx, input.id) as RolloutRecord;
        },
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message) && /runtime_rollouts/i.test(error.message)) throw new RolloutConflictError();
      throw error;
    }
  }

  get(id: string): RolloutRecord | undefined {
    return this.#get(undefined, id);
  }

  #get(_tx: unknown, id: string): RolloutRecord | undefined {
    const row = this.row("SELECT * FROM runtime_rollouts WHERE id = ?", id);
    return row === undefined ? undefined : rolloutOf(row);
  }

  /** The project's unfinished rollout, if any. */
  unfinishedFor(projectId: string): RolloutRecord | undefined {
    check(PROJECT_ID.test(projectId), "projectId is not a valid identifier");
    const row = this.row("SELECT * FROM runtime_rollouts WHERE project_id = ? AND status IN ('starting', 'candidate_ready', 'switched')", projectId);
    return row === undefined ? undefined : rolloutOf(row);
  }

  /** The project's newest completed rollout: what a restart recreates production from. */
  lastCompleted(projectId: string): RolloutRecord | undefined {
    check(PROJECT_ID.test(projectId), "projectId is not a valid identifier");
    const row = this.row("SELECT * FROM runtime_rollouts WHERE project_id = ? AND status = 'completed' ORDER BY created_at DESC, id DESC LIMIT 1", projectId);
    return row === undefined ? undefined : rolloutOf(row);
  }

  list(projectId: string, limit = 50): RolloutRecord[] {
    check(PROJECT_ID.test(projectId), "projectId is not a valid identifier");
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 500, "limit must be 1 to 500");
    return this.rows("SELECT * FROM runtime_rollouts WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", projectId, limit).map(rolloutOf);
  }

  attachCandidate(id: string, instanceId: string): RolloutRecord {
    check(INSTANCE_ID.test(instanceId), "instance id must be rin_<id>");
    const now = this.now();
    return this.tx(
      (tx) => {
        tx.run(sql`UPDATE runtime_rollouts SET candidate_instance_id = ${instanceId}, updated_at = ${now} WHERE id = ${id}`);
        this.#event(tx, id, "candidate_started", null, now);
        return this.#get(tx, id) as RolloutRecord;
      },
    );
  }

  /** `starting` -> `candidate_ready`: the candidate passed its health gate and the route is marked pending. */
  markCandidateReady(id: string): RolloutRecord {
    const now = this.now();
    return this.tx(
      (tx) => {
        tx.run(sql`UPDATE runtime_rollouts SET status = 'candidate_ready', updated_at = ${now} WHERE id = ${id}`);
        this.#event(tx, id, "health_gate_passed", null, now);
        this.#event(tx, id, "route_pending", null, now);
        return this.#get(tx, id) as RolloutRecord;
      },
    );
  }

  /**
   * The one write that moves production: in a single immediate transaction runs `move` (the release publish or
   * rollback, or nothing for a rollout that keeps the digest) and sets the rollout `switched`. If `move` is
   * refused (`stale_current`, a digest that stopped being publishable, ...) nothing of it is written and the
   * rollout is set `failed` with that code in the same transaction. A rollout that is not `candidate_ready` is
   * refused by the database.
   */
  switch(
    id: string,
    move: ((tx: ReleaseTx) => ReleaseChangeResult) | undefined,
  ): { readonly switched: true; readonly rollout: RolloutRecord; readonly changed: boolean }
    | { readonly switched: false; readonly rollout: RolloutRecord; readonly code: string; readonly error: ReleaseChangeError } {
    const now = this.now();
    return this.tx(
      (tx) => {
        const result = move === undefined ? undefined : move(tx);
        if (result !== undefined && !result.ok) {
          const code = result.error.code;
          tx.run(sql`UPDATE runtime_rollouts SET status = 'failed', failure_reason = ${code}, updated_at = ${now} WHERE id = ${id}`);
          this.#event(tx, id, "failed", code, now);
          return { switched: false as const, rollout: this.#get(tx, id) as RolloutRecord, code, error: result.error };
        }
        tx.run(sql`UPDATE runtime_rollouts SET status = 'switched', updated_at = ${now} WHERE id = ${id}`);
        this.#event(tx, id, "switched", null, now);
        return { switched: true as const, rollout: this.#get(tx, id) as RolloutRecord, changed: result?.ok === true ? result.changed : false };
      },
    );
  }

  /** `switched` -> `completed`: the route was promoted and the old instance drained. */
  complete(id: string): RolloutRecord {
    const now = this.now();
    return this.tx(
      (tx) => {
        tx.run(sql`UPDATE runtime_rollouts SET status = 'completed', updated_at = ${now} WHERE id = ${id}`);
        this.#event(tx, id, "completed", null, now);
        return this.#get(tx, id) as RolloutRecord;
      },
    );
  }

  /** `starting` or `candidate_ready` -> `failed` with a fixed reason code. The pointer was never touched. */
  fail(id: string, reason: string): RolloutRecord {
    check(CODE.test(reason), "reason must be a fixed code");
    const now = this.now();
    return this.tx(
      (tx) => {
        tx.run(sql`UPDATE runtime_rollouts SET status = 'failed', failure_reason = ${reason}, updated_at = ${now} WHERE id = ${id}`);
        this.#event(tx, id, "failed", reason, now);
        return this.#get(tx, id) as RolloutRecord;
      },
    );
  }

  event(id: string, event: RolloutEvent, detail?: string | number): void {
    const now = this.now();
    this.tx((tx) => this.#event(tx, id, event, detail ?? null, now));
  }

  #event(tx: Tx, id: string, event: RolloutEvent, detail: string | number | null, at: number): void {
    const text = detail === null ? null : String(detail);
    check(text === null || CODE.test(text) || /^-?[0-9]{1,6}$/.test(text), "detail must be a fixed code or a number");
    const last = this.row<{ seq: number | null }>("SELECT max(seq) AS seq FROM runtime_rollout_events WHERE rollout_id = ?", id);
    tx.run(sql`INSERT INTO runtime_rollout_events (rollout_id, seq, at, event, detail) VALUES (${id}, ${(last?.seq ?? 0) + 1}, ${at}, ${event}, ${text})`);
  }

  events(id: string): RuntimeEventRecord[] {
    return this.rows("SELECT seq, at, event, detail FROM runtime_rollout_events WHERE rollout_id = ? ORDER BY seq", id)
      .map((row) => ({ seq: row.seq as number, at: row.at as number, event: row.event as string, detail: (row.detail as string | null) ?? null }));
  }

  /**
   * Startup reconciliation. A `switched` rollout moved the pointer, so it completes (the supervisor recreates the
   * workload from it); any other unfinished rollout never moved the pointer and fails with `interrupted`.
   */
  reconcileAfterCrash(): { readonly completed: RolloutRecord[]; readonly interrupted: RolloutRecord[] } {
    const now = this.now();
    return this.tx(
      (tx) => {
        const open = this.rows("SELECT * FROM runtime_rollouts WHERE status IN ('starting', 'candidate_ready', 'switched') ORDER BY created_at, id").map(rolloutOf);
        const completed: RolloutRecord[] = [];
        const interrupted: RolloutRecord[] = [];
        for (const rollout of open) {
          if (rollout.status === "switched") {
            tx.run(sql`UPDATE runtime_rollouts SET status = 'completed', updated_at = ${Math.max(now, rollout.updatedAt)} WHERE id = ${rollout.id}`);
            this.#event(tx, rollout.id, "completed", "recovered", now);
            completed.push(this.#get(tx, rollout.id) as RolloutRecord);
          } else {
            tx.run(sql`UPDATE runtime_rollouts SET status = 'failed', failure_reason = 'interrupted', updated_at = ${Math.max(now, rollout.updatedAt)} WHERE id = ${rollout.id}`);
            this.#event(tx, rollout.id, "failed", "interrupted", now);
            interrupted.push(this.#get(tx, rollout.id) as RolloutRecord);
          }
        }
        return { completed, interrupted };
      },
    );
  }
}

export const EGRESS_POLICIES = ["none", "public_internet"] as const;
export type EgressPolicy = (typeof EGRESS_POLICIES)[number];

/** Per-project runtime policy (migration 0014). A project without a row has egress `none`. */
export class ProjectRuntimeStore extends ClockedStore {
  constructor(db: StorageDb, options: RuntimeStoreOptions = {}) {
    super(db, options);
  }

  egress(projectId: string): EgressPolicy {
    check(PROJECT_ID.test(projectId), "projectId is not a valid identifier");
    return this.row<{ egress: EgressPolicy }>("SELECT egress FROM project_runtime WHERE project_id = ?", projectId)?.egress ?? "none";
  }

  setEgress(projectId: string, egress: EgressPolicy): void {
    check(PROJECT_ID.test(projectId), "projectId is not a valid identifier");
    check((EGRESS_POLICIES as readonly string[]).includes(egress), "egress must be none or public_internet");
    const now = this.now();
    this.db.run(
      sql`INSERT INTO project_runtime (project_id, egress, updated_at) VALUES (${projectId}, ${egress}, ${now})
        ON CONFLICT (project_id) DO UPDATE SET egress = excluded.egress, updated_at = max(excluded.updated_at, project_runtime.updated_at)`,
    );
  }
}
