import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { MIGRATIONS, migrate } from "./migrations";
import { ProjectAppDatabaseStore, type AppDatabaseIntent } from "./project-app-database-store";

let storage: Storage;
let store: ProjectAppDatabaseStore;
let now: number;

beforeEach(() => {
  storage = openStorage(":memory:");
  now = 1_700_000_000_000;
  store = new ProjectAppDatabaseStore(storage.db, { clock: () => now });
});
afterEach(() => storage.close());

const project = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
const hexOf = (id: string) => id.slice(4).replaceAll("-", "");
const ENV = (letter: string) => `mfe1.1.${letter.repeat(44)}`;
const GIB = 1024 ** 3;
function intentFor(id: string, scope: "production" | "preview", letter = "A"): AppDatabaseIntent {
  const name = `mfp_${hexOf(id)}${scope === "preview" ? "_pv" : ""}`;
  return { dbName: name, roleName: name, passwordEnc: ENV(letter), keyVersion: 1, quotaBytes: GIB };
}
const exec = (sql: string) => storage.sqlite.exec(sql);
const refused = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected the database to refuse");
};

describe("migration 0018 and 0019", () => {
  test("the app database schema follows immutable preview migration 0017", () => {
    const previewMigrationIndex = MIGRATIONS.findIndex((migration) => migration.id === "0017_preview_slugs_and_access_codes");
    expect(previewMigrationIndex).toBeGreaterThan(0);
    expect(MIGRATIONS[previewMigrationIndex - 1]?.id).toBe("0016_release_source");
    expect(MIGRATIONS.slice(previewMigrationIndex, previewMigrationIndex + 12).map((migration) => migration.id)).toEqual([
      "0017_preview_slugs_and_access_codes",
      "0018_project_app_databases",
      "0019_app_database_quota_suspension",
      "0020_preview_slug_reservations",
      "0021_managed_preview_retries",
      "0022_preview_generation_identity",
      "0023_preview_slug_reservations_no_replace",
       "0024_app_database_suspension_lifecycle",
       "0025_preview_runtime_intents",
        "0026_remove_managed_preview_retries",
        "0027_credential_resume_and_preview_intent_recovery",
        "0028_lost_preview_intent_recovery",
     ]);
  });

  test("0024 treats a legacy suspended row as unfinished and requiring credential convergence", () => {
    const sqlite = new Database(":memory:");
    try {
      migrate(sqlite, MIGRATIONS.slice(0, -6));
      const id = "prj_11111111-1111-4111-8111-111111111111";
      const name = "mfp_11111111111141118111111111111111";
      sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${id}', '2026-01-01T00:00:00.000Z')`);
      sqlite.exec(
        `INSERT INTO project_app_databases
          (project_id, scope, db_name, role_name, state, failure_reason, password_enc, key_version,
           secret_version, size_bytes, size_checked_at, quota_bytes, created_at, updated_at, deleted_at, quota_suspended)
         VALUES ('${id}', 'production', '${name}', '${name}', 'suspended', NULL, '${ENV("A")}', 1,
           1, NULL, NULL, 1048576, 1, 1, NULL, 1)`,
      );

      migrate(sqlite, MIGRATIONS);

      expect(sqlite.query("SELECT suspended_state FROM project_app_databases WHERE project_id = ?").get(id))
        .toEqual({ suspended_state: "provisioning" });
    } finally {
      sqlite.close();
    }
  });
});

