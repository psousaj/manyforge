import { z } from "zod";
import { type Http, seg } from "./http";
import {
  type AuthProvider,
  type EgressPolicy,
  type ProjectSummary,
  type ReleaseOutcome,
  authConfigSchema,
  batchResultSchema,
  createdPreviewSchema,
  createdProjectSchema,
  databaseSchema,
  domainListSchema,
  domainSchema,
  egressUpdatedSchema,
  envListSchema,
  envUpdatedSchema,
  logsSchema,
  pendingRolloutSchema,
  previewListSchema,
  previewRestartSchema,
  previewRevokedSchema,
  previewSchema,
  projectPageSchema,
  projectPatchedSchema,
  projectRuntimeSchema,
  releaseChangeSchema,
  releaseListSchema,
  rolloutSchema,
  serverRuntimeSchema,
  sessionSchema,
} from "./schemas";

/** A `200` release change or a `202` rollout that is still running (it has no `digest`). */
const releaseOutcomeSchema = z.union([releaseChangeSchema, pendingRolloutSchema]).transform(
  (value): ReleaseOutcome => ("digest" in value ? { pending: false, ...value } : { pending: true, ...value }),
);

export type EnvScopeArg = "preview" | "production" | "both";
export type PreviewBatchAction = "delete" | "revoke_access" | "restart";
export type DomainBatchAction = "verify" | "remove";
/** A string keeps an existing variable's secret flag (a new one is secret); the object form sets it. */
export type EnvSetValue = string | { value: string; secret: boolean };
export type EnvPatch = {
  scope: EnvScopeArg;
  set?: Record<string, EnvSetValue>;
  unset?: string[];
  /** Marks existing variables secret without changing their values. */
  secret?: Record<string, true>;
  expectedRevision?: number | { preview?: number; production?: number };
  apply?: boolean;
};

const MAX_PROJECT_PAGES = 50;
const project = (id: string) => `/v1/projects/${seg(id)}`;

