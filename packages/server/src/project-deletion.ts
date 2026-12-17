/**
 * Project deletion (`DELETE /v1/projects/:id`): the one destructive operation that removes everything a project owns.
 *
 * The order is the crash-safety argument. Every step is idempotent and tolerates what an earlier, interrupted run already did, so a
 * repeated deletion simply runs the steps again from the top; nothing is recorded per step.
 *
 *  1. `begin`: the project is durably marked as being deleted (`projects.deleting_at`). From this commit on every store refuses to
 *     create anything for it (publish, preview, environment, domain, database, auth, token, OAuth grant), every authorized route answers
 *     the usual `404 project_not_found`, the release pointer reads as "no release" and the gateways serve nothing. If the process dies
 *     here or later the project stays in that state until a repeated DELETE finishes the job.
 *  2. `access`: project tokens, project-scoped OAuth grants and every preview and its access codes are revoked (rows stay as history).
 *  3. `runtime`: the supervisor refuses new work for the project, waits for its running rollout, and destroys every instance
 *     (production and previews) and its routes.
 *  4. `domains`: every custom domain is removed (tombstoned, provider hostname deleted or queued for the reconciler).
 *  5. `database`: the app database and its role are dropped (`AppDatabaseProvisioner.drop`, which refuses anything not provably ours).
 *  6. `auth`: Auth is disabled, its running instance retired, its PostgreSQL database `mfa_<h>` and roles are dropped
 *     (`AuthProvisioner.destroy`) and its configuration rows (providers and the sealed secrets) are deleted.
 *  7. `env`: the sealed environment values and revisions are deleted.
 *  8. `artifacts`: the project's artifacts are removed where the store keeps them per project (the filesystem store). Object storage
 *     shares content-addressed blobs between projects and cannot list or delete, so it keeps them (a later garbage collection).
 *  9. `complete`: `projects.deleted_at` is written, last. The project row itself stays as a tombstone because the append-only history
 *     (release history, production pointers, runtime instances and rollouts, tokens, domains, preview slug reservations) references it.
 *
 * A step that fails stops the run with that step's name and a fixed code; the project stays `deleting` and the same call resumes.
 * A project whose deletion finished answers `not_found`, the same as one that never existed.
 */
import type { AppDatabaseProvisionResult } from "@manyforge/app-database";
import type { DestroyResult } from "@manyforge/auth-service";
import type { DeploymentStore, OAuthStore, PreviewStore, ProjectAppDatabaseStore, ProjectAuthStore, ProjectEnvStore, TokenStore } from "@manyforge/storage";

export const PROJECT_DELETION_STEPS = ["access", "runtime", "domains", "database", "auth", "env", "artifacts"] as const;
export type ProjectDeletionStep = (typeof PROJECT_DELETION_STEPS)[number];

export type ProjectDeletionDeps = {
  readonly projects: Pick<DeploymentStore, "projectLifecycle" | "beginProjectDeletion" | "completeProjectDeletion">;
  readonly tokens: Pick<TokenStore, "revokeForProject">;
  readonly oauth: Pick<OAuthStore, "revokeGrantsForProject">;
  readonly previews: Pick<PreviewStore, "retireAllForProject">;
  /**
   * Stops every instance of the project and refuses new work for it (`Supervisor.retireProject`). Absent without dynamic hosting.
   * Resolves `false` when an instance's VM could not be confirmed gone (its destroy was rejected): the step fails and a repeat retries it.
   */
  readonly retireRuntime?: ((projectId: string) => Promise<boolean | void>) | undefined;
  /** Removes every custom domain of the project. Absent when custom domains are not configured. */
  readonly removeDomains?: ((projectId: string) => Promise<void>) | undefined;
  /** The app database. Absent when the feature is not configured. */
  readonly appDatabase?:
    | {
        readonly store: Pick<ProjectAppDatabaseStore, "get">;
        readonly drop: (projectId: string) => Promise<AppDatabaseProvisionResult>;
      }
    | undefined;
  /** ManyForge Auth. Absent when it is not configured. */
  readonly auth?:
    | {
        readonly store: Pick<ProjectAuthStore, "get" | "setEnabled" | "deleteForProject">;
        readonly destroy: (projectId: string) => Promise<DestroyResult>;
        readonly retire?: ((projectId: string) => Promise<void>) | undefined;
      }
    | undefined;
  /** The environment store. Absent when `MANYFORGE_SECRETS_KEY` is not configured (then no value can exist). */
  readonly env?: Pick<ProjectEnvStore, "deleteAllForProject"> | undefined;
  /** Removes the project's artifacts where the store keeps them per project; absent for object storage. */
  readonly removeArtifacts?: ((projectId: string) => Promise<void>) | undefined;
  /** Test seam: called after each step finishes (and before the next starts); a throw simulates a crash between steps. */
  readonly afterStep?: ((step: "begin" | ProjectDeletionStep) => void) | undefined;
  /** Receives an unexpected failure of a step (never given to the client). */
  readonly onError?: ((step: ProjectDeletionStep, error: unknown) => void) | undefined;
};

