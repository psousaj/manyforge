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
