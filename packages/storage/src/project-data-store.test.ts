import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { MIGRATIONS } from "./migrations";
import { ProjectDataStore, type ProjectDataIntent } from "./project-data-store";

let storage: Storage;
let store: ProjectDataStore;
let now: number;

beforeEach(() => {
  storage = openStorage(":memory:");
  now = 1_700_000_000_000;
  store = new ProjectDataStore(storage.db, { clock: () => now });
});
afterEach(() => storage.close());

const project = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
const hexOf = (id: string) => id.slice(4).replaceAll("-", "");
const ENV = "mfe1.1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
function intentFor(id: string): ProjectDataIntent {
  const d = `mfd_${hexOf(id)}`;
  return {
    dbName: d,
    ownerRole: `${d}_own`,
    appRole: `${d}_app`,
    anonRole: `${d}_anon`,
    userRole: `${d}_user`,
    runtimeRole: `${d}_rt`,
    appPasswordEnc: ENV,
    rtPasswordEnc: "mfe1.1.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    keyVersion: 1,
  };
}
const exec = (sql: string) => storage.sqlite.exec(sql);

describe("migration order", () => {
  test("0006_project_data is appended after 0005 and nothing before it moved", () => {
    expect(MIGRATIONS.map((m) => m.id).slice(0, 7)).toEqual([
      "0000_projects_deployments",
      "0001_preparation_jobs",
      "0002_previews",
      "0003_releases",
      "0004_api_tokens",
      "0005_project_auth",
      "0006_project_data",
    ]);
  });
});

