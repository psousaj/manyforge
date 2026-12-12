import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "./database";
import { MIGRATIONS, MigrationError, migrate } from "./migrations";

const dirs: string[] = [];
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "manyforge-storage-"));
  dirs.push(dir);
  return join(dir, "control-plane.sqlite");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const at = "2026-01-01T00:00:00.000Z";

describe("migrations", () => {
  test("create the expected tables and record each migration once", () => {
    const storage = openStorage(":memory:");
    const tables = storage.sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => r.name);
    expect(tables).toEqual(
      expect.arrayContaining(["projects", "deployments", "deployment_transitions", "schema_migrations"]),
    );
    expect(
      storage.sqlite.query("SELECT id FROM schema_migrations").all(),
    ).toEqual(MIGRATIONS.map((m) => ({ id: m.id })));
    storage.close();
  });

  test("rerunning is a no-op", () => {
    const storage = openStorage(":memory:");
    migrate(storage.sqlite);
    migrate(storage.sqlite);
    expect(
      storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM schema_migrations").get()?.n,
    ).toBe(MIGRATIONS.length);
    storage.close();
  });

  test("rejects a modified applied migration and a database ahead of the build", () => {
    const sqlite = new Database(":memory:");
    migrate(sqlite);
    const first = MIGRATIONS[0];
    if (!first) throw new Error("no migrations");
    expect(() => migrate(sqlite, [{ id: first.id, sql: `${first.sql}\n-- edited` }])).toThrow(
      MigrationError,
    );
    expect(() => migrate(sqlite, [])).toThrow(MigrationError);
    sqlite.close();
  });

  test("rejects a pre-existing gap before running any pending SQL", () => {
    const sqlite = new Database(":memory:");
    const base = { id: "0000_base", sql: "CREATE TABLE base (x INTEGER)" };
    const a = { id: "0001_a", sql: "CREATE TABLE a (x INTEGER)" };
    const b = { id: "0002_b", sql: "CREATE TABLE b (x INTEGER)" };
    migrate(sqlite, [base, b]);
    expect(() => migrate(sqlite, [base, a, b])).toThrow(/0002_b is applied but earlier migration 0001_a is not/);
    const names = sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);
    expect(names).not.toContain("a");
    sqlite.close();
  });

  test("a failing migration rolls back entirely", () => {
    const sqlite = new Database(":memory:");
    expect(() =>
      migrate(sqlite, [
        { id: "0000_ok", sql: "CREATE TABLE a (x INTEGER)" },
        { id: "0001_bad", sql: "CREATE TABLE b (x INTEGER); THIS IS NOT SQL" },
      ]),
    ).toThrow();
    const names = sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);
    expect(names).not.toContain("a");
    expect(names).not.toContain("b");
    expect(sqlite.query("SELECT id FROM schema_migrations").all()).toEqual([]);
    sqlite.close();
  });
});

