import type { Database } from "bun:sqlite";

/**
 * Explicit, ordered SQL migrations. Applied migrations are recorded with a
 * checksum; editing an applied migration or opening a database that is ahead of
 * this build is rejected instead of silently continuing.
 */
export type Migration = {
  readonly id: string;
  readonly sql: string;
};

export const MIGRATIONS: readonly Migration[] = [
  {
    id: "0000_projects_deployments",
    sql: `
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE deployments (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL CHECK (
    length(idempotency_key) BETWEEN 1 AND 200
    AND instr(idempotency_key, char(0)) = 0
  ),
  kind TEXT NOT NULL CHECK (kind IN ('source', 'artifact')),
  status TEXT NOT NULL CHECK (status IN (
    'received', 'validating', 'queued', 'building',
    'ready', 'preview_available', 'failed', 'cancelled'
  )),
  during TEXT CHECK (during IS NULL OR during IN ('received', 'validating', 'queued', 'building')),
  failure_reason TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, idempotency_key),
  CHECK (
    (status = 'failed' AND during IS NOT NULL AND failure_reason IS NOT NULL)
    OR (status = 'cancelled' AND during IS NOT NULL AND failure_reason IS NULL)
    OR (status NOT IN ('failed', 'cancelled') AND during IS NULL AND failure_reason IS NULL)
  )
) STRICT;

CREATE TABLE deployment_transitions (
  deployment_id TEXT NOT NULL REFERENCES deployments (id) ON DELETE RESTRICT,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN (
    'validation_started', 'validation_passed', 'build_started', 'build_succeeded',
    'artifact_accepted', 'preview_available', 'failed', 'cancelled'
  )),
  at TEXT NOT NULL,
  PRIMARY KEY (deployment_id, seq)
) STRICT;

CREATE TRIGGER deployment_transitions_no_replace
BEFORE INSERT ON deployment_transitions
WHEN EXISTS (
  SELECT 1 FROM deployment_transitions
  WHERE deployment_id = NEW.deployment_id AND seq = NEW.seq
)
BEGIN
  SELECT RAISE(ABORT, 'deployment_transitions is append-only');
END;

CREATE TRIGGER deployment_transitions_no_update
BEFORE UPDATE ON deployment_transitions
BEGIN
  SELECT RAISE(ABORT, 'deployment_transitions is append-only');
END;

CREATE TRIGGER deployment_transitions_no_delete
BEFORE DELETE ON deployment_transitions
BEGIN
  SELECT RAISE(ABORT, 'deployment_transitions is append-only');
END;
`,
  },
  {
    id: "0001_preparation_jobs",
    sql: `
CREATE TABLE preparation_jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  deployment_id TEXT NOT NULL UNIQUE REFERENCES deployments (id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'succeeded', 'failed', 'cancelled')),
  enqueued_at INTEGER NOT NULL CHECK (enqueued_at >= 0),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  lease_token TEXT CHECK (
    lease_token IS NULL
    OR (
      instr(lease_token, char(0)) = 0
      AND length(lease_token) BETWEEN 1 AND 128
      AND substr(lease_token, 1, length('mf1.' || seq || '.' || attempts || '.'))
        = 'mf1.' || seq || '.' || attempts || '.'
      AND length(lease_token) - length('mf1.' || seq || '.' || attempts || '.') BETWEEN 1 AND 64
      AND substr(lease_token, length('mf1.' || seq || '.' || attempts || '.') + 1)
        NOT GLOB '*[^A-Za-z0-9_-]*'
    )
  ),
  leased_at INTEGER CHECK (leased_at IS NULL OR leased_at >= 0),
  lease_expires_at INTEGER,
  finished_at INTEGER CHECK (finished_at IS NULL OR finished_at >= 0),
  failure_reason TEXT CHECK (
    failure_reason IS NULL
    OR (length(failure_reason) BETWEEN 1 AND 1000 AND instr(failure_reason, char(0)) = 0)
  ),
  cancelled_while_leased INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_while_leased IN (0, 1)),
  CHECK (
    (
      state = 'leased'
      AND lease_token IS NOT NULL
      AND leased_at IS NOT NULL
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at > leased_at
      AND lease_expires_at - leased_at <= 86400000
    )
    OR (
      state <> 'leased'
      AND lease_token IS NULL
      AND leased_at IS NULL
      AND lease_expires_at IS NULL
    )
  ),
  CHECK ((state IN ('succeeded', 'failed', 'cancelled')) = (finished_at IS NOT NULL)),
  CHECK ((state = 'failed') = (failure_reason IS NOT NULL)),
  CHECK (cancelled_while_leased = 0 OR state = 'cancelled'),
  CHECK (state IN ('queued', 'cancelled') OR attempts >= 1)
) STRICT;

CREATE INDEX preparation_jobs_ready ON preparation_jobs (seq) WHERE state = 'queued';
CREATE INDEX preparation_jobs_lease_expiry ON preparation_jobs (lease_expires_at) WHERE state = 'leased';

CREATE TRIGGER preparation_jobs_guard_update
BEFORE UPDATE ON preparation_jobs
WHEN OLD.state IN ('succeeded', 'failed', 'cancelled')
  OR (OLD.state = 'queued' AND NEW.state NOT IN ('queued', 'leased', 'cancelled'))
  OR NEW.seq <> OLD.seq
  OR NEW.deployment_id <> OLD.deployment_id
  OR NEW.enqueued_at <> OLD.enqueued_at
  OR NEW.attempts < OLD.attempts
BEGIN
  SELECT RAISE(ABORT, 'preparation_jobs: invalid job update');
END;
`,
  },
  {
    id: "0002_previews",
    sql: `
CREATE TABLE previews (
  id_hash TEXT PRIMARY KEY NOT NULL CHECK (length(id_hash) = 64 AND id_hash NOT GLOB '*[^0-9a-f]*'),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at >= 0),
  CHECK (expires_at > created_at AND expires_at - created_at <= 604800000),
  CHECK (expires_at - created_at >= 1000),
  CHECK (deleted_at IS NULL OR deleted_at >= created_at)
) STRICT;

CREATE INDEX previews_artifact ON previews (project_id, digest);

CREATE TRIGGER previews_no_replace
BEFORE INSERT ON previews
WHEN EXISTS (SELECT 1 FROM previews WHERE id_hash = NEW.id_hash)
BEGIN
  SELECT RAISE(ABORT, 'previews rows are never replaced');
END;

CREATE TRIGGER previews_no_delete
BEFORE DELETE ON previews
BEGIN
  SELECT RAISE(ABORT, 'previews rows are never deleted');
END;

CREATE TRIGGER previews_guard_update
BEFORE UPDATE ON previews
WHEN OLD.deleted_at IS NOT NULL
  OR NEW.id_hash <> OLD.id_hash
  OR NEW.project_id <> OLD.project_id
  OR NEW.digest <> OLD.digest
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'previews: only deletion may be recorded');
END;
`,
  },
  {
    id: "0003_releases",
    sql: `
CREATE TABLE release_history (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  action TEXT NOT NULL CHECK (action IN ('publish', 'rollback')),
  at INTEGER NOT NULL CHECK (at >= 0),
  previous_digest TEXT CHECK (
    previous_digest IS NULL
    OR (length(previous_digest) = 64 AND previous_digest NOT GLOB '*[^0-9a-f]*')
  ),
  PRIMARY KEY (project_id, seq),
  UNIQUE (project_id, seq, digest),
  CHECK (previous_digest IS NULL OR previous_digest <> digest),
  CHECK (action = 'publish' OR previous_digest IS NOT NULL)
) STRICT;

CREATE INDEX release_history_digest ON release_history (project_id, digest);

CREATE TRIGGER release_history_no_replace
BEFORE INSERT ON release_history
WHEN EXISTS (
  SELECT 1 FROM release_history WHERE project_id = NEW.project_id AND seq = NEW.seq
)
BEGIN
  SELECT RAISE(ABORT, 'release_history is append-only');
END;

CREATE TRIGGER release_history_chain
BEFORE INSERT ON release_history
WHEN NEW.seq <> COALESCE(
    (SELECT max(seq) FROM release_history WHERE project_id = NEW.project_id), 0
  ) + 1
  OR NEW.previous_digest IS NOT (
    SELECT digest FROM release_history WHERE project_id = NEW.project_id AND seq = NEW.seq - 1
  )
  OR (
    NEW.action = 'rollback'
    AND NOT EXISTS (
      SELECT 1 FROM release_history WHERE project_id = NEW.project_id AND digest = NEW.digest
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'release_history: entry does not continue the project chain');
END;

CREATE TRIGGER release_history_no_update
BEFORE UPDATE ON release_history
BEGIN
  SELECT RAISE(ABORT, 'release_history is append-only');
END;

CREATE TRIGGER release_history_no_delete
BEFORE DELETE ON release_history
BEGIN
  SELECT RAISE(ABORT, 'release_history is append-only');
END;

CREATE TABLE production_pointers (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  digest TEXT NOT NULL,
  history_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  FOREIGN KEY (project_id, history_seq, digest)
    REFERENCES release_history (project_id, seq, digest) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER production_pointers_no_replace
BEFORE INSERT ON production_pointers
WHEN EXISTS (SELECT 1 FROM production_pointers WHERE project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'production_pointers: an existing pointer moves only with release_history');
END;

CREATE TRIGGER production_pointers_guard_insert
BEFORE INSERT ON production_pointers
WHEN NEW.history_seq <> COALESCE(
  (SELECT max(seq) FROM release_history WHERE project_id = NEW.project_id), 0
)
BEGIN
  SELECT RAISE(ABORT, 'production_pointers: the pointer must equal the latest release_history row');
END;

CREATE TRIGGER production_pointers_no_delete
BEFORE DELETE ON production_pointers
BEGIN
  SELECT RAISE(ABORT, 'production_pointers rows are never deleted');
END;

CREATE TRIGGER production_pointers_guard_update
BEFORE UPDATE ON production_pointers
WHEN NEW.project_id <> OLD.project_id
  OR NEW.history_seq <= OLD.history_seq
  OR NEW.history_seq <> COALESCE(
    (SELECT max(seq) FROM release_history WHERE project_id = NEW.project_id), 0
  )
BEGIN
  SELECT RAISE(ABORT, 'production_pointers: the pointer must equal the latest release_history row');
END;

-- The pointer is derived from the history: appending a row is the only way to move it.
CREATE TRIGGER release_history_create_pointer
AFTER INSERT ON release_history
WHEN NOT EXISTS (SELECT 1 FROM production_pointers WHERE project_id = NEW.project_id)
BEGIN
  INSERT INTO production_pointers (project_id, digest, history_seq, updated_at)
  VALUES (NEW.project_id, NEW.digest, NEW.seq, NEW.at);
END;

CREATE TRIGGER release_history_move_pointer
AFTER INSERT ON release_history
WHEN EXISTS (SELECT 1 FROM production_pointers WHERE project_id = NEW.project_id)
BEGIN
  UPDATE production_pointers
  SET digest = NEW.digest, history_seq = NEW.seq, updated_at = NEW.at
  WHERE project_id = NEW.project_id;
END;
`,
  },
  {
    id: "0004_api_tokens",
    sql: `
CREATE TABLE api_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  scope TEXT NOT NULL CHECK (scope IN ('admin', 'project')),
  project_id TEXT REFERENCES projects (id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK (
    (scope = 'admin' AND project_id IS NULL)
    OR (scope = 'project' AND project_id IS NOT NULL)
  )
) STRICT;

CREATE INDEX api_tokens_project ON api_tokens (project_id);

CREATE TRIGGER api_tokens_no_replace
BEFORE INSERT ON api_tokens
WHEN EXISTS (SELECT 1 FROM api_tokens WHERE token_hash = NEW.token_hash)
BEGIN
  SELECT RAISE(ABORT, 'api_tokens rows are never replaced');
END;

CREATE TRIGGER api_tokens_no_delete
BEFORE DELETE ON api_tokens
BEGIN
  SELECT RAISE(ABORT, 'api_tokens rows are never deleted');
END;

CREATE TRIGGER api_tokens_guard_update
BEFORE UPDATE ON api_tokens
WHEN OLD.revoked_at IS NOT NULL
  OR NEW.token_hash <> OLD.token_hash
  OR NEW.scope <> OLD.scope
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.created_at <> OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'api_tokens: only revocation may be recorded');
END;
`,
  },
  {
    id: "0005_project_auth",
    sql: `
CREATE TABLE project_auth (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('provisioning', 'ready', 'failed')),
  failure_reason TEXT CHECK (
    failure_reason IS NULL
    OR (length(failure_reason) BETWEEN 1 AND 100 AND failure_reason NOT GLOB '*[^a-z0-9_]*')
  ),
  db_name TEXT NOT NULL,
  owner_role TEXT NOT NULL,
  runtime_role TEXT NOT NULL,
  role_password_enc TEXT NOT NULL CHECK (length(role_password_enc) BETWEEN 8 AND 2048 AND substr(role_password_enc, 1, 5) = 'mfe1.'),
  secret_enc TEXT NOT NULL CHECK (length(secret_enc) BETWEEN 8 AND 2048 AND substr(secret_enc, 1, 5) = 'mfe1.'),
  secret_version INTEGER NOT NULL CHECK (secret_version >= 1),
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 0),
  config_version INTEGER NOT NULL CHECK (config_version >= 1),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK ((state = 'failed') = (failure_reason IS NOT NULL)),
  CHECK (state <> 'ready' OR schema_version >= 1),
  -- updated_at is only guaranteed not to precede created_at (the store also keeps it monotonic).
  -- Names derive only from the canonical project id: prj_<8>-<4>-<4>-<4>-<12 lowercase hex>.
  CHECK (
    length(project_id) = 40
    AND project_id GLOB 'prj_[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
  ),
  CHECK (db_name = 'mfa_' || replace(substr(project_id, 5), '-', '')),
  CHECK (owner_role = db_name || '_own'),
  CHECK (runtime_role = db_name || '_rt')
) STRICT;

-- Disabling never drops data: project_auth rows are never deleted, identity never moves, and
-- the version counters never decrease. (project_auth_providers rows may be removed: that is how
-- an agent unlinks a provider.)
CREATE TRIGGER project_auth_no_replace
BEFORE INSERT ON project_auth
WHEN EXISTS (SELECT 1 FROM project_auth WHERE project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'project_auth rows are never replaced');
END;

CREATE TRIGGER project_auth_no_delete
BEFORE DELETE ON project_auth
BEGIN
  SELECT RAISE(ABORT, 'project_auth rows are never deleted');
END;

CREATE TRIGGER project_auth_guard_update
BEFORE UPDATE ON project_auth
WHEN NEW.project_id <> OLD.project_id
  OR NEW.db_name <> OLD.db_name
  OR NEW.owner_role <> OLD.owner_role
  OR NEW.runtime_role <> OLD.runtime_role
  OR NEW.created_at <> OLD.created_at
  OR NEW.schema_version < OLD.schema_version
  OR NEW.config_version < OLD.config_version
  OR NEW.secret_version < OLD.secret_version
  OR NEW.key_version < OLD.key_version
BEGIN
  SELECT RAISE(ABORT, 'project_auth: identity is immutable and versions never decrease');
END;

CREATE TABLE project_auth_providers (
  project_id TEXT NOT NULL REFERENCES project_auth (project_id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 1 AND 512 AND instr(client_id, char(0)) = 0),
  client_secret_enc TEXT NOT NULL CHECK (
    length(client_secret_enc) BETWEEN 8 AND 4096 AND substr(client_secret_enc, 1, 5) = 'mfe1.'
  ),
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (project_id, provider)
) STRICT;
`,
  },
  {
    id: "0006_project_data",
    sql: `
CREATE TABLE project_data (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('provisioning', 'ready', 'failed')),
  failure_reason TEXT CHECK (
    failure_reason IS NULL
    OR (length(failure_reason) BETWEEN 1 AND 100 AND failure_reason NOT GLOB '*[^a-z0-9_]*')
  ),
  db_name TEXT NOT NULL,
  owner_role TEXT NOT NULL,
  app_role TEXT NOT NULL,
  anon_role TEXT NOT NULL,
  user_role TEXT NOT NULL,
  runtime_role TEXT NOT NULL,
  app_password_enc TEXT NOT NULL CHECK (length(app_password_enc) BETWEEN 8 AND 2048 AND substr(app_password_enc, 1, 5) = 'mfe1.'),
  rt_password_enc TEXT NOT NULL CHECK (length(rt_password_enc) BETWEEN 8 AND 2048 AND substr(rt_password_enc, 1, 5) = 'mfe1.'),
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 0),
  config_version INTEGER NOT NULL CHECK (config_version >= 1),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK ((state = 'failed') = (failure_reason IS NOT NULL)),
  CHECK (state <> 'ready' OR schema_version >= 1),
  -- updated_at is only guaranteed not to precede created_at (the store also keeps it monotonic).
  -- Names derive only from the canonical project id: prj_<8>-<4>-<4>-<4>-<12 lowercase hex>.
  CHECK (
    length(project_id) = 40
    AND project_id GLOB 'prj_[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
  ),
  CHECK (db_name = 'mfd_' || replace(substr(project_id, 5), '-', '')),
  CHECK (owner_role = db_name || '_own'),
  CHECK (app_role = db_name || '_app'),
  CHECK (anon_role = db_name || '_anon'),
  CHECK (user_role = db_name || '_user'),
  CHECK (runtime_role = db_name || '_rt')
) STRICT;

-- Disabling never drops data: project_data rows are never deleted, identity never moves, and the
-- version counters never decrease.
CREATE TRIGGER project_data_no_replace
BEFORE INSERT ON project_data
WHEN EXISTS (SELECT 1 FROM project_data WHERE project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'project_data rows are never replaced');
END;

CREATE TRIGGER project_data_no_delete
BEFORE DELETE ON project_data
BEGIN
  SELECT RAISE(ABORT, 'project_data rows are never deleted');
END;

CREATE TRIGGER project_data_guard_update
BEFORE UPDATE ON project_data
WHEN NEW.project_id <> OLD.project_id
  OR NEW.db_name <> OLD.db_name
  OR NEW.owner_role <> OLD.owner_role
  OR NEW.app_role <> OLD.app_role
  OR NEW.anon_role <> OLD.anon_role
  OR NEW.user_role <> OLD.user_role
  OR NEW.runtime_role <> OLD.runtime_role
  OR NEW.created_at <> OLD.created_at
  OR NEW.schema_version < OLD.schema_version
  OR NEW.config_version < OLD.config_version
  OR NEW.key_version < OLD.key_version
BEGIN
  SELECT RAISE(ABORT, 'project_data: identity is immutable and versions never decrease');
END;
`,
  },
  {
    id: "0007_project_data_hold",
    // Appended (0000-0006 are untouched). Records why a project's Data is held out of service after a
    // refused re-drive (docs/data.md, "Requirements for Block 2", item 6). NULL means no hold. ADD COLUMN
    // keeps every existing row, its rowid and the three project_data triggers as they are; the new
    // column is mutable on purpose (the identity/version guard does not name it).
    sql: `
ALTER TABLE project_data ADD COLUMN hold_reason TEXT CHECK (
  hold_reason IS NULL OR hold_reason IN ('preexisting_state_unsafe', 'admin_role_unsafe')
);
`,
  },
  {
    id: "0008_mcp_oauth",
    // Appended (0000-0007 are untouched). OAuth 2.1 authorization-server state for the remote MCP
    // endpoint: dynamically registered clients, operator-approved grants, hashed access/refresh tokens
    // and an append-only audit log. Secrets are only ever stored as SHA-256 hex. Times are epoch
    // milliseconds. oauth_prune_gate is a one-row switch: the store arms it with its own clock inside
    // the transaction that deletes expired tokens and disarms it (now = 0) before committing, so the
    // delete trigger can judge "expired" by the store's clock rather than the wall clock.
    sql: `
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY NOT NULL CHECK (
    length(client_id) = 26 AND substr(client_id, 1, 4) = 'mfc_'
    AND substr(client_id, 5) NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  auth_method TEXT NOT NULL CHECK (auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  secret_hash TEXT CHECK (secret_hash IS NULL OR (length(secret_hash) = 64 AND secret_hash NOT GLOB '*[^0-9a-f]*')),
  client_name TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 100 AND instr(client_name, char(0)) = 0),
  redirect_uris TEXT NOT NULL CHECK (
    length(redirect_uris) <= 10000
    AND json_valid(redirect_uris)
    AND json_type(redirect_uris) = 'array'
    AND json_array_length(redirect_uris) BETWEEN 1 AND 5
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  approved_at INTEGER CHECK (approved_at IS NULL OR approved_at >= created_at),
  last_used_at INTEGER CHECK (last_used_at IS NULL OR last_used_at >= created_at),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK ((auth_method = 'none') = (secret_hash IS NULL))
) STRICT;

CREATE TRIGGER oauth_clients_no_replace
BEFORE INSERT ON oauth_clients
WHEN EXISTS (SELECT 1 FROM oauth_clients WHERE client_id = NEW.client_id)
BEGIN
  SELECT RAISE(ABORT, 'oauth_clients rows are never replaced');
END;

CREATE TRIGGER oauth_clients_guard_insert
BEFORE INSERT ON oauth_clients
WHEN NEW.approved_at IS NOT NULL
  OR NEW.last_used_at IS NOT NULL
  OR NEW.revoked_at IS NOT NULL
  OR CASE
    WHEN json_valid(NEW.redirect_uris) AND json_type(NEW.redirect_uris) = 'array' THEN EXISTS (
      SELECT 1 FROM json_each(NEW.redirect_uris)
      WHERE type <> 'text' OR length(value) NOT BETWEEN 1 AND 2048 OR instr(value, char(0)) > 0
    )
    ELSE 0
  END
BEGIN
  SELECT RAISE(ABORT, 'oauth_clients: a client starts unapproved with only text redirect URIs');
END;

CREATE TRIGGER oauth_clients_guard_update
BEFORE UPDATE ON oauth_clients
WHEN OLD.revoked_at IS NOT NULL
  OR NEW.client_id <> OLD.client_id
  OR NEW.auth_method <> OLD.auth_method
  OR NEW.secret_hash IS NOT OLD.secret_hash
  OR NEW.client_name <> OLD.client_name
  OR NEW.redirect_uris <> OLD.redirect_uris
  OR NEW.created_at <> OLD.created_at
  OR (OLD.approved_at IS NOT NULL AND NEW.approved_at IS NOT OLD.approved_at)
  OR (OLD.last_used_at IS NOT NULL AND (NEW.last_used_at IS NULL OR NEW.last_used_at < OLD.last_used_at))
BEGIN
  SELECT RAISE(ABORT, 'oauth_clients: identity is immutable and revocation is terminal');
END;

CREATE TRIGGER oauth_clients_guard_delete
BEFORE DELETE ON oauth_clients
WHEN OLD.approved_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'oauth_clients: only unapproved clients may be deleted');
END;

CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY NOT NULL CHECK (
    length(id) = 26 AND substr(id, 1, 4) = 'mfg_' AND substr(id, 5) NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE RESTRICT,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('admin', 'project')),
  project_id TEXT REFERENCES projects (id) ON DELETE RESTRICT,
  resource TEXT NOT NULL CHECK (length(resource) BETWEEN 1 AND 512 AND instr(resource, char(0)) = 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at AND expires_at - created_at <= 7776000000),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  revoke_reason TEXT CHECK (
    revoke_reason IS NULL
    OR revoke_reason IN ('operator', 'client', 'refresh_reuse', 'code_reuse', 'client_revoked')
  ),
  CHECK ((scope_kind = 'admin') = (project_id IS NULL)),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
) STRICT;

CREATE INDEX oauth_grants_client ON oauth_grants (client_id);
CREATE INDEX oauth_grants_project ON oauth_grants (project_id);

CREATE TRIGGER oauth_grants_no_replace
BEFORE INSERT ON oauth_grants
WHEN EXISTS (SELECT 1 FROM oauth_grants WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'oauth_grants rows are never replaced');
END;

CREATE TRIGGER oauth_grants_guard_insert
BEFORE INSERT ON oauth_grants
WHEN NEW.revoked_at IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM oauth_clients
    WHERE client_id = NEW.client_id AND approved_at IS NOT NULL AND revoked_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'oauth_grants: a grant needs an approved, unrevoked client and starts unrevoked');
END;

CREATE TRIGGER oauth_grants_guard_update
BEFORE UPDATE ON oauth_grants
WHEN OLD.revoked_at IS NOT NULL
  OR NEW.revoked_at IS NULL
  OR NEW.id <> OLD.id
  OR NEW.client_id <> OLD.client_id
  OR NEW.scope_kind <> OLD.scope_kind
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.resource <> OLD.resource
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'oauth_grants: only revocation may be recorded');
END;

CREATE TRIGGER oauth_grants_no_delete
BEFORE DELETE ON oauth_grants
BEGIN
  SELECT RAISE(ABORT, 'oauth_grants rows are never deleted');
END;

CREATE TABLE oauth_prune_gate (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  now INTEGER NOT NULL CHECK (now >= 0)
) STRICT;

INSERT INTO oauth_prune_gate (id, now) VALUES (1, 0);

CREATE TRIGGER oauth_prune_gate_no_insert
BEFORE INSERT ON oauth_prune_gate
BEGIN
  SELECT RAISE(ABORT, 'oauth_prune_gate has exactly one row');
END;

CREATE TRIGGER oauth_prune_gate_no_delete
BEFORE DELETE ON oauth_prune_gate
BEGIN
  SELECT RAISE(ABORT, 'oauth_prune_gate has exactly one row');
END;

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  grant_id TEXT NOT NULL REFERENCES oauth_grants (id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  used_at INTEGER CHECK (used_at IS NULL OR used_at >= created_at),
  CHECK (used_at IS NULL OR kind = 'refresh')
) STRICT;

CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_expires ON oauth_tokens (expires_at);

CREATE TRIGGER oauth_tokens_no_replace
BEFORE INSERT ON oauth_tokens
WHEN EXISTS (SELECT 1 FROM oauth_tokens WHERE token_hash = NEW.token_hash)
BEGIN
  SELECT RAISE(ABORT, 'oauth_tokens rows are never replaced');
END;

CREATE TRIGGER oauth_tokens_guard_insert
BEFORE INSERT ON oauth_tokens
WHEN NEW.used_at IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM oauth_grants g
    WHERE g.id = NEW.grant_id AND g.revoked_at IS NULL AND NEW.expires_at <= g.expires_at
  )
BEGIN
  SELECT RAISE(ABORT, 'oauth_tokens: a token needs an unrevoked grant, never outlives it and starts unused');
END;

CREATE TRIGGER oauth_tokens_guard_update
BEFORE UPDATE ON oauth_tokens
WHEN OLD.used_at IS NOT NULL
  OR NEW.used_at IS NULL
  OR OLD.kind <> 'refresh'
  OR NEW.token_hash <> OLD.token_hash
  OR NEW.grant_id <> OLD.grant_id
  OR NEW.kind <> OLD.kind
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'oauth_tokens: only the one-time use of a refresh token may be recorded');
END;

CREATE TRIGGER oauth_tokens_guard_delete
BEFORE DELETE ON oauth_tokens
WHEN OLD.expires_at > (SELECT now FROM oauth_prune_gate WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'oauth_tokens: only expired tokens may be deleted');
END;

CREATE TABLE oauth_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  at INTEGER NOT NULL CHECK (at >= 0),
  event TEXT NOT NULL CHECK (event IN (
    'client_registered', 'client_pruned', 'consent_granted', 'consent_denied', 'login_failed',
    'lockout', 'token_issued', 'token_refreshed', 'refresh_reuse', 'code_reuse',
    'grant_revoked', 'client_revoked'
  )),
  -- No foreign keys: an unapproved client may be pruned and its audit rows must outlive it.
  client_id TEXT CHECK (client_id IS NULL OR (length(client_id) = 26 AND substr(client_id, 1, 4) = 'mfc_')),
  grant_id TEXT CHECK (grant_id IS NULL OR (length(grant_id) = 26 AND substr(grant_id, 1, 4) = 'mfg_')),
  ip_bucket TEXT CHECK (ip_bucket IS NULL OR (length(ip_bucket) BETWEEN 1 AND 64 AND instr(ip_bucket, char(0)) = 0))
) STRICT;

CREATE INDEX oauth_audit_at ON oauth_audit (at);

CREATE TRIGGER oauth_audit_no_replace
BEFORE INSERT ON oauth_audit
WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM oauth_audit WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;

CREATE TRIGGER oauth_audit_no_update
BEFORE UPDATE ON oauth_audit
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;

CREATE TRIGGER oauth_audit_no_delete
BEFORE DELETE ON oauth_audit
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;
`,
  },
  {
    id: "0009_oauth_hardening",
    // Appended (0000-0008 are untouched). Two changes to the remote MCP OAuth state:
    //  1. oauth_clients.grant_types: the grant types a client registered (default: authorization_code and
    //     refresh_token, which is what an omitted value means). Immutable once set, like the rest of a
    //     client's identity; refresh tokens are issued and accepted only for clients that registered it.
    //  2. oauth_audit gets the 'unlock' event (an operator clearing the login lockout), which the startup
    //     replay of the lockout state must see. SQLite cannot alter a CHECK, so the table is rebuilt: same
    //     columns, same ids (the AUTOINCREMENT sequence continues), same append-only triggers.
    sql: `
ALTER TABLE oauth_clients ADD COLUMN grant_types TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]' CHECK (
  json_valid(grant_types)
  AND json_type(grant_types) = 'array'
  AND json_array_length(grant_types) BETWEEN 1 AND 2
);

CREATE TRIGGER oauth_clients_grant_types_guard_insert
BEFORE INSERT ON oauth_clients
WHEN CASE
  WHEN json_valid(NEW.grant_types) AND json_type(NEW.grant_types) = 'array' THEN (
    EXISTS (
      SELECT 1 FROM json_each(NEW.grant_types)
      WHERE type <> 'text' OR value NOT IN ('authorization_code', 'refresh_token')
    )
    OR NOT EXISTS (SELECT 1 FROM json_each(NEW.grant_types) WHERE value = 'authorization_code')
    OR (SELECT count(DISTINCT value) FROM json_each(NEW.grant_types)) <> json_array_length(NEW.grant_types)
  )
  ELSE 0
END
BEGIN
  SELECT RAISE(ABORT, 'oauth_clients: grant_types must be authorization_code, optionally with refresh_token');
END;

CREATE TRIGGER oauth_clients_grant_types_guard_update
BEFORE UPDATE ON oauth_clients
WHEN NEW.grant_types <> OLD.grant_types
BEGIN
  SELECT RAISE(ABORT, 'oauth_clients: grant_types is immutable');
END;

CREATE TABLE oauth_audit_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  at INTEGER NOT NULL CHECK (at >= 0),
  event TEXT NOT NULL CHECK (event IN (
    'client_registered', 'client_pruned', 'consent_granted', 'consent_denied', 'login_failed',
    'lockout', 'token_issued', 'token_refreshed', 'refresh_reuse', 'code_reuse',
    'grant_revoked', 'client_revoked', 'unlock'
  )),
  client_id TEXT CHECK (client_id IS NULL OR (length(client_id) = 26 AND substr(client_id, 1, 4) = 'mfc_')),
  grant_id TEXT CHECK (grant_id IS NULL OR (length(grant_id) = 26 AND substr(grant_id, 1, 4) = 'mfg_')),
  ip_bucket TEXT CHECK (ip_bucket IS NULL OR (length(ip_bucket) BETWEEN 1 AND 64 AND instr(ip_bucket, char(0)) = 0))
) STRICT;

INSERT INTO oauth_audit_v2 (id, at, event, client_id, grant_id, ip_bucket)
SELECT id, at, event, client_id, grant_id, ip_bucket FROM oauth_audit ORDER BY id;

DROP TABLE oauth_audit;
ALTER TABLE oauth_audit_v2 RENAME TO oauth_audit;

CREATE INDEX oauth_audit_at ON oauth_audit (at);

CREATE TRIGGER oauth_audit_no_replace
BEFORE INSERT ON oauth_audit
WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM oauth_audit WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;

CREATE TRIGGER oauth_audit_no_update
BEFORE UPDATE ON oauth_audit
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;

CREATE TRIGGER oauth_audit_no_delete
BEFORE DELETE ON oauth_audit
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;
`,
  },
  {
    id: "0010_artifact_runtimes",
    // Appended (0000-0009 are untouched). The validated runtime descriptor of a dynamic artifact
    // (ADR 0012), one row per (project, artifact digest). It is derived data: the artifact's own
    // .manyforge/runtime.json is the source of truth and a missing row is rebuilt from it. The row is
    // immutable (an artifact never changes) and is never replaced or deleted; image_ref records the
    // catalog image the alias meant when the artifact was accepted.
    sql: `
CREATE TABLE artifact_runtimes (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  kind TEXT NOT NULL CHECK (kind IN ('astro-ssr', 'elysia')),
  runtime_alias TEXT NOT NULL CHECK (length(runtime_alias) BETWEEN 1 AND 64),
  image_ref TEXT NOT NULL CHECK (length(image_ref) BETWEEN 1 AND 512),
  entry TEXT NOT NULL CHECK (length(entry) BETWEEN 1 AND 512),
  port INTEGER NOT NULL CHECK (port BETWEEN 1024 AND 65535),
  health_path TEXT NOT NULL CHECK (length(health_path) BETWEEN 1 AND 256 AND substr(health_path, 1, 1) = '/'),
  health_timeout_s INTEGER NOT NULL CHECK (health_timeout_s BETWEEN 5 AND 120),
  env_required TEXT NOT NULL CHECK (
    json_valid(env_required) AND json_type(env_required) = 'array' AND json_array_length(env_required) <= 64
  ),
  env_optional TEXT NOT NULL CHECK (
    json_valid(env_optional) AND json_type(env_optional) = 'array' AND json_array_length(env_optional) <= 64
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (project_id, digest)
) STRICT;

CREATE TRIGGER artifact_runtimes_no_replace
BEFORE INSERT ON artifact_runtimes
WHEN EXISTS (SELECT 1 FROM artifact_runtimes WHERE project_id = NEW.project_id AND digest = NEW.digest)
BEGIN
  SELECT RAISE(ABORT, 'artifact_runtimes rows are immutable and never replaced');
END;

CREATE TRIGGER artifact_runtimes_no_update
BEFORE UPDATE ON artifact_runtimes
BEGIN
  SELECT RAISE(ABORT, 'artifact_runtimes rows are immutable');
END;

CREATE TRIGGER artifact_runtimes_no_delete
BEFORE DELETE ON artifact_runtimes
BEGIN
  SELECT RAISE(ABORT, 'artifact_runtimes rows are immutable and never deleted');
END;
`,
  },
  {
    id: "0011_project_env",
    // Appended (0000-0010 are untouched). Per-project environment values for dynamic hosting (ADR 0012), kept
    // per scope (preview, production). Each revision is a complete snapshot of the scope's variables, and a
    // revision is never changed: revision numbers of a (project, scope) are exactly 1, 2, 3, ... in order, and
    // values can only be added to the newest revision. Values are stored only as AES-256-GCM envelopes
    // ('mfe1.<key version>.<...>') whose AAD binds project, scope, name, revision and key version; the database
    // never sees a plaintext value. Old revisions can be deleted only through project_env_prune_gate: the store
    // arms the gate for one (project, scope) and a first revision to keep inside the transaction that deletes,
    // then disarms it; even armed, the newest revision can never be deleted. (Rollouts will later protect the
    // revisions they reference; until then only the newest is protected.)
    sql: `
CREATE TABLE project_env_revisions (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN ('preview', 'production')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (project_id, scope, revision)
) STRICT;

CREATE TABLE project_env_values (
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('preview', 'production')),
  revision INTEGER NOT NULL,
  name TEXT NOT NULL CHECK (
    length(name) BETWEEN 1 AND 128
    AND name NOT GLOB '*[^A-Z0-9_]*'
    AND substr(name, 1, 1) NOT GLOB '[0-9]'
    AND name NOT IN ('PORT', 'HOST', 'NODE_ENV')
    AND name NOT GLOB 'MANYFORGE_*'
  ),
  -- A 32 KiB value is about 43.8 KB as an envelope; the ceiling only stops absurd rows.
  value_enc TEXT NOT NULL CHECK (substr(value_enc, 1, 5) = 'mfe1.' AND length(value_enc) <= 45000),
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  PRIMARY KEY (project_id, scope, revision, name),
  FOREIGN KEY (project_id, scope, revision) REFERENCES project_env_revisions (project_id, scope, revision) ON DELETE RESTRICT
) STRICT;

CREATE TABLE project_env_prune_gate (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('', 'preview', 'production')),
  keep_from INTEGER NOT NULL CHECK (keep_from >= 0)
) STRICT;

INSERT INTO project_env_prune_gate (id, project_id, scope, keep_from) VALUES (1, '', '', 0);

CREATE TRIGGER project_env_prune_gate_no_insert
BEFORE INSERT ON project_env_prune_gate
BEGIN
  SELECT RAISE(ABORT, 'project_env_prune_gate has exactly one row');
END;

CREATE TRIGGER project_env_prune_gate_no_delete
BEFORE DELETE ON project_env_prune_gate
BEGIN
  SELECT RAISE(ABORT, 'project_env_prune_gate has exactly one row');
END;

CREATE TRIGGER project_env_revisions_next_only
BEFORE INSERT ON project_env_revisions
WHEN NEW.revision <> COALESCE(
  (SELECT max(revision) FROM project_env_revisions WHERE project_id = NEW.project_id AND scope = NEW.scope), 0
) + 1
BEGIN
  SELECT RAISE(ABORT, 'project_env_revisions: a revision must be the next revision of its scope');
END;

CREATE TRIGGER project_env_revisions_no_update
BEFORE UPDATE ON project_env_revisions
BEGIN
  SELECT RAISE(ABORT, 'project_env_revisions is append-only');
END;

CREATE TRIGGER project_env_revisions_guard_delete
BEFORE DELETE ON project_env_revisions
WHEN OLD.revision >= (SELECT max(revision) FROM project_env_revisions WHERE project_id = OLD.project_id AND scope = OLD.scope)
BEGIN
  SELECT RAISE(ABORT, 'project_env_revisions: the newest revision is never deleted');
END;

CREATE TRIGGER project_env_revisions_gate_delete
BEFORE DELETE ON project_env_revisions
WHEN NOT EXISTS (
  SELECT 1 FROM project_env_prune_gate
  WHERE id = 1 AND project_id = OLD.project_id AND scope = OLD.scope AND OLD.revision < keep_from
)
BEGIN
  SELECT RAISE(ABORT, 'project_env_revisions: deletion only through the prune gate');
END;

CREATE TRIGGER project_env_values_newest_only
BEFORE INSERT ON project_env_values
WHEN NEW.revision <> COALESCE(
  (SELECT max(revision) FROM project_env_revisions WHERE project_id = NEW.project_id AND scope = NEW.scope), 0
)
BEGIN
  SELECT RAISE(ABORT, 'project_env_values: values are added only to the newest revision');
END;

CREATE TRIGGER project_env_values_max_names
BEFORE INSERT ON project_env_values
WHEN (
  SELECT count(*) FROM project_env_values
  WHERE project_id = NEW.project_id AND scope = NEW.scope AND revision = NEW.revision
) >= 64
BEGIN
  SELECT RAISE(ABORT, 'project_env_values: at most 64 variables per revision');
END;

CREATE TRIGGER project_env_values_no_update
BEFORE UPDATE ON project_env_values
BEGIN
  SELECT RAISE(ABORT, 'project_env_values is append-only');
END;

CREATE TRIGGER project_env_values_guard_delete
BEFORE DELETE ON project_env_values
WHEN OLD.revision >= (SELECT max(revision) FROM project_env_revisions WHERE project_id = OLD.project_id AND scope = OLD.scope)
BEGIN
  SELECT RAISE(ABORT, 'project_env_values: the newest revision is never deleted');
END;

CREATE TRIGGER project_env_values_gate_delete
BEFORE DELETE ON project_env_values
WHEN NOT EXISTS (
  SELECT 1 FROM project_env_prune_gate
  WHERE id = 1 AND project_id = OLD.project_id AND scope = OLD.scope AND OLD.revision < keep_from
)
BEGIN
  SELECT RAISE(ABORT, 'project_env_values: deletion only through the prune gate');
END;
`,
  },
  {
    id: "0012_runtime_instances",
    // Appended (0000-0011 are untouched). The hosting supervisor's desired state for dynamic workloads (ADR 0012):
    // one row per instance (a microVM running one artifact digest with one environment revision). Instances are
    // never resumed: after a controller restart every unfinished row becomes 'lost' and is recreated from here.
    // A row is never deleted and its identity (project, kind, digest, preview, env revision, expiry) never
    // changes; only status, was_ready, failure_reason and updated_at move, and a terminal status is final.
    // runtime_instance_events is an append-only history. Times are epoch milliseconds.
    sql: `
CREATE TABLE runtime_instances (
  id TEXT PRIMARY KEY NOT NULL CHECK (substr(id, 1, 4) = 'rin_' AND length(id) BETWEEN 5 AND 40 AND substr(id, 5) NOT GLOB '*[^A-Za-z0-9_-]*'),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('production', 'preview')),
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  preview_id_hash TEXT CHECK (preview_id_hash IS NULL OR (length(preview_id_hash) = 64 AND preview_id_hash NOT GLOB '*[^0-9a-f]*')),
  -- The environment revision of the kind's scope (production for production, preview for preview); 0 = none set.
  env_revision INTEGER NOT NULL CHECK (env_revision >= 0),
  status TEXT NOT NULL CHECK (status IN ('provisioning', 'ready', 'restarting', 'draining', 'failed', 'lost', 'destroyed')),
  was_ready INTEGER NOT NULL DEFAULT 0 CHECK (was_ready IN (0, 1)),
  failure_reason TEXT CHECK (failure_reason IS NULL OR length(failure_reason) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  CHECK ((kind = 'preview') = (preview_id_hash IS NOT NULL)),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
) STRICT;

CREATE INDEX runtime_instances_project ON runtime_instances (project_id, kind, created_at);
CREATE INDEX runtime_instances_unfinished ON runtime_instances (status) WHERE status NOT IN ('failed', 'lost', 'destroyed');

CREATE TRIGGER runtime_instances_no_delete
BEFORE DELETE ON runtime_instances
BEGIN
  SELECT RAISE(ABORT, 'runtime_instances rows are never deleted');
END;

CREATE TRIGGER runtime_instances_guard_update
BEFORE UPDATE ON runtime_instances
WHEN NEW.id <> OLD.id
  OR NEW.project_id <> OLD.project_id
  OR NEW.kind <> OLD.kind
  OR NEW.digest <> OLD.digest
  OR NEW.preview_id_hash IS NOT OLD.preview_id_hash
  OR NEW.env_revision <> OLD.env_revision
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
  OR NEW.updated_at < OLD.updated_at
  OR OLD.status IN ('failed', 'lost', 'destroyed')
  OR (OLD.was_ready = 1 AND NEW.was_ready = 0)
BEGIN
  SELECT RAISE(ABORT, 'runtime_instances: identity is immutable and a terminal status is final');
END;

CREATE TABLE runtime_instance_events (
  instance_id TEXT NOT NULL REFERENCES runtime_instances (id) ON DELETE RESTRICT,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  at INTEGER NOT NULL CHECK (at >= 0),
  event TEXT NOT NULL CHECK (event IN (
    'created', 'ready', 'exited', 'restarting', 'health_failed', 'crashloop', 'fresh_vm',
    'failed', 'lost', 'evicted', 'expired', 'draining', 'destroyed'
  )),
  -- A fixed code or a number (an exit code), never tenant text.
  detail TEXT CHECK (detail IS NULL OR length(detail) <= 64),
  PRIMARY KEY (instance_id, seq)
) STRICT;

CREATE TRIGGER runtime_instance_events_no_replace
BEFORE INSERT ON runtime_instance_events
WHEN EXISTS (SELECT 1 FROM runtime_instance_events WHERE instance_id = NEW.instance_id AND seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, 'runtime_instance_events is append-only');
END;

CREATE TRIGGER runtime_instance_events_no_update
BEFORE UPDATE ON runtime_instance_events
BEGIN
  SELECT RAISE(ABORT, 'runtime_instance_events is append-only');
END;

CREATE TRIGGER runtime_instance_events_no_delete
BEFORE DELETE ON runtime_instance_events
BEGIN
  SELECT RAISE(ABORT, 'runtime_instance_events is append-only');
END;
`,
  },
  {
    id: "0013_runtime_rollouts",
    // Appended. Production rollouts (ADR 0012): the candidate instance is started and health-gated before the
    // release pointer moves; 'switched' is written in the same immediate transaction as the pointer move, so a
    // 'switched' rollout means the pointer moved and nothing else does. At most one unfinished rollout per
    // project (the partial unique index). Status only moves forward (starting -> candidate_ready -> switched ->
    // completed, or to failed from starting and candidate_ready); a switched rollout can no longer fail, because
    // the pointer has moved. runtime_rollout_events is append-only.
    //
    // It also pins environment revisions: project_env_revisions / project_env_values rows cannot be deleted
    // while a non-terminal instance or an unfinished rollout uses their revision, nor while they are the
    // revision of the project's last completed production rollout (what a restart recreates production from).
    sql: `
CREATE TABLE runtime_rollouts (
  id TEXT PRIMARY KEY NOT NULL CHECK (substr(id, 1, 4) = 'rol_' AND length(id) BETWEEN 5 AND 40 AND substr(id, 5) NOT GLOB '*[^A-Za-z0-9_-]*'),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('publish', 'rollback', 'env_change', 'recycle')),
  from_digest TEXT CHECK (from_digest IS NULL OR (length(from_digest) = 64 AND from_digest NOT GLOB '*[^0-9a-f]*')),
  target_digest TEXT NOT NULL CHECK (length(target_digest) = 64 AND target_digest NOT GLOB '*[^0-9a-f]*'),
  -- The production environment revision the candidate runs with (0 = none set).
  env_revision INTEGER NOT NULL CHECK (env_revision >= 0),
  status TEXT NOT NULL CHECK (status IN ('starting', 'candidate_ready', 'switched', 'completed', 'failed')),
  failure_reason TEXT CHECK (failure_reason IS NULL OR length(failure_reason) BETWEEN 1 AND 64),
  candidate_instance_id TEXT REFERENCES runtime_instances (id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX runtime_rollouts_one_unfinished
ON runtime_rollouts (project_id)
WHERE status IN ('starting', 'candidate_ready', 'switched');

CREATE INDEX runtime_rollouts_project ON runtime_rollouts (project_id, created_at);

CREATE TRIGGER runtime_rollouts_no_delete
BEFORE DELETE ON runtime_rollouts
BEGIN
  SELECT RAISE(ABORT, 'runtime_rollouts rows are never deleted');
END;

CREATE TRIGGER runtime_rollouts_guard_update
BEFORE UPDATE ON runtime_rollouts
WHEN NEW.id <> OLD.id
  OR NEW.project_id <> OLD.project_id
  OR NEW.kind <> OLD.kind
  OR NEW.from_digest IS NOT OLD.from_digest
  OR NEW.target_digest <> OLD.target_digest
  OR NEW.env_revision <> OLD.env_revision
  OR NEW.created_at <> OLD.created_at
  OR NEW.updated_at < OLD.updated_at
  OR (OLD.candidate_instance_id IS NOT NULL AND NEW.candidate_instance_id IS NOT OLD.candidate_instance_id)
  OR OLD.status IN ('completed', 'failed')
  OR NOT (
    NEW.status = OLD.status
    OR (OLD.status = 'starting' AND NEW.status IN ('candidate_ready', 'failed'))
    OR (OLD.status = 'candidate_ready' AND NEW.status IN ('switched', 'failed'))
    OR (OLD.status = 'switched' AND NEW.status = 'completed')
  )
BEGIN
  SELECT RAISE(ABORT, 'runtime_rollouts: identity is immutable and status only moves forward');
END;

CREATE TABLE runtime_rollout_events (
  rollout_id TEXT NOT NULL REFERENCES runtime_rollouts (id) ON DELETE RESTRICT,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  at INTEGER NOT NULL CHECK (at >= 0),
  event TEXT NOT NULL CHECK (event IN (
    'admitted', 'candidate_started', 'health_gate_passed', 'route_pending', 'switched',
    'promoted', 'drained', 'completed', 'failed'
  )),
  detail TEXT CHECK (detail IS NULL OR length(detail) <= 64),
  PRIMARY KEY (rollout_id, seq)
) STRICT;

CREATE TRIGGER runtime_rollout_events_no_replace
BEFORE INSERT ON runtime_rollout_events
WHEN EXISTS (SELECT 1 FROM runtime_rollout_events WHERE rollout_id = NEW.rollout_id AND seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, 'runtime_rollout_events is append-only');
END;

CREATE TRIGGER runtime_rollout_events_no_update
BEFORE UPDATE ON runtime_rollout_events
BEGIN
  SELECT RAISE(ABORT, 'runtime_rollout_events is append-only');
END;

CREATE TRIGGER runtime_rollout_events_no_delete
BEFORE DELETE ON runtime_rollout_events
BEGIN
  SELECT RAISE(ABORT, 'runtime_rollout_events is append-only');
END;

CREATE TRIGGER project_env_revisions_pinned
BEFORE DELETE ON project_env_revisions
WHEN EXISTS (
    SELECT 1 FROM runtime_instances
    WHERE project_id = OLD.project_id AND env_revision = OLD.revision
      AND kind = OLD.scope AND status NOT IN ('failed', 'lost', 'destroyed')
  )
  OR (OLD.scope = 'production' AND EXISTS (
    SELECT 1 FROM runtime_rollouts
    WHERE project_id = OLD.project_id AND env_revision = OLD.revision AND status IN ('starting', 'candidate_ready', 'switched')
  ))
  OR (OLD.scope = 'production' AND OLD.revision = (
    SELECT env_revision FROM runtime_rollouts
    WHERE project_id = OLD.project_id AND status = 'completed'
    ORDER BY created_at DESC, id DESC LIMIT 1
  ))
BEGIN
  SELECT RAISE(ABORT, 'project_env_revisions: a revision used by a live instance or rollout is pinned');
END;

CREATE TRIGGER project_env_values_pinned
BEFORE DELETE ON project_env_values
WHEN EXISTS (
    SELECT 1 FROM runtime_instances
    WHERE project_id = OLD.project_id AND env_revision = OLD.revision
      AND kind = OLD.scope AND status NOT IN ('failed', 'lost', 'destroyed')
  )
  OR (OLD.scope = 'production' AND EXISTS (
    SELECT 1 FROM runtime_rollouts
    WHERE project_id = OLD.project_id AND env_revision = OLD.revision AND status IN ('starting', 'candidate_ready', 'switched')
  ))
  OR (OLD.scope = 'production' AND OLD.revision = (
    SELECT env_revision FROM runtime_rollouts
    WHERE project_id = OLD.project_id AND status = 'completed'
    ORDER BY created_at DESC, id DESC LIMIT 1
  ))
BEGIN
  SELECT RAISE(ABORT, 'project_env_values: a revision used by a live instance or rollout is pinned');
END;
`,
  },
  {
    id: "0014_project_runtime",
    // Appended. Per-project runtime policy. egress is the network intent of the project's workloads: 'none' (the
    // default, also for a project without a row) or 'public_internet'. Only the supervisor's own admin path
    // changes it; the row is never deleted.
    sql: `
CREATE TABLE project_runtime (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  egress TEXT NOT NULL DEFAULT 'none' CHECK (egress IN ('none', 'public_internet')),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE TRIGGER project_runtime_no_delete
BEFORE DELETE ON project_runtime
BEGIN
  SELECT RAISE(ABORT, 'project_runtime rows are never deleted');
END;

CREATE TRIGGER project_runtime_guard_update
BEFORE UPDATE ON project_runtime
WHEN NEW.project_id <> OLD.project_id OR NEW.updated_at < OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'project_runtime: identity is immutable and time never goes back');
END;
`,
  },
  {
    id: "0015_project_domains",
    // Appended. Customer-owned host names for a project's production site (issue #15, ADR 0013). A row is a claim on a
    // host name and moves forward only: pending_verification -> verifying -> active, any of them -> failed -> removed.
    // Rows are never deleted: 'removed' is a tombstone, and provider cleanup of a failed or removed row is tracked by
    // cleanup_pending until the provider confirms. The three partial unique indexes carry the invariants that matter
    // under concurrency: one project holds a host name once, one project has one primary, and a host name belongs to at
    // most one project once its owner proved control (verifying or active). Any number of projects may still be
    // pending on the same name; the first proof wins and the others are failed by the store (claimed_elsewhere).
    sql: `
CREATE TABLE project_domains (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 40 AND substr(id, 1, 4) = 'dom_'),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  hostname TEXT NOT NULL CHECK (length(hostname) BETWEEN 4 AND 253 AND hostname = lower(hostname)),
  mode TEXT NOT NULL CHECK (mode IN ('serve', 'redirect')),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('pending_verification', 'verifying', 'active', 'failed', 'removed')),
  failure_reason TEXT CHECK (
    failure_reason IS NULL
    OR failure_reason IN ('verification_expired', 'activation_timeout', 'dns_moved', 'provider_blocked', 'claimed_elsewhere')
  ),
  txt_token TEXT NOT NULL CHECK (length(txt_token) = 32 AND txt_token NOT GLOB '*[^0-9a-f]*'),
  provider TEXT NOT NULL CHECK (provider IN ('cloudflare', 'caddy')),
  provider_hostname_id TEXT CHECK (provider_hostname_id IS NULL OR length(provider_hostname_id) BETWEEN 1 AND 128),
  provider_status TEXT CHECK (provider_status IS NULL OR (length(provider_status) BETWEEN 1 AND 40 AND provider_status NOT GLOB '*[^a-z0-9_]*')),
  ssl_status TEXT CHECK (ssl_status IS NULL OR (length(ssl_status) BETWEEN 1 AND 40 AND ssl_status NOT GLOB '*[^a-z0-9_]*')),
  cleanup_pending INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_pending IN (0, 1)),
  unhealthy_since INTEGER CHECK (unhealthy_since IS NULL OR unhealthy_since >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  verified_at INTEGER CHECK (verified_at IS NULL OR verified_at >= 0),
  activated_at INTEGER CHECK (activated_at IS NULL OR activated_at >= 0),
  last_checked_at INTEGER CHECK (last_checked_at IS NULL OR last_checked_at >= 0),
  next_check_at INTEGER CHECK (next_check_at IS NULL OR next_check_at >= 0),
  removed_at INTEGER CHECK (removed_at IS NULL OR removed_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  CHECK ((state = 'failed') = (failure_reason IS NOT NULL)),
  CHECK ((state = 'removed') = (removed_at IS NOT NULL)),
  CHECK (state NOT IN ('verifying', 'active') OR verified_at IS NOT NULL),
  CHECK (state <> 'active' OR activated_at IS NOT NULL),
  CHECK (is_primary = 0 OR mode = 'serve'),
  CHECK (is_primary = 0 OR state <> 'removed' AND state <> 'failed')
) STRICT;

CREATE UNIQUE INDEX project_domains_claim ON project_domains (hostname) WHERE state IN ('verifying', 'active');
CREATE UNIQUE INDEX project_domains_per_project ON project_domains (project_id, hostname) WHERE state <> 'removed';
CREATE UNIQUE INDEX project_domains_primary ON project_domains (project_id) WHERE is_primary = 1 AND state <> 'removed';
CREATE INDEX project_domains_due ON project_domains (next_check_at) WHERE state IN ('pending_verification', 'verifying', 'active') OR cleanup_pending = 1;
CREATE INDEX project_domains_by_project ON project_domains (project_id, created_at, id);

CREATE TRIGGER project_domains_no_delete
BEFORE DELETE ON project_domains
BEGIN
  SELECT RAISE(ABORT, 'project_domains rows are never deleted; removal is a tombstone');
END;

CREATE TRIGGER project_domains_guard_update
BEFORE UPDATE ON project_domains
WHEN NEW.id <> OLD.id
  OR NEW.project_id <> OLD.project_id
  OR NEW.hostname <> OLD.hostname
  OR NEW.txt_token <> OLD.txt_token
  OR NEW.provider <> OLD.provider
  OR NEW.created_at <> OLD.created_at
  OR (OLD.verified_at IS NOT NULL AND NEW.verified_at IS NOT OLD.verified_at)
  OR (OLD.removed_at IS NOT NULL AND NEW.removed_at IS NOT OLD.removed_at)
  OR NEW.updated_at < OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'project_domains: identity, token, provider, creation and verification times are immutable, and time never goes back');
END;

CREATE TRIGGER project_domains_guard_state
BEFORE UPDATE OF state ON project_domains
WHEN NEW.state <> OLD.state
  AND NOT (
    (OLD.state = 'pending_verification' AND NEW.state IN ('verifying', 'failed', 'removed'))
    OR (OLD.state = 'verifying' AND NEW.state IN ('active', 'failed', 'removed'))
    OR (OLD.state = 'active' AND NEW.state IN ('failed', 'removed'))
    OR (OLD.state = 'failed' AND NEW.state = 'removed')
  )
BEGIN
  SELECT RAISE(ABORT, 'project_domains: this state change is not allowed (removed is terminal, states only move forward)');
END;
`,
  },
  {
    id: "0016_release_source",
    // Appended. How a history entry got past the "publish only previewed digests" rule: 'preview' (the default, and the
    // value of every existing row) or 'direct' (the preview requirement was skipped on request; ADR 0007 amendment).
    // release_history stays append-only: the column is set by the INSERT and the existing no-update trigger covers it.
    sql: `
ALTER TABLE release_history ADD COLUMN source TEXT NOT NULL DEFAULT 'preview' CHECK (source IN ('preview', 'direct'));
`,
  },
  {
    id: "0017_preview_slugs_and_access_codes",
    // Appended (0000-0016 are untouched). Short preview ids, optional slugs and short `?k=` access codes.
    //
    // `previews` is rebuilt so a slug can be REUSED: the preview id (a slug, a 12-char short id, or a legacy 32-hex id)
    // is still stored only as its SHA-256 (`id_hash`), but `id_hash` is no longer the primary key. When a slug-based
    // preview is deleted or expired, its `id_hash` (sha256 of the slug) may be inserted again. At most one LIVE row ever
    // holds a given `id_hash` (the store enforces live-slug uniqueness with a checked transaction inside the same
    // immediate transaction that inserts; generated ids are random and never reused), and the rowid-based `id` gives
    // `preview_access_codes` a stable, unique foreign-key target. A partial unique index cannot express "unique among
    // live previews" because expiry is time-dependent, so the checked transaction is the enforcer, exactly as the
    // owner-approved spec allows.
    //
    // `preview_access_codes` holds the short access codes issued for a preview. Only the code's SHA-256 is stored, bound
    // to the preview row; a code expires with the preview and is revoked (soft) by `revoke-access`. Rows are never
    // deleted or replaced and only revocation may be recorded.
    sql: `
CREATE TABLE previews_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_hash TEXT NOT NULL CHECK (length(id_hash) = 64 AND id_hash NOT GLOB '*[^0-9a-f]*'),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at >= 0),
  slug TEXT CHECK (
    slug IS NULL OR (
      length(slug) BETWEEN 1 AND 40
      AND slug NOT GLOB '*[^a-z0-9-]*'
      AND substr(slug, 1, 1) <> '-'
      AND substr(slug, -1, 1) <> '-'
      AND instr(slug, '--') = 0
    )
  ),
  CHECK (expires_at > created_at AND expires_at - created_at <= 604800000),
  CHECK (expires_at - created_at >= 1000),
  CHECK (deleted_at IS NULL OR deleted_at >= created_at)
) STRICT;

INSERT INTO previews_v2 (id_hash, project_id, digest, created_at, expires_at, deleted_at)
  SELECT id_hash, project_id, digest, created_at, expires_at, deleted_at FROM previews ORDER BY rowid;

DROP TABLE previews;
ALTER TABLE previews_v2 RENAME TO previews;

CREATE INDEX previews_artifact ON previews (project_id, digest);
CREATE INDEX previews_id_hash ON previews (id_hash);
CREATE INDEX previews_slug ON previews (slug) WHERE slug IS NOT NULL;

CREATE TRIGGER previews_no_replace
BEFORE INSERT ON previews
WHEN EXISTS (
  SELECT 1 FROM previews
  WHERE id_hash = NEW.id_hash
    AND deleted_at IS NULL
    AND expires_at > NEW.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'previews: a live id cannot be replaced');
END;

CREATE TRIGGER previews_no_delete
BEFORE DELETE ON previews
BEGIN
  SELECT RAISE(ABORT, 'previews rows are never deleted');
END;

CREATE TRIGGER previews_guard_update
BEFORE UPDATE ON previews
WHEN OLD.deleted_at IS NOT NULL
  OR NEW.id <> OLD.id
  OR NEW.id_hash <> OLD.id_hash
  OR NEW.project_id <> OLD.project_id
  OR NEW.digest <> OLD.digest
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
  OR NEW.slug IS NOT OLD.slug
BEGIN
  SELECT RAISE(ABORT, 'previews: only deletion may be recorded');
END;

CREATE TABLE preview_access_codes (
  code_hash TEXT PRIMARY KEY NOT NULL CHECK (length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'),
  preview_id INTEGER NOT NULL REFERENCES previews (id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at)
) STRICT;

CREATE INDEX preview_access_codes_preview ON preview_access_codes (preview_id);

CREATE TRIGGER preview_access_codes_no_replace
BEFORE INSERT ON preview_access_codes
WHEN EXISTS (SELECT 1 FROM preview_access_codes WHERE code_hash = NEW.code_hash)
BEGIN
  SELECT RAISE(ABORT, 'preview_access_codes rows are never replaced');
END;

CREATE TRIGGER preview_access_codes_no_delete
BEFORE DELETE ON preview_access_codes
BEGIN
  SELECT RAISE(ABORT, 'preview_access_codes rows are never deleted');
END;

CREATE TRIGGER preview_access_codes_guard_update
BEFORE UPDATE ON preview_access_codes
WHEN OLD.revoked_at IS NOT NULL
  OR NEW.code_hash <> OLD.code_hash
  OR NEW.preview_id <> OLD.preview_id
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
  OR NEW.revoked_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'preview_access_codes: only revocation may be recorded');
END;
`,
  },
  {
    id: "0018_project_app_databases",
    // Appended. Per-project PostgreSQL databases for dynamic workloads (ADR 0014): one row per project and scope, `production` for
    // `mfp_<h>` and `preview` for `mfp_<h>_pv` (the role of each carries the database's name). The row is the *intent*: it exists, with its
    // sealed password, before PostgreSQL is touched, and the provisioner converges the server to it. Rows are never deleted (`deleted_at` is a
    // tombstone that nothing writes yet: there is no DELETE route), identity never moves, `secret_version` only grows and moves whenever the
    // password does, and `failure_reason` is one of a fixed list of codes (never a message). `size_bytes` is what the quota watcher last measured.
    sql: `
CREATE TABLE project_app_databases (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN ('production', 'preview')),
  db_name TEXT NOT NULL,
  role_name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('provisioning', 'ready', 'failed', 'suspended')),
  failure_reason TEXT CHECK (
    failure_reason IS NULL
    OR failure_reason IN (
      'postgres_unreachable', 'secrets_unreadable', 'roles_failed', 'database_failed', 'database_grants_failed',
      'settings_failed', 'login_probe_failed', 'preexisting_state_unsafe', 'finalize_failed'
    )
  ),
  password_enc TEXT NOT NULL CHECK (length(password_enc) BETWEEN 8 AND 2048 AND substr(password_enc, 1, 5) = 'mfe1.'),
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  secret_version INTEGER NOT NULL CHECK (secret_version >= 1),
  size_bytes INTEGER CHECK (size_bytes IS NULL OR size_bytes >= 0),
  size_checked_at INTEGER CHECK (size_checked_at IS NULL OR size_checked_at >= 0),
  quota_bytes INTEGER NOT NULL CHECK (quota_bytes >= 1048576),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at >= created_at),
  PRIMARY KEY (project_id, scope),
  CHECK ((state = 'failed') = (failure_reason IS NOT NULL)),
  CHECK ((size_bytes IS NULL) = (size_checked_at IS NULL)),
  -- Names derive only from the canonical project id: prj_<8>-<4>-<4>-<4>-<12 lowercase hex>.
  CHECK (
    length(project_id) = 40
    AND project_id GLOB 'prj_[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
  ),
  CHECK (db_name = 'mfp_' || replace(substr(project_id, 5), '-', '') || (CASE scope WHEN 'preview' THEN '_pv' ELSE '' END)),
  CHECK (role_name = db_name)
) STRICT;

CREATE INDEX project_app_databases_pending ON project_app_databases (state) WHERE state IN ('provisioning', 'failed') AND deleted_at IS NULL;

CREATE TRIGGER project_app_databases_no_delete
BEFORE DELETE ON project_app_databases
BEGIN
  SELECT RAISE(ABORT, 'project_app_databases rows are never deleted');
END;

CREATE TRIGGER project_app_databases_guard_update
BEFORE UPDATE ON project_app_databases
WHEN NEW.project_id <> OLD.project_id
  OR NEW.scope <> OLD.scope
  OR NEW.db_name <> OLD.db_name
  OR NEW.role_name <> OLD.role_name
  OR NEW.created_at <> OLD.created_at
  OR NEW.updated_at < OLD.updated_at
  OR NEW.secret_version < OLD.secret_version
  OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NOT OLD.deleted_at)
  -- A new sealed password under the same key is a new secret: its version must move. (Re-sealing under a new key keeps the plaintext and
  -- the version.)
  OR (NEW.password_enc <> OLD.password_enc AND NEW.key_version = OLD.key_version AND NEW.secret_version <= OLD.secret_version)
BEGIN
  SELECT RAISE(ABORT, 'project_app_databases: identity is immutable, time and secret_version never go back, and a new password moves secret_version');
END;

CREATE TRIGGER project_app_databases_guard_state
BEFORE UPDATE OF state ON project_app_databases
WHEN NEW.state <> OLD.state
  AND NOT (
    (OLD.state = 'provisioning' AND NEW.state IN ('ready', 'failed'))
    OR (OLD.state = 'failed' AND NEW.state = 'provisioning')
    OR (OLD.state = 'ready' AND NEW.state IN ('provisioning', 'suspended'))
    OR (OLD.state = 'suspended' AND NEW.state IN ('ready', 'provisioning'))
  )
BEGIN
  SELECT RAISE(ABORT, 'project_app_databases: this state change is not allowed');
END;
`,
  },

  {
    id: "0019_app_database_quota_suspension",
    // Quota closure is durable intent independent of provisioning lifecycle state. Existing suspended rows are quota suspensions.
    sql: `
ALTER TABLE project_app_databases
  ADD COLUMN quota_suspended INTEGER NOT NULL DEFAULT 0 CHECK (quota_suspended IN (0, 1));

UPDATE project_app_databases SET quota_suspended = 1 WHERE state = 'suspended';

DROP TRIGGER project_app_databases_guard_state;
CREATE TRIGGER project_app_databases_guard_state
BEFORE UPDATE OF state ON project_app_databases
WHEN NEW.state <> OLD.state
  AND NOT (
    (OLD.state = 'provisioning' AND NEW.state IN ('ready', 'failed', 'suspended'))
    OR (OLD.state = 'failed' AND NEW.state IN ('provisioning', 'suspended'))
    OR (OLD.state = 'ready' AND NEW.state IN ('provisioning', 'suspended'))
    OR (OLD.state = 'suspended' AND NEW.state IN ('ready', 'provisioning'))
  )
BEGIN
  SELECT RAISE(ABORT, 'project_app_databases: this state change is not allowed');
END;
`,
  },
  {
    id: "0020_preview_slug_reservations",
    // Slugs are durable names, not leases. Historical cross-project reuse is quarantined rather than assigned
    // to either project; the operator/customer must choose a different address.
    sql: `
CREATE TABLE preview_slug_reservations (
  slug TEXT PRIMARY KEY NOT NULL,
  project_id TEXT REFERENCES projects (id) ON DELETE RESTRICT,
  ambiguous INTEGER NOT NULL CHECK (ambiguous IN (0, 1)),
  CHECK ((ambiguous = 1 AND project_id IS NULL) OR (ambiguous = 0 AND project_id IS NOT NULL))
) STRICT;

INSERT INTO preview_slug_reservations (slug, project_id, ambiguous)
SELECT slug,
  CASE WHEN count(DISTINCT project_id) = 1 THEN min(project_id) ELSE NULL END,
  CASE WHEN count(DISTINCT project_id) = 1 THEN 0 ELSE 1 END
FROM previews
WHERE slug IS NOT NULL
GROUP BY slug;

CREATE TRIGGER preview_slug_reservations_no_delete
BEFORE DELETE ON preview_slug_reservations
BEGIN
  SELECT RAISE(ABORT, 'preview slug reservations are permanent');
END;

CREATE TRIGGER preview_slug_reservations_guard_update
BEFORE UPDATE ON preview_slug_reservations
BEGIN
  SELECT RAISE(ABORT, 'preview slug reservations are immutable');
END;

CREATE TRIGGER previews_slug_reservation_guard_insert
BEFORE INSERT ON previews
WHEN NEW.slug IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM preview_slug_reservations r
    WHERE r.slug = NEW.slug
      AND r.project_id = NEW.project_id
      AND r.ambiguous = 0
  )
BEGIN
  SELECT RAISE(ABORT, 'previews: slug is not reserved to this project');
END;
`,
  },
  {
    id: "0021_managed_preview_retries",
    // These are explicit credential-adoption intents only; ordinary paused/expired/evicted previews are not recovery work.
    sql: `
CREATE TABLE managed_preview_retries (
  preview_id_hash TEXT PRIMARY KEY NOT NULL CHECK (length(preview_id_hash) = 64 AND preview_id_hash NOT GLOB '*[^0-9a-f]*'),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;
`,
  },
  {
    id: "0022_preview_generation_identity",
    // Bind every hosting instance and managed retry to the immutable previews.id, not the reusable URL label/hash.
    sql: `
ALTER TABLE runtime_instances ADD COLUMN preview_generation_id INTEGER CHECK (preview_generation_id IS NULL OR preview_generation_id >= 1);
ALTER TABLE managed_preview_retries ADD COLUMN preview_generation_id INTEGER CHECK (preview_generation_id IS NULL OR preview_generation_id >= 1);
DROP TRIGGER runtime_instances_guard_update;

-- Backfill old runtime rows only when their creation time falls in exactly one non-quarantined preview
-- generation. Uncertain legacy rows remain unbound and are therefore never routed or auto-recovered.
UPDATE runtime_instances
SET preview_generation_id = (
  SELECT p.id FROM previews p
  WHERE p.id_hash = runtime_instances.preview_id_hash
    AND p.project_id = runtime_instances.project_id
    AND p.digest = runtime_instances.digest
    AND p.created_at <= runtime_instances.created_at
    AND runtime_instances.created_at < min(p.expires_at, coalesce(p.deleted_at, p.expires_at))
    AND (p.slug IS NULL OR NOT EXISTS (
      SELECT 1 FROM preview_slug_reservations r WHERE r.slug = p.slug AND r.ambiguous = 1
    ))
  LIMIT 1
)
WHERE runtime_instances.kind = 'preview'
  AND (
    SELECT count(*) FROM previews p
    WHERE p.id_hash = runtime_instances.preview_id_hash
      AND p.project_id = runtime_instances.project_id
      AND p.digest = runtime_instances.digest
      AND p.created_at <= runtime_instances.created_at
      AND runtime_instances.created_at < min(p.expires_at, coalesce(p.deleted_at, p.expires_at))
      AND (p.slug IS NULL OR NOT EXISTS (
        SELECT 1 FROM preview_slug_reservations r WHERE r.slug = p.slug AND r.ambiguous = 1
      ))
  ) = 1;

-- Preserve only retries that can be tied to exactly one historical preview row. A default generation
-- would silently attach an old retry to the wrong reuse of the same slug/hash.
UPDATE managed_preview_retries
SET preview_generation_id = (
  SELECT p.id FROM previews p
  WHERE p.id_hash = managed_preview_retries.preview_id_hash
    AND p.project_id = managed_preview_retries.project_id
    AND p.digest = managed_preview_retries.digest
    AND p.expires_at = managed_preview_retries.expires_at
    AND (p.slug IS NULL OR NOT EXISTS (
      SELECT 1 FROM preview_slug_reservations r WHERE r.slug = p.slug AND r.ambiguous = 1
    ))
  LIMIT 1
)
WHERE (
  SELECT count(*) FROM previews p
  WHERE p.id_hash = managed_preview_retries.preview_id_hash
    AND p.project_id = managed_preview_retries.project_id
    AND p.digest = managed_preview_retries.digest
    AND p.expires_at = managed_preview_retries.expires_at
    AND (p.slug IS NULL OR NOT EXISTS (
      SELECT 1 FROM preview_slug_reservations r WHERE r.slug = p.slug AND r.ambiguous = 1
    ))
) = 1;

DELETE FROM managed_preview_retries WHERE preview_generation_id IS NULL;

CREATE TRIGGER runtime_instances_preview_generation_insert
BEFORE INSERT ON runtime_instances
WHEN NEW.kind = 'preview'
  AND (
    NEW.preview_generation_id IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM previews p
      WHERE p.id = NEW.preview_generation_id
        AND p.id_hash = NEW.preview_id_hash
        AND p.project_id = NEW.project_id
        AND p.digest = NEW.digest
        AND p.deleted_at IS NULL
        AND p.expires_at > NEW.created_at
        AND NEW.expires_at <= p.expires_at
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'runtime_instances: preview generation does not match preview identity');
END;

CREATE TRIGGER managed_preview_retries_guard_insert
BEFORE INSERT ON managed_preview_retries
WHEN NEW.preview_generation_id IS NULL
  OR NOT EXISTS (
    SELECT 1 FROM previews p
    WHERE p.id = NEW.preview_generation_id
      AND p.id_hash = NEW.preview_id_hash
      AND p.project_id = NEW.project_id
      AND p.digest = NEW.digest
      AND p.expires_at = NEW.expires_at
      AND p.deleted_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'managed_preview_retries: preview generation does not match preview identity');
END;

CREATE TRIGGER managed_preview_retries_guard_update
BEFORE UPDATE ON managed_preview_retries
WHEN NEW.preview_id_hash <> OLD.preview_id_hash
  OR NEW.preview_generation_id IS NULL
  OR NOT EXISTS (
    SELECT 1 FROM previews p
    WHERE p.id = NEW.preview_generation_id
      AND p.id_hash = NEW.preview_id_hash
      AND p.project_id = NEW.project_id
      AND p.digest = NEW.digest
      AND p.expires_at = NEW.expires_at
      AND p.deleted_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'managed_preview_retries: preview generation does not match preview identity');
END;

CREATE TRIGGER runtime_instances_guard_update
BEFORE UPDATE ON runtime_instances
WHEN NEW.id <> OLD.id
  OR NEW.project_id <> OLD.project_id
  OR NEW.kind <> OLD.kind
  OR NEW.digest <> OLD.digest
  OR NEW.preview_id_hash IS NOT OLD.preview_id_hash
  OR NEW.preview_generation_id IS NOT OLD.preview_generation_id
  OR NEW.env_revision <> OLD.env_revision
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
  OR NEW.updated_at < OLD.updated_at
  OR OLD.status IN ('failed', 'lost', 'destroyed')
  OR (OLD.was_ready = 1 AND NEW.was_ready = 0)
BEGIN
  SELECT RAISE(ABORT, 'runtime_instances: identity is immutable and a terminal status is final');
END;
`,
  },
  {
    id: "0023_preview_slug_reservations_no_replace",
    // SQLite REPLACE deletes the conflicting row without firing DELETE triggers when recursive_triggers is off.
    // Reject a duplicate key in BEFORE INSERT so reservation ownership cannot be replaced in either mode.
    sql: `
CREATE TRIGGER preview_slug_reservations_no_replace
BEFORE INSERT ON preview_slug_reservations
WHEN EXISTS (
  SELECT 1 FROM preview_slug_reservations WHERE slug = NEW.slug
)
BEGIN
  SELECT RAISE(ABORT, 'preview_slug_reservations: rows are immutable');
END;
`,
  },
  {
    id: "0024_app_database_single_scope",
    // Scope cut (ADR 0014, amended 2026-12-17): a project has one app database, `production`, used by previews too; there is no password
    // rotation and no credential convergence. Rows may now be deleted (the database is dropped when it is removed), preview-scope rows go
    // (their PostgreSQL objects, if any, are the operator's to drop: docs/app-databases.md) and the rotation retry table is dropped.
    sql: `
DROP TRIGGER project_app_databases_no_delete;
DELETE FROM project_app_databases WHERE scope = 'preview';
DROP TRIGGER IF EXISTS managed_preview_retries_guard_insert;
DROP TRIGGER IF EXISTS managed_preview_retries_guard_update;
DROP TABLE managed_preview_retries;
`,
  },
  {
    id: "0025_project_deletion",
    // Project deletion is a tombstone: the `projects` row stays (every history table references it with ON DELETE RESTRICT, release
    // history and the preview slug reservations are permanent) and gets two one-way timestamps. `deleting_at` is written first and is the
    // durable "being deleted" mark: from then on every store refuses to create anything for the project and the gateway serves nothing.
    // `deleted_at` is written last, when every step finished. Both are immutable once set; `deleted_at` needs `deleting_at`.
    //
    // Only for a project that is being deleted, the delete triggers of the tables that hold the project's own secrets and configuration
    // are relaxed: the sealed environment values (previously protected as the newest/pinned revision) and the Auth configuration row.
    // Every other append-only guard (release history, production pointers, runtime instances, rollouts, tokens, domains, previews,
    // slug reservations, artifact runtimes) is unchanged: those rows are tombstoned or left as history, never deleted.
    sql: `
ALTER TABLE projects ADD COLUMN deleting_at INTEGER CHECK (deleting_at IS NULL OR deleting_at >= 0);
ALTER TABLE projects ADD COLUMN deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at >= 0);

CREATE TRIGGER projects_guard_update
BEFORE UPDATE ON projects
WHEN NEW.id <> OLD.id
  OR NEW.created_at <> OLD.created_at
  OR (OLD.deleting_at IS NOT NULL AND NEW.deleting_at IS NOT OLD.deleting_at)
  OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NOT OLD.deleted_at)
  OR (NEW.deleted_at IS NOT NULL AND (NEW.deleting_at IS NULL OR NEW.deleted_at < NEW.deleting_at))
BEGIN
  SELECT RAISE(ABORT, 'projects: identity is immutable and deletion only moves forward');
END;

DROP TRIGGER project_env_revisions_guard_delete;
CREATE TRIGGER project_env_revisions_guard_delete
BEFORE DELETE ON project_env_revisions
WHEN OLD.revision >= (SELECT max(revision) FROM project_env_revisions WHERE project_id = OLD.project_id AND scope = OLD.scope)
  AND NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id AND deleting_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'project_env_revisions: the newest revision is never deleted');
END;

DROP TRIGGER project_env_revisions_gate_delete;
CREATE TRIGGER project_env_revisions_gate_delete
BEFORE DELETE ON project_env_revisions
WHEN NOT EXISTS (
  SELECT 1 FROM project_env_prune_gate
  WHERE id = 1 AND project_id = OLD.project_id AND scope = OLD.scope AND OLD.revision < keep_from
)
  AND NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id AND deleting_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'project_env_revisions: deletion only through the prune gate');
END;

DROP TRIGGER project_env_revisions_pinned;
CREATE TRIGGER project_env_revisions_pinned
BEFORE DELETE ON project_env_revisions
WHEN (
    EXISTS (
      SELECT 1 FROM runtime_instances
      WHERE project_id = OLD.project_id AND env_revision = OLD.revision
        AND kind = OLD.scope AND status NOT IN ('failed', 'lost', 'destroyed')
    )
    OR (OLD.scope = 'production' AND EXISTS (
      SELECT 1 FROM runtime_rollouts
      WHERE project_id = OLD.project_id AND env_revision = OLD.revision AND status IN ('starting', 'candidate_ready', 'switched')
    ))
    OR (OLD.scope = 'production' AND OLD.revision = (
      SELECT env_revision FROM runtime_rollouts
      WHERE project_id = OLD.project_id AND status = 'completed'
      ORDER BY created_at DESC, id DESC LIMIT 1
    ))
  )
  AND NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id AND deleting_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'project_env_revisions: a revision used by a live instance or rollout is pinned');
END;

DROP TRIGGER project_env_values_guard_delete;
CREATE TRIGGER project_env_values_guard_delete
BEFORE DELETE ON project_env_values
WHEN OLD.revision >= (SELECT max(revision) FROM project_env_revisions WHERE project_id = OLD.project_id AND scope = OLD.scope)
  AND NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id AND deleting_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'project_env_values: the newest revision is never deleted');
END;

DROP TRIGGER project_env_values_gate_delete;
CREATE TRIGGER project_env_values_gate_delete
BEFORE DELETE ON project_env_values
WHEN NOT EXISTS (
  SELECT 1 FROM project_env_prune_gate
  WHERE id = 1 AND project_id = OLD.project_id AND scope = OLD.scope AND OLD.revision < keep_from
)
  AND NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id AND deleting_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'project_env_values: deletion only through the prune gate');
END;

DROP TRIGGER project_env_values_pinned;
CREATE TRIGGER project_env_values_pinned
BEFORE DELETE ON project_env_values
WHEN (
    EXISTS (
      SELECT 1 FROM runtime_instances
      WHERE project_id = OLD.project_id AND env_revision = OLD.revision
        AND kind = OLD.scope AND status NOT IN ('failed', 'lost', 'destroyed')
    )
    OR (OLD.scope = 'production' AND EXISTS (
      SELECT 1 FROM runtime_rollouts
      WHERE project_id = OLD.project_id AND env_revision = OLD.revision AND status IN ('starting', 'candidate_ready', 'switched')
    ))
    OR (OLD.scope = 'production' AND OLD.revision = (
      SELECT env_revision FROM runtime_rollouts
      WHERE project_id = OLD.project_id AND status = 'completed'
      ORDER BY created_at DESC, id DESC LIMIT 1
    ))
  )
  AND NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id AND deleting_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'project_env_values: a revision used by a live instance or rollout is pinned');
END;

DROP TRIGGER project_auth_no_delete;
CREATE TRIGGER project_auth_no_delete
BEFORE DELETE ON project_auth
WHEN NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id AND deleting_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'project_auth rows are never deleted');
END;
`,
  },
  {
    id: "0026_artifact_runtime_memory",
    // The guest memory an app declared in its runtime descriptor (`memoryMiB`, ADR 0012 amendment), in MiB. NULL means the
    // descriptor did not declare one and the operator's default applies, so rows written before this migration keep their meaning.
    // Like every other column of the row it is immutable (the artifact_runtimes triggers cover UPDATE). The bounds repeat the
    // descriptor's structural bounds (RUNTIME_MIN_MEMORY_MIB, RUNTIME_MEMORY_CEILING_MIB) as a backstop; a test keeps them equal.
    sql: `
ALTER TABLE artifact_runtimes ADD COLUMN memory_mib INTEGER CHECK (memory_mib IS NULL OR memory_mib BETWEEN 96 AND 4096);
`,
  },
  {
    id: "0027_project_group",
    // An optional label that identifies several independent projects together (for example clinicare-api, clinicare-web) so their
    // resource use can be summed. It is only a label: it gives no shared routing, publish, environment, database or permission.
    // NULL means no group, so every project that exists before this migration keeps its meaning. The CHECK repeats the API's shape
    // (^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$: 1 to 40 characters, lowercase letters, digits and hyphens, no leading or trailing
    // hyphen) as a backstop; a test keeps them equal. Unlike the other project columns it may change (the projects_guard_update
    // trigger only protects the identity and the deletion marks).
    sql: `
ALTER TABLE projects ADD COLUMN group_label TEXT CHECK (
  group_label IS NULL OR (
    length(group_label) BETWEEN 1 AND 40
    AND group_label NOT GLOB '*[^a-z0-9-]*'
    AND group_label NOT GLOB '-*'
    AND group_label NOT GLOB '*-'
  )
);
`,
  },
  {
    id: "0028_project_name",
    // An optional display name of a project (the operator dashboard lists projects by it). It is only a label: it is not unique and
    // is never part of any identity, routing or authorization. NULL means no name, so every project that exists before this migration
    // keeps its meaning. The CHECK repeats the API's shape as a backstop (1 to 64 characters, already trimmed, no ASCII control
    // character); the API additionally refuses Unicode control, format and line/paragraph-separator characters. Like `group_label` it
    // may change (the projects_guard_update trigger only protects the identity and the deletion marks).
    sql: `
ALTER TABLE projects ADD COLUMN name TEXT CHECK (
  name IS NULL OR (
    length(name) BETWEEN 1 AND 64
    AND name = trim(name)
    AND name NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*')
    AND instr(name, char(0)) = 0
  )
);
`,
  },
  {
    id: "0029_preview_id_listing",
    // The operator dashboard lists a project's live previews, which needs the preview id (the host label) back. Until now only its
    // SHA-256 was stored and the id itself never was. It still is never stored in the clear: the new immutable `preview_id_enc` column
    // holds it as an AES-256-GCM envelope ('mfe1.<key version>.<...>', HKDF info 'mf-preview-id-v1' over the server's preview secret,
    // AAD bound to the row's id_hash), so a database read does not list preview hostnames. A preview created before this migration, or
    // by a store opened without the box, has NULL there; the store then falls back to `slug` (the id for an agent-chosen slug, which is
    // stored in the clear already), and a generated id created earlier cannot be recovered, so such a preview is listed without an id
    // (it expires within seven days). `id_hash` stays the lookup key. The update guard is recreated to cover the new column.
    sql: `
ALTER TABLE previews ADD COLUMN preview_id_enc TEXT CHECK (
  preview_id_enc IS NULL OR (substr(preview_id_enc, 1, 5) = 'mfe1.' AND length(preview_id_enc) <= 512)
);

DROP TRIGGER previews_guard_update;
CREATE TRIGGER previews_guard_update
BEFORE UPDATE ON previews
WHEN OLD.deleted_at IS NOT NULL
  OR NEW.id <> OLD.id
  OR NEW.id_hash <> OLD.id_hash
  OR NEW.project_id <> OLD.project_id
  OR NEW.digest <> OLD.digest
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
  OR NEW.slug IS NOT OLD.slug
  OR NEW.preview_id_enc IS NOT OLD.preview_id_enc
BEGIN
  SELECT RAISE(ABORT, 'previews: only deletion may be recorded');
END;
`,
  },
  {
    id: "0030_dashboard_sessions",
    // Operator dashboard sessions (docs/api.md, "Operator dashboard session"). The cookie value is 256 random bits; only its SHA-256 is
    // stored, so a database read cannot be replayed as a credential, and a session survives a restart. A session has an absolute expiry
    // and is revoked by writing `revoked_at` (logout, or making room when too many are live); expired and revoked rows may be deleted.
    // Identity never changes and a revocation is final.
    //
    // oauth_audit gets the 'dashboard_login' and 'dashboard_logout' events: the dashboard login shares the operator password, its lockout
    // and the audit log with the OAuth consent page, so the startup replay of the lockout state must see a dashboard success (it clears
    // the bucket, like a consent). SQLite cannot alter a CHECK, so the table is rebuilt exactly as 0009 did: same columns, same ids
    // (the AUTOINCREMENT sequence continues), same append-only triggers.
    sql: `
CREATE TABLE dashboard_sessions (
  id_hash TEXT PRIMARY KEY NOT NULL CHECK (length(id_hash) = 64 AND id_hash NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at)
) STRICT;

CREATE INDEX dashboard_sessions_expires ON dashboard_sessions (expires_at);

CREATE TRIGGER dashboard_sessions_no_replace
BEFORE INSERT ON dashboard_sessions
WHEN EXISTS (SELECT 1 FROM dashboard_sessions WHERE id_hash = NEW.id_hash) OR NEW.revoked_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'dashboard_sessions: rows are never replaced and start unrevoked');
END;

CREATE TRIGGER dashboard_sessions_guard_update
BEFORE UPDATE ON dashboard_sessions
WHEN OLD.revoked_at IS NOT NULL
  OR NEW.revoked_at IS NULL
  OR NEW.id_hash <> OLD.id_hash
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'dashboard_sessions: only revocation may be recorded');
END;

CREATE TABLE oauth_audit_v3 (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  at INTEGER NOT NULL CHECK (at >= 0),
  event TEXT NOT NULL CHECK (event IN (
    'client_registered', 'client_pruned', 'consent_granted', 'consent_denied', 'login_failed',
    'lockout', 'token_issued', 'token_refreshed', 'refresh_reuse', 'code_reuse',
    'grant_revoked', 'client_revoked', 'unlock', 'dashboard_login', 'dashboard_logout'
  )),
  client_id TEXT CHECK (client_id IS NULL OR (length(client_id) = 26 AND substr(client_id, 1, 4) = 'mfc_')),
  grant_id TEXT CHECK (grant_id IS NULL OR (length(grant_id) = 26 AND substr(grant_id, 1, 4) = 'mfg_')),
  ip_bucket TEXT CHECK (ip_bucket IS NULL OR (length(ip_bucket) BETWEEN 1 AND 64 AND instr(ip_bucket, char(0)) = 0))
) STRICT;

INSERT INTO oauth_audit_v3 (id, at, event, client_id, grant_id, ip_bucket)
SELECT id, at, event, client_id, grant_id, ip_bucket FROM oauth_audit ORDER BY id;

DROP TABLE oauth_audit;
ALTER TABLE oauth_audit_v3 RENAME TO oauth_audit;

CREATE INDEX oauth_audit_at ON oauth_audit (at);

CREATE TRIGGER oauth_audit_no_replace
BEFORE INSERT ON oauth_audit
WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM oauth_audit WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;

CREATE TRIGGER oauth_audit_no_update
BEFORE UPDATE ON oauth_audit
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;

CREATE TRIGGER oauth_audit_no_delete
BEFORE DELETE ON oauth_audit
BEGIN
  SELECT RAISE(ABORT, 'oauth_audit is append-only');
END;
`,
  },
  {
    id: "0031_project_site_hosts",
    // Short, friendly production hosts. Every project gets a `site_short_id` ('s-' and 12 random characters over [a-z0-9], the host
    // label of its default site address), unique and immutable once set; and an operator may give it an optional `site_slug` (for example
    // 'meu-judoca'), the host label that replaces it as the canonical address. The legacy 'prj-<uuid>' label is derived from the id and
    // needs no column. The CHECKs repeat the API's shapes as a backstop (SITE_SHORT_ID and SITE_SLUG in site-id.ts, plus no '--'; the
    // reserved names are policy and live in the store, because they depend on configuration); a test keeps them equal.
    //
    // Backfill: every existing project, tombstones included, gets a random short id inside this migration (twelve independent draws,
    // 63 random bits each reduced mod 36). It is written once and the immutability trigger below keeps it, so it is stable from then on.
    // A collision (probability ~n^2/2^62) would fail the unique index and with it this migration, rolled back whole.
    //
    // The short id is unique across all rows (a tombstone keeps its id forever). The slug is unique across LIVE projects only: the
    // index leaves out a project whose deletion began (deleting_at set), so a deleted or being-deleted project releases its slug at
    // once and the gateway, which resolves labels only for live projects, never serves it again. A slug is not immutable: it may be set,
    // changed and cleared while the project is live.
    sql: `
ALTER TABLE projects ADD COLUMN site_short_id TEXT CHECK (
  site_short_id IS NULL OR (
    length(site_short_id) = 14
    AND substr(site_short_id, 1, 2) = 's-'
    AND substr(site_short_id, 3) NOT GLOB '*[^a-z0-9]*'
  )
);

ALTER TABLE projects ADD COLUMN site_slug TEXT CHECK (
  site_slug IS NULL OR (
    length(site_slug) BETWEEN 1 AND 40
    AND site_slug NOT GLOB '*[^a-z0-9-]*'
    AND site_slug NOT GLOB '-*'
    AND site_slug NOT GLOB '*-'
    AND instr(site_slug, '--') = 0
  )
);

UPDATE projects SET site_short_id = 's-' || ${Array.from(
      { length: 12 },
      () => "substr('0123456789abcdefghijklmnopqrstuvwxyz', (random() & 9223372036854775807) % 36 + 1, 1)",
    ).join(" || ")}
WHERE site_short_id IS NULL;

CREATE UNIQUE INDEX projects_site_short_id ON projects (site_short_id) WHERE site_short_id IS NOT NULL;
CREATE UNIQUE INDEX projects_site_slug_live ON projects (site_slug) WHERE site_slug IS NOT NULL AND deleting_at IS NULL;

DROP TRIGGER projects_guard_update;
CREATE TRIGGER projects_guard_update
BEFORE UPDATE ON projects
WHEN NEW.id <> OLD.id
  OR NEW.created_at <> OLD.created_at
  OR (OLD.deleting_at IS NOT NULL AND NEW.deleting_at IS NOT OLD.deleting_at)
  OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NOT OLD.deleted_at)
  OR (NEW.deleted_at IS NOT NULL AND (NEW.deleting_at IS NULL OR NEW.deleted_at < NEW.deleting_at))
  OR (OLD.site_short_id IS NOT NULL AND NEW.site_short_id IS NOT OLD.site_short_id)
BEGIN
  SELECT RAISE(ABORT, 'projects: identity and the site short id are immutable and deletion only moves forward');
END;
`,
  },
  {
    id: "0032_env_secret_flag",
    // Each environment variable carries a `secret` flag (1 = never returned by the API, the default; 0 = the API returns the decrypted
    // value to an authenticated caller). It is a column of the revision's value rows, so it is part of the revision snapshot like the
    // value, and a rollout that pins a revision pins the flags too. Every existing row is secret: the DEFAULT applies to them without a
    // single UPDATE (the table is append-only; its triggers stay untouched). A non-secret value is sealed under an AAD that ends in
    // `.plain` (see envAad), so flipping the flag in the database makes the value unreadable instead of revealing it.
    sql: `
ALTER TABLE project_env_values ADD COLUMN secret INTEGER NOT NULL DEFAULT 1 CHECK (secret IN (0, 1));
`,
  },
  {
    id: "0033_binary_artifact_runtimes",
    // Appended (0000-0032 are untouched). The runtime kind `binary` (ADR 0012 amendment: a compiled Linux x86-64 server).
    // SQLite cannot alter a CHECK constraint, so artifact_runtimes is rebuilt with the wider one: the same columns in the same
    // order, the same other constraints, every row copied, and the three immutability triggers recreated. No table references
    // artifact_runtimes; its own reference to projects is checked as the rows are copied. DROP TABLE fires no triggers.
    sql: `
CREATE TABLE artifact_runtimes_v2 (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE RESTRICT,
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  kind TEXT NOT NULL CHECK (kind IN ('astro-ssr', 'elysia', 'binary')),
  runtime_alias TEXT NOT NULL CHECK (length(runtime_alias) BETWEEN 1 AND 64),
  image_ref TEXT NOT NULL CHECK (length(image_ref) BETWEEN 1 AND 512),
  entry TEXT NOT NULL CHECK (length(entry) BETWEEN 1 AND 512),
  port INTEGER NOT NULL CHECK (port BETWEEN 1024 AND 65535),
  health_path TEXT NOT NULL CHECK (length(health_path) BETWEEN 1 AND 256 AND substr(health_path, 1, 1) = '/'),
  health_timeout_s INTEGER NOT NULL CHECK (health_timeout_s BETWEEN 5 AND 120),
  env_required TEXT NOT NULL CHECK (
    json_valid(env_required) AND json_type(env_required) = 'array' AND json_array_length(env_required) <= 64
  ),
  env_optional TEXT NOT NULL CHECK (
    json_valid(env_optional) AND json_type(env_optional) = 'array' AND json_array_length(env_optional) <= 64
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  memory_mib INTEGER CHECK (memory_mib IS NULL OR memory_mib BETWEEN 96 AND 4096),
  PRIMARY KEY (project_id, digest)
) STRICT;

INSERT INTO artifact_runtimes_v2
  (project_id, digest, kind, runtime_alias, image_ref, entry, port, health_path, health_timeout_s, env_required, env_optional, created_at, memory_mib)
  SELECT project_id, digest, kind, runtime_alias, image_ref, entry, port, health_path, health_timeout_s, env_required, env_optional, created_at, memory_mib
  FROM artifact_runtimes ORDER BY rowid;

DROP TABLE artifact_runtimes;
ALTER TABLE artifact_runtimes_v2 RENAME TO artifact_runtimes;

CREATE TRIGGER artifact_runtimes_no_replace
BEFORE INSERT ON artifact_runtimes
WHEN EXISTS (SELECT 1 FROM artifact_runtimes WHERE project_id = NEW.project_id AND digest = NEW.digest)
BEGIN
  SELECT RAISE(ABORT, 'artifact_runtimes rows are immutable and never replaced');
END;

CREATE TRIGGER artifact_runtimes_no_update
BEFORE UPDATE ON artifact_runtimes
BEGIN
  SELECT RAISE(ABORT, 'artifact_runtimes rows are immutable');
END;

CREATE TRIGGER artifact_runtimes_no_delete
BEFORE DELETE ON artifact_runtimes
BEGIN
  SELECT RAISE(ABORT, 'artifact_runtimes rows are immutable and never deleted');
END;
`,
  },
];