describe("ProjectDataStore", () => {
  test("ensureIntent creates one provisioning row and is idempotent, keeping the first secrets", () => {
    const id = project();
    let built = 0;
    const first = store.ensureIntent(id, () => (built++, intentFor(id)));
    const second = store.ensureIntent(id, () => (built++, { ...intentFor(id), appPasswordEnc: "mfe1.1.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC" }));
    expect(first).toMatchObject({ ok: true, created: true });
    expect(second).toMatchObject({ ok: true, created: false });
    expect(built).toBe(1);
    if (!first.ok || !second.ok) throw new Error("unreachable");
    expect(second.row).toEqual(first.row);
    expect(first.row).toMatchObject({
      enabled: true,
      state: "provisioning",
      failureReason: null,
      schemaVersion: 0,
      configVersion: 1,
      keyVersion: 1,
      createdAt: now,
      updatedAt: now,
    });
  });

  test("an unknown project is reported, not inserted", () => {
    const id = "prj_00000000-0000-4000-8000-000000000000";
    expect(store.ensureIntent(id, () => intentFor(id))).toEqual({ ok: false, error: { code: "project_not_found", projectId: id } });
    expect(store.get(id)).toBeUndefined();
  });

  test("lifecycle: provisioning -> failed -> provisioning -> ready", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    now += 10;
    store.markFailed(id, "database_failed");
    expect(store.get(id)).toMatchObject({ state: "failed", failureReason: "database_failed", updatedAt: now });
    store.markProvisioning(id);
    expect(store.get(id)).toMatchObject({ state: "provisioning", failureReason: null });
    store.markReady(id, 1);
    expect(store.get(id)).toMatchObject({ state: "ready", failureReason: null, schemaVersion: 1 });
  });

  test("status writes are compare-and-set: a stale writer cannot overwrite a newer state", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    expect(store.markProvisioning(id)).toBe(false);
    expect(store.markFailed(id, "roles_failed")).toBe(true);
    expect(store.markFailed(id, "database_failed")).toBe(false);
    expect(store.get(id)?.failureReason).toBe("roles_failed");
    expect(store.markReady(id, 1)).toBe(false);
    expect(store.markProvisioning(id)).toBe(true);
    expect(store.markReady(id, 1)).toBe(true);
    expect(store.markFailed(id, "schema_failed")).toBe(false); // a ready row is never flipped
    expect(store.markProvisioning(id)).toBe(false);
    expect(store.markReady(id, 2)).toBe(true);
    expect(store.get(id)?.schemaVersion).toBe(2);
  });

  test("failure reasons must be fixed codes, never free text", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    for (const bad of ["", "has space", "Upper", "password=hunter2", "x".repeat(101)]) {
      expect(() => store.markFailed(id, bad)).toThrow(RangeError);
    }
    expect(() => store.markReady(id, 0)).toThrow(RangeError);
  });

  test("listNeedingReconcile returns provisioning, failed and stale rows; skips ready and disabled", () => {
    const [a, b, c, d, e] = [project(), project(), project(), project(), project()] as [string, string, string, string, string];
    for (const id of [a, b, c, d, e]) {
      now += 1;
      store.ensureIntent(id, () => intentFor(id));
    }
    store.markFailed(b, "roles_failed");
    store.markReady(c, 1);
    store.markReady(d, 1);
    store.markFailed(e, "roles_failed");
    store.setEnabled(e, false);
    expect(store.listNeedingReconcile(1).map((r) => r.projectId)).toEqual([a, b]);
    expect(store.listNeedingReconcile(2).map((r) => r.projectId)).toEqual([a, b, c, d]);
  });

  test("setEnabled bumps the config version only when the flag changes, and never creates a row", () => {
    const id = project();
    expect(store.setEnabled(id, false)).toBe(false);
    expect(store.get(id)).toBeUndefined();
    store.ensureIntent(id, () => intentFor(id));
    expect(store.setEnabled(id, true)).toBe(false);
    expect(store.get(id)?.configVersion).toBe(1);
    expect(store.setEnabled(id, false)).toBe(true);
    expect(store.get(id)).toMatchObject({ enabled: false, configVersion: 2 });
    expect(store.setEnabled(id, false)).toBe(false);
    expect(store.setEnabled(id, true)).toBe(true);
    expect(store.get(id)).toMatchObject({ enabled: true, configVersion: 3 });
  });

  test("a clock that steps backwards never violates updated_at >= created_at", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    now -= 60_000;
    store.markFailed(id, "roles_failed");
    expect((store.get(id)?.updatedAt ?? 0) >= (store.get(id)?.createdAt ?? 1)).toBe(true);
  });

  test("project_auth and project_data are independent: a data row does not need an auth row", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    expect(storage.sqlite.query("SELECT count(*) AS n FROM project_auth").get()).toEqual({ n: 0 });
  });
});