/** Every management call the dashboard makes; one function per route of docs/api.md. */
export function createApi(http: Http) {
  const { request } = http;
  return {
    // Session (dashboard only)
    getSession: () => request({ method: "GET", path: "/dashboard/api/session", schema: sessionSchema }),
    /** The body of a successful login is not relied on: the session is read back with `getSession`. */
    login: (password: string) => request({ method: "POST", path: "/dashboard/api/session", body: { password }, schema: null }),
    logout: () => request({ method: "DELETE", path: "/dashboard/api/session", schema: null }),

    // Projects
    /** Every project, following `nextCursor` page by page (200 per page, bounded). */
    listProjects: async (): Promise<ProjectSummary[]> => {
      const all: ProjectSummary[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
        const result = await request({ method: "GET", path: "/v1/projects", query: { limit: 200, cursor }, schema: projectPageSchema });
        all.push(...result.projects);
        if (result.nextCursor === null) break;
        cursor = result.nextCursor;
      }
      return all;
    },
    createProject: (input: { name?: string; group?: string; slug?: string }) =>
      request({ method: "POST", path: "/v1/projects", body: input, schema: createdProjectSchema }),
    updateProject: (id: string, input: { name?: string | null; group?: string | null; slug?: string | null }) =>
      request({ method: "PATCH", path: project(id), body: input, schema: projectPatchedSchema }),
    deleteProject: (id: string, confirm: string) =>
      request({ method: "DELETE", path: project(id), body: { confirm }, schema: null }),
    /** Admin only. There is deliberately no batch delete: each deletion keeps its typed confirmation. */
    batchSetGroup: (projectIds: string[], group: string | null) =>
      request({ method: "POST", path: "/v1/projects/batch", body: { action: "set_group", projectIds, group }, schema: batchResultSchema }),

    // Runtime
    getServerRuntime: () => request({ method: "GET", path: "/v1/runtime", schema: serverRuntimeSchema }),
    getProjectRuntime: (id: string) => request({ method: "GET", path: `${project(id)}/runtime`, schema: projectRuntimeSchema }),
    /** Saves the project's internet access and moves the live app to it (a health-gated replacement of its VM). */
    setEgress: (id: string, egress: EgressPolicy) =>
      request({ method: "PUT", path: `${project(id)}/runtime/egress`, body: { egress }, schema: egressUpdatedSchema }),

    // Releases
    listReleases: (id: string, opts: { limit?: number; beforeSeq?: number } = {}) =>
      request({ method: "GET", path: `${project(id)}/releases`, query: opts, schema: releaseListSchema }),
    publish: (id: string, input: { digest: string; expectedCurrentDigest: string | null; direct?: boolean }) =>
      request({ method: "POST", path: `${project(id)}/publish`, body: input, schema: releaseOutcomeSchema }),
    rollback: (id: string, input: { toDigest: string; expectedCurrentDigest: string | null }) =>
      request({ method: "POST", path: `${project(id)}/rollback`, body: input, schema: releaseOutcomeSchema }),
    getRollout: (id: string, rolloutId: string) =>
      request({ method: "GET", path: `${project(id)}/rollouts/${seg(rolloutId)}`, schema: rolloutSchema }),

    // Previews
    listPreviews: (id: string) =>
      request({ method: "GET", path: `${project(id)}/previews`, query: { limit: 200 }, schema: previewListSchema }),
    getPreview: (id: string, previewId: string) =>
      request({ method: "GET", path: `${project(id)}/previews/${seg(previewId)}`, schema: previewSchema }),
    createPreview: (id: string, input: { digest: string; ttlSeconds: number; slug?: string }) =>
      request({ method: "POST", path: `${project(id)}/previews`, body: input, schema: createdPreviewSchema }),
    restartPreview: (id: string, previewId: string) =>
      request({ method: "POST", path: `${project(id)}/previews/${seg(previewId)}/restart`, schema: previewRestartSchema }),
    revokePreviewAccess: (id: string, previewId: string) =>
      request({ method: "POST", path: `${project(id)}/previews/${seg(previewId)}/revoke-access`, schema: previewRevokedSchema }),
    deletePreview: (id: string, previewId: string) =>
      request({ method: "DELETE", path: `${project(id)}/previews/${seg(previewId)}`, schema: null }),
    batchPreviews: (id: string, action: PreviewBatchAction, previewIds: string[]) =>
      request({ method: "POST", path: `${project(id)}/previews/batch`, body: { action, previewIds }, schema: batchResultSchema }),

    // Logs
    getLogs: (id: string, opts: { target?: string; tail?: number; since?: string }) =>
      request({ method: "GET", path: `${project(id)}/logs`, query: opts, schema: logsSchema }),

    // Environment
    getEnv: (id: string) => request({ method: "GET", path: `${project(id)}/env`, schema: envListSchema }),
    updateEnv: (id: string, patch: EnvPatch) =>
      request({ method: "PATCH", path: `${project(id)}/env`, body: patch, schema: envUpdatedSchema }),

    // Domains
    listDomains: (id: string) => request({ method: "GET", path: `${project(id)}/domains`, schema: domainListSchema }),
    addDomain: (id: string, input: { hostname: string; primary?: boolean; mode?: "serve" | "redirect" }) =>
      request({ method: "POST", path: `${project(id)}/domains`, body: input, schema: domainSchema }),
    verifyDomain: (id: string, hostname: string) =>
      request({ method: "POST", path: `${project(id)}/domains/${seg(hostname)}/verify`, schema: domainSchema }),
    updateDomain: (id: string, hostname: string, input: { primary?: boolean; mode?: "serve" | "redirect" }) =>
      request({ method: "PATCH", path: `${project(id)}/domains/${seg(hostname)}`, body: input, schema: domainSchema }),
    removeDomain: (id: string, hostname: string) =>
      request({ method: "DELETE", path: `${project(id)}/domains/${seg(hostname)}`, schema: null }),
    batchDomains: (id: string, action: DomainBatchAction, hostnames: string[]) =>
      request({ method: "POST", path: `${project(id)}/domains/batch`, body: { action, hostnames }, schema: batchResultSchema }),

    // App database
    getDatabase: (id: string) => request({ method: "GET", path: `${project(id)}/database`, schema: databaseSchema }),
    createDatabase: (id: string) => request({ method: "POST", path: `${project(id)}/database`, schema: databaseSchema }),
    setDatabaseQuota: (id: string, quotaBytes: number) =>
      request({ method: "POST", path: `${project(id)}/database/quota`, body: { quotaBytes }, schema: databaseSchema }),

    // ManyForge Auth
    getAuth: (id: string) => request({ method: "GET", path: `${project(id)}/auth`, schema: authConfigSchema }),
    setAuthEnabled: (id: string, enabled: boolean) =>
      request({ method: "PUT", path: `${project(id)}/auth`, body: { enabled }, schema: authConfigSchema }),
    setAuthProvider: (id: string, provider: AuthProvider, input: { clientId: string; clientSecret: string; enabled: boolean }) =>
      request({ method: "PUT", path: `${project(id)}/auth/providers/${seg(provider)}`, body: input, schema: authConfigSchema }),
    removeAuthProvider: (id: string, provider: AuthProvider) =>
      request({ method: "DELETE", path: `${project(id)}/auth/providers/${seg(provider)}`, schema: null }),
    batchAuthProviders: (id: string, action: "remove", providers: string[]) =>
      request({ method: "POST", path: `${project(id)}/auth/providers/batch`, body: { action, providers }, schema: batchResultSchema }),
  };
}

export type Api = ReturnType<typeof createApi>;
