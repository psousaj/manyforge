import { MAX_ENV_NAMES, envNameProblem } from "@manyforge/artifacts";
import { contextAad, type SecretBox } from "@manyforge/secrets";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { clientOf, type StorageDb } from "./database";
import { ENV_SCOPES, projectEnvRevisions, projectEnvValues, projects, type EnvScope } from "./schema";

export { ENV_SCOPES, type EnvScope };

/** HKDF info of the key that protects environment values (`mf-env-v1`); ManyForge Auth's is `mf-auth-v1`. */
export const ENV_HKDF_INFO = "mf-env-v1";
/** At most this many variables in one scope (the same ceiling as a descriptor's `env` lists). */
export const MAX_ENV_VARIABLES = MAX_ENV_NAMES;
/** A value is at most 32 KiB of UTF-8. */
export const MAX_ENV_VALUE_BYTES = 32 * 1024;
/**
 * How many revisions of a scope an update keeps; older ones are pruned through the prune gate, never the
 * newest. Rollouts (a later block) will pin the revisions they reference, and pruning will then skip those.
 */
export const RETAINED_ENV_REVISIONS = 10;

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type EnvErrorCode =
  /** `expectedRevision` did not match; `details` is `{scope, current}`. */
  | "revision_conflict"
  | "too_many_variables"
  | "invalid_name"
  | "invalid_value"
  | "invalid_change"
  | "project_not_found"
  | "revision_not_found"
  /** A stored value does not open with the configured key and its context (wrong or lost key, tampering). */
  | "unreadable";

/**
 * A typed failure. Neither the message nor `details` ever holds an environment value; a name is never echoed
 * either (`details.scope` and revision numbers only).
 */
export class EnvError extends Error {
  override readonly name = "EnvError";
  readonly code: EnvErrorCode;
  readonly details: Readonly<Record<string, string | number>> | undefined;
  constructor(code: EnvErrorCode, message: string, details?: Record<string, string | number>) {
    super(message);
    this.code = code;
    this.details = details === undefined ? undefined : Object.freeze({ ...details });
  }
}

/** What a client may see of a scope: never a value, a length or a fingerprint. */
export type EnvScopeView = {
  /** 0 when nothing was ever set. */
  readonly revision: number;
  /** Epoch milliseconds of the newest revision, or `null` when there is none. */
  readonly updatedAt: number | null;
  /** Sorted. */
  readonly names: readonly string[];
};
export type EnvView = Readonly<Record<EnvScope, EnvScopeView>>;

export type EnvChange = {
  /** The scopes to change; each gets exactly one new revision. */
  readonly scopes: readonly EnvScope[];
  readonly set: Readonly<Record<string, string>>;
  readonly unset: readonly string[];
  /** Compare-and-set per scope: the revision the caller last saw (0 = never set). */
  readonly expectedRevision?: Partial<Readonly<Record<EnvScope, number>>>;
};

export type ProjectEnvStoreOptions = {
  /** Trusted epoch-millisecond clock; defaults to `Date.now`. */
  readonly clock?: () => number;
};

/** The AAD of one stored value: `projectId|env.<scope>.<NAME>.r<revision>|keyVersion`. */
export function envAad(args: {
  readonly projectId: string;
  readonly scope: EnvScope;
  readonly name: string;
  readonly revision: number;
  readonly keyVersion: number;
}): string {
  return contextAad({
    projectId: args.projectId,
    column: `env.${args.scope}.${args.name}.r${args.revision}`,
    keyVersion: args.keyVersion,
  });
}

type Tx = Parameters<Parameters<StorageDb["transaction"]>[0]>[0];

/**
 * Per-project environment values, per scope (ADR 0012). Each update writes a new full-snapshot revision of
 * every affected scope in one immediate transaction: it reads the current revision (compare-and-set),
 * opens its values, applies the change and seals every value again under the new revision's AAD. So a value
 * is only ever readable in the context it was written for, and nothing in the database holds a plaintext.
 *
 * Reading plaintext (`values`) exists for the hosting runtime that injects them into a workload; HTTP
 * handlers only ever use `view` and `update` and never return a value.
 */
