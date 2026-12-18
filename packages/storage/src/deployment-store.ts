import { and, asc, desc, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import {
  receiveDeployment,
  transitionDeployment,
  type DeploymentEvent,
  type DeploymentInputKind,
  type DeploymentPreparation,
  type DeploymentTransition,
  type TransitionError,
} from "@manyforge/domain";
import type { StorageDb } from "./database";
import { deploymentTransitions, deployments, projects } from "./schema";
import { SiteSlugError, generateSiteShortId, isSiteShortId, normalizeSiteSlug, siteSlugProblem } from "./site-id";

const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

/**
 * Keys are bounded in Unicode code points, matching SQLite's length() for text.
 * NUL is rejected because SQLite would truncate there, and unpaired surrogates
 * because they cannot be encoded to UTF-8 and would collapse distinct keys.
 */
function isValidIdempotencyKey(key: string): boolean {
  // Code points never exceed UTF-16 units, and units never exceed 2x code points.
  if (key.length < 1 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH * 2) return false;
  if (key.includes("\0") || !key.isWellFormed()) return false;
  let codePoints = 0;
  for (const _ of key) codePoints++;
  return codePoints <= MAX_IDEMPOTENCY_KEY_LENGTH;
}

export type StoredDeployment = {
  readonly projectId: string;
  readonly idempotencyKey: string;
  /** Equals the number of persisted transitions; the optimistic concurrency token. */
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deployment: DeploymentPreparation;
};

export type CreateProjectResult = {
  readonly id: string;
  readonly createdAt: string;
  readonly group: string | null;
  readonly name: string | null;
  /** The operator-chosen site host label, `null` for none. */
  readonly siteSlug: string | null;
  /** The generated site host label (`s-` and 12 characters); never changes. */
  readonly siteShortId: string;
};

/** The longest project name, in Unicode code points. Migration 0028 repeats the bound. */
export const PROJECT_NAME_MAX_LENGTH = 64;
/** Control, format (bidi overrides, zero-width), unpaired-surrogate and line/paragraph-separator characters: never in a name. */
const PROJECT_NAME_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/**
 * The stored form of a project name: `value` trimmed, or `undefined` when it is not a valid name (not a string, empty after trimming,
 * longer than 64 code points, or containing a control, format or separator character).
 */
export function normalizeProjectName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > PROJECT_NAME_MAX_LENGTH * 2 + 64) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || PROJECT_NAME_FORBIDDEN.test(trimmed)) return undefined;
  let codePoints = 0;
  for (const _ of trimmed) codePoints++;
  return codePoints <= PROJECT_NAME_MAX_LENGTH ? trimmed : undefined;
}

/** One live project as the project listing reports it. */
export type ListedProject = {
  readonly id: string;
  readonly createdAt: string;
  readonly group: string | null;
  readonly name: string | null;
  readonly siteSlug: string | null;
  /** `null` only for a row that predates migration 0031 (which backfills every row), so never from a migrated database. */
  readonly siteShortId: string | null;
};

/** The shape of a project group label: 1 to 40 lowercase letters, digits and hyphens, none leading or trailing. Migration 0027 repeats it. */
export const PROJECT_GROUP = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export function isProjectGroup(value: unknown): value is string {
  return typeof value === "string" && PROJECT_GROUP.test(value);
}

export type CreateDeploymentInput = {
  readonly projectId: string;
  readonly idempotencyKey: string;
  readonly kind: DeploymentInputKind;
  readonly at: string;
};

export type CreateDeploymentResult =
  | { readonly ok: true; readonly created: boolean; readonly stored: StoredDeployment }
  | {
      readonly ok: false;
      readonly error:
        | { readonly code: "project_not_found"; readonly projectId: string }
        | { readonly code: "invalid_idempotency_key" }
        | {
            readonly code: "idempotency_conflict";
            readonly existingDeploymentId: string;
            readonly existingKind: DeploymentInputKind;
          };
    };

export type ApplyEventInput = {
  readonly deploymentId: string;
  readonly expectedRevision: number;
  readonly event: DeploymentEvent;
};

export type ApplyEventResult =
  | { readonly ok: true; readonly stored: StoredDeployment }
  | {
      readonly ok: false;
      readonly error:
        | { readonly code: "deployment_not_found"; readonly deploymentId: string }
        | {
            readonly code: "stale_revision";
            readonly expectedRevision: number;
            readonly actualRevision: number;
          }
        | { readonly code: "invalid_transition"; readonly transition: TransitionError };
    };