describe("connection", () => {
  test("checks idempotency keys as text in UTF-16 databases", () => {
    const path = tempDbPath();
    const original = new Database(path);
    original.exec("PRAGMA encoding = 'UTF-16le'; CREATE TABLE existing (value TEXT)");
    original.close();

    const storage = openStorage(path);
    try {
      storage.sqlite.query("INSERT INTO projects (id, created_at) VALUES ('p1', ?)").run(at);
      const insert = storage.sqlite.query(`INSERT INTO deployments
        (id, project_id, idempotency_key, kind, status, revision, created_at, updated_at)
        VALUES (?, 'p1', ?, 'artifact', 'received', 0, ?, ?)`);
      expect(insert.run("d1", "k", at, at).changes).toBe(1);
      expect(() => insert.run("d2", "a\0b", at, at)).toThrow(/CHECK/);
    } finally {
      storage.close();
    }
  });

  test("enforces foreign keys and constraints at the database level", () => {
    const storage = openStorage(":memory:");
    const insertDeployment = (project: string, status: string, during: string | null, reason: string | null) =>
      storage.sqlite
        .query(
          `INSERT INTO deployments (id, project_id, idempotency_key, kind, status, during, failure_reason, revision, created_at, updated_at)
           VALUES ('d1', ?, 'k', 'source', ?, ?, ?, 0, ?, ?)`,
        )
        .run(project, status, during, reason, at, at);

    expect(() => insertDeployment("missing", "received", null, null)).toThrow(/FOREIGN KEY/);
    storage.sqlite.query("INSERT INTO projects (id, created_at) VALUES ('p1', ?)").run(at);
    expect(() => insertDeployment("p1", "bogus", null, null)).toThrow(/CHECK/);
    expect(() => insertDeployment("p1", "failed", null, null)).toThrow(/CHECK/);
    expect(() => insertDeployment("p1", "received", "queued", null)).toThrow(/CHECK/);
    insertDeployment("p1", "failed", "building", "boom");
    expect(() =>
      storage.sqlite.query("DELETE FROM projects WHERE id = 'p1'").run(),
    ).toThrow(/FOREIGN KEY/);
    storage.close();
  });

  test("transition audit rows are append-only", () => {
    const storage = openStorage(":memory:");
    storage.sqlite.query("INSERT INTO projects (id, created_at) VALUES ('p1', ?)").run(at);
    storage.sqlite
      .query(
        `INSERT INTO deployments (id, project_id, idempotency_key, kind, status, revision, created_at, updated_at)
         VALUES ('d1', 'p1', 'k', 'source', 'validating', 1, ?, ?)`,
      )
      .run(at, at);
    storage.sqlite
      .query(
        `INSERT INTO deployment_transitions (deployment_id, seq, from_status, to_status, event, at)
         VALUES ('d1', 1, 'received', 'validating', 'validation_started', ?)`,
      )
      .run(at);
    expect(() => storage.sqlite.query("UPDATE deployment_transitions SET at = 'x'").run()).toThrow(/append-only/);
    expect(() => storage.sqlite.query("DELETE FROM deployment_transitions").run()).toThrow(/append-only/);
    storage.close();
  });

  test("INSERT OR REPLACE cannot overwrite an audit row, even with recursive triggers off", () => {
    const storage = openStorage(":memory:");
    expect(
      storage.sqlite.query<{ recursive_triggers: number }, []>("PRAGMA recursive_triggers").get()
        ?.recursive_triggers,
    ).toBe(0);
    storage.sqlite.query("INSERT INTO projects (id, created_at) VALUES ('p1', ?)").run(at);
    storage.sqlite
      .query(
        `INSERT INTO deployments (id, project_id, idempotency_key, kind, status, revision, created_at, updated_at)
         VALUES ('d1', 'p1', 'k', 'source', 'validating', 1, ?, ?)`,
      )
      .run(at, at);
    storage.sqlite
      .query(
        `INSERT INTO deployment_transitions (deployment_id, seq, from_status, to_status, event, at)
         VALUES ('d1', 1, 'received', 'validating', 'validation_started', ?)`,
      )
      .run(at);

    for (const verb of ["INSERT OR REPLACE", "INSERT OR IGNORE", "INSERT"]) {
      expect(() =>
        storage.sqlite
          .query(
            `${verb} INTO deployment_transitions (deployment_id, seq, from_status, to_status, event, at)
             VALUES ('d1', 1, 'received', 'queued', 'validation_passed', 'tampered')`,
          )
          .run(),
      ).toThrow(/append-only/);
    }
    expect(storage.sqlite.query("SELECT * FROM deployment_transitions").all()).toEqual([
      {
        deployment_id: "d1",
        seq: 1,
        from_status: "received",
        to_status: "validating",
        event: "validation_started",
        at,
      },
    ]);
    storage.close();
  });

  test("reopening a disposable file preserves schema and does not re-apply migrations", () => {
    const path = tempDbPath();
    const first = openStorage(path);
    first.sqlite.query("INSERT INTO projects (id, created_at) VALUES ('p1', ?)").run(at);
    first.close();

    const second = openStorage(path);
    expect(second.sqlite.query("SELECT id FROM projects").all()).toEqual([{ id: "p1" }]);
    expect(
      second.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM schema_migrations").get()?.n,
    ).toBe(MIGRATIONS.length);
    expect(second.sqlite.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    second.close();
  });
});
