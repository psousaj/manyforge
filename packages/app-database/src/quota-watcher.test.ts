import { describe, expect, test } from "bun:test";
import type { ProjectAppDatabaseStore } from "@manyforge/storage";
import type { Pool } from "pg";
import { DEFAULT_DATABASE_QUOTA_BYTES, QUOTA_WARN_RATIO } from "./limits";
import { AppDatabaseQuotaWatcher } from "./quota-watcher";

const projectId = "prj_00000000-0000-4000-8000-000000000001";
const row = (quotaBytes = DEFAULT_DATABASE_QUOTA_BYTES, sizeBytes: number | null = null, state: "ready" | "suspended" | "failed" = "ready") => ({
  projectId,
  scope: "production" as const,
  dbName: "mfp_00000000000040008000000000000001",
  roleName: "mfp_00000000000040008000000000000001",
  quotaBytes,
  sizeBytes,
  state,
  quotaSuspended: state === "suspended",
  deletedAt: null,
});

function fixture(initial = row(), failMeasure = false) {
  let current = initial;
  const events: string[] = [];
  const store = {
    listAll: () => [current],
    get: () => current,
    recordSize: (_project: string, _scope: string, sizeBytes: number) => {
      current = { ...current, sizeBytes };
      events.push(`size:${sizeBytes}`);
      return true;
    },
    suspend: () => {
      if (current.quotaSuspended) return false;
      current = { ...current, state: "suspended" as const, quotaSuspended: true };
      events.push("suspended");
      return true;
    },
    resume: () => {
      if (current.state !== "suspended") return false;
      current = { ...current, state: "ready" as const, quotaSuspended: false };
      events.push("resumed");
      return true;
    },
    setQuota: (_project: string, _scope: string, quotaBytes: number) => {
      current = { ...current, quotaBytes };
      events.push(`quota:${quotaBytes}`);
      return current;
    },
    totals: () => ({ count: 1, quotaBytes: current.quotaBytes, sizeBytes: current.sizeBytes ?? 0 }),
  };
  const statements: string[] = [];
  let roleLogin = initial.state !== "suspended";
  const pool = {
    query: async (text: string, values?: unknown[]) => {
      statements.push(`${text.trim()} ${JSON.stringify(values ?? [])}`);
      if (text.includes("shobj_description")) return { rows: [{ marker: `manyforge-appdb:v1:${current.projectId}:${current.scope}:${current.roleName}`, owner: current.roleName }] };
      if (text.includes("pg_database_size")) {
        if (failMeasure) throw new Error("size unavailable");
        return { rows: [{ size_bytes: String(current.sizeBytes ?? 0) }] };
      }
      if (text.includes("ALTER ROLE") && text.includes("NOLOGIN")) roleLogin = false;
      else if (text.includes("ALTER ROLE") && text.includes("LOGIN")) roleLogin = true;
      if (text.includes("rolcanlogin")) return { rows: [{ rolcanlogin: roleLogin }] };
        if (text.includes("count(*)::text")) return { rows: [{ count: "0" }] };
        return { rows: [] };
      },
  };
  return {
    watcher: new AppDatabaseQuotaWatcher({
      store: store as unknown as Pick<ProjectAppDatabaseStore, "listAll" | "get" | "recordSize" | "suspend" | "resume" | "setQuota" | "totals">,
      pool: pool as unknown as Pick<Pool, "query">,
      onSuspended: (suspended) => events.push(`alert:${suspended.projectId}`),
    }),
    store,
    events,
    statements,
  };
}

