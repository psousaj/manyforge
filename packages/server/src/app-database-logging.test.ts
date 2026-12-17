import { describe, expect, test } from "bun:test";
import { DeploymentStore, openStorage, ProjectAppDatabaseStore } from "@manyforge/storage";
import { appDatabaseStateLogLine } from "./server";
import { subscribeAppDatabaseStateLogs } from "./server";

describe("app-database state logging", () => {
  test("formats the durable state and secret version without exposing other row fields", () => {
    const row = {
      projectId: "prj_11111111-1111-4111-8111-111111111111",
      scope: "production",
      state: "ready",
      secretVersion: 7,
      passwordEnc: "mfe1.1.secret-encrypted-value",
      dbName: "private_database_name",
      roleName: "private_role_name",
      connectionUrl: "postgres://private:password@db/private",
      env: { DATABASE_URL: "postgres://private:password@db/private" },
    } as const;
    const line = appDatabaseStateLogLine(row);

    expect(line).toBe(
      "manyforge-appdb: database prj_11111111-1111-4111-8111-111111111111/production state=ready version=7",
    );
    expect(line).not.toContain("password");
    expect(line).not.toContain("postgres://");
    expect(line).not.toContain("private_database_name");
  });

  test("formats every supported state with the fixed scope and version fields", () => {
    for (const state of ["ready", "suspended", "failed", "provisioning"] as const) {
      expect(appDatabaseStateLogLine({
        projectId: "prj_test",
        scope: "preview",
        state,
        secretVersion: 2,
      })).toBe(`manyforge-appdb: database prj_test/preview state=${state} version=2`);
    }
  });

  test("logs every committed lifecycle/version transition but not quota-only changes", () => {
    const storage = openStorage(":memory:");
    try {
      const id = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
      const store = new ProjectAppDatabaseStore(storage.db);
      const lines: string[] = [];
      const stop = subscribeAppDatabaseStateLogs(store, (line) => lines.push(line));
      try {
        store.ensureIntent(id, "production", () => ({
          dbName: `mfp_${id.slice(4).replaceAll("-", "")}`,
          roleName: `mfp_${id.slice(4).replaceAll("-", "")}`,
          passwordEnc: `mfe1.1.${"A".repeat(44)}`,
          keyVersion: 1,
          quotaBytes: 1024 ** 3,
        }));
        store.markReady(id, "production");
        store.beginRotation(id, "production", { passwordEnc: `mfe1.1.${"B".repeat(44)}`, keyVersion: 1 });
        store.markFailed(id, "production", "login_probe_failed");
        store.suspend(id, "production");
        store.beginResume(id, "production");
        store.markReady(id, "production");
        store.setQuota(id, "production", 2 * 1024 ** 3);

        expect(lines).toEqual([
          `manyforge-appdb: database ${id}/production state=provisioning version=1`,
          `manyforge-appdb: database ${id}/production state=ready version=1`,
          `manyforge-appdb: database ${id}/production state=provisioning version=2`,
          `manyforge-appdb: database ${id}/production state=failed version=2`,
          `manyforge-appdb: database ${id}/production state=suspended version=2`,
          `manyforge-appdb: database ${id}/production state=provisioning version=2`,
          `manyforge-appdb: database ${id}/production state=ready version=2`,
        ]);
        expect(lines.join("\n")).not.toContain("secret");
        expect(lines.join("\n")).not.toContain("postgres://");
      } finally {
        stop();
      }
    } finally {
      storage.close();
    }
  });
});
