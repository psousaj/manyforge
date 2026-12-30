import { integer, sqliteTable, text, unique, primaryKey } from "drizzle-orm/sqlite-core";
import type {
  DeploymentEventType,
  DeploymentInputKind,
  DeploymentStatus,
  PreparationStage,
} from "@manyforge/domain";

/**
 * Drizzle mapping of the tables created by the explicit SQL migrations. The
 * migrations are the source of truth; the enum tuples below are checked against
 * the domain unions at compile time so the two cannot drift silently.
 */
export const DEPLOYMENT_KINDS = ["source", "artifact"] as const;
export const DEPLOYMENT_STATUSES = [
  "received",
  "validating",
  "queued",
  "building",
  "ready",
  "preview_available",
  "failed",
  "cancelled",
] as const;
export const PREPARATION_STAGES = ["received", "validating", "queued", "building"] as const;
export const DEPLOYMENT_EVENT_TYPES = [
  "validation_started",
  "validation_passed",
  "build_started",
  "build_succeeded",
  "artifact_accepted",
  "preview_available",
  "failed",
  "cancelled",
] as const;

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _kinds: Exact<(typeof DEPLOYMENT_KINDS)[number], DeploymentInputKind> = true;
const _statuses: Exact<(typeof DEPLOYMENT_STATUSES)[number], DeploymentStatus> = true;
const _stages: Exact<(typeof PREPARATION_STAGES)[number], PreparationStage> = true;
const _events: Exact<(typeof DEPLOYMENT_EVENT_TYPES)[number], DeploymentEventType> = true;
void [_kinds, _statuses, _stages, _events];

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  createdAt: text("created_at").notNull(),
  /** Migration 0025. Set first when a project deletion begins, epoch milliseconds; never cleared. A project with it set is not live. */
  deletingAt: integer("deleting_at"),
  /** Migration 0025. Set last, when the deletion finished (the project row stays as a tombstone). */
  deletedAt: integer("deleted_at"),
  /** Migration 0027. Optional group label (a lowercase slug); null for a project with none. Only a label: no shared behaviour. */
  groupLabel: text("group_label"),
  /** Migration 0028. Optional display name (1 to 64 characters, trimmed); null for none. Only a label: not unique, never an identity. */
  name: text("name"),
  /** Migration 0031. The site short id (`s-` and 12 characters): the host label of the default site address. Unique, immutable, never null after the migration. */
  siteShortId: text("site_short_id"),
  /** Migration 0031. Optional operator-chosen host label of the site (unique across live projects); null for none. */
  siteSlug: text("site_slug"),
});

export const deployments = sqliteTable(
  "deployments",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    idempotencyKey: text("idempotency_key").notNull(),
    kind: text("kind", { enum: DEPLOYMENT_KINDS }).notNull(),
    status: text("status", { enum: DEPLOYMENT_STATUSES }).notNull(),
    during: text("during", { enum: PREPARATION_STAGES }),
    failureReason: text("failure_reason"),
    revision: integer("revision").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [unique().on(t.projectId, t.idempotencyKey)],
);

export const deploymentTransitions = sqliteTable(
  "deployment_transitions",
  {
    deploymentId: text("deployment_id")
      .notNull()
      .references(() => deployments.id, { onDelete: "restrict" }),
    seq: integer("seq").notNull(),
    fromStatus: text("from_status", { enum: DEPLOYMENT_STATUSES }).notNull(),
    toStatus: text("to_status", { enum: DEPLOYMENT_STATUSES }).notNull(),
    event: text("event", { enum: DEPLOYMENT_EVENT_TYPES }).notNull(),
    at: text("at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.deploymentId, t.seq] })],
);

export const JOB_STATES = ["queued", "leased", "succeeded", "failed", "cancelled"] as const;

/** One preparation job per deployment; `seq` is the FIFO order. Times are epoch milliseconds. */
export const preparationJobs = sqliteTable("preparation_jobs", {
  seq: integer("seq").primaryKey({ autoIncrement: true }),
  deploymentId: text("deployment_id")
    .notNull()
    .unique()
    .references(() => deployments.id, { onDelete: "restrict" }),
  state: text("state", { enum: JOB_STATES }).notNull(),
  enqueuedAt: integer("enqueued_at").notNull(),
  attempts: integer("attempts").notNull(),
  leaseToken: text("lease_token"),
  leasedAt: integer("leased_at"),
  leaseExpiresAt: integer("lease_expires_at"),
  finishedAt: integer("finished_at"),
  failureReason: text("failure_reason"),
  cancelledWhileLeased: integer("cancelled_while_leased").notNull(),
});

export const RELEASE_ACTIONS = ["publish", "rollback"] as const;
export const RELEASE_SOURCES = ["preview", "direct"] as const;

/** Append-only per-project release log; (project_id, seq) is the order. Times are epoch milliseconds. */
export const releaseHistory = sqliteTable(
  "release_history",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    seq: integer("seq").notNull(),
    digest: text("digest").notNull(),
    action: text("action", { enum: RELEASE_ACTIONS }).notNull(),
    at: integer("at").notNull(),
    previousDigest: text("previous_digest"),
    /** `direct` = published without the preview requirement (migration 0016); every older row is `preview`. */
    source: text("source", { enum: RELEASE_SOURCES }).notNull().default("preview"),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.seq] })],
);