export type DeploymentStoreOptions = {
  /** Identifier source; defaults to prefixed random UUIDs. Injectable for tests. */
  readonly generateId?: (prefix: "prj" | "dep") => string;
  /** Trusted epoch-millisecond clock for the project deletion marks; defaults to `Date.now`. */
  readonly clock?: () => number;
  /**
   * Site slugs the platform keeps for itself on top of the built-in list (`SITE_SLUG_RESERVED_BUILTIN`): the management host's first
   * label and the operator's own subdomains. Lowercased here. Only new slugs are checked; one already stored is never renamed.
   */
  readonly siteReservedLabels?: Iterable<string>;
};

type DeploymentRow = typeof deployments.$inferSelect;
type TransitionRow = typeof deploymentTransitions.$inferSelect;

export class StorageIntegrityError extends Error {
  override readonly name = "StorageIntegrityError";
}

/** Which unique index a failed write violated, or `undefined` for any other error (drizzle may wrap the driver's error as `cause`). */
function uniqueViolation(error: unknown): "slug" | "short_id" | undefined {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    if (!/UNIQUE constraint failed/i.test(e.message)) continue;
    if (/site_slug/.test(e.message)) return "slug";
    if (/site_short_id/.test(e.message)) return "short_id";
  }
  return undefined;
}

function defaultGenerateId(prefix: "prj" | "dep"): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function toDomain(row: DeploymentRow, history: readonly TransitionRow[]): DeploymentPreparation {
  if (history.length !== row.revision) {
    throw new StorageIntegrityError(
      `deployment ${row.id} revision ${row.revision} does not match ${history.length} transitions`,
    );
  }
  const base = {
    id: row.id,
    kind: row.kind,
    history: Object.freeze(
      history.map((h): DeploymentTransition =>
        Object.freeze({ from: h.fromStatus, to: h.toStatus, event: h.event, at: h.at }),
      ),
    ),
  };
  if (row.status === "failed") {
    if (row.during === null || row.failureReason === null) {
      throw new StorageIntegrityError(`deployment ${row.id} is failed without context`);
    }
    return Object.freeze({
      ...base,
      status: "failed" as const,
      during: row.during,
      reason: row.failureReason,
    });
  }
  if (row.status === "cancelled") {
    if (row.during === null) {
      throw new StorageIntegrityError(`deployment ${row.id} is cancelled without context`);
    }
    return Object.freeze({ ...base, status: "cancelled" as const, during: row.during });
  }
  return Object.freeze({ ...base, status: row.status });
}

export class DeploymentStore {
  readonly #db: StorageDb;
  readonly #generateId: (prefix: "prj" | "dep") => string;
  readonly #clock: () => number;
  readonly #siteReservedLabels: ReadonlySet<string>;

  constructor(db: StorageDb, options: DeploymentStoreOptions = {}) {
    this.#db = db;
    this.#siteReservedLabels = new Set([...(options.siteReservedLabels ?? [])].map((label) => label.toLowerCase()));
    this.#generateId = options.generateId ?? defaultGenerateId;
    this.#clock = options.clock ?? Date.now;
  }