export class MigrationError extends Error {
  override readonly name = "MigrationError";
}

function checksum(sql: string): string {
  return new Bun.CryptoHasher("sha256").update(sql).digest("hex");
}

/** Applies pending migrations atomically. Safe to run repeatedly. */
export function migrate(
  sqlite: Database,
  migrations: readonly Migration[] = MIGRATIONS,
): void {
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY NOT NULL, checksum TEXT NOT NULL) STRICT",
  );

  const run = sqlite.transaction(() => {
    const applied = new Map(
      sqlite
        .query<{ id: string; checksum: string }, []>(
          "SELECT id, checksum FROM schema_migrations",
        )
        .all()
        .map((row) => [row.id, row.checksum]),
    );

    const known = new Set(migrations.map((m) => m.id));
    for (const id of applied.keys()) {
      if (!known.has(id)) {
        throw new MigrationError(`database has unknown migration ${id}`);
      }
    }

    // Applied migrations must form a prefix of the known order: a gap means
    // an earlier migration would run after later ones already exist.
    let firstPending: string | undefined;
    for (const migration of migrations) {
      if (!applied.has(migration.id)) {
        firstPending ??= migration.id;
      } else if (firstPending !== undefined) {
        throw new MigrationError(
          `migration ${migration.id} is applied but earlier migration ${firstPending} is not`,
        );
      }
    }

    for (const migration of migrations) {
      const sum = checksum(migration.sql);
      const existing = applied.get(migration.id);
      if (existing !== undefined) {
        if (existing !== sum) {
          throw new MigrationError(`migration ${migration.id} was modified after being applied`);
        }
        continue;
      }
      sqlite.exec(migration.sql);
      sqlite
        .query("INSERT INTO schema_migrations (id, checksum) VALUES (?, ?)")
        .run(migration.id, sum);
    }
  });
  run.immediate();
}