/** The single live release per project; always equals the latest `release_history` row. */
export const productionPointers = sqliteTable("production_pointers", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "restrict" }),
  digest: text("digest").notNull(),
  historySeq: integer("history_seq").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * Preview id -> stored artifact. Only the SHA-256 of the opaque id is stored. Times are epoch milliseconds.
 * `id` is the stable row identity (migration 0017): `id_hash` is no longer unique so a deleted or expired
 * slug (whose id is the slug) can be reused by a later preview. At most one live row holds a given `id_hash`.
 */
export const previews = sqliteTable("previews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  idHash: text("id_hash").notNull(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  digest: text("digest").notNull(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  deletedAt: integer("deleted_at"),
  /** The agent-chosen slug (migration 0017), which is the preview id when set; NULL for generated ids. */
  slug: text("slug"),
  /** Migration 0029. The preview id sealed under `mf-preview-id-v1` (never in the clear), so the dashboard can list previews. NULL before the migration or without a box; then `slug` or nothing. */
  previewIdEnc: text("preview_id_enc"),
});

/** A short `?k=` access code of a preview (migration 0017); only SHA-256 is stored. Times are epoch milliseconds. */
export const previewAccessCodes = sqliteTable("preview_access_codes", {
  codeHash: text("code_hash").primaryKey(),
  previewId: integer("preview_id")
    .notNull()
    .references(() => previews.id, { onDelete: "restrict" }),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  revokedAt: integer("revoked_at"),
});

/** Migration 0020. A slug permanently belongs to one project; ambiguous historical claims are quarantined. */
export const previewSlugReservations = sqliteTable("preview_slug_reservations", {
  slug: text("slug").primaryKey(),
  projectId: text("project_id").references(() => projects.id, { onDelete: "restrict" }),
  ambiguous: integer("ambiguous", { mode: "boolean" }).notNull(),
});

export const ARTIFACT_RUNTIME_KINDS = ["astro-ssr", "elysia", "binary"] as const;

/**
 * Validated runtime descriptor of a dynamic artifact (ADR 0012; migration 0010). Derived from the artifact's
 * `.manyforge/runtime.json`, immutable, one row per (project, digest). Env names are JSON arrays of strings.
 */
export const artifactRuntimes = sqliteTable(
  "artifact_runtimes",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    digest: text("digest").notNull(),
    kind: text("kind", { enum: ARTIFACT_RUNTIME_KINDS }).notNull(),
    runtimeAlias: text("runtime_alias").notNull(),
    imageRef: text("image_ref").notNull(),
    entry: text("entry").notNull(),
    port: integer("port").notNull(),
    healthPath: text("health_path").notNull(),
    healthTimeoutS: integer("health_timeout_s").notNull(),
    envRequired: text("env_required").notNull(),
    envOptional: text("env_optional").notNull(),
    createdAt: integer("created_at").notNull(),
    /** Declared guest memory in MiB (migration 0026); null when the descriptor declared none. */
    memoryMiB: integer("memory_mib"),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.digest] })],
);

export const ENV_SCOPES = ["preview", "production"] as const;
export type EnvScope = (typeof ENV_SCOPES)[number];

/** One row per revision of a (project, scope) environment; revisions are 1, 2, 3, ... (migration 0011). */
export const projectEnvRevisions = sqliteTable(
  "project_env_revisions",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    scope: text("scope", { enum: ENV_SCOPES }).notNull(),
    revision: integer("revision").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.scope, t.revision] })],
);

/** The variables of a revision (a full snapshot). `valueEnc` is an `mfe1` envelope, never a plaintext. */
export const projectEnvValues = sqliteTable(
  "project_env_values",
  {
    projectId: text("project_id").notNull(),
    scope: text("scope", { enum: ENV_SCOPES }).notNull(),
    revision: integer("revision").notNull(),
    name: text("name").notNull(),
    valueEnc: text("value_enc").notNull(),
    keyVersion: integer("key_version").notNull(),
    /** false: the API returns the decrypted value. Existing rows are true (migration 0032). */
    secret: integer("secret", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.scope, t.revision, t.name] })],
);

export const TOKEN_SCOPES = ["admin", "project"] as const;