export type ProjectDeletionOutcome =
  /** `resumed` is true when an earlier deletion of this project had begun and was not finished. */
  | { readonly ok: true; readonly resumed: boolean }
  /** Unknown, malformed or already deleted. */
  | { readonly ok: false; readonly error: { readonly code: "not_found" } }
  | { readonly ok: false; readonly error: { readonly code: "step_failed"; readonly step: ProjectDeletionStep; readonly reason: string } };

class StepFailure extends Error {
  constructor(
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(reason, options);
  }
}

/**
 * Deletes (or resumes deleting) a project. Callers serialize calls per project; this function does not.
 * It never throws for a failing step: that is a `step_failed` outcome, and the project stays `deleting`.
 */
export async function deleteProject(deps: ProjectDeletionDeps, projectId: string): Promise<ProjectDeletionOutcome> {
  const before = deps.projects.projectLifecycle(projectId);
  if (before === undefined || before === "deleted") return { ok: false, error: { code: "not_found" } };
  const resumed = before === "deleting";
  deps.projects.beginProjectDeletion(projectId);
  deps.afterStep?.("begin");

  const steps: Record<ProjectDeletionStep, () => Promise<void>> = {
    access: async () => {
      deps.tokens.revokeForProject(projectId);
      deps.oauth.revokeGrantsForProject(projectId);
      deps.previews.retireAllForProject(projectId);
    },
    runtime: async () => {
      if ((await deps.retireRuntime?.(projectId)) === false) throw new StepFailure("runtime_cleanup_pending");
    },
    domains: async () => {
      await deps.removeDomains?.(projectId);
    },
    database: async () => {
      if (deps.appDatabase === undefined || deps.appDatabase.store.get(projectId, "production") === undefined) return;
      const result = await deps.appDatabase.drop(projectId);
      // `project_not_found` is how `drop` says there is nothing (left) to drop.
      if (!result.ok && result.error.code !== "project_not_found") {
        throw new StepFailure(result.error.code === "provisioning_failed" ? `app_database_${result.error.reason}` : `app_database_${result.error.code}`);
      }
    },
    auth: async () => {
      // Without Auth configured on this server nothing here manages its PostgreSQL side, and no row can have been written by it.
      if (deps.auth === undefined || deps.auth.store.get(projectId) === undefined) return;
      deps.auth.store.setEnabled(projectId, false);
      await deps.auth.retire?.(projectId).catch(() => undefined);
      const result = await deps.auth.destroy(projectId);
      if (!result.ok) {
        throw new StepFailure(result.error.code === "provisioning_failed" ? `auth_${result.error.reason}` : `auth_${result.error.code}`);
      }
      deps.auth.store.deleteForProject(projectId);
    },
    env: async () => {
      deps.env?.deleteAllForProject(projectId);
    },
    artifacts: async () => {
      await deps.removeArtifacts?.(projectId);
    },
  };

  for (const step of PROJECT_DELETION_STEPS) {
    try {
      await steps[step]();
    } catch (error) {
      if (error instanceof StepFailure) return { ok: false, error: { code: "step_failed", step, reason: error.reason } };
      deps.onError?.(step, error);
      return { ok: false, error: { code: "step_failed", step, reason: "failed" } };
    }
    // Outside the try on purpose: a throw here is a crash between steps, not a failed step.
    deps.afterStep?.(step);
  }
  deps.projects.completeProjectDeletion(projectId);
  return { ok: true, resumed };
}