export class ProjectEnvStore {
  readonly #db: StorageDb;
  readonly #box: SecretBox;
  readonly #clock: () => number;

  constructor(db: StorageDb, box: SecretBox, options: ProjectEnvStoreOptions = {}) {
    this.#db = db;
    this.#box = box;
    this.#clock = options.clock ?? Date.now;
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
    }
    return now;
  }

  #projectId(projectId: string): string {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) {
      throw new RangeError("projectId is not a valid identifier");
    }
    return projectId;
  }

  /** Names, revision and time of both scopes. */
  view(projectId: string): EnvView {
    this.#projectId(projectId);
    return this.#db.transaction((tx) => ({
      preview: this.#scopeView(tx, projectId, "preview"),
      production: this.#scopeView(tx, projectId, "production"),
    }));
  }

  #latest(tx: Tx, projectId: string, scope: EnvScope): { revision: number; createdAt: number } | undefined {
    return tx
      .select({ revision: projectEnvRevisions.revision, createdAt: projectEnvRevisions.createdAt })
      .from(projectEnvRevisions)
      .where(and(eq(projectEnvRevisions.projectId, projectId), eq(projectEnvRevisions.scope, scope)))
      .orderBy(desc(projectEnvRevisions.revision))
      .limit(1)
      .get();
  }

  #names(tx: Tx, projectId: string, scope: EnvScope, revision: number): string[] {
    return tx
      .select({ name: projectEnvValues.name })
      .from(projectEnvValues)
      .where(
        and(
          eq(projectEnvValues.projectId, projectId),
          eq(projectEnvValues.scope, scope),
          eq(projectEnvValues.revision, revision),
        ),
      )
      .orderBy(asc(projectEnvValues.name))
      .all()
      .map((row) => row.name);
  }

  #scopeView(tx: Tx, projectId: string, scope: EnvScope): EnvScopeView {
    const latest = this.#latest(tx, projectId, scope);
    if (latest === undefined) return Object.freeze({ revision: 0, updatedAt: null, names: Object.freeze([]) });
    return Object.freeze({
      revision: latest.revision,
      updatedAt: latest.createdAt,
      names: Object.freeze(this.#names(tx, projectId, scope, latest.revision)),
    });
  }

  /** Opens every value of `revision`; `unreadable` if any fails. Plaintext stays inside the caller's frame. */
  #open(tx: Tx, projectId: string, scope: EnvScope, revision: number): Record<string, string> {
    const stored = tx
      .select()
      .from(projectEnvValues)
      .where(
        and(
          eq(projectEnvValues.projectId, projectId),
          eq(projectEnvValues.scope, scope),
          eq(projectEnvValues.revision, revision),
        ),
      )
      .orderBy(asc(projectEnvValues.name))
      .all();
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const row of stored) {
      try {
        out[row.name] = this.#box.open(
          row.valueEnc,
          envAad({ projectId, scope, name: row.name, revision, keyVersion: row.keyVersion }),
          row.keyVersion,
        );
      } catch {
        // Wrong or lost key, a moved ciphertext or tampering: indistinguishable and never detailed.
        throw new EnvError("unreadable", "stored environment values cannot be read with the configured key", { scope, revision });
      }
    }
    return out;
  }

  /**
   * The decrypted values of a scope, at its newest revision or at `revision`. For the hosting runtime only.
   * An empty object for a scope that was never set.
   */
  values(projectId: string, scope: EnvScope, revision?: number): Record<string, string> {
    this.#projectId(projectId);
    return this.#db.transaction((tx) => {
      const latest = this.#latest(tx, projectId, scope);
      const wanted = revision ?? latest?.revision ?? 0;
      if (wanted === 0) return {};
      const exists = tx
        .select({ revision: projectEnvRevisions.revision })
        .from(projectEnvRevisions)
        .where(
          and(
            eq(projectEnvRevisions.projectId, projectId),
            eq(projectEnvRevisions.scope, scope),
            eq(projectEnvRevisions.revision, wanted),
          ),
        )
        .get();
      if (exists === undefined) throw new EnvError("revision_not_found", "no such revision", { scope, revision: wanted });
      return { ...this.#open(tx, projectId, scope, wanted) };
    });
  }

  /**
   * Applies `change` to each scope in `change.scopes`, creating one new revision per scope, all or nothing.
   * Returns the new view of both scopes. Throws {@link EnvError}.
   */
  update(projectId: string, change: EnvChange): EnvView {
    this.#projectId(projectId);
    const scopes = [...new Set(change.scopes)];
    const setNames = Object.keys(change.set);
    if (scopes.length === 0 || scopes.some((scope) => !(ENV_SCOPES as readonly string[]).includes(scope))) {
      throw new EnvError("invalid_change", "at least one valid scope is required");
    }
    if (setNames.length === 0 && change.unset.length === 0) {
      throw new EnvError("invalid_change", "set or unset must name at least one variable");
    }
    for (const name of [...setNames, ...change.unset]) {
      const problem = envNameProblem(name);
      if (problem !== undefined) throw new EnvError("invalid_name", "a variable name is not valid or is reserved", { reason: problem });
    }
    const unset = new Set(change.unset);
    if (setNames.some((name) => unset.has(name))) {
      throw new EnvError("invalid_change", "a variable cannot be both set and unset in one change");
    }
    const encoder = new TextEncoder();
    for (const name of setNames) {
      const value = change.set[name];
      if (typeof value !== "string" || value.includes("\u0000") || !value.isWellFormed() || encoder.encode(value).byteLength > MAX_ENV_VALUE_BYTES) {
        throw new EnvError("invalid_value", "a value must be text of at most 32 KiB without NUL", { reason: "invalid-value" });
      }
    }
    const now = this.#now();

    return this.#db.transaction(
      (tx) => {
        const project = tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletingAt))).get();
        if (project === undefined) throw new EnvError("project_not_found", "project not found");
        // Check every expectation before writing anything, so a conflict in one scope changes none.
        for (const scope of scopes) {
          const expected = change.expectedRevision?.[scope];
          const current = this.#latest(tx, projectId, scope)?.revision ?? 0;
          if (expected !== undefined && expected !== current) {
            throw new EnvError("revision_conflict", "the environment changed since the expected revision", { scope, current });
          }
        }
        for (const scope of scopes) {
          const current = this.#latest(tx, projectId, scope)?.revision ?? 0;
          const next: Record<string, string> = current === 0 ? {} : this.#open(tx, projectId, scope, current);
          for (const name of unset) delete next[name];
          for (const name of setNames) next[name] = change.set[name] as string;
          const names = Object.keys(next).sort();
          if (names.length > MAX_ENV_VARIABLES) {
            throw new EnvError("too_many_variables", `a scope holds at most ${MAX_ENV_VARIABLES} variables`, { scope });
          }
          const revision = current + 1;
          tx.insert(projectEnvRevisions).values({ projectId, scope, revision, createdAt: now }).run();
          const keyVersion = this.#box.keyVersion;
          for (const name of names) {
            tx.insert(projectEnvValues)
              .values({
                projectId,
                scope,
                revision,
                name,
                valueEnc: this.#box.seal(next[name] as string, envAad({ projectId, scope, name, revision, keyVersion })),
                keyVersion,
              })
              .run();
          }
          this.#prune(tx, projectId, scope, RETAINED_ENV_REVISIONS);
        }
        return {
          preview: this.#scopeView(tx, projectId, "preview"),
          production: this.#scopeView(tx, projectId, "production"),
        };
      },
      { behavior: "immediate" },
    );
  }

  /**
   * A project deletion: removes every revision and value of every scope. Only a project that is being deleted may have its newest or pinned
   * revisions deleted (migration 0025 relaxes exactly those guards for it); a live project's call is refused by the database. The caller
   * has stopped every instance first. Idempotent. Returns how many revisions were removed.
   */
  deleteAllForProject(projectId: string): number {
    this.#projectId(projectId);
    return this.#db.transaction(
      (tx) => {
        tx.delete(projectEnvValues).where(eq(projectEnvValues.projectId, projectId)).run();
        return tx
          .delete(projectEnvRevisions)
          .where(eq(projectEnvRevisions.projectId, projectId))
          .returning({ revision: projectEnvRevisions.revision })
          .all().length;
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Deletes the revisions of a scope older than its newest `keep`, through the prune gate. Never touches another
   * project or scope, nor the newest revision (the database refuses that even with the gate armed). Returns how
   * many revisions were removed. Revisions pinned by live instances and unfinished rollouts are skipped (see
   * `#pinned`), so fewer than `keep` older ones may go.
   */
  prune(projectId: string, scope: EnvScope, options: { readonly keep: number }): number {
    this.#projectId(projectId);
    if (!Number.isSafeInteger(options.keep) || options.keep < 1) throw new RangeError("keep must be an integer of at least 1");
    return this.#db.transaction((tx) => this.#prune(tx, projectId, scope, options.keep), { behavior: "immediate" });
  }

  /**
   * Revisions of a scope that must outlive pruning: those used by a live (non-terminal) instance of the scope's
   * kind, (production only) those of an unfinished rollout, and (production only) the revision of the project's
   * newest completed rollout, which is what a restart recreates production from. Migration 0013 enforces the same
   * rule with triggers, so a caller that forgets it is refused by the database.
   */
  #pinned(tx: Tx, projectId: string, scope: EnvScope): Set<number> {
    const rows = clientOf(this.#db)
      .query<{ r: number }, Array<string | number>>(
        `SELECT env_revision AS r FROM runtime_instances
           WHERE project_id = ? AND kind = ? AND status NOT IN ('failed', 'lost', 'destroyed')
         UNION
         SELECT env_revision AS r FROM runtime_rollouts
           WHERE project_id = ? AND ? = 'production' AND status IN ('starting', 'candidate_ready', 'switched')
         UNION
         SELECT env_revision AS r FROM (
           SELECT env_revision FROM runtime_rollouts
             WHERE project_id = ? AND ? = 'production' AND status = 'completed'
             ORDER BY created_at DESC, id DESC LIMIT 1)`,
      )
      .all(projectId, scope, projectId, scope, projectId, scope);
    return new Set(rows.map((row) => row.r));
  }

  #prune(tx: Tx, projectId: string, scope: EnvScope, keep: number): number {
    const latest = this.#latest(tx, projectId, scope);
    if (latest === undefined) return 0;
    const keepFrom = latest.revision - keep + 1; // revisions below this are candidates
    if (keepFrom <= 1) return 0;
    const pinned = this.#pinned(tx, projectId, scope);
    const doomed = tx
      .select({ revision: projectEnvRevisions.revision })
      .from(projectEnvRevisions)
      .where(
        and(
          eq(projectEnvRevisions.projectId, projectId),
          eq(projectEnvRevisions.scope, scope),
          sql`${projectEnvRevisions.revision} < ${keepFrom}`,
        ),
      )
      .all()
      .map((row) => row.revision)
      .filter((revision) => !pinned.has(revision));
    if (doomed.length === 0) return 0;
    tx.run(sql`UPDATE project_env_prune_gate SET project_id = ${projectId}, scope = ${scope}, keep_from = ${keepFrom} WHERE id = 1`);
    try {
      for (const revision of doomed) {
        tx.run(sql`DELETE FROM project_env_values WHERE project_id = ${projectId} AND scope = ${scope} AND revision = ${revision}`);
        tx.run(sql`DELETE FROM project_env_revisions WHERE project_id = ${projectId} AND scope = ${scope} AND revision = ${revision}`);
      }
    } finally {
      // Disarmed before the transaction ends, success or failure (a failure rolls the whole thing back anyway).
      tx.run(sql`UPDATE project_env_prune_gate SET project_id = '', scope = '', keep_from = 0 WHERE id = 1`);
    }
    return doomed.length;
  }
}