describe("migration 0006 constraints", () => {
  const insert = (id: string, over: Partial<Record<string, string>> = {}) => {
    const d = `mfd_${hexOf(id)}`;
    const v = {
      db: d,
      own: `${d}_own`,
      app: `${d}_app`,
      anon: `${d}_anon`,
      user: `${d}_user`,
      rt: `${d}_rt`,
      appEnc: "mfe1.1.AAAAAAAAAA",
      rtEnc: "mfe1.1.AAAAAAAAAA",
      ...over,
    };
    return `INSERT INTO project_data (project_id, enabled, state, db_name, owner_role, app_role, anon_role, user_role, runtime_role, app_password_enc, rt_password_enc, key_version, schema_version, config_version, created_at, updated_at)
      VALUES ('${id}', 1, 'provisioning', '${v.db}', '${v.own}', '${v.app}', '${v.anon}', '${v.user}', '${v.rt}', '${v.appEnc}', '${v.rtEnc}', 1, 0, 1, 1, 1)`;
  };

  test("every name must derive from the canonical project id", () => {
    const id = project();
    const d = `mfd_${hexOf(id)}`;
    expect(() => exec(insert(id, { db: `mfd_${"0".repeat(32)}` }))).toThrow(/CHECK/);
    expect(() => exec(insert(id, { db: `mfa_${hexOf(id)}` }))).toThrow(/CHECK/); // the auth database name is not a data name
    expect(() => exec(insert(id, { own: `${d}_rt` }))).toThrow(/CHECK/);
    expect(() => exec(insert(id, { app: `${d}_own` }))).toThrow(/CHECK/);
    expect(() => exec(insert(id, { anon: `${d}_user` }))).toThrow(/CHECK/);
    expect(() => exec(insert(id, { user: `${d}_anon` }))).toThrow(/CHECK/);
    expect(() => exec(insert(id, { rt: `${d}_app` }))).toThrow(/CHECK/);
    exec(insert(id));
  });

  test("a non-canonical project id cannot get a data row", () => {
    exec("INSERT INTO projects (id, created_at) VALUES ('legacy-project', 'x')");
    expect(() =>
      exec(insert("legacy-project", { db: "mfd_x", own: "mfd_x_own", app: "mfd_x_app", anon: "mfd_x_anon", user: "mfd_x_user", rt: "mfd_x_rt" })),
    ).toThrow(/CHECK/);
  });

  test("both password columns must hold an mfe1 envelope", () => {
    const id = project();
    expect(() => exec(insert(id, { appEnc: "plain text password" }))).toThrow(/CHECK/);
    expect(() => exec(insert(id, { rtEnc: "hunter2-in-the-clear" }))).toThrow(/CHECK/);
    expect(() => exec(insert(id, { rtEnc: "mfe1." }))).toThrow(/CHECK/); // shorter than 8
  });

  test("rows are never deleted, replaced or re-pointed, and versions never decrease", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    store.markReady(id, 2);
    expect(() => exec(`DELETE FROM project_data WHERE project_id = '${id}'`)).toThrow(/never deleted/);
    expect(() => exec(`INSERT OR REPLACE INTO project_data SELECT * FROM project_data WHERE project_id = '${id}'`)).toThrow(/never replaced/);
    expect(() => exec(insert(id))).toThrow(/never replaced/);
    expect(() => exec(`UPDATE project_data SET db_name = 'mfd_${"0".repeat(32)}' WHERE project_id = '${id}'`)).toThrow();
    expect(() => exec(`UPDATE project_data SET app_role = runtime_role WHERE project_id = '${id}'`)).toThrow();
    expect(() => exec(`UPDATE project_data SET schema_version = 1 WHERE project_id = '${id}'`)).toThrow(/immutable/);
    exec(`UPDATE project_data SET key_version = 2, config_version = 2 WHERE project_id = '${id}'`);
    expect(() => exec(`UPDATE project_data SET key_version = 1 WHERE project_id = '${id}'`)).toThrow(/never decrease/);
    expect(() => exec(`UPDATE project_data SET config_version = 1 WHERE project_id = '${id}'`)).toThrow(/never decrease/);
    expect(() => exec(`UPDATE project_data SET created_at = created_at + 1 WHERE project_id = '${id}'`)).toThrow(/immutable/);
  });

  test("state and failure reason are constrained together", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    expect(() => exec(`UPDATE project_data SET state = 'weird' WHERE project_id = '${id}'`)).toThrow(/CHECK/);
    expect(() => exec(`UPDATE project_data SET state = 'failed' WHERE project_id = '${id}'`)).toThrow(/CHECK/);
    expect(() => exec(`UPDATE project_data SET state = 'ready', failure_reason = 'x' WHERE project_id = '${id}'`)).toThrow(/CHECK/);
    expect(() => exec(`UPDATE project_data SET state = 'ready', schema_version = 0 WHERE project_id = '${id}'`)).toThrow(/CHECK/);
    expect(() => exec(`UPDATE project_data SET failure_reason = 'Has Space' , state = 'failed' WHERE project_id = '${id}'`)).toThrow(/CHECK/);
  });

  test("a project row cannot be deleted while it has data state", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    expect(() => exec(`DELETE FROM projects WHERE id = '${id}'`)).toThrow(/FOREIGN KEY/);
  });
});