describe("quota suspension intent", () => {
  test("a resume remains non-ready and silent until PostgreSQL verification marks it ready", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    store.markReady(id, "production");
    store.suspend(id, "production");
    const writes: string[] = [];
    store.onChange((projectId, scope) => writes.push(`${projectId}/${scope}`));

    expect(store.beginResume(id, "production")).toBe(true);
    expect(store.get(id, "production")).toMatchObject({
      state: "provisioning",
      quotaSuspended: false,
      suspendedState: "ready",
    });
    expect(writes).toEqual([]);
    expect(store.markReady(id, "production")).toBe(true);
    expect(store.get(id, "production")).toMatchObject({
      state: "ready",
      quotaSuspended: false,
      suspendedState: null,
      suspendedFailureReason: null,
    });
    expect(writes).toEqual([`${id}/production`]);
  });

  test("is persisted independently of lifecycle failure and blocks rotation until resume", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    expect(store.markFailed(id, "production", "login_probe_failed")).toBe(true);

    const suspended = store.suspend(id, "production");

    expect(suspended).toBe(true);
    expect(storage.sqlite.query("SELECT quota_suspended FROM project_app_databases").get()).toEqual({ quota_suspended: 1 });
    expect(store.get(id, "production")).toMatchObject({ state: "suspended", quotaSuspended: true, failureReason: null });
    expect(store.beginRotation(id, "production", { passwordEnc: ENV("B"), keyVersion: 1 })).toBeUndefined();
    expect(store.resume(id, "production")).toBe(true);
    expect(store.get(id, "production")).toMatchObject({
      state: "failed",
      failureReason: "login_probe_failed",
      quotaSuspended: false,
    });
  });

  test("resuming a suspended provisioning row does not mark it ready", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    expect(store.suspend(id, "production")).toBe(true);
    expect(store.resume(id, "production")).toBe(true);
    expect(store.get(id, "production")).toMatchObject({ state: "provisioning", quotaSuspended: false });
  });
});

describe("ProjectAppDatabaseStore.ensureIntent", () => {
  test("publishes committed state-transition snapshots while marking resume preparation invisible to managed readers", () => {
    const id = project();
    const changes: Array<{ readonly state: string; readonly secretVersion: number }> = [];
    store.onStateTransition((row) => changes.push({ state: row.state, secretVersion: row.secretVersion }));
    const managedChanges: string[] = [];
    store.onChange((_projectId, scope) => managedChanges.push(scope));

    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    store.markReady(id, "production");
    store.suspend(id, "production");
    store.beginResume(id, "production");

    expect(changes).toEqual([
      { state: "provisioning", secretVersion: 1 },
      { state: "ready", secretVersion: 1 },
      { state: "suspended", secretVersion: 1 },
      { state: "provisioning", secretVersion: 1 },
    ]);
    expect(managedChanges).toEqual(["production", "production", "production"]);
  });

  test("notifies listeners synchronously after each successful durable mutation", () => {
    const id = project();
    const writes: string[] = [];
    store.onChange((projectId, scope) => writes.push(`${projectId}/${scope}`));

    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    expect(writes).toEqual([`${id}/production`]);
    store.ensureIntent(id, "production", () => intentFor(id, "production", "B"));
    expect(writes).toHaveLength(1);
    expect(store.markReady(id, "production")).toBe(true);
    expect(store.beginRotation(id, "production", { passwordEnc: ENV("C"), keyVersion: 1 })).toBeDefined();
    expect(store.markFailed(id, "production", "login_probe_failed")).toBe(true);
    expect(store.suspend(id, "production")).toBe(true);
    expect(store.setQuota(id, "production", 2 * GIB)).toBeDefined();
    expect(store.resume(id, "production")).toBe(true);
    expect(writes).toEqual(Array(7).fill(`${id}/production`));
  });

  test("creates one provisioning row per scope and is idempotent, keeping the first password", () => {
    const id = project();
    let built = 0;
    const first = store.ensureIntent(id, "production", () => (built++, intentFor(id, "production", "A")));
    const again = store.ensureIntent(id, "production", () => (built++, intentFor(id, "production", "B")));
    const preview = store.ensureIntent(id, "preview", () => (built++, intentFor(id, "preview", "C")));
    expect(first).toMatchObject({ ok: true, created: true });
    expect(again).toMatchObject({ ok: true, created: false });
    expect(preview).toMatchObject({ ok: true, created: true });
    expect(built).toBe(2);
    if (!first.ok || !again.ok || !preview.ok) throw new Error("unreachable");
    expect(again.row.passwordEnc).toBe(ENV("A"));
    expect(first.row).toMatchObject({
      projectId: id,
      scope: "production",
      dbName: `mfp_${hexOf(id)}`,
      roleName: `mfp_${hexOf(id)}`,
      state: "provisioning",
      failureReason: null,
      secretVersion: 1,
      keyVersion: 1,
      sizeBytes: null,
      sizeCheckedAt: null,
      quotaBytes: GIB,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    });
    expect(preview.row.dbName).toBe(`mfp_${hexOf(id)}_pv`);
    expect(store.list(id).map((row) => row.scope)).toEqual(["production", "preview"]);
  });

  test("an unknown project is a typed refusal and builds nothing", () => {
    let built = 0;
    const result = store.ensureIntent("prj_00000000-0000-4000-8000-000000000000", "production", () => (built++, intentFor("prj_00000000-0000-4000-8000-000000000000", "production")));
    expect(result).toEqual({ ok: false, error: { code: "project_not_found", projectId: "prj_00000000-0000-4000-8000-000000000000" } });
    expect(built).toBe(0);
  });

  test("a scope that is not production or preview is refused before the database is touched", () => {
    const id = project();
    expect(() => store.ensureIntent(id, "staging" as never, () => intentFor(id, "production"))).toThrow(RangeError);
    expect(() => store.get(id, "x" as never)).toThrow(RangeError);
  });
});

