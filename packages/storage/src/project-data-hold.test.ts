import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { MIGRATIONS, MigrationError, migrate } from "./migrations";
import { PROJECT_DATA_HOLD_REASONS, ProjectDataStore, isProjectDataHoldReason, type ProjectDataIntent } from "./project-data-store";

// Every database here is a disposable :memory: or temp-directory SQLite file. Nothing touches a real
// ManyForge database.

const HOLD_MIGRATION = "0007_project_data_hold";
const HOLD_MIGRATION_INDEX = MIGRATIONS.findIndex((migration) => migration.id === HOLD_MIGRATION);
if (HOLD_MIGRATION_INDEX < 0) throw new Error(`missing migration ${HOLD_MIGRATION}`);
const MIGRATIONS_THROUGH_0006 = MIGRATIONS.slice(0, HOLD_MIGRATION_INDEX);

const dirs: string[] = [];
function tempPaths() {
  const dir = mkdtempSync(join(tmpdir(), "manyforge-hold-"));
  dirs.push(dir);
  return { db: join(dir, "control-plane.sqlite"), backup: join(dir, "backup.sqlite") };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ENV_A = "mfe1.1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ENV_B = "mfe1.1.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const hexOf = (id: string) => id.slice(4).replaceAll("-", "");
function intentFor(id: string): ProjectDataIntent {
  const d = `mfd_${hexOf(id)}`;
  return {
    dbName: d,
    ownerRole: `${d}_own`,
    appRole: `${d}_app`,
    anonRole: `${d}_anon`,
    userRole: `${d}_user`,
    runtimeRole: `${d}_rt`,
    appPasswordEnc: ENV_A,
    rtPasswordEnc: ENV_B,
    keyVersion: 1,
  };
}

const PROJECT_IDS = [
  "prj_11111111-1111-4111-8111-111111111111",
  "prj_22222222-2222-4222-8222-222222222222",
  "prj_33333333-3333-4333-8333-333333333333",
] as const;

/** Builds a populated database at exactly migration 0006, the way an installed 0.3.x build left it. */
function populate0006(path: string): void {
  const sqlite = new Database(path, { create: true, strict: true });
  try {
    sqlite.exec("PRAGMA foreign_keys = ON");
    sqlite.exec("PRAGMA journal_mode = WAL");
    migrate(sqlite, MIGRATIONS_THROUGH_0006);
    expect(sqlite.query<{ id: string }, []>("SELECT id FROM schema_migrations ORDER BY rowid DESC LIMIT 1").get()?.id)
      .toBe("0006_project_data");
    const insertProject = sqlite.query("INSERT INTO projects (id, created_at) VALUES (?, ?)");
    const insertData = sqlite.query(
      `INSERT INTO project_data (project_id, enabled, state, failure_reason, db_name, owner_role, app_role, anon_role, user_role, runtime_role, app_password_enc, rt_password_enc, key_version, schema_version, config_version, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1, ?13, ?14, 1000, 2000)`,
    );
    const rows: ReadonlyArray<[string, number, string, string | null, number, number]> = [
      [PROJECT_IDS[0], 1, "ready", null, 3, 4],
      [PROJECT_IDS[1], 0, "failed", "schema_failed", 1, 2],
      [PROJECT_IDS[2], 1, "provisioning", null, 0, 1],
    ];
    for (const [id, enabled, state, reason, schemaVersion, configVersion] of rows) {
      insertProject.run(id, "2026-01-01T00:00:00.000Z");
      const d = `mfd_${hexOf(id)}`;
      insertData.run(id, enabled, state, reason, d, `${d}_own`, `${d}_app`, `${d}_anon`, `${d}_user`, `${d}_rt`, ENV_A, ENV_B, schemaVersion, configVersion);
    }
  } finally {
    sqlite.close();
  }
}

const rowsOf = (sqlite: Database) =>
  sqlite.query("SELECT rowid AS rid, * FROM project_data ORDER BY project_id").all() as Array<Record<string, unknown>>;
const triggersOf = (sqlite: Database) =>
  sqlite
    .query("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all();
const columnNames = (sqlite: Database) =>
  (sqlite.query("PRAGMA table_info(project_data)").all() as Array<{ name: string }>).map((c) => c.name);

describe("migration order", () => {
  test("0007_project_data_hold follows 0006 and nothing before it moved (0008_mcp_oauth is appended after it)", () => {
    expect(MIGRATIONS.map((m) => m.id)).toEqual([
      "0000_projects_deployments",
      "0001_preparation_jobs",
      "0002_previews",
      "0003_releases",
      "0004_api_tokens",
      "0005_project_auth",
      "0006_project_data",
      HOLD_MIGRATION,
      "0008_mcp_oauth",
      "0009_oauth_hardening",
      "0010_artifact_runtimes",
      "0011_project_env",
      "0012_runtime_instances",
      "0013_runtime_rollouts",
      "0014_project_runtime",
      "0015_project_domains",
      "0016_release_source",
      "0017_preview_slugs_and_access_codes",
      "0018_project_app_databases",
      "0019_app_database_quota_suspension",
      "0020_preview_slug_reservations",
      "0021_managed_preview_retries",
      "0022_preview_generation_identity",
      "0023_preview_slug_reservations_no_replace",
      "0024_app_database_single_scope",
      "0025_project_deletion",
      "0026_artifact_runtime_memory",
      "0027_project_group",
      "0028_project_name",
      "0029_preview_id_listing",
      "0030_dashboard_sessions",
      "0031_project_site_hosts",
      "0032_env_secret_flag",
      "0033_binary_artifact_runtimes",
    ]);
  });

  test("migrations 0000-0006 keep their exact applied checksums on a database upgraded to 0007", () => {
    const { db } = tempPaths();
    populate0006(db);
    const before = new Database(db, { strict: true });
    const checksumsBefore = before.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all();
    before.close();

    openStorage(db).close();

    const after = new Database(db, { strict: true });
    const checksumsAfter = after.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all();
    after.close();
    expect(checksumsAfter.slice(0, 7)).toEqual(checksumsBefore);
    expect(checksumsAfter.map((c) => (c as { id: string }).id)).toEqual(MIGRATIONS.map((m) => m.id));
  });
});

describe("upgrade from a populated 0006 database", () => {
  test("adds a nullable hold_reason, keeps every prior row, identity and trigger", () => {
    const { db } = tempPaths();
    populate0006(db);

    const raw = new Database(db, { strict: true });
    const rowsBefore = rowsOf(raw);
    const triggersBefore = triggersOf(raw);
    expect(columnNames(raw)).not.toContain("hold_reason");
    expect(rowsBefore).toHaveLength(3);
    raw.close();

    const storage = openStorage(db);
    try {
      const rowsAfter = rowsOf(storage.sqlite);
      expect(rowsAfter).toHaveLength(3);
      // Same rowids, same values; the only change is the new column, NULL on every existing row.
      expect(rowsAfter.map(({ hold_reason, ...rest }) => ({ ...rest, hold_reason }))).toEqual(
        rowsBefore.map((r) => ({ ...r, hold_reason: null })),
      );
      expect(rowsAfter.every((r) => r.hold_reason === null)).toBe(true);
      const ownTrigger = (t: unknown) => {
        const name = (t as { name?: string }).name ?? "";
        return !name.startsWith("oauth_") && !name.startsWith("artifact_runtimes_") && !name.startsWith("project_env_") && !name.startsWith("runtime_") && !name.startsWith("project_runtime_") && !name.startsWith("project_domains_") && !name.startsWith("previews_") && !name.startsWith("preview_access_codes_") && !name.startsWith("project_app_databases_") && !name.startsWith("preview_slug_reservations_") && !name.startsWith("managed_preview_retries_") && !name.startsWith("projects_") && !name.startsWith("dashboard_sessions_") && name !== "project_auth_no_delete";
      };
      expect(triggersOf(storage.sqlite).filter(ownTrigger)).toEqual(triggersBefore.filter(ownTrigger)); // 0008 and 0010-0015 only add their own triggers; 0017 rebuilds the previews table's triggers


      // The triggers still work after the ALTER.
      const id = PROJECT_IDS[0];
      expect(() => storage.sqlite.exec(`DELETE FROM project_data WHERE project_id = '${id}'`)).toThrow(/never deleted/);
      expect(() => storage.sqlite.exec(`UPDATE project_data SET db_name = 'mfd_${"0".repeat(32)}' WHERE project_id = '${id}'`)).toThrow();
      expect(() => storage.sqlite.exec(`UPDATE project_data SET config_version = 1 WHERE project_id = '${id}'`)).toThrow(/never decrease/);
      expect(() => storage.sqlite.exec(`INSERT OR REPLACE INTO project_data SELECT * FROM project_data WHERE project_id = '${id}'`)).toThrow(/never replaced/);
      expect(() => storage.sqlite.exec("DELETE FROM projects")).toThrow(/FOREIGN KEY/);

      // The store reads the upgraded rows with the typed mapping.
      const store = new ProjectDataStore(storage.db);
      expect(store.get(id)).toMatchObject({ projectId: id, state: "ready", schemaVersion: 3, configVersion: 4, holdReason: null });
      expect(store.get(PROJECT_IDS[1])).toMatchObject({ enabled: false, state: "failed", failureReason: "schema_failed", holdReason: null });
    } finally {
      storage.close();
    }
  });

  test("the hold persists across a close and reopen of the same file, and a reopen does not re-apply anything", () => {
    const { db } = tempPaths();
    populate0006(db);
    let storage = openStorage(db);
    const store = new ProjectDataStore(storage.db, { clock: () => 5000 });
    const before = store.get(PROJECT_IDS[0]);
    expect(before?.holdReason).toBeNull();
    expect(store.setHold(PROJECT_IDS[0], "preexisting_state_unsafe", before?.configVersion ?? 0)).toBe(true);
    storage.close();

    storage = openStorage(db);
    try {
      const row = new ProjectDataStore(storage.db).get(PROJECT_IDS[0]);
      expect(row).toMatchObject({ holdReason: "preexisting_state_unsafe", configVersion: (before?.configVersion ?? 0) + 1, updatedAt: 5000 });
      expect(new ProjectDataStore(storage.db).get(PROJECT_IDS[1])?.holdReason).toBeNull();
      expect(storage.sqlite.query("SELECT count(*) AS n FROM schema_migrations").get()).toEqual({ n: MIGRATIONS.length });
    } finally {
      storage.close();
    }
  });
});

describe("hold_reason constraint", () => {
  let storage: Storage;
  let id: string;
  beforeEach(() => {
    storage = openStorage(":memory:");
    id = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    new ProjectDataStore(storage.db, { clock: () => 1_700_000_000_000 }).ensureIntent(id, () => intentFor(id));
  });
  afterEach(() => storage.close());

  test("accepts NULL and exactly the two named reasons", () => {
    expect(PROJECT_DATA_HOLD_REASONS).toEqual(["preexisting_state_unsafe", "admin_role_unsafe"]);
    for (const reason of PROJECT_DATA_HOLD_REASONS) {
      storage.sqlite.exec(`UPDATE project_data SET hold_reason = '${reason}' WHERE project_id = '${id}'`);
      storage.sqlite.exec(`UPDATE project_data SET hold_reason = NULL WHERE project_id = '${id}'`);
    }
  });

  test("rejects every other value at the database level", () => {
    for (const bad of ["", " ", "weird", "Preexisting_State_Unsafe", "admin_role_unsafe ", "preexisting_state_unsafe\n", "roles_failed", "0"]) {
      expect(() => storage.sqlite.query("UPDATE project_data SET hold_reason = ? WHERE project_id = ?").run(bad, id)).toThrow(/CHECK/);
    }
    expect(() => storage.sqlite.exec(`UPDATE project_data SET hold_reason = 1 WHERE project_id = '${id}'`)).toThrow();
    expect(storage.sqlite.query("SELECT hold_reason FROM project_data").get()).toEqual({ hold_reason: null });
  });

  test("isProjectDataHoldReason narrows only the two reasons", () => {
    expect(isProjectDataHoldReason("preexisting_state_unsafe")).toBe(true);
    expect(isProjectDataHoldReason("admin_role_unsafe")).toBe(true);
    for (const bad of [null, undefined, "", "weird", 1, {}, "Admin_Role_Unsafe"]) expect(isProjectDataHoldReason(bad)).toBe(false);
  });
});

describe("ProjectDataStore hold compare-and-set", () => {
  let storage: Storage;
  let store: ProjectDataStore;
  let now: number;
  let id: string;
  beforeEach(() => {
    storage = openStorage(":memory:");
    now = 1_700_000_000_000;
    store = new ProjectDataStore(storage.db, { clock: () => now });
    id = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    store.ensureIntent(id, () => intentFor(id));
  });
  afterEach(() => storage.close());

  const version = () => store.get(id)?.configVersion ?? -1;

  test("a new row has no hold", () => {
    expect(store.get(id)?.holdReason).toBeNull();
  });

  test("setHold applies once against the observed config version, bumps it and stamps updated_at", () => {
    const observed = version();
    now += 10;
    expect(store.setHold(id, "preexisting_state_unsafe", observed)).toBe(true);
    expect(store.get(id)).toMatchObject({ holdReason: "preexisting_state_unsafe", configVersion: observed + 1, updatedAt: now });
  });

  test("setHold never replaces an existing hold, even with the current version and another reason", () => {
    expect(store.setHold(id, "preexisting_state_unsafe", version())).toBe(true);
    const row = store.get(id);
    expect(store.setHold(id, "admin_role_unsafe", version())).toBe(false);
    expect(store.setHold(id, "preexisting_state_unsafe", version())).toBe(false);
    expect(store.get(id)).toEqual(row);
  });

  test("a stale setHold (observed an older config version) is refused and changes nothing", () => {
    const stale = version();
    expect(store.setEnabled(id, false)).toBe(true); // a newer writer moved the config version
    const row = store.get(id);
    expect(store.setHold(id, "admin_role_unsafe", stale)).toBe(false);
    expect(store.get(id)).toEqual(row);
  });

  test("clearHold needs both the reason and the config version that were observed", () => {
    store.setHold(id, "preexisting_state_unsafe", version());
    const held = store.get(id);
    if (!held) throw new Error("unreachable");

    expect(store.clearHold(id, "admin_role_unsafe", held.configVersion)).toBe(false); // wrong reason
    expect(store.clearHold(id, "preexisting_state_unsafe", held.configVersion - 1)).toBe(false); // stale version
    expect(store.clearHold(id, "preexisting_state_unsafe", held.configVersion + 1)).toBe(false); // future version
    expect(store.get(id)).toEqual(held);

    now += 10;
    expect(store.clearHold(id, "preexisting_state_unsafe", held.configVersion)).toBe(true);
    expect(store.get(id)).toMatchObject({ holdReason: null, configVersion: held.configVersion + 1, updatedAt: now });
    expect(store.clearHold(id, "preexisting_state_unsafe", held.configVersion)).toBe(false); // already cleared
    expect(store.clearHold(id, "preexisting_state_unsafe", held.configVersion + 1)).toBe(false);
  });

  test("a stale clear cannot undo a hold that was cleared and re-set by newer writers (ABA)", () => {
    store.setHold(id, "preexisting_state_unsafe", version());
    const observed = store.get(id);
    if (!observed) throw new Error("unreachable");
    expect(store.clearHold(id, "preexisting_state_unsafe", observed.configVersion)).toBe(true);
    expect(store.setHold(id, "preexisting_state_unsafe", version())).toBe(true); // same reason again, newer version
    const reheld = store.get(id);
    expect(store.clearHold(id, "preexisting_state_unsafe", observed.configVersion)).toBe(false);
    expect(store.get(id)).toEqual(reheld);
  });

  test("operations on a missing project change nothing and create no row", () => {
    const missing = "prj_00000000-0000-4000-8000-000000000000";
    expect(store.setHold(missing, "admin_role_unsafe", 1)).toBe(false);
    expect(store.clearHold(missing, "admin_role_unsafe", 1)).toBe(false);
    expect(store.get(missing)).toBeUndefined();
  });

  test("hold changes touch nothing else: identity, secrets, state, flags and other versions", () => {
    store.markReady(id, 2);
    store.setEnabled(id, false);
    const before = store.get(id);
    if (!before) throw new Error("unreachable");
    store.setHold(id, "admin_role_unsafe", before.configVersion);
    store.clearHold(id, "admin_role_unsafe", before.configVersion + 1);
    const { holdReason: _h, configVersion: _c, updatedAt: _u, ...restBefore } = before;
    const after = store.get(id);
    if (!after) throw new Error("unreachable");
    const { holdReason, configVersion, updatedAt: _u2, ...restAfter } = after;
    expect(restAfter).toEqual(restBefore);
    expect(holdReason).toBeNull();
    expect(configVersion).toBe(before.configVersion + 2);
  });

  test("a hold does not disturb the lifecycle compare-and-set writes", () => {
    store.setHold(id, "preexisting_state_unsafe", version());
    expect(store.markFailed(id, "schema_failed")).toBe(true);
    expect(store.markProvisioning(id)).toBe(true);
    expect(store.markReady(id, 1)).toBe(true);
    expect(store.get(id)?.holdReason).toBe("preexisting_state_unsafe"); // only clearHold lifts it
  });

  test("updated_at never moves backwards when a hold is written with a stepped-back clock", () => {
    const before = store.get(id);
    now -= 60_000;
    store.setHold(id, "admin_role_unsafe", version());
    expect((store.get(id)?.updatedAt ?? 0) >= (before?.updatedAt ?? Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  test("runtime validation rejects values the type system cannot see", () => {
    const bad = "weird" as never;
    expect(() => store.setHold(id, bad, 1)).toThrow(RangeError);
    expect(() => store.clearHold(id, bad, 1)).toThrow(RangeError);
    for (const v of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => store.setHold(id, "admin_role_unsafe", v)).toThrow(RangeError);
      expect(() => store.clearHold(id, "admin_role_unsafe", v)).toThrow(RangeError);
    }
    expect(store.get(id)?.holdReason).toBeNull();
  });

  test("two connections to one file race for the same hold: exactly one wins", () => {
    const { db } = tempPaths();
    const first = openStorage(db);
    const second = openStorage(db);
    try {
      const pid = new DeploymentStore(first.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
      const a = new ProjectDataStore(first.db, { clock: () => 10 });
      const b = new ProjectDataStore(second.db, { clock: () => 10 });
      a.ensureIntent(pid, () => intentFor(pid));
      const observed = a.get(pid)?.configVersion ?? 0;
      expect(b.get(pid)?.configVersion).toBe(observed);
      const results = [a.setHold(pid, "preexisting_state_unsafe", observed), b.setHold(pid, "admin_role_unsafe", observed)];
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(a.get(pid)?.holdReason).toBe(results[0] ? "preexisting_state_unsafe" : "admin_role_unsafe");
      expect(a.get(pid)?.configVersion).toBe(observed + 1);
    } finally {
      first.close();
      second.close();
    }
  });
});

describe("old migration set against a 0007 database", () => {
  test("the previous build's migration list refuses a database that already has 0007, and changes nothing", () => {
    const { db } = tempPaths();
    populate0006(db);
    openStorage(db).close(); // upgrade to 0007

    const sqlite = new Database(db, { strict: true });
    try {
      const schemaBefore = sqlite.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
      const rowsBefore = rowsOf(sqlite);
      expect(() => migrate(sqlite, MIGRATIONS_THROUGH_0006)).toThrow(MigrationError);
      expect(() => migrate(sqlite, MIGRATIONS_THROUGH_0006)).toThrow(new RegExp(`unknown migration ${HOLD_MIGRATION}`));
      expect(sqlite.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(schemaBefore);
      expect(rowsOf(sqlite)).toEqual(rowsBefore);
    } finally {
      sqlite.close();
    }
  });

  test("a modified 0007 is refused once applied", () => {
    const sqlite = new Database(":memory:", { strict: true });
    migrate(sqlite);
    const last = MIGRATIONS.at(-1);
    if (!last) throw new Error("no migrations");
    expect(() => migrate(sqlite, [...MIGRATIONS.slice(0, -1), { id: last.id, sql: `${last.sql}\n-- edited` }])).toThrow(/modified after being applied/);
    sqlite.close();
  });
});

describe("backup before upgrade, restore backup to downgrade (disposable files only)", () => {
  const backUp = (path: string, into: string) => {
    const sqlite = new Database(path, { strict: true });
    try {
      sqlite.exec(`VACUUM INTO '${into.replaceAll("'", "''")}'`);
    } finally {
      sqlite.close();
    }
  };
  const removeLive = (path: string) => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  };

  test("a backup taken at 0006 is untouched by the upgrade and is a complete, bootable 0006 database", () => {
    const { db, backup } = tempPaths();
    populate0006(db);
    backUp(db, backup);

    const backupRaw = new Database(backup, { strict: true });
    const backupRows = rowsOf(backupRaw);
    const backupSchema = backupRaw.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    backupRaw.close();
    expect(backupRows).toHaveLength(3);

    const storage = openStorage(db); // the upgrade runs on the live file only
    new ProjectDataStore(storage.db).setHold(PROJECT_IDS[0], "admin_role_unsafe", 4);
    storage.close();

    const stillBackup = new Database(backup, { strict: true });
    try {
      expect(columnNames(stillBackup)).not.toContain("hold_reason");
      expect(rowsOf(stillBackup)).toEqual(backupRows);
      expect(stillBackup.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(backupSchema);
      expect(stillBackup.query("SELECT id FROM schema_migrations ORDER BY id").all().map((r) => (r as { id: string }).id)).toEqual(
        MIGRATIONS_THROUGH_0006.map((m) => m.id),
      );
      stillBackup.exec("PRAGMA foreign_keys = ON");
      expect(stillBackup.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(stillBackup.query("PRAGMA foreign_key_check").all()).toEqual([]);
      migrate(stillBackup, MIGRATIONS_THROUGH_0006); // the previous build accepts it as is
    } finally {
      stillBackup.close();
    }
  });

  test("restoring the backup over the live file downgrades: the old build opens it, the hold is gone, the rows are the backed-up ones", () => {
    const { db, backup } = tempPaths();
    populate0006(db);
    backUp(db, backup);
    const backupRaw = new Database(backup, { strict: true });
    const backupRows = rowsOf(backupRaw);
    backupRaw.close();

    const upgraded = openStorage(db);
    new ProjectDataStore(upgraded.db, { clock: () => 9000 }).setHold(PROJECT_IDS[0], "preexisting_state_unsafe", 4);
    expect(upgraded.sqlite.query("SELECT hold_reason FROM project_data WHERE project_id = ?").get(PROJECT_IDS[0])).toEqual({
      hold_reason: "preexisting_state_unsafe",
    });
    upgraded.close();

    // Restore: replace the live files with the backup, exactly as an operator would.
    removeLive(db);
    copyFileSync(backup, db);
    expect(existsSync(`${db}-wal`)).toBe(false);

    const old = new Database(db, { strict: true });
    try {
      old.exec("PRAGMA foreign_keys = ON");
      migrate(old, MIGRATIONS_THROUGH_0006); // the previous build's list: no error, nothing to apply
      expect(columnNames(old)).not.toContain("hold_reason");
      expect(rowsOf(old)).toEqual(backupRows);
    } finally {
      old.close();
    }

    // Upgrading the restored file again re-applies 0007 cleanly, with no hold carried over from before the restore.
    const again = openStorage(db);
    try {
      expect(again.sqlite.query("SELECT id FROM schema_migrations ORDER BY id").all().map((r) => (r as { id: string }).id)).toEqual(
        MIGRATIONS.map((m) => m.id),
      );
      expect(new ProjectDataStore(again.db).get(PROJECT_IDS[0])).toMatchObject({ holdReason: null, configVersion: 4 });
    } finally {
      again.close();
    }
  });

  test("a failed 0007 leaves the 0006 database exactly as it was (the migration runs in one transaction)", () => {
    const { db } = tempPaths();
    populate0006(db);
    const raw = new Database(db, { strict: true });
    const rowsBefore = rowsOf(raw);
    const schemaBefore = raw.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    const broken = { id: HOLD_MIGRATION, sql: "ALTER TABLE project_data ADD COLUMN hold_reason TEXT; THIS IS NOT SQL" };
    expect(() => migrate(raw, [...MIGRATIONS_THROUGH_0006, broken])).toThrow();
    expect(columnNames(raw)).not.toContain("hold_reason");
    expect(rowsOf(raw)).toEqual(rowsBefore);
    expect(raw.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(schemaBefore);
    raw.close();
  });
});
