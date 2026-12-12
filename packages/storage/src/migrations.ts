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
