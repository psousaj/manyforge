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
