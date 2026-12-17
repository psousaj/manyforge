import { describe, expect, test } from "bun:test";
import { DeploymentStore, openStorage, ProjectAppDatabaseStore } from "@manyforge/storage";
import { appDatabaseStateLogLine, subscribeAppDatabaseStateLogs } from "./server";

describe("app-database state logging", () => {
  test("formats the durable state without exposing other row fields", () => {
    const row = {
      projectId: "prj_11111111-1111-4111-8111-111111111111",
      scope: "production",
      state: "ready",
      passwordEnc: "mfe1.1.secret-encrypted-value",
      dbName: "private_database_name",
      roleName: "private_role_name",
      connectionUrl: "postgres://private:password@db/private",
      env: { DATABASE_URL: "postgres://private:password@db/private" },
    } as const;
    const line = appDatabaseStateLogLine(row);

    expect(line).toBe("manyforge-appdb: database prj_11111111-1111-4111-8111-111111111111/production state=ready");
    expect(line).not.toContain("password");
    expect(line).not.toContain("postgres://");
    expect(line).not.toContain("private_database_name");
  });

  test("refuses an identifier or state that is not a fixed value", () => {
    expect(appDatabaseStateLogLine({ projectId: "prj_test\nsecret", scope: "production", state: "ready" })).toBeUndefined();
    expect(appDatabaseStateLogLine({ projectId: "prj_test", scope: "production", state: "gone" as never })).toBeUndefined();
    expect(appDatabaseStateLogLine({ projectId: "prj_test", scope: "preview" as never, state: "ready" })).toBeUndefined();
  });

  test("logs every committed lifecycle transition (create, ready, failed, suspended, resumed) but not quota-only changes", () => {
    const storage = openStorage(":memory:");
    try {
      const id = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
      const store = new ProjectAppDatabaseStore(storage.db);
      const lines: string[] = [];
      const stop = subscribeAppDatabaseStateLogs(store, (line) => lines.push(line));
      try {
        const name = `mfp_${id.slice(4).replaceAll("-", "")}`;
        store.ensureIntent(id, "production", () => ({ dbName: name, roleName: name, passwordEnc: `mfe1.1.${"A".repeat(44)}`, keyVersion: 1, quotaBytes: 1024 ** 3 }));
        store.markFailed(id, "production", "login_probe_failed");
        store.markProvisioning(id, "production");
        store.markReady(id, "production");
        store.markResetting(id, "production");
        store.markReady(id, "production");
        store.suspend(id, "production");
        store.resume(id, "production");
        store.setQuota(id, "production", 2 * 1024 ** 3);

        expect(lines).toEqual(
          ["provisioning", "failed", "provisioning", "ready", "provisioning", "ready", "suspended", "ready"].map(
            (state) => `manyforge-appdb: database ${id}/production state=${state}`,
          ),
        );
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
