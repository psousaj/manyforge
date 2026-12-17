import { describe, expect, test } from "bun:test";
import type { ProjectAppDatabaseStore } from "@manyforge/storage";
import type { Pool } from "pg";
import { DEFAULT_DATABASE_QUOTA_BYTES, QUOTA_WARN_RATIO } from "./limits";
import { AppDatabaseQuotaWatcher } from "./quota-watcher";

const projectId = "prj_00000000-0000-4000-8000-000000000001";
const row = (quotaBytes = DEFAULT_DATABASE_QUOTA_BYTES, sizeBytes: number | null = null, state: "ready" | "suspended" | "failed" | "provisioning" = "ready") => ({
  projectId,
  scope: "production" as const,
  dbName: "mfp_00000000000040008000000000000001",
  roleName: "mfp_00000000000040008000000000000001",
  quotaBytes,
  sizeBytes,
  state,
  quotaSuspended: state === "suspended",
  suspendedState: undefined as "ready" | "failed" | "provisioning" | undefined,
  deletedAt: null,
});

function fixture(initial = row(), failMeasure = false, onResumeProvisioning?: (projectId: string, scope: "production" | "preview") => Promise<boolean>) {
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
    beginResume: () => {
      if (current.state !== "suspended") return false;
      current = { ...current, state: "provisioning" as const, quotaSuspended: false };
      events.push("resume-started");
      return true;
    },
    markReady: () => {
      if (current.state !== "provisioning") return false;
      current = { ...current, state: "ready" as const };
      events.push("ready");
      return true;
    },
    markFailed: () => {
      if (current.state !== "provisioning") return false;
      current = { ...current, state: "failed" as const };
      events.push("resume-failed");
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
      store: store as unknown as Pick<ProjectAppDatabaseStore, "listAll" | "get" | "recordSize" | "suspend" | "resume" | "beginResume" | "setQuota" | "totals">,
      pool: pool as unknown as Pick<Pool, "query">,
      ...(onResumeProvisioning === undefined ? {} : { onResumeProvisioning }),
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
    const second = { ...row(DEFAULT_DATABASE_QUOTA_BYTES, null, "failed"), projectId: "prj_00000000-0000-4000-8000-000000000002", scope: "preview" as const, dbName: "mfp_second" };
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

  test("lowering quota suspends an already-ready over-quota database immediately", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES));
    await f.watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES / 2);

    expect(f.store.get()).toMatchObject({ state: "suspended", quotaSuspended: true });
    expect(f.statements.some((statement) => statement.includes("NOLOGIN"))).toBe(true);
    expect(f.statements.some((statement) => statement.includes("pg_terminate_backend"))).toBe(true);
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

  test("an admin quota increase re-enables a suspended role only when its current size fits", async () => {
    let f!: ReturnType<typeof fixture>;
    f = fixture(
      { ...row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES, "suspended"), suspendedState: "ready" },
      false,
      async () => {
        f.store.markReady();
        return true;
      },
    );
    await f.watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES * 2);
    expect(f.store.get().state).toBe("ready");
    await f.watcher.close();
  });

  test("resume keeps the row non-ready until credential application and login verification succeed", async () => {
    const initial = { ...row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES, "suspended"), suspendedState: "ready" as const };
    let observedState: string | undefined;
    const f = fixture(initial, false, async () => {
      observedState = f.store.get().state;
      f.store.markReady();
      return true;
    });

    const resumed = await f.watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES * 2);

    expect(observedState).toBe("provisioning");
    expect(resumed?.state).toBe("ready");
    expect(f.events).toContain("ready");
    await f.watcher.close();
  });

  test("a failed resume remains quota-suspended and can be retried by a later quota update", async () => {
    let f!: ReturnType<typeof fixture>;
    let shouldFail = true;
    f = fixture(
      { ...row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES, "suspended"), suspendedState: "ready" },
      false,
      async () => {
        if (shouldFail) {
          f.store.markFailed();
          return false;
        }
        f.store.markReady();
        return true;
      },
    );

    const first = await f.watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES * 2);
    expect(first).toMatchObject({ state: "suspended", quotaSuspended: true });
    expect(f.events).toContain("resume-failed");

    shouldFail = false;
    const retry = await f.watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES * 3);
    expect(retry?.state).toBe("ready");
    await f.watcher.close();
  });

  test("resume reports a failed attempt separately from its final re-suspended row", async () => {
    const f = fixture(
      { ...row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES, "suspended"), suspendedState: "ready" },
      false,
      async () => {
        f.store.markFailed();
        return false;
      },
    );
    const outcome = await f.watcher.setQuotaWithOutcome(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES * 2);

    expect(outcome).toMatchObject({
      resumeAttempted: true,
      resumeSucceeded: false,
      row: { state: "suspended", quotaSuspended: true },
    });
    await f.watcher.close();
  });

  test("a ready observation that becomes suspended under the scope lock acquires maintenance before resume", async () => {
    let current = { ...row(DEFAULT_DATABASE_QUOTA_BYTES, 1, "ready"), suspendedState: "ready" as const };
    const events: string[] = [];
    let lockHeld = false;
    let initialRead = true;
    const store = {
      listAll: () => [current],
      get: () => {
        const observed = current;
        if (initialRead) {
          initialRead = false;
          current = { ...current, state: "suspended", quotaSuspended: true };
        }
        return observed;
      },
      recordSize: (_id: string, _scope: string, sizeBytes: number) => {
        current = { ...current, sizeBytes };
        return true;
      },
      suspend: () => {
        current = { ...current, state: "suspended", quotaSuspended: true };
        return true;
      },
      beginResume: () => {
        events.push(`beginResume:lock=${lockHeld}`);
        current = { ...current, state: "provisioning", quotaSuspended: false };
        return true;
      },
      setQuota: () => current,
      totals: () => ({ count: 1, quotaBytes: current.quotaBytes, sizeBytes: 1 }),
    };
    const client = {
      query: async (sql: string) => {
        if (sql.includes("shobj_description")) return {
          rows: [{ marker: `manyforge-appdb:v1:${current.projectId}:${current.scope}:${current.roleName}`, owner: current.roleName }],
        };
        if (sql.includes("pg_database_size")) return { rows: [{ size_bytes: "1" }] };
        if (sql.includes("rolcanlogin")) return { rows: [{ rolcanlogin: false }] };
        if (sql.includes("count(*)::text")) return { rows: [{ count: "0" }] };
        return { rows: [] };
      },
    };
    const watcher = new AppDatabaseQuotaWatcher({
      store: store as never,
      pool: { query: async () => { throw new Error("queries require the scope lock"); } } as never,
      withScopeLock: async (_id, _scope, work) => {
        events.push("lock:enter");
        lockHeld = true;
        try {
          return await work(client as never);
        } finally {
          lockHeld = false;
          events.push("lock:leave");
        }
      },
      withCredentialMaintenance: async (_id, _scope, operation) => {
        events.push(`maintenance:lock=${lockHeld}`);
        expect(lockHeld).toBe(false);
        return operation();
      },
      onResumeProvisioning: async () => {
        events.push(`provision:lock=${lockHeld}`);
        current = { ...current, state: "ready" };
        return true;
      },
    });

    const result = await watcher.applyQuotaWithOutcome(projectId, "production");

    expect(events).toEqual([
      "lock:enter",
      "lock:leave",
      "maintenance:lock=false",
      "lock:enter",
      "beginResume:lock=true",
      "lock:leave",
      "provision:lock=false",
    ]);
    expect(result).toMatchObject({ resumeAttempted: true, resumeSucceeded: true, row: { state: "ready" } });
    await watcher.close();
  });
});