describe("the table's own checks", () => {
  const id = () => project();
  const insert = (row: Record<string, string | number | null>) => {
    const columns = Object.keys(row);
    storage.sqlite.query(`INSERT INTO project_app_databases (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...(Object.values(row) as never[]));
  };
  const valid = (projectId: string) => ({
    project_id: projectId,
    scope: "production",
    db_name: `mfp_${hexOf(projectId)}`,
    role_name: `mfp_${hexOf(projectId)}`,
    state: "provisioning",
    failure_reason: null,
    password_enc: ENV("A"),
    key_version: 1,
    secret_version: 1,
    quota_bytes: GIB,
    created_at: 1,
    updated_at: 1,
  });

  test("a valid row goes in; names must derive from the project id and scope", () => {
    const projectId = id();
    insert(valid(projectId));
    const other = id();
    expect(refused(() => insert({ ...valid(other), db_name: `mfp_${hexOf(projectId)}`, role_name: `mfp_${hexOf(projectId)}` }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(other), scope: "preview" }))).toContain("CHECK"); // a production name under the preview scope
    expect(refused(() => insert({ ...valid(other), role_name: `mfp_${hexOf(other)}x` }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(other), db_name: `mfa_${hexOf(other)}`, role_name: `mfa_${hexOf(other)}` }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(other), scope: "staging" }))).toContain("CHECK");
  });

  test("a project holds each scope once", () => {
    const projectId = id();
    insert(valid(projectId));
    expect(refused(() => insert(valid(projectId)))).toMatch(/UNIQUE|PRIMARY/);
  });

  test("the password must be a sealed envelope, never plaintext", () => {
    const projectId = id();
    expect(refused(() => insert({ ...valid(projectId), password_enc: "hunter2hunter2" }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(projectId), password_enc: "mfe1." }))).toContain("CHECK");
  });

  test("failure_reason is set exactly when the state is failed, and is one of the fixed codes", () => {
    const projectId = id();
    expect(refused(() => insert({ ...valid(projectId), state: "failed", failure_reason: null }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(projectId), state: "ready", failure_reason: "roles_failed" }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(projectId), state: "failed", failure_reason: "connect ECONNREFUSED 10.0.0.1" }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(projectId), state: "bogus" }))).toContain("CHECK");
  });

  test("sizes come with their time, versions and quota are bounded", () => {
    const projectId = id();
    expect(refused(() => insert({ ...valid(projectId), size_bytes: 5 }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(projectId), secret_version: 0 }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(projectId), key_version: 0 }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(projectId), quota_bytes: 1024 }))).toContain("CHECK");
    expect(refused(() => insert({ ...valid(projectId), updated_at: 0 }))).toContain("CHECK");
  });
});

describe("the triggers", () => {
  const ready = () => {
    const id = project();
    const created = store.ensureIntent(id, "production", () => intentFor(id, "production"));
    if (!created.ok) throw new Error("unreachable");
    store.markReady(id, "production");
    return id;
  };

  test("rows are never deleted", () => {
    const id = ready();
    expect(refused(() => exec(`DELETE FROM project_app_databases WHERE project_id = '${id}'`))).toContain("never deleted");
  });

  test("identity and creation time never change", () => {
    const id = ready();
    for (const set of [`scope = 'preview'`, `db_name = 'mfp_x'`, `role_name = 'mfp_x'`, `created_at = 5`, `project_id = 'prj_x'`]) {
      expect(refused(() => exec(`UPDATE project_app_databases SET ${set} WHERE project_id = '${id}'`))).toBeTruthy();
    }
  });

  test("time and secret_version never go back, and a new password under the same key moves the version", () => {
    const id = ready();
    expect(refused(() => exec(`UPDATE project_app_databases SET updated_at = 1 WHERE project_id = '${id}'`))).toContain("never go back");
    exec(`UPDATE project_app_databases SET secret_version = 3 WHERE project_id = '${id}'`);
    expect(refused(() => exec(`UPDATE project_app_databases SET secret_version = 2 WHERE project_id = '${id}'`))).toContain("never go back");
    expect(refused(() => exec(`UPDATE project_app_databases SET password_enc = '${ENV("Z")}' WHERE project_id = '${id}'`))).toContain("moves secret_version");
    // Re-sealing under a new key keeps the version and is allowed.
    exec(`UPDATE project_app_databases SET password_enc = '${ENV("Z")}', key_version = 2 WHERE project_id = '${id}'`);
    exec(`UPDATE project_app_databases SET password_enc = '${ENV("Y")}', secret_version = 4 WHERE project_id = '${id}'`);
  });

  test("states only move along the allowed edges", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    const change = (to: string) => exec(`UPDATE project_app_databases SET state = '${to}', failure_reason = ${to === "failed" ? "'roles_failed'" : "NULL"} WHERE project_id = '${id}'`);
    change("suspended"); // provisioning -> suspended is permitted for quota closure
    change("ready");
    expect(refused(() => change("failed"))).toContain("not allowed"); // ready -> failed
    change("suspended");
    expect(refused(() => change("failed"))).toContain("not allowed");
    change("ready");
    change("provisioning");
    change("failed");
    expect(refused(() => change("ready"))).toContain("not allowed"); // failed -> ready
    change("provisioning");
  });

  test("a tombstone, once set, cannot be cleared", () => {
    const id = ready();
    exec(`UPDATE project_app_databases SET deleted_at = ${now} WHERE project_id = '${id}'`);
    expect(refused(() => exec(`UPDATE project_app_databases SET deleted_at = NULL WHERE project_id = '${id}'`))).toBeTruthy();
    expect(store.listAll()).toEqual([]);
    expect(store.listNeedingReconcile()).toEqual([]);
    expect(store.markFailed(id, "production", "roles_failed")).toBe(false);
  });
});

describe("compare-and-set status writes", () => {
  test("provisioning -> ready -> (rotation) provisioning -> ready", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    expect(store.markReady(id, "production")).toBe(true);
    expect(store.markReady(id, "production")).toBe(false); // already ready
    expect(store.markFailed(id, "production", "roles_failed")).toBe(false); // a ready row is never flipped
    expect(store.get(id, "production")?.state).toBe("ready");
    now += 1000;
    const rotated = store.beginRotation(id, "production", { passwordEnc: ENV("R"), keyVersion: 1 });
    expect(rotated).toMatchObject({ state: "provisioning", secretVersion: 2, passwordEnc: ENV("R"), updatedAt: now });
    expect(store.beginRotation(id, "production", { passwordEnc: ENV("S"), keyVersion: 1 })).toBeUndefined(); // a run is in flight
    expect(store.markReady(id, "production")).toBe(true);
    expect(store.get(id, "production")?.secretVersion).toBe(2);
  });

  test("failed -> provisioning -> failed with a fixed reason, and a bad reason is refused", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    expect(() => store.markFailed(id, "production", "connect ECONNREFUSED" as never)).toThrow(RangeError);
    expect(store.markFailed(id, "production", "login_probe_failed")).toBe(true);
    expect(store.get(id, "production")).toMatchObject({ state: "failed", failureReason: "login_probe_failed" });
    expect(store.listNeedingReconcile().map((row) => row.scope)).toEqual(["production"]);
    expect(store.markReady(id, "production")).toBe(false); // failed must go through provisioning
    expect(store.markProvisioning(id, "production")).toBe(true);
    expect(store.get(id, "production")).toMatchObject({ state: "provisioning", failureReason: null });
    expect(store.markProvisioning(id, "production")).toBe(false);
  });

  test("a failed row can be rotated (a new password is the way out of a lost one)", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    store.markFailed(id, "production", "secrets_unreadable");
    expect(store.beginRotation(id, "production", { passwordEnc: ENV("N"), keyVersion: 2 })).toMatchObject({ state: "provisioning", secretVersion: 2, keyVersion: 2, failureReason: null });
  });

  test("suspend and resume only apply from the right state, and a suspended row is not re-driven or rotated", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    store.markReady(id, "production");
    expect(store.suspend(id, "production")).toBe(true);
    expect(store.suspend(id, "production")).toBe(false);
    expect(store.listNeedingReconcile()).toEqual([]);
    expect(store.beginRotation(id, "production", { passwordEnc: ENV("Q"), keyVersion: 1 })).toBeUndefined();
    expect(store.resume(id, "production")).toBe(true);
    expect(store.resume(id, "production")).toBe(false);
  });

  test("updated_at never moves backwards when the clock does", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    now += 5000;
    store.markReady(id, "production");
    const at = store.get(id, "production")?.updatedAt as number;
    now -= 4000;
    store.recordSize(id, "production", 10);
    expect(store.get(id, "production")?.updatedAt).toBe(at);
  });
});

describe("sizes, quotas and totals", () => {
  test("recordSize stores the size with its time; setQuota is bounded", () => {
    const id = project();
    store.ensureIntent(id, "production", () => intentFor(id, "production"));
    expect(store.recordSize(id, "production", 123456)).toBe(true);
    expect(store.get(id, "production")).toMatchObject({ sizeBytes: 123456, sizeCheckedAt: now });
    expect(() => store.recordSize(id, "production", -1)).toThrow(RangeError);
    expect(() => store.recordSize(id, "production", 1.5)).toThrow(RangeError);
    expect(store.recordSize(id, "preview", 1)).toBe(false);
    expect(() => store.setQuota(id, "production", 1000)).toThrow(RangeError);
    expect(store.setQuota(id, "production", 2 * GIB)?.quotaBytes).toBe(2 * GIB);
    expect(store.setQuota(id, "preview", 2 * GIB)).toBeUndefined();
  });

  test("totals add up live rows only; unmeasured rows count as zero", () => {
    const a = project();
    const b = project();
    store.ensureIntent(a, "production", () => intentFor(a, "production"));
    store.ensureIntent(a, "preview", () => intentFor(a, "preview"));
    store.ensureIntent(b, "production", () => intentFor(b, "production"));
    store.recordSize(a, "production", 100);
    store.recordSize(b, "production", 50);
    expect(store.totals()).toEqual({ count: 3, quotaBytes: 3 * GIB, sizeBytes: 150 });
    exec(`UPDATE project_app_databases SET deleted_at = ${now} WHERE project_id = '${b}'`);
    expect(store.totals()).toEqual({ count: 2, quotaBytes: 2 * GIB, sizeBytes: 100 });
  });
});