/** SHA-256 of a bearer secret -> scope. The plaintext secret is never stored. Times are epoch milliseconds. */
export const apiTokens = sqliteTable("api_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  scope: text("scope", { enum: TOKEN_SCOPES }).notNull(),
  projectId: text("project_id").references(() => projects.id, { onDelete: "restrict" }),
  createdAt: integer("created_at").notNull(),
  revokedAt: integer("revoked_at"),
});

export const PROJECT_AUTH_STATES = ["provisioning", "ready", "failed"] as const;
/** Why a project's Data is held out of service (migration 0007's CHECK lists exactly these). */
export const PROJECT_DATA_HOLD_REASONS = ["preexisting_state_unsafe", "admin_role_unsafe"] as const;
export type ProjectDataHoldReason = (typeof PROJECT_DATA_HOLD_REASONS)[number];
export const AUTH_PROVIDERS = ["google", "github"] as const;
export type AuthProvider = (typeof AUTH_PROVIDERS)[number];

/**
 * Per-project ManyForge Auth state (ADR 0008). The three names derive only from the canonical
 * project id (enforced by CHECK). `*_enc` columns hold versioned AES-256-GCM envelopes; the
 * control plane never stores those secrets in clear. Times are epoch milliseconds.
 */
export const projectAuth = sqliteTable("project_auth", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "restrict" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  state: text("state", { enum: PROJECT_AUTH_STATES }).notNull(),
  failureReason: text("failure_reason"),
  dbName: text("db_name").notNull(),
  ownerRole: text("owner_role").notNull(),
  runtimeRole: text("runtime_role").notNull(),
  rolePasswordEnc: text("role_password_enc").notNull(),
  secretEnc: text("secret_enc").notNull(),
  secretVersion: integer("secret_version").notNull(),
  keyVersion: integer("key_version").notNull(),
  schemaVersion: integer("schema_version").notNull(),
  configVersion: integer("config_version").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** Optional social providers for a project. The client secret is stored only encrypted; rows may be removed to unlink a provider. */
export const projectAuthProviders = sqliteTable(
  "project_auth_providers",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projectAuth.projectId, { onDelete: "restrict" }),
    provider: text("provider", { enum: AUTH_PROVIDERS }).notNull(),
    clientId: text("client_id").notNull(),
    clientSecretEnc: text("client_secret_enc").notNull(),
    keyVersion: integer("key_version").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.provider] })],
);

/**
 * Per-project ManyForge Data state (ADR 0009). The database and the five role names derive only
 * from the canonical project id (enforced by CHECK). `*_enc` columns hold versioned AES-256-GCM
 * envelopes. Times are epoch milliseconds.
 */
export const projectData = sqliteTable("project_data", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "restrict" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  state: text("state", { enum: PROJECT_AUTH_STATES }).notNull(),
  failureReason: text("failure_reason"),
  dbName: text("db_name").notNull(),
  ownerRole: text("owner_role").notNull(),
  appRole: text("app_role").notNull(),
  anonRole: text("anon_role").notNull(),
  userRole: text("user_role").notNull(),
  runtimeRole: text("runtime_role").notNull(),
  appPasswordEnc: text("app_password_enc").notNull(),
  rtPasswordEnc: text("rt_password_enc").notNull(),
  keyVersion: integer("key_version").notNull(),
  schemaVersion: integer("schema_version").notNull(),
  configVersion: integer("config_version").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  /** Migration 0007. NULL: not held. Otherwise why the project is held out of service. */
  holdReason: text("hold_reason", { enum: PROJECT_DATA_HOLD_REASONS }),
});

/** A project has one app database; the column stays (migration 0018) and only ever holds `production`. */
export const APP_DATABASE_SCOPES = ["production"] as const;
export type AppDatabaseScope = (typeof APP_DATABASE_SCOPES)[number];
export const APP_DATABASE_STATES = ["provisioning", "ready", "failed", "suspended"] as const;
export type AppDatabaseState = (typeof APP_DATABASE_STATES)[number];
/** The only reasons a provisioning run is recorded as failed (migration 0018's CHECK lists exactly these). */
export const APP_DATABASE_FAILURE_REASONS = [
  "postgres_unreachable",
  "secrets_unreadable",
  "roles_failed",
  "database_failed",
  "database_grants_failed",
  "settings_failed",
  "login_probe_failed",
  "preexisting_state_unsafe",
  "finalize_failed",
] as const;
export type AppDatabaseFailureReason = (typeof APP_DATABASE_FAILURE_REASONS)[number];

/**
 * Migration 0018. One PostgreSQL database and role per (project, scope) for dynamic workloads (ADR 0014). `passwordEnc` is a
 * versioned AES-256-GCM envelope (`mfe1.`); the control plane never stores the password in clear. Times are epoch milliseconds.
 */
