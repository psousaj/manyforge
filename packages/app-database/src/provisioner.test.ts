import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { DeploymentStore, ProjectAppDatabaseStore, openStorage, type Storage } from "@manyforge/storage";
import { createAppDatabaseCrypto } from "./crypto";
import { AppDatabaseProvisioner, appDatabaseMarker, type AppDatabaseFailureReport } from "./provisioner";
import { deriveAppDatabaseNames } from "./names";

let storage: Storage;
let store: ProjectAppDatabaseStore;
const crypto = createAppDatabaseCrypto({ masterKey: randomBytes(32) });
const provisioners: AppDatabaseProvisioner[] = [];

beforeEach(() => {
  storage = openStorage(":memory:");
  store = new ProjectAppDatabaseStore(storage.db);
});
afterEach(async () => {
  await Promise.all(provisioners.splice(0).map((p) => p.close()));
  storage.close();
});

function make(options: Partial<ConstructorParameters<typeof AppDatabaseProvisioner>[0]> = {}) {
  const provisioner = new AppDatabaseProvisioner({
    // Nothing here ever connects: no test below reaches PostgreSQL (the pg tests do that).
    config: { databaseUrl: "postgres://mf_admin:pw-pw-pw-pw@127.0.0.1:1/postgres" },
    store,
    crypto,
    gate: { address: "10.250.47.2" },
    ...options,
  });
  provisioners.push(provisioner);
  return provisioner;
}
const project = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;

function readyRow(projectId: string, scope: "production", password = "p".repeat(43)) {
  const names = deriveAppDatabaseNames(projectId, scope);
  store.ensureIntent(projectId, scope, () => ({
    dbName: names.database,
    roleName: names.role,
    passwordEnc: crypto.seal(password, { projectId, scope }),
    keyVersion: crypto.keyVersion,
    quotaBytes: 1024 ** 3,
  }));
  store.markReady(projectId, scope);
  return names;
}

describe("construction", () => {
  test("the gate address must be an IPv4 literal and the numbers must be bounds", () => {
    expect(() => make({ gate: { address: "gate.internal" } })).toThrow(RangeError);
    expect(() => make({ gate: { address: "10.250.47.2", port: 0 } })).toThrow(RangeError);
    expect(() => make({ lockWaitMs: Number.NaN })).toThrow(RangeError);
    expect(() => make({ lockWaitMs: -1 })).toThrow(RangeError);
    expect(() => make({ lockWaitMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => make({ defaultQuotaBytes: 1000 })).toThrow(RangeError);
    expect(make({ lockWaitMs: 0 })).toBeDefined();
    expect(make().gate).toEqual({ address: "10.250.47.2", port: 5432 });
  });
});

describe("what needs no PostgreSQL", () => {
  test("a project id that is not canonical is refused before anything is stored", async () => {
    const p = make();
    expect(await p.ensureProvisioned("prj_nope", "production")).toEqual({ ok: false, error: { code: "invalid_project_id" } });
    expect(await p.reset("prj_nope")).toEqual({ ok: false, error: { code: "invalid_project_id" } });
    expect(await p.drop("prj_nope")).toEqual({ ok: false, error: { code: "invalid_project_id" } });
    expect(store.listAll()).toEqual([]);
  });

  test("a ready database is answered from storage, without touching PostgreSQL", async () => {
    const id = project();
    readyRow(id, "production");
    expect(await make().ensureProvisioned(id, "production")).toEqual({ ok: true, projectId: id, scope: "production", alreadyReady: true });
  });

  test("a suspended database is refused for provisioning and for the go-live reset", async () => {
    const id = project();
    readyRow(id, "production");
    store.suspend(id, "production");
    expect(await make().ensureProvisioned(id, "production")).toEqual({ ok: false, error: { code: "suspended" } });
    expect(await make().reset(id)).toEqual({ ok: false, error: { code: "suspended" } });
    expect(store.get(id, "production")?.state).toBe("suspended");
  });

  test("resetting or dropping a database that does not exist is project_not_found", async () => {
    const id = project();
    expect(await make().reset(id)).toEqual({ ok: false, error: { code: "project_not_found" } });
    expect(await make().drop(id)).toEqual({ ok: false, error: { code: "project_not_found" } });
  });

  test("an unreachable PostgreSQL leaves a ready database ready: the reset fails before recording anything", async () => {
    const id = project();
    readyRow(id, "production");
    expect(await make().reset(id)).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "postgres_unreachable" } });
    expect(store.get(id, "production")?.state).toBe("ready");
    // The drop fails the same way and must not remove the row it could not drop.
    expect(await make().drop(id)).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "postgres_unreachable" } });
    expect(store.get(id, "production")).toBeDefined();
  });

  test("an unreachable PostgreSQL is a fixed code, and no row is created for a project that does not exist", async () => {
    const failures: AppDatabaseFailureReport[] = [];
    const p = make({ onFailure: (report) => failures.push(report) });
    const id = project();
    const result = await p.ensureProvisioned(id, "production");
    expect(result).toEqual({ ok: false, error: { code: "provisioning_failed", reason: "postgres_unreachable" } });
    // The preflight failed before the intent: nothing stored, nothing to leak.
    expect(store.get(id, "production")).toBeUndefined();
    expect(failures).toEqual([]);
  });
});

describe("connectionFor", () => {
  test("builds the workload's URL for a ready database, and only while it is ready", () => {
    const id = project();
    const password = randomBytes(32).toString("base64url");
    const names = readyRow(id, "production", password);
    const connection = make().connectionFor(id, "production");
    expect(connection).toEqual({
      url: `postgres://${names.role}:${password}@10.250.47.2:5432/${names.database}?sslmode=disable`,
      password,
      secretVersion: 1,
      database: names.database,
      role: names.role,
    });
    // Being emptied for go-live (provisioning again): no workload is handed the credential until the reset is verified.
    store.markResetting(id, "production");
    expect(make().connectionFor(id, "production")).toBeUndefined();
    store.markReady(id, "production");
    expect(make().connectionFor(id, "production")).toMatchObject({ secretVersion: 1, password });
  });

  test("only ready databases have a connection", () => {
    const id = project();
    const p = make();
    expect(p.connectionFor(id, "production")).toBeUndefined();
    readyRow(id, "production");
    expect(p.connectionFor(id, "production")).toBeDefined();
    store.suspend(id, "production");
    expect(p.connectionFor(id, "production")).toBeUndefined();
  });

  test("a password that cannot be opened (a lost key) is not a connection, and is reported by code only", () => {
    const id = project();
    readyRow(id, "production");
    const failures: AppDatabaseFailureReport[] = [];
    const wrong = make({ crypto: createAppDatabaseCrypto({ masterKey: randomBytes(32) }), onFailure: (report) => failures.push(report) });
    expect(wrong.connectionFor(id, "production")).toBeUndefined();
    expect(failures).toEqual([{ projectId: id, scope: "production", reason: "secrets_unreadable" }]);
  });
});

describe("provenance marker", () => {
  test("names the project, the scope and the role, so a role made for another database is not ours", () => {
    expect(appDatabaseMarker("prj_a", "production", "mfp_x")).toBe("manyforge-appdb:v1:prj_a:production:mfp_x");
    expect(appDatabaseMarker("prj_b", "production", "mfp_x")).not.toBe(appDatabaseMarker("prj_a", "production", "mfp_x"));
  });
});
