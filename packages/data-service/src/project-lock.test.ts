import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { InvalidProjectIdError } from "./names";
import {
  DEFAULT_PROJECT_LOCK_WAIT_MS,
  MAX_PROJECT_LOCK_WAIT_MS,
  PLATFORM_LOCK_NAMESPACE,
  acquireProjectTransactionLock,
  projectLockKey,
  type LockClient,
} from "./project-lock";

const project = (n: number): string => `prj_${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;

type Call = { readonly sql: string; readonly params: readonly unknown[] };

/** A scripted client: each query is answered by the next function; unmatched queries fail the test. */
function scripted(...answers: Array<(call: Call) => { rows: unknown[] } | Error>): { client: LockClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      const call = { sql, params };
      calls.push(call);
      const answer = answers[calls.length - 1];
      if (answer === undefined) throw new Error("unexpected query");
      const result = answer(call);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as LockClient;
  return { client, calls };
}
const got = (value: boolean) => () => ({ rows: [{ read_committed: true, got: value }] });
const held = (value: boolean) => () => ({ rows: [{ held: value }] });
const sqlError = (code: string) => () => Object.assign(new Error("secret detail that must never surface"), { code });

describe("project lock key", () => {
  test("the platform namespace is pinned (changing it would split the lock between two builds)", () => {
    expect(PLATFORM_LOCK_NAMESPACE).toBe(createHash("sha256").update("manyforge:advisory-namespace:v1").digest().readInt32BE(0));
    expect(PLATFORM_LOCK_NAMESPACE).toBe(-42_909_703);
  });

  test("depends on the canonical project id only: stable, distinct per project, signed int32s", () => {
    const a = projectLockKey(project(1));
    expect(projectLockKey(project(1))).toEqual(a);
    expect(projectLockKey(project(2)).key).not.toBe(a.key);
    expect(a.namespace).toBe(PLATFORM_LOCK_NAMESPACE);
    for (const part of [a.namespace, a.key]) {
      expect(Number.isInteger(part)).toBe(true);
      expect(part).toBeGreaterThanOrEqual(-(2 ** 31));
      expect(part).toBeLessThan(2 ** 31);
    }
    // Pinned value: the key is a function of the canonical hex and the version label, nothing else.
    expect(a.key).toBe(
      createHash("sha256").update("manyforge-data:project-lock:v1:00000001000040008000000000000000").digest().readInt32BE(0),
    );
  });

  test("refuses an id that is not canonical", () => {
    for (const bad of ["", "prj_x", project(1).toUpperCase(), project(1).replace("prj_", ""), `${project(1)} `]) {
      expect(() => projectLockKey(bad)).toThrow(InvalidProjectIdError);
    }
  });
});

describe("acquireProjectTransactionLock", () => {
  test("asks for the typed two-int4 transaction lock, qualified in pg_catalog, then proves it is held", async () => {
    const { client, calls } = scripted(got(true), held(true));
    expect(await acquireProjectTransactionLock(client, project(1))).toEqual({ ok: true });
    const key = projectLockKey(project(1));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.params).toEqual([key.namespace, key.key]);
    expect(calls[0]?.sql).toContain("pg_catalog.pg_try_advisory_xact_lock($1::pg_catalog.int4, $2::pg_catalog.int4)");
    // The lock is only asked for inside a READ COMMITTED transaction; the same statement reports the level.
    expect(calls[0]?.sql).toContain("CASE WHEN pg_catalog.current_setting('transaction_isolation')::pg_catalog.text = 'read committed'");
    // pg_locks shows int4 keys as unsigned oids.
    expect(calls[1]?.params).toEqual([key.namespace >>> 0, key.key >>> 0]);
    for (const { sql } of calls) {
      expect(sql).not.toMatch(/\bpg_advisory_(?:unlock|lock)\b/); // never a session lock, never an unlock
      expect(sql).not.toMatch(/(?<!pg_catalog\.)\bpg_(?:try_advisory|locks|backend_pid|database|current)/);
    }
  });

  test("the same key for every call on a project, whatever the migration it is for", async () => {
    const first = scripted(got(true), held(true));
    const second = scripted(got(true), held(true));
    await acquireProjectTransactionLock(first.client, project(7));
    await acquireProjectTransactionLock(second.client, project(7));
    expect(first.calls[0]?.params).toEqual(second.calls[0]?.params);
  });

  test("a lock that is not held after acquiring (no transaction block) is a failure, never a success", async () => {
    const { client } = scripted(got(true), held(false));
    expect(await acquireProjectTransactionLock(client, project(1))).toEqual({ ok: false, code: "project_lock_failed" });
  });

  test("polls until the bound, then answers busy without another statement and without throwing", async () => {
    // Always busy and never runs out of answers, so the result cannot depend on how fast the machine is.
    const calls: string[] = [];
    const client = {
      query: async (sql: string) => {
        calls.push(sql);
        return { rows: [{ read_committed: true, got: false }] };
      },
    } as unknown as LockClient;
    const started = performance.now();
    expect(await acquireProjectTransactionLock(client, project(1), { waitMs: 120, pollMs: 20 })).toEqual({
      ok: false,
      code: "project_lock_busy",
    });
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(100); // the whole bound was used (timer granularity allowance)
    expect(waited).toBeLessThan(5_000);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((sql) => sql.includes("pg_try_advisory_xact_lock"))).toBe(true);
    expect(calls.some((sql) => sql.includes("pg_locks"))).toBe(false); // no read-back for a lock never taken
  });

  test("any transaction isolation level but READ COMMITTED is refused after one statement, without waiting and without a read-back", async () => {
    const calls: string[] = [];
    const client = {
      query: async (sql: string) => {
        calls.push(sql);
        return { rows: [{ read_committed: false, got: null }] };
      },
    } as unknown as LockClient;
    const started = performance.now();
    expect(await acquireProjectTransactionLock(client, project(1), { waitMs: 5_000 })).toEqual({ ok: false, code: "project_lock_failed" });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(calls).toHaveLength(1);
  });

  test("waitMs 0 tries exactly once", async () => {
    const { client, calls } = scripted(got(false));
    expect(await acquireProjectTransactionLock(client, project(1), { waitMs: 0 })).toEqual({ ok: false, code: "project_lock_busy" });
    expect(calls).toHaveLength(1);
  });

  test("acquires on a later attempt once the holder is gone", async () => {
    const { client, calls } = scripted(got(false), got(false), got(true), held(true));
    expect(await acquireProjectTransactionLock(client, project(1), { waitMs: 5_000, pollMs: 10 })).toEqual({ ok: true });
    expect(calls).toHaveLength(4);
  });

  test("maps a failed query to a fixed code carrying only the SQLSTATE, never the message", async () => {
    for (const state of ["25P02", "57014", "08006", "42501"]) {
      const { client } = scripted(sqlError(state));
      const result = await acquireProjectTransactionLock(client, project(1));
      expect(result).toEqual({ ok: false, code: "project_lock_failed", errorCode: state });
      expect(JSON.stringify(result)).not.toContain("secret detail");
    }
    const noCode = scripted(() => new Error("boom"));
    const noCodeResult = await acquireProjectTransactionLock(noCode.client, project(1));
    expect(noCodeResult).toEqual({ ok: false, code: "project_lock_failed" });
    expect("errorCode" in noCodeResult).toBe(false); // absent, not undefined or a message
    const readBack = scripted(got(true), sqlError("57P01"));
    expect(await acquireProjectTransactionLock(readBack.client, project(1))).toEqual({
      ok: false,
      code: "project_lock_failed",
      errorCode: "57P01",
    });
  });

  test("programming errors throw before any query: a non-canonical id, an out-of-range wait or poll", async () => {
    const { client, calls } = scripted();
    await expect(acquireProjectTransactionLock(client, "prj_nope")).rejects.toBeInstanceOf(InvalidProjectIdError);
    for (const waitMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_PROJECT_LOCK_WAIT_MS + 1]) {
      await expect(acquireProjectTransactionLock(client, project(1), { waitMs })).rejects.toBeInstanceOf(RangeError);
    }
    for (const pollMs of [0, 9, 1_001, 2.5]) {
      await expect(acquireProjectTransactionLock(client, project(1), { pollMs })).rejects.toBeInstanceOf(RangeError);
    }
    expect(calls).toHaveLength(0);
  });

  test("the default wait is within the maximum", () => {
    expect(DEFAULT_PROJECT_LOCK_WAIT_MS).toBeLessThanOrEqual(MAX_PROJECT_LOCK_WAIT_MS);
  });
});

describe("project lock source", () => {
  const source = readFileSync(new URL("./project-lock.ts", import.meta.url), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("takes no session lock, sets no GUC and keeps no module state", () => {
    expect(code).not.toMatch(/pg_advisory_lock|pg_try_advisory_lock|pg_advisory_unlock/);
    expect(code).not.toMatch(/\bSET\b|set_config|lock_timeout/i);
    expect(code).not.toMatch(/^(?:let|var)\s/m);
    expect(code).not.toMatch(/new (?:Map|Set|WeakMap)\b/);
  });

  test("the provisioner takes the lock as the first statement after BEGIN in each in-database transaction", () => {
    const provisioner = readFileSync(new URL("./provisioner.ts", import.meta.url), "utf8");
    const begins = [
      ...provisioner.matchAll(/await client\.query\("BEGIN ISOLATION LEVEL READ COMMITTED"\);\s*try \{\s*await this\.#lockProject\(client, projectId, "(\w+)"\);/g),
    ];
    expect(begins.map((match) => match[1])).toEqual(["schema_failed", "grants_failed"]);
    // Every BEGIN on the project-database client is one of those two, and none is a plain BEGIN.
    expect([...provisioner.matchAll(/client\.query\("BEGIN[^"]*"\)/g)]).toHaveLength(2);
    expect(provisioner).not.toMatch(/client\.query\("BEGIN"\)/);
  });

  test("the provisioner's in-database stages make one immediate try, never a wait", () => {
    const provisioner = readFileSync(new URL("./provisioner.ts", import.meta.url), "utf8");
    const calls = [...provisioner.matchAll(/acquireProjectTransactionLock\(([^)]*)\)/g)];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toContain("{ waitMs: 0 }");
  });
});
