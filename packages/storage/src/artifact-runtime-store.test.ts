import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { RUNTIME_MEMORY_CEILING_MIB, RUNTIME_MIN_MEMORY_MIB } from "@manyforge/artifacts";
import { ArtifactRuntimeStore, type ArtifactRuntimeInput } from "./artifact-runtime-store";
import { MIGRATIONS, migrate } from "./migrations";
import { openStorage } from "./database";

const DIGEST = "a".repeat(64);
const IMAGE = "oven/bun@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b";

const input = (over: Partial<ArtifactRuntimeInput> = {}): ArtifactRuntimeInput => ({
  kind: "astro-ssr",
  runtime: "bun-1.4.5",
  imageRef: IMAGE,
  entry: "server/entry.mjs",
  port: 3000,
  health: { path: "/healthz", timeoutSeconds: 30 },
  env: { required: ["DATABASE_URL"], optional: ["SENTRY_DSN"] },
  ...over,
});

function open() {
  const storage = openStorage(":memory:");
  storage.sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('p1', 'x'), ('p2', 'x')");
  return storage;
}

describe("migration 0010_artifact_runtimes", () => {
  test("is appended right after 0009 (later migrations follow it), and the table has the planned columns", () => {
    const index = MIGRATIONS.findIndex((m) => m.id === "0010_artifact_runtimes");
    expect(index).toBe(10);
    expect(MIGRATIONS[index - 1]?.id).toBe("0009_oauth_hardening");
    const storage = open();
    const columns = storage.sqlite
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('artifact_runtimes') ORDER BY cid")
      .all()
      .map((row) => row.name);
    expect(columns).toEqual([
      "project_id",
      "digest",
      "kind",
      "runtime_alias",
      "image_ref",
      "entry",
      "port",
      "health_path",
      "health_timeout_s",
      "env_required",
      "env_optional",
      "created_at",
      "memory_mib", // added by migration 0026
    ]);
    const pk = storage.sqlite
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('artifact_runtimes') WHERE pk > 0 ORDER BY pk")
      .all()
      .map((row) => row.name);
    expect(pk).toEqual(["project_id", "digest"]);
    storage.close();
  });

  test("upgrades a populated 0009 database without touching its data", () => {
    const sqlite = new Database(":memory:", { strict: true });
    sqlite.exec("PRAGMA foreign_keys = ON");
    const before = MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0010_artifact_runtimes"));
    expect(before.at(-1)?.id).toBe("0009_oauth_hardening");
    migrate(sqlite, before);
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('keep-me', '2026-01-01T00:00:00.000Z')");
    sqlite.exec(
      "INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES ('" +
        "b".repeat(64) + "', 'keep-me', '" + DIGEST + "', 1000, 5000)",
    );
    const checksumsBefore = sqlite.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all();

    migrate(sqlite); // the full list, as the server does on start

    expect(sqlite.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all().slice(0, checksumsBefore.length)).toEqual(checksumsBefore);
    expect(sqlite.query("SELECT id FROM projects").all()).toEqual([{ id: "keep-me" }]);
    expect(sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM previews").get()?.n).toBe(1);
    expect(sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM artifact_runtimes").get()?.n).toBe(0);
    sqlite.close();
  });
});

describe("migration 0033_binary_artifact_runtimes", () => {
  const BEFORE = () => MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0033_binary_artifact_runtimes"));
  const rows = (sqlite: Database) => sqlite.query("SELECT rowid, * FROM artifact_runtimes ORDER BY rowid").all();
  const columns = (sqlite: Database) => sqlite.query("SELECT cid, name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('artifact_runtimes')").all();
  const triggers = (sqlite: Database) =>
    sqlite.query<{ name: string; sql: string }, []>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'artifact_runtimes' ORDER BY name").all();
  const insert = (sqlite: Database, project: string, digest: string, kind: string, memory: string) =>
    sqlite.exec(
      `INSERT INTO artifact_runtimes (project_id, digest, kind, runtime_alias, image_ref, entry, port, health_path, health_timeout_s, env_required, env_optional, created_at, memory_mib)
       VALUES ('${project}', '${digest}', '${kind}', 'bun-1.4.5', 'i', 'e.js', 3000, '/h', 30, '["A"]', '["B"]', 7, ${memory})`,
    );

  test("is appended right after 0032", () => {
    expect(BEFORE().at(-1)?.id).toBe("0032_env_secret_flag");
  });

  test("rebuilds a populated database keeping every row, column, constraint and trigger, and only widens the kind", () => {
    const sqlite = new Database(":memory:", { strict: true });
    sqlite.exec("PRAGMA foreign_keys = ON");
    migrate(sqlite, BEFORE());
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('p1', 'x'), ('p2', 'x')");
    let n = 0;
    for (const project of ["p1", "p2"]) {
      for (const kind of ["astro-ssr", "elysia"]) {
        for (const memory of ["NULL", "128"]) insert(sqlite, project, (n++).toString(16).repeat(64).slice(0, 64), kind, memory);
      }
    }
    expect(() => insert(sqlite, "p1", "f".repeat(64), "binary", "NULL")).toThrow(/CHECK/);
    const before = { rows: rows(sqlite), columns: columns(sqlite), triggers: triggers(sqlite) };
    expect(before.rows).toHaveLength(8);
    expect(before.triggers.map((t) => t.name)).toEqual(["artifact_runtimes_no_delete", "artifact_runtimes_no_replace", "artifact_runtimes_no_update"]);

    migrate(sqlite);

    expect(rows(sqlite)).toEqual(before.rows);
    expect(columns(sqlite)).toEqual(before.columns);
    expect(triggers(sqlite)).toEqual(before.triggers);
    expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(sqlite.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(sqlite.query<{ strict: number }, []>("SELECT strict FROM pragma_table_list WHERE name = 'artifact_runtimes'").get()?.strict).toBe(1);
    expect(sqlite.query("SELECT name FROM sqlite_master WHERE name = 'artifact_runtimes_v2'").all()).toEqual([]);

    expect(() => insert(sqlite, "p1", "f".repeat(64), "binary", "NULL")).not.toThrow();
    expect(() => insert(sqlite, "p1", "e".repeat(64), "static", "NULL")).toThrow(/CHECK/);
    expect(() => insert(sqlite, "p1", "e".repeat(64), "binary", "95")).toThrow(/CHECK/);
    expect(() => insert(sqlite, "ghost", "e".repeat(64), "binary", "NULL")).toThrow(/FOREIGN KEY/);
    expect(() => insert(sqlite, "p1", "f".repeat(64), "elysia", "NULL")).toThrow(/never replaced/);
    expect(() => sqlite.exec("UPDATE artifact_runtimes SET port = 4000")).toThrow(/immutable/);
    expect(() => sqlite.exec("DELETE FROM artifact_runtimes")).toThrow(/never deleted/);
    expect(() => sqlite.exec("DELETE FROM projects WHERE id = 'p1'")).toThrow(/FOREIGN KEY/);
    sqlite.close();
  });

  test("the store records and reads back a binary descriptor", () => {
    const storage = open();
    const store = new ArtifactRuntimeStore(storage.db);
    const recorded = store.record("p1", DIGEST, input({ kind: "binary", runtime: "linux-x64-v1", entry: "server" }));
    expect(store.get("p1", DIGEST)).toEqual(recorded);
    expect(recorded).toMatchObject({ kind: "binary", runtime: "linux-x64-v1", entry: "server" });
    storage.close();
  });
});

describe("ArtifactRuntimeStore", () => {
  test("records a descriptor and reads it back, keyed by project and digest", () => {
    const storage = open();
    const store = new ArtifactRuntimeStore(storage.db, { clock: () => 1234 });
    expect(store.get("p1", DIGEST)).toBeUndefined();
    const recorded = store.record("p1", DIGEST, input());
    expect(recorded).toEqual({
      projectId: "p1",
      digest: DIGEST,
      createdAt: 1234,
      ...input(),
    });
    expect(store.get("p1", DIGEST)).toEqual(recorded);
    expect(store.get("p2", DIGEST)).toBeUndefined(); // another project's identical digest is a different key
    storage.close();
  });

  test("stores a declared memory and returns it; a descriptor without one reads back with no memoryMiB", () => {
    const storage = open();
    const store = new ArtifactRuntimeStore(storage.db);
    expect(store.record("p1", DIGEST, input({ memoryMiB: 128 })).memoryMiB).toBe(128);
    expect(store.get("p1", DIGEST)?.memoryMiB).toBe(128);
    const plain = store.record("p2", DIGEST, input());
    expect("memoryMiB" in plain).toBe(false);
    expect(storage.sqlite.query<{ memory_mib: number | null }, []>("SELECT memory_mib FROM artifact_runtimes WHERE project_id = 'p2'").get()?.memory_mib).toBeNull();
    storage.close();
  });

  test("0026 leaves a row written before it with no declared memory", () => {
    const sqlite = new Database(":memory:", { strict: true });
    sqlite.exec("PRAGMA foreign_keys = ON");
    migrate(sqlite, MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0026_artifact_runtime_memory")));
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('p1', 'x')");
    sqlite.exec(
      `INSERT INTO artifact_runtimes (project_id, digest, kind, runtime_alias, image_ref, entry, port, health_path, health_timeout_s, env_required, env_optional, created_at)
       VALUES ('p1', '${DIGEST}', 'elysia', 'bun-1.4.5', 'i', 'e.js', 3000, '/', 30, '[]', '[]', 1)`,
    );
    migrate(sqlite);
    expect(sqlite.query<{ memory_mib: number | null }, []>("SELECT memory_mib FROM artifact_runtimes").get()?.memory_mib).toBeNull();
    expect(() => sqlite.exec("UPDATE artifact_runtimes SET memory_mib = 128")).toThrow(/immutable/);
    sqlite.close();
  });

  test("the database bounds of memory_mib are the descriptor's structural bounds", () => {
    const storage = open();
    const insert = (value: string) =>
      storage.sqlite.exec(
        `INSERT INTO artifact_runtimes (project_id, digest, kind, runtime_alias, image_ref, entry, port, health_path, health_timeout_s, env_required, env_optional, created_at, memory_mib)
         VALUES ('p1', '${DIGEST}', 'elysia', 'bun-1.4.5', 'i', 'e.js', 3000, '/', 30, '[]', '[]', 1, ${value})`,
      );
    expect(RUNTIME_MIN_MEMORY_MIB).toBe(96);
    expect(RUNTIME_MEMORY_CEILING_MIB).toBe(4096);
    expect(() => insert(String(RUNTIME_MIN_MEMORY_MIB - 1))).toThrow();
    expect(() => insert(String(RUNTIME_MEMORY_CEILING_MIB + 1))).toThrow();
    expect(() => insert(String(RUNTIME_MIN_MEMORY_MIB))).not.toThrow();
    storage.close();
  });

  test("recording again returns the first row unchanged (the row is immutable)", () => {
    const storage = open();
    let now = 1;
    const store = new ArtifactRuntimeStore(storage.db, { clock: () => now++ });
    const first = store.record("p1", DIGEST, input());
    const second = store.record("p1", DIGEST, input({ port: 8080, entry: "other.mjs" }));
    expect(second).toEqual(first);
    expect(storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM artifact_runtimes").get()?.n).toBe(1);
    storage.close();
  });

  test("the same digest in two projects is two rows", () => {
    const storage = open();
    const store = new ArtifactRuntimeStore(storage.db);
    store.record("p1", DIGEST, input());
    store.record("p2", DIGEST, input({ kind: "elysia" }));
    expect(store.get("p1", DIGEST)?.kind).toBe("astro-ssr");
    expect(store.get("p2", DIGEST)?.kind).toBe("elysia");
    storage.close();
  });

  test("rejects malformed keys and an unknown project", () => {
    const storage = open();
    const store = new ArtifactRuntimeStore(storage.db);
    expect(() => store.record("../x", DIGEST, input())).toThrow(RangeError);
    expect(() => store.record("p1", "ABC", input())).toThrow(RangeError);
    expect(store.get("../x", DIGEST)).toBeUndefined();
    expect(store.get("p1", "short")).toBeUndefined();
    expect(() => store.record("ghost", DIGEST, input())).toThrow(); // foreign key
    storage.close();
  });

  test("the database refuses to update, delete or replace a row", () => {
    const storage = open();
    const store = new ArtifactRuntimeStore(storage.db);
    store.record("p1", DIGEST, input());
    const { sqlite } = storage;
    expect(() => sqlite.exec("UPDATE artifact_runtimes SET port = 4000")).toThrow(/immutable/);
    expect(() => sqlite.exec("UPDATE artifact_runtimes SET created_at = 0")).toThrow(/immutable/);
    expect(() => sqlite.exec("DELETE FROM artifact_runtimes")).toThrow(/immutable/);
    expect(() =>
      sqlite.exec(
        `INSERT OR REPLACE INTO artifact_runtimes (project_id, digest, kind, runtime_alias, image_ref, entry, port, health_path, health_timeout_s, env_required, env_optional, created_at)
         VALUES ('p1', '${DIGEST}', 'elysia', 'bun-1.4.5', 'i', 'e.js', 3000, '/', 30, '[]', '[]', 1)`,
      ),
    ).toThrow(/immutable/);
    expect(store.get("p1", DIGEST)?.kind).toBe("astro-ssr");
    storage.close();
  });

  test("the table's CHECK constraints reject values the descriptor can never hold", () => {
    const storage = open();
    const insert = (over: Record<string, string>) => {
      const row = {
        project_id: "'p1'", digest: `'${DIGEST}'`, kind: "'elysia'", runtime_alias: "'bun-1.4.5'", image_ref: "'i'", entry: "'e.js'",
        port: "3000", health_path: "'/'", health_timeout_s: "30", env_required: "'[]'", env_optional: "'[]'", created_at: "1", ...over,
      };
      storage.sqlite.exec(`INSERT INTO artifact_runtimes (${Object.keys(row).join(",")}) VALUES (${Object.values(row).join(",")})`);
    };
    expect(() => insert({ kind: "'nextjs'" })).toThrow();
    expect(() => insert({ port: "80" })).toThrow();
    expect(() => insert({ port: "70000" })).toThrow();
    expect(() => insert({ health_path: "'x'" })).toThrow();
    expect(() => insert({ health_timeout_s: "4" })).toThrow();
    expect(() => insert({ health_timeout_s: "121" })).toThrow();
    expect(() => insert({ env_required: "'{}'" })).toThrow();
    expect(() => insert({ env_optional: "'not json'" })).toThrow();
    expect(() => insert({ digest: "'XYZ'" })).toThrow();
    expect(() => insert({})).not.toThrow();
    storage.close();
  });
});