describe("app database quota watcher", () => {
  test("executes quota SQL on the client holding the scope lock", async () => {
    const lockedQueries: string[] = [];
    const poolQueries: string[] = [];
    const rowValue = row();
    const client = {
      query: async (text: string) => {
        lockedQueries.push(text);
        if (text.includes("shobj_description")) return { rows: [{ marker: `manyforge-appdb:v1:${rowValue.projectId}:${rowValue.scope}:${rowValue.roleName}`, owner: rowValue.roleName }] };
        if (text.includes("pg_database_size")) return { rows: [{ size_bytes: "10" }] };
        if (text.includes("rolcanlogin")) return { rows: [{ rolcanlogin: true }] };
        return { rows: [] };
      },
    };
    const watcher = new AppDatabaseQuotaWatcher({
      store: {
        listAll: () => [rowValue],
        get: () => rowValue,
        recordSize: () => true,
        suspend: () => true,
        resume: () => true,
        setQuota: () => rowValue,
        totals: () => ({ count: 1, quotaBytes: rowValue.quotaBytes, sizeBytes: 10 }),
      } as never,
      pool: {
        query: async (text: string) => {
          poolQueries.push(text);
          throw new Error("unlocked pool query must not be used");
        },
      } as never,
      withScopeLock: async (_projectId, _scope, work) => work(client as never),
    });

    await watcher.checkOnce();

    expect(lockedQueries.some((query) => query.includes("pg_database_size"))).toBe(true);
    expect(poolQueries).toEqual([]);
    await watcher.close();
  });

  test("a failed measurement for one database does not prevent checking the next database", async () => {
    const first = row(DEFAULT_DATABASE_QUOTA_BYTES, null, "failed");
    const second = { ...row(DEFAULT_DATABASE_QUOTA_BYTES, null, "failed"), projectId: "prj_00000000-0000-4000-8000-000000000002", dbName: "mfp_second" };
    const measured: string[] = [];
    const errors: unknown[] = [];
    const store = {
      listAll: () => [first, second],
      get: (id: string) => id === first.projectId ? first : second,
      recordSize: () => true,
      suspend: () => true,
      resume: () => true,
      setQuota: () => undefined,
      totals: () => ({ count: 2, quotaBytes: first.quotaBytes + second.quotaBytes, sizeBytes: 0 }),
    };
    const pool = {
      query: async (text: string, values?: unknown[]) => {
        if (!text.includes("pg_database_size")) {
          if (text.includes("rolcanlogin")) return { rows: [{ rolcanlogin: true }] };
          return { rows: [] };
        }
        const database = String(values?.[0]);
        measured.push(database);
        if (database === first.dbName) throw new Error("permission denied");
        return { rows: [{ size_bytes: "12" }] };
      },
    };
    const watcher = new AppDatabaseQuotaWatcher({
      store: store as never,
      pool: pool as never,
      onError: (error) => errors.push(error),
    });

    await watcher.checkOnce();

    expect(measured).toEqual([first.dbName, second.dbName]);
    expect(errors).toHaveLength(1);
    await watcher.close();
  });

  test("a failed reconciliation does not poison a concurrent operator update or the next pass", async () => {
    let current = row(DEFAULT_DATABASE_QUOTA_BYTES, 2, "suspended");
    let failList = true;
    let measured = 0;
    let roleLogin = false;
    const store = {
      listAll: () => {
        if (failList) {
          failList = false;
          throw new Error("transient pass failure");
        }
        return [current];
      },
      get: () => current,
      recordSize: () => true,
      suspend: () => true,
      resume: () => true,
      setQuota: (_project: string, _scope: string, quotaBytes: number) => {
        current = { ...current, quotaBytes };
        return current;
      },
      totals: () => ({ count: 1, quotaBytes: current.quotaBytes, sizeBytes: current.sizeBytes ?? 0 }),
    };
    const pool = {
      query: async (text: string, values?: unknown[]) => {
        if (text.includes("shobj_description")) return { rows: [{ marker: `manyforge-appdb:v1:${current.projectId}:${current.scope}:${current.roleName}`, owner: current.roleName }] };
        if (text.includes("pg_database_size")) {
          measured += 1;
          return { rows: [{ size_bytes: "2" }] };
        }
        if (text.includes("ALTER ROLE") && text.includes("LOGIN") && !text.includes("NOLOGIN")) roleLogin = true;
        if (text.includes("rolcanlogin")) return { rows: [{ rolcanlogin: roleLogin }] };
        if (text.includes("count(*)::text")) return { rows: [{ count: "0" }] };
        return { rows: [] };
      },
    };
    const watcher = new AppDatabaseQuotaWatcher({ store: store as never, pool: pool as never });
    const failedPass = watcher.checkOnce();
    const update = watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES * 2);

    await expect(failedPass).rejects.toThrow("transient pass failure");
    await expect(update).resolves.toMatchObject({ quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2 });
    await expect(watcher.checkOnce()).resolves.toBeUndefined();
    expect(measured).toBe(2);
    await watcher.close();
  });

  test("records database size and flags at 80% without disabling the role", async () => {
    const warningSize = Math.floor(DEFAULT_DATABASE_QUOTA_BYTES * QUOTA_WARN_RATIO);
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, warningSize));
    await f.watcher.checkOnce();
    expect(f.store.get().sizeBytes).toBe(warningSize);
    expect(f.store.get().state).toBe("ready");
    expect(f.statements.some((statement) => statement.includes("NOLOGIN"))).toBe(false);
    await f.watcher.close();
  });

  test("suspends at the quota by denying login and terminating existing role backends", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES));
    await f.watcher.checkOnce();
    expect(f.events).toContain("suspended");
    expect(f.statements.some((statement) => statement.includes("NOLOGIN"))).toBe(true);
    expect(f.statements.some((statement) => statement.includes("pg_terminate_backend"))).toBe(true);
    await f.watcher.close();
  });

  test("raises one alert when it suspends, not on later passes", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES));
    await f.watcher.checkOnce();
    await f.watcher.checkOnce();
    expect(f.events.filter((event) => event.startsWith("alert:"))).toEqual([`alert:${projectId}`]);
    await f.watcher.close();
  });

  test("never resumes by itself: a suspended database stays closed when it measures under the quota again", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, 10, "suspended"));
    await f.watcher.checkOnce();
    await f.watcher.checkOnce();
    expect(f.events).not.toContain("resumed");
    expect(f.store.get()).toMatchObject({ state: "suspended", quotaSuspended: true });
    expect(f.statements.some((statement) => statement.includes("NOLOGIN"))).toBe(true);
    expect(f.statements.some((statement) => statement.includes("ALTER ROLE") && !statement.includes("NOLOGIN"))).toBe(false);
    await f.watcher.close();
  });

  test("still closes and meters a writable database when its lifecycle state is failed", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES, "failed"));
    await f.watcher.checkOnce();
    expect(f.store.get().sizeBytes).toBe(DEFAULT_DATABASE_QUOTA_BYTES);
    expect(f.statements.some((statement) => statement.includes("NOLOGIN"))).toBe(true);
    expect(f.statements.some((statement) => statement.includes("pg_terminate_backend"))).toBe(true);
    await f.watcher.close();
  });

  test("re-enforces persisted suspension before a fresh size read can fail", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, null, "suspended"), true);
    await f.watcher.checkOnce();
    expect(f.statements.some((statement) => statement.includes("NOLOGIN"))).toBe(true);
    expect(f.statements.some((statement) => statement.includes("pg_terminate_backend"))).toBe(true);
    expect(f.store.get()).toMatchObject({ state: "suspended", quotaSuspended: true });
    await f.watcher.close();
  });

  test("an operator lowering the quota below the current size suspends at once, with one alert", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, 4 * 1024 * 1024));
    await f.watcher.setQuota(projectId, "production", 2 * 1024 * 1024);
    expect(f.store.get()).toMatchObject({ state: "suspended", quotaSuspended: true });
    expect(f.events.filter((event) => event.startsWith("alert:"))).toEqual([`alert:${projectId}`]);
    expect(f.statements.some((statement) => statement.includes("NOLOGIN"))).toBe(true);
    await f.watcher.close();
  });

  test("an operator lowering the quota above the current size leaves a ready database open", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, 1024 * 1024));
    await f.watcher.setQuota(projectId, "production", 2 * 1024 * 1024);
    expect(f.store.get().state).toBe("ready");
    expect(f.statements.some((statement) => statement.includes("NOLOGIN"))).toBe(false);
    await f.watcher.close();
  });

  test("an operator quota increase (the only way out) re-enables a suspended role only when its current size fits", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES, "suspended"));
    await f.watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES);
    expect(f.store.get().state).toBe("suspended"); // a quota that does not exceed the size reopens nothing
    await f.watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES * 2);
    expect(f.store.get().state).toBe("ready");
    expect(f.statements.some((statement) => statement.includes("LOGIN"))).toBe(true);
    await f.watcher.close();
  });
});