export const projectAppDatabases = sqliteTable(
  "project_app_databases",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    scope: text("scope", { enum: APP_DATABASE_SCOPES }).notNull(),
    dbName: text("db_name").notNull(),
    roleName: text("role_name").notNull(),
    state: text("state", { enum: APP_DATABASE_STATES }).notNull(),
    failureReason: text("failure_reason", { enum: APP_DATABASE_FAILURE_REASONS }),
    passwordEnc: text("password_enc").notNull(),
    keyVersion: integer("key_version").notNull(),
    secretVersion: integer("secret_version").notNull(),
    sizeBytes: integer("size_bytes"),
    sizeCheckedAt: integer("size_checked_at"),
    quotaBytes: integer("quota_bytes").notNull(),
    /** Migration 0019: durable suspension intent, independent of provisioning state. */
    quotaSuspended: integer("quota_suspended", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.scope] })],
);

export const OAUTH_AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
export type OAuthAuthMethod = (typeof OAUTH_AUTH_METHODS)[number];
export const OAUTH_SCOPE_KINDS = ["admin", "project"] as const;
export const OAUTH_REVOKE_REASONS = ["operator", "client", "refresh_reuse", "code_reuse", "client_revoked"] as const;
export type OAuthRevokeReason = (typeof OAUTH_REVOKE_REASONS)[number];
export const OAUTH_TOKEN_KINDS = ["access", "refresh"] as const;
export const OAUTH_AUDIT_EVENTS = [
  "client_registered",
  "client_pruned",
  "consent_granted",
  "consent_denied",
  "login_failed",
  "lockout",
  "token_issued",
  "token_refreshed",
  "refresh_reuse",
  "code_reuse",
  "grant_revoked",
  "client_revoked",
  "unlock",
  "dashboard_login",
  "dashboard_logout",
] as const;
export type OAuthAuditEvent = (typeof OAUTH_AUDIT_EVENTS)[number];

/** Migration 0008. Dynamically registered OAuth clients of the remote MCP endpoint. `secretHash` is SHA-256 hex, null iff `authMethod` is `none`. */
export const oauthClients = sqliteTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  authMethod: text("auth_method", { enum: OAUTH_AUTH_METHODS }).notNull(),
  secretHash: text("secret_hash"),
  clientName: text("client_name").notNull(),
  /** JSON array of 1 to 5 strings. */
  redirectUris: text("redirect_uris").notNull(),
  /** Migration 0009. JSON array: `authorization_code`, optionally `refresh_token`. Immutable. */
  grantTypes: text("grant_types").notNull(),
  createdAt: integer("created_at").notNull(),
  approvedAt: integer("approved_at"),
  lastUsedAt: integer("last_used_at"),
  revokedAt: integer("revoked_at"),
});

/** An operator's consent for one client: an admin or one-project scope bound to one resource. */
export const oauthGrants = sqliteTable("oauth_grants", {
  id: text("id").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.clientId, { onDelete: "restrict" }),
  scopeKind: text("scope_kind", { enum: OAUTH_SCOPE_KINDS }).notNull(),
  projectId: text("project_id").references(() => projects.id, { onDelete: "restrict" }),
  resource: text("resource").notNull(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  revokedAt: integer("revoked_at"),
  revokeReason: text("revoke_reason", { enum: OAUTH_REVOKE_REASONS }),
});

/** Access and refresh tokens, stored only as SHA-256 hex of the secret. */
export const oauthTokens = sqliteTable("oauth_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  grantId: text("grant_id")
    .notNull()
    .references(() => oauthGrants.id, { onDelete: "restrict" }),
  kind: text("kind", { enum: OAUTH_TOKEN_KINDS }).notNull(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  usedAt: integer("used_at"),
});

/** One-row switch that lets the store delete expired tokens by its own clock; `now` is 0 (disarmed) outside that transaction. */
export const oauthPruneGate = sqliteTable("oauth_prune_gate", {
  id: integer("id").primaryKey(),
  now: integer("now").notNull(),
});

/** Append-only. No foreign keys, so rows outlive a pruned client. */
export const oauthAudit = sqliteTable("oauth_audit", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: integer("at").notNull(),
  event: text("event", { enum: OAUTH_AUDIT_EVENTS }).notNull(),
  clientId: text("client_id"),
  grantId: text("grant_id"),
  ipBucket: text("ip_bucket"),
});

/** Migration 0030. Operator dashboard sessions: only the SHA-256 of the 256-bit cookie value; absolute expiry; revocation is final. Times are epoch milliseconds. */
export const dashboardSessions = sqliteTable("dashboard_sessions", {
  idHash: text("id_hash").primaryKey(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  revokedAt: integer("revoked_at"),
});