  /**
   * Creates a project with its site short id (minted here) and, when given, its site slug. Throws `RangeError` for a malformed group or
   * name and `SiteSlugError` for a slug that is malformed, reserved or held by another live project; nothing is written then.
   */
  createProject(input: {
    readonly at: string;
    readonly group?: string | null;
    readonly name?: string | null;
    readonly slug?: string | null;
  }): CreateProjectResult {
    const group = input.group ?? null;
    if (group !== null && !isProjectGroup(group)) throw new RangeError("group is not a valid project group label");
    let name: string | null = null;
    if (input.name !== undefined && input.name !== null) {
      const normalized = normalizeProjectName(input.name);
      if (normalized === undefined) throw new RangeError("name is not a valid project name");
      name = normalized;
    }
    const siteSlug = input.slug === undefined || input.slug === null ? null : this.#checkedSlug(input.slug);
    const id = this.#generateId("prj");
    // A collision of the 62-bit short id is astronomically unlikely, but it is retried (a fresh draw each time) rather than surfaced.
    for (let attempt = 0; ; attempt++) {
      const siteShortId = generateSiteShortId();
      try {
        this.#db.run(
          sql`INSERT INTO projects (id, created_at, group_label, name, site_short_id, site_slug) VALUES (${id}, ${input.at}, ${group}, ${name}, ${siteShortId}, ${siteSlug})`,
        );
        return { id, createdAt: input.at, group, name, siteSlug, siteShortId };
      } catch (error) {
        const violated = uniqueViolation(error);
        if (violated === "slug") throw new SiteSlugError("taken");
        if (violated !== "short_id" || attempt >= 8) throw error;
      }
    }
  }

  /** The normalized slug, or the `SiteSlugError` that says why it cannot be used. */
  #checkedSlug(value: unknown): string {
    const problem = siteSlugProblem(value, this.#siteReservedLabels);
    if (problem === "format") throw new SiteSlugError("invalid");
    if (problem === "reserved") throw new SiteSlugError("reserved");
    return normalizeSiteSlug(value) as string;
  }

  /**
   * Sets (a slug) or clears (`null`) the site slug of a live project. The slug is lowercased and validated (`SiteSlugError`
   * `invalid` or `reserved`); a slug held by another live project is `taken` (the unique index decides, so concurrent writers cannot
   * both win). Setting the slug the project already has succeeds. `false` for an unknown project or one that is being deleted or is
   * deleted. A slug a project gave up, or lost by being deleted, is free for anyone at once.
   */
  setSiteSlug(projectId: string, slug: string | null): boolean {
    const stored = slug === null ? null : this.#checkedSlug(slug);
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return false;
    try {
      return (
        this.#db
          .update(projects)
          .set({ siteSlug: stored })
          .where(and(eq(projects.id, projectId), isNull(projects.deletingAt)))
          .returning({ id: projects.id })
          .all().length > 0
      );
    } catch (error) {
      if (uniqueViolation(error) === "slug") throw new SiteSlugError("taken");
      throw error;
    }
  }

  /** The site slug and short id of a project (live or not), or `undefined` for an unknown or malformed id. */
  siteHosts(projectId: string): { readonly slug: string | null; readonly shortId: string } | undefined {
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return undefined;
    const row = this.#db
      .select({ slug: projects.siteSlug, shortId: projects.siteShortId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();
    return row === undefined || row.shortId === null ? undefined : { slug: row.slug, shortId: row.shortId };
  }

  /**
   * The id of the LIVE project whose site host label is `label` (a site short id or a slug), or `undefined`: an unknown label, a label of
   * a project that is being deleted or is deleted, and anything that is not a well-formed label are all the same answer. The legacy
   * `prj-<uuid>` label is not handled here (it carries the project id itself).
   */
  resolveSiteLabel(label: string): string | undefined {
    if (typeof label !== "string" || label.length === 0 || label.length > 63) return undefined;
    const column = isSiteShortId(label) ? projects.siteShortId : projects.siteSlug;
    if (column === projects.siteSlug && normalizeSiteSlug(label) !== label) return undefined;
    return this.#db.select({ id: projects.id }).from(projects).where(and(eq(column, label), isNull(projects.deletingAt))).get()?.id;
  }

  /**
   * Sets (a name) or clears (`null`) the display name of a live project; the name is trimmed and validated like `normalizeProjectName`
   * (`RangeError` otherwise). `false` for an unknown project or one that is being deleted or is deleted.
   */
  setProjectName(projectId: string, name: string | null): boolean {
    let stored: string | null = null;
    if (name !== null) {
      const normalized = normalizeProjectName(name);
      if (normalized === undefined) throw new RangeError("name is not a valid project name");
      stored = normalized;
    }
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return false;
    return (
      this.#db
        .update(projects)
        .set({ name: stored })
        .where(and(eq(projects.id, projectId), isNull(projects.deletingAt)))
        .returning({ id: projects.id })
        .all().length > 0
    );
  }

  /** The name of a project, `null` when it has none or is unknown. */
  projectName(projectId: string): string | null {
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return null;
    return this.#db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId)).get()?.name ?? null;
  }

  /** One live project (not being deleted, not deleted), or `undefined`. */
  getProject(projectId: string): ListedProject | undefined {
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return undefined;
    return this.#db
      .select({ id: projects.id, createdAt: projects.createdAt, group: projects.groupLabel, name: projects.name, siteSlug: projects.siteSlug, siteShortId: projects.siteShortId })
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.deletingAt)))
      .get();
  }

  /**
   * The live projects, newest first (creation time, then id), at most `limit` of them (1 to 500), after the keyset cursor `after` (the
   * `createdAt` and `id` of the last project of the previous page). A project that is being deleted or is deleted is not listed.
   */
  listProjects(options: { readonly limit: number; readonly after?: { readonly createdAt: string; readonly id: string } }): ListedProject[] {
    const { limit, after } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError("limit must be an integer from 1 to 500");
    const live = isNull(projects.deletingAt);
    const where =
      after === undefined
        ? live
        : and(live, or(lt(projects.createdAt, after.createdAt), and(eq(projects.createdAt, after.createdAt), lt(projects.id, after.id))));
    return this.#db
      .select({ id: projects.id, createdAt: projects.createdAt, group: projects.groupLabel, name: projects.name, siteSlug: projects.siteSlug, siteShortId: projects.siteShortId })
      .from(projects)
      .where(where)
      .orderBy(desc(projects.createdAt), desc(projects.id))
      .limit(limit)
      .all();
  }

  /**
   * Sets (a label) or clears (`null`) the group of a live project. `false` for an unknown project or one that is being deleted or is
   * deleted. A group is only a label: it changes nothing about how the project is served, published or authorized.
   */
  setProjectGroup(projectId: string, group: string | null): boolean {
    if (group !== null && !isProjectGroup(group)) throw new RangeError("group is not a valid project group label");
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return false;
    return (
      this.#db
        .update(projects)
        .set({ groupLabel: group })
        .where(and(eq(projects.id, projectId), isNull(projects.deletingAt)))
        .returning({ id: projects.id })
        .all().length > 0
    );
  }

  /** The group of a project, `null` when it has none or is unknown. */
  projectGroup(projectId: string): string | null {
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return null;
    return this.#db.select({ group: projects.groupLabel }).from(projects).where(eq(projects.id, projectId)).get()?.group ?? null;
  }

  /**
   * Every project that has a group and is not yet fully deleted (one that is still being deleted can still hold instances), in id order.
   * A deleted project is a tombstone and is not listed.
   */
  groupedProjects(): { readonly projectId: string; readonly group: string }[] {
    return this.#db
      .select({ projectId: projects.id, group: projects.groupLabel })
      .from(projects)
      .where(and(isNotNull(projects.groupLabel), isNull(projects.deletedAt)))
      .orderBy(asc(projects.id))
      .all()
      .flatMap((row) => (row.group === null ? [] : [{ projectId: row.projectId, group: row.group }]));
  }

  /**
   * Where a project is in its life: `live`, `deleting` (the deletion began and is not finished: nothing may be created for it and a
   * repeated deletion resumes), `deleted` (finished; the row stays as a tombstone) or `undefined` for an unknown or malformed id.
   */
  projectLifecycle(projectId: string): "live" | "deleting" | "deleted" | undefined {
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return undefined;
    const row = this.#db
      .select({ deletingAt: projects.deletingAt, deletedAt: projects.deletedAt })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();
    if (row === undefined) return undefined;
    if (row.deletedAt !== null) return "deleted";
    return row.deletingAt === null ? "live" : "deleting";
  }

  /**
   * Durably marks a live project as being deleted (the first step of a project deletion). Idempotent: an already marked project keeps its
   * first mark. Returns the state after the call, or `undefined` for an unknown project.
   */
  beginProjectDeletion(projectId: string): "deleting" | "deleted" | undefined {
    const state = this.projectLifecycle(projectId);
    if (state === undefined) return undefined;
    if (state === "live") {
      const now = this.#clock();
      if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("clock() must return a non-negative safe integer of epoch milliseconds");
      this.#db.update(projects).set({ deletingAt: now }).where(and(eq(projects.id, projectId), isNull(projects.deletingAt))).run();
    }
    return this.projectLifecycle(projectId) === "deleted" ? "deleted" : "deleting";
  }

  /** The last step: records that every other step finished. Only a project that is being deleted can be completed. Idempotent. */
  completeProjectDeletion(projectId: string): boolean {
    const now = this.#clock();
    this.#db
      .update(projects)
      .set({ deletedAt: sql`max(${projects.deletingAt}, ${now})` })
      .where(and(eq(projects.id, projectId), isNotNull(projects.deletingAt), isNull(projects.deletedAt)))
      .run();
    return this.projectLifecycle(projectId) === "deleted";
  }

  /** True when the project exists and is live (not being deleted). Malformed ids are simply absent. */
  projectExists(projectId: string): boolean {
    if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128) return false;
    return (
      this.#db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), isNull(projects.deletingAt))).get() !== undefined
    );
  }

  /**
   * Idempotent per (project, key). Replaying a key with the same input returns
   * the existing deployment in its current state; a different input is rejected.
   */
  createDeployment(input: CreateDeploymentInput): CreateDeploymentResult {
    if (!isValidIdempotencyKey(input.idempotencyKey)) {
      return { ok: false, error: { code: "invalid_idempotency_key" } };
    }
    return this.#db.transaction(
      (tx): CreateDeploymentResult => {
        const project = tx
          .select({ id: projects.id })
          .from(projects)
          // No deletion filter: this legacy path (source deployments, unreachable over REST) also runs on schemas older than 0025, and a
          // deleting project has no way in here (its routes answer 404 first).
          .where(eq(projects.id, input.projectId))
          .get();
        if (!project) {
          return { ok: false, error: { code: "project_not_found", projectId: input.projectId } };
        }

        const existing = tx
          .select()
          .from(deployments)
          .where(
            and(
              eq(deployments.projectId, input.projectId),
              eq(deployments.idempotencyKey, input.idempotencyKey),
            ),
          )
          .get();
        if (existing) {
          if (existing.kind !== input.kind) {
            return {
              ok: false,
              error: {
                code: "idempotency_conflict",
                existingDeploymentId: existing.id,
                existingKind: existing.kind,
              },
            };
          }
          return { ok: true, created: false, stored: this.#load(tx, existing) };
        }

        const initial = receiveDeployment({
          id: this.#generateId("dep"),
          kind: input.kind,
        });
        tx.insert(deployments)
          .values({
            id: initial.id,
            projectId: input.projectId,
            idempotencyKey: input.idempotencyKey,
            kind: initial.kind,
            status: initial.status,
            revision: 0,
            createdAt: input.at,
            updatedAt: input.at,
          })
          .run();
        return {
          ok: true,
          created: true,
          stored: {
            projectId: input.projectId,
            idempotencyKey: input.idempotencyKey,
            revision: 0,
            createdAt: input.at,
            updatedAt: input.at,
            deployment: initial,
          },
        };
      },
      { behavior: "immediate" },
    );
  }

  get(deploymentId: string): StoredDeployment | undefined {
    // One read transaction so the deployment row and its audit rows come from
    // the same snapshot even if another connection commits in between.
    return this.#db.transaction(
      (tx) => {
        const row = tx.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
        return row ? this.#load(tx, row) : undefined;
      },
      { behavior: "deferred" },
    );
  }

  /**
   * Validates the event with the domain state machine, then persists the new
   * state and the audit row atomically, guarded by the expected revision.
   * Nothing is written for stale or invalid requests.
   */
  applyEvent(input: ApplyEventInput): ApplyEventResult {
    return this.#db.transaction(
      (tx): ApplyEventResult => {
        const row = tx
          .select()
          .from(deployments)
          .where(eq(deployments.id, input.deploymentId))
          .get();
        if (!row) {
          return {
            ok: false,
            error: { code: "deployment_not_found", deploymentId: input.deploymentId },
          };
        }
        if (row.revision !== input.expectedRevision) {
          return {
            ok: false,
            error: {
              code: "stale_revision",
              expectedRevision: input.expectedRevision,
              actualRevision: row.revision,
            },
          };
        }

        const current = this.#load(tx, row);
        const result = transitionDeployment(current.deployment, input.event);
        if (!result.ok) {
          return { ok: false, error: { code: "invalid_transition", transition: result.error } };
        }

        const next = result.deployment;
        const entry = next.history[next.history.length - 1];
        if (!entry) throw new StorageIntegrityError("transition produced no history entry");
        const revision = row.revision + 1;

        const update = tx
          .update(deployments)
          .set({
            status: next.status,
            during: next.status === "failed" || next.status === "cancelled" ? next.during : null,
            failureReason: next.status === "failed" ? next.reason : null,
            revision,
            updatedAt: input.event.at,
          })
          .where(and(eq(deployments.id, row.id), eq(deployments.revision, input.expectedRevision)))
          .returning({ id: deployments.id })
          .all();
        if (update.length !== 1) {
          throw new StorageIntegrityError(`revision guard matched ${update.length} rows`);
        }
        tx.insert(deploymentTransitions)
          .values({
            deploymentId: row.id,
            seq: revision,
            fromStatus: entry.from,
            toStatus: entry.to,
            event: entry.event,
            at: entry.at,
          })
          .run();

        return {
          ok: true,
          stored: {
            projectId: row.projectId,
            idempotencyKey: row.idempotencyKey,
            revision,
            createdAt: row.createdAt,
            updatedAt: input.event.at,
            deployment: next,
          },
        };
      },
      { behavior: "immediate" },
    );
  }

  #load(db: StorageDb, row: DeploymentRow): StoredDeployment {
    const history = db
      .select()
      .from(deploymentTransitions)
      .where(eq(deploymentTransitions.deploymentId, row.id))
      .orderBy(asc(deploymentTransitions.seq))
      .all();
    return {
      projectId: row.projectId,
      idempotencyKey: row.idempotencyKey,
      revision: row.revision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deployment: toDomain(row, history),
    };
  }
}
