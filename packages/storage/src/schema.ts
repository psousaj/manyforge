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

/** Preview id -> stored artifact. Only the SHA-256 of the opaque id is stored. Times are epoch milliseconds. */
export const previews = sqliteTable("previews", {
  idHash: text("id_hash").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "restrict" }),
  digest: text("digest").notNull(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  deletedAt: integer("deleted_at"),
});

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
