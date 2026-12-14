import { describe, expect, test } from "bun:test";
import type { ProjectAppDatabaseStore } from "@manyforge/storage";
import type { Pool } from "pg";
import { DEFAULT_DATABASE_QUOTA_BYTES, QUOTA_WARN_RATIO } from "./limits";
import { AppDatabaseQuotaWatcher } from "./quota-watcher";

const projectId = "prj_00000000-0000-4000-8000-000000000001";
const row = (quotaBytes = DEFAULT_DATABASE_QUOTA_BYTES, sizeBytes: number | null = null, state: "ready" | "suspended" = "ready") => ({
  projectId,
  scope: "production" as const,
  dbName: "mfp_00000000000040008000000000000001",
  roleName: "mfp_00000000000040008000000000000001",
  quotaBytes,
  sizeBytes,
  state,
  deletedAt: null,
});

function fixture(initial = row()) {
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
      if (current.state !== "ready") return false;
      current = { ...current, state: "suspended" as const };
      events.push("suspended");
      return true;
    },
    resume: () => {
      if (current.state !== "suspended") return false;
      current = { ...current, state: "ready" as const };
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
  const pool = {
    query: async (text: string, values?: unknown[]) => {
      statements.push(`${text.trim()} ${JSON.stringify(values ?? [])}`);
      if (text.includes("pg_database_size")) return { rows: [{ size_bytes: String(current.sizeBytes ?? 0) }] };
      return { rows: [] };
    },
  };
  return {
    watcher: new AppDatabaseQuotaWatcher({
      store: store as unknown as Pick<ProjectAppDatabaseStore, "listAll" | "get" | "recordSize" | "suspend" | "resume" | "setQuota" | "totals">,
      pool: pool as unknown as Pick<Pool, "query">,
    }),
    store,
    events,
    statements,
  };
}

describe("app database quota watcher", () => {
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

  test("an admin quota increase re-enables a suspended role only when its current size fits", async () => {
    const f = fixture(row(DEFAULT_DATABASE_QUOTA_BYTES, DEFAULT_DATABASE_QUOTA_BYTES, "suspended"));
    await f.watcher.setQuota(projectId, "production", DEFAULT_DATABASE_QUOTA_BYTES * 2);
    expect(f.store.get().state).toBe("ready");
    expect(f.statements.some((statement) => statement.includes("LOGIN"))).toBe(true);
    await f.watcher.close();
  });
});
