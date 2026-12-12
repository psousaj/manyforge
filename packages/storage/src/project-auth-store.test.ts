import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { ProjectAuthStore, type ProjectAuthIntent } from "./project-auth-store";

let storage: Storage;
let store: ProjectAuthStore;
let now: number;

beforeEach(() => {
  storage = openStorage(":memory:");
  now = 1_700_000_000_000;
  store = new ProjectAuthStore(storage.db, { clock: () => now });
});
afterEach(() => storage.close());

const project = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
const hexOf = (id: string) => id.slice(4).replaceAll("-", "");
function intentFor(id: string): ProjectAuthIntent {
  const h = hexOf(id);
  return {
    dbName: `mfa_${h}`,
    ownerRole: `mfa_${h}_own`,
    runtimeRole: `mfa_${h}_rt`,
    rolePasswordEnc: "mfe1.1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    secretEnc: "mfe1.1.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    keyVersion: 1,
  };
}
const exec = (sql: string) => storage.sqlite.exec(sql);

describe("ProjectAuthStore", () => {
  test("ensureIntent creates one provisioning row and is idempotent, keeping the first secrets", () => {
    const id = project();
    let built = 0;
    const first = store.ensureIntent(id, () => (built++, intentFor(id)));
    const second = store.ensureIntent(id, () => (built++, { ...intentFor(id), secretEnc: "mfe1.1.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC" }));
    expect(first).toMatchObject({ ok: true, created: true });
    expect(second).toMatchObject({ ok: true, created: false });
    expect(built).toBe(1);
    if (!first.ok || !second.ok) throw new Error("unreachable");
    expect(second.row).toEqual(first.row);
    expect(first.row).toMatchObject({
      enabled: true,
      state: "provisioning",
      failureReason: null,
      secretVersion: 1,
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
    expect(store.markProvisioning(id)).toBe(false); // only a failed row moves back
    expect(store.markFailed(id, "roles_failed")).toBe(true);
    expect(store.markFailed(id, "database_failed")).toBe(false); // already failed: first reason stands
    expect(store.get(id)?.failureReason).toBe("roles_failed");
    expect(store.markReady(id, 1)).toBe(false); // a failed row is re-driven through provisioning first
    expect(store.markProvisioning(id)).toBe(true);
    expect(store.markReady(id, 1)).toBe(true);
    // A ready row is never flipped by a late failure report, and can be upgraded in place.
    expect(store.markFailed(id, "migration_failed")).toBe(false);
    expect(store.markProvisioning(id)).toBe(false);
    expect(store.get(id)).toMatchObject({ state: "ready", failureReason: null, schemaVersion: 1 });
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
    expect(store.setEnabled(id, true)).toBe(false); // already enabled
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

  test("provider credentials are upserted, listed and removed, bumping the config version", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    const enc = "mfe1.1.DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";
    store.upsertProvider({ projectId: id, provider: "github", clientId: "gh-id", clientSecretEnc: enc, keyVersion: 1, enabled: true });
    store.upsertProvider({ projectId: id, provider: "google", clientId: "g-id", clientSecretEnc: enc, keyVersion: 1, enabled: true });
    store.upsertProvider({ projectId: id, provider: "github", clientId: "gh-id-2", clientSecretEnc: enc, keyVersion: 1, enabled: false });
    expect(store.listProviders(id).map((p) => [p.provider, p.clientId, p.enabled])).toEqual([
      ["github", "gh-id-2", false],
      ["google", "g-id", true],
    ]);
    expect(store.get(id)?.configVersion).toBe(4);
    expect(store.removeProvider(id, "google")).toBe(true);
    expect(store.removeProvider(id, "google")).toBe(false);
    expect(store.get(id)?.configVersion).toBe(5);
  });
});

describe("migration 0005 constraints", () => {
  test("names must derive from the canonical project id", () => {
    const id = project();
    const h = hexOf(id);
    const base = (over: Record<string, string>) => {
      const v = { db: `mfa_${h}`, own: `mfa_${h}_own`, rt: `mfa_${h}_rt`, ...over };
      return `INSERT INTO project_auth (project_id, enabled, state, db_name, owner_role, runtime_role, role_password_enc, secret_enc, secret_version, key_version, schema_version, config_version, created_at, updated_at)
        VALUES ('${id}', 1, 'provisioning', '${v.db}', '${v.own}', '${v.rt}', 'mfe1.1.AAAAAAAAAA', 'mfe1.1.AAAAAAAAAA', 1, 1, 0, 1, 1, 1)`;
    };
    expect(() => exec(base({ db: `mfa_${"0".repeat(32)}` }))).toThrow(/CHECK/);
    expect(() => exec(base({ own: `mfa_${h}_rt` }))).toThrow(/CHECK/);
    expect(() => exec(base({ rt: `mfa_${h}_own` }))).toThrow(/CHECK/);
    exec(base({}));
  });

  test("a non-canonical project id cannot get an auth row", () => {
    exec("INSERT INTO projects (id, created_at) VALUES ('legacy-project', 'x')");
    expect(() =>
      exec(`INSERT INTO project_auth (project_id, enabled, state, db_name, owner_role, runtime_role, role_password_enc, secret_enc, secret_version, key_version, schema_version, config_version, created_at, updated_at)
        VALUES ('legacy-project', 1, 'provisioning', 'mfa_x', 'mfa_x_own', 'mfa_x_rt', 'mfe1.1.AAAAAAAAAA', 'mfe1.1.AAAAAAAAAA', 1, 1, 0, 1, 1, 1)`),
    ).toThrow(/CHECK/);
  });

  test("rows are never deleted or re-pointed, and versions never decrease", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    store.markReady(id, 2);
    expect(() => exec(`DELETE FROM project_auth WHERE project_id = '${id}'`)).toThrow(/never deleted/);
    expect(() => exec(`UPDATE project_auth SET db_name = 'mfa_${"0".repeat(32)}' WHERE project_id = '${id}'`)).toThrow();
    expect(() => exec(`UPDATE project_auth SET schema_version = 1 WHERE project_id = '${id}'`)).toThrow(/immutable/);
    exec(`UPDATE project_auth SET secret_version = 3, key_version = 2, config_version = 2 WHERE project_id = '${id}'`);
    expect(() => exec(`UPDATE project_auth SET secret_version = 2 WHERE project_id = '${id}'`)).toThrow(/never decrease/);
    expect(() => exec(`UPDATE project_auth SET key_version = 1 WHERE project_id = '${id}'`)).toThrow(/never decrease/);
    expect(() => exec(`UPDATE project_auth SET config_version = 1 WHERE project_id = '${id}'`)).toThrow(/never decrease/);
    expect(() => exec(`UPDATE project_auth SET state = 'ready', failure_reason = 'x' WHERE project_id = '${id}'`)).toThrow(/CHECK/);
  });

  test("state, failure reason, envelope shape and provider values are constrained", () => {
    const id = project();
    store.ensureIntent(id, () => intentFor(id));
    expect(() => exec(`UPDATE project_auth SET state = 'weird' WHERE project_id = '${id}'`)).toThrow(/CHECK/);
    expect(() => exec(`UPDATE project_auth SET state = 'failed' WHERE project_id = '${id}'`)).toThrow(/CHECK/);
    expect(() => exec(`UPDATE project_auth SET state = 'ready', schema_version = 0 WHERE project_id = '${id}'`)).toThrow(/CHECK/);
    expect(() => exec(`UPDATE project_auth SET secret_enc = 'plain text secret' WHERE project_id = '${id}'`)).toThrow(/CHECK/);
    expect(() =>
      exec(`INSERT INTO project_auth_providers (project_id, provider, client_id, client_secret_enc, key_version, enabled, updated_at)
        VALUES ('${id}', 'facebook', 'x', 'mfe1.1.AAAAAAAAAA', 1, 1, 1)`),
    ).toThrow(/CHECK/);
    expect(() =>
      exec(`INSERT INTO project_auth_providers (project_id, provider, client_id, client_secret_enc, key_version, enabled, updated_at)
        VALUES ('${id}', 'github', 'x', 'hunter2-in-the-clear', 1, 1, 1)`),
    ).toThrow(/CHECK/);
    expect(() =>
      exec(`INSERT INTO project_auth_providers (project_id, provider, client_id, client_secret_enc, key_version, enabled, updated_at)
        VALUES ('prj_00000000-0000-4000-8000-000000000000', 'github', 'x', 'mfe1.1.AAAAAAAAAA', 1, 1, 1)`),
    ).toThrow(/FOREIGN KEY/);
  });
});
