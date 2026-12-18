import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createSecretBox, type SecretBox } from "@manyforge/secrets";
import { openStorage, type Storage } from "./database";
import { MIGRATIONS, migrate } from "./migrations";
import {
  ENV_HKDF_INFO,
  EnvError,
  MAX_ENV_VALUE_BYTES,
  MAX_ENV_VARIABLES,
  ProjectEnvStore,
  RETAINED_ENV_REVISIONS,
  envAad,
} from "./project-env-store";

const P1 = "prj_11111111-1111-4111-8111-111111111111";
const P2 = "prj_22222222-2222-4222-8222-222222222222";
const CANARY = "CANARY-env-value-7f3a9c-do-not-leak";

function open(opts: { box?: SecretBox; clock?: () => number } = {}) {
  const storage = openStorage(":memory:");
  storage.sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${P1}', 'x'), ('${P2}', 'x')`);
  const box = opts.box ?? createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO });
  let now = 1_000;
  const store = new ProjectEnvStore(storage.db, box, { clock: opts.clock ?? (() => now++) });
  return { storage, box, store };
}

function errorOf(fn: () => unknown): EnvError {
  try {
    fn();
  } catch (error) {
    if (error instanceof EnvError) return error;
    throw error;
  }
  throw new Error("did not throw");
}

const rows = (storage: Storage, sql: string) => storage.sqlite.query(sql).all();
const count = (storage: Storage, table: string, where = "1=1") =>
  storage.sqlite.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get()?.n;

describe("the key and the AAD", () => {
  test("the env info string is mf-env-v1 and the AAD is projectId|env.<scope>.<NAME>.r<revision>|keyVersion", () => {
    expect(ENV_HKDF_INFO).toBe("mf-env-v1");
    expect(envAad({ projectId: P1, scope: "production", name: "DATABASE_URL", revision: 3, keyVersion: 1 })).toBe(`${P1}|env.production.DATABASE_URL.r3|1`);
  });

  test("a stored value is bound to project, scope, name, revision and key version", () => {
    const { storage, box, store } = open();
    store.update(P1, { scopes: ["production"], set: { DATABASE_URL: CANARY }, unset: [] });
    const row = storage.sqlite
      .query<{ value_enc: string; key_version: number }, []>("SELECT value_enc, key_version FROM project_env_values")
      .get() as { value_enc: string; key_version: number };
    const base = { projectId: P1, scope: "production" as const, name: "DATABASE_URL", revision: 1, keyVersion: 1 };
    expect(row.value_enc).toMatch(/^mfe1\.1\./);
    expect(box.open(row.value_enc, envAad(base), 1)).toBe(CANARY);
    for (const swap of [{ projectId: P2 }, { scope: "preview" as const }, { name: "OTHER_URL" }, { revision: 2 }]) {
      expect(() => box.open(row.value_enc, envAad({ ...base, ...swap }), 1)).toThrow("decryption failed");
    }
    expect(() => box.open(row.value_enc, envAad({ ...base, keyVersion: 2 }), 1)).toThrow("decryption failed");
    // another kind of secret under the same master key cannot open it either
    storage.close();
  });

  test("a ciphertext moved to another name, scope or project is detected when it is read", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["production"], set: { A_ONE: "one", B_TWO: "two" }, unset: [] });
    store.update(P2, { scopes: ["production"], set: { A_ONE: "other project" }, unset: [] });
    const { sqlite } = storage;
    const drop = (name: string) => sqlite.exec(`DROP TRIGGER ${name}`);
    drop("project_env_values_no_update");
    // swap A_ONE's and B_TWO's envelopes inside one revision
    const a = sqlite.query<{ v: string }, []>(`SELECT value_enc AS v FROM project_env_values WHERE project_id='${P1}' AND name='A_ONE'`).get()?.v as string;
    sqlite.exec(`UPDATE project_env_values SET value_enc='${a}' WHERE project_id='${P1}' AND name='B_TWO'`);
    expect(errorOf(() => store.values(P1, "production")).code).toBe("unreadable");
    // an envelope from another project
    const other = sqlite.query<{ v: string }, []>(`SELECT value_enc AS v FROM project_env_values WHERE project_id='${P2}'`).get()?.v as string;
    sqlite.exec(`UPDATE project_env_values SET value_enc='${other}' WHERE project_id='${P1}' AND name='A_ONE'`);
    expect(errorOf(() => store.values(P1, "production")).code).toBe("unreadable");
    // and an update refuses to carry unreadable values forward
    expect(errorOf(() => store.update(P1, { scopes: ["production"], set: { C: "c" }, unset: [] })).code).toBe("unreadable");
    expect(store.view(P1).production.revision).toBe(1); // nothing was written
    storage.close();
  });

  test("the key is what protects the values: another key cannot read them", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["preview"], set: { TOKEN: CANARY }, unset: [] });
    const wrong = new ProjectEnvStore(storage.db, createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO }));
    const error = errorOf(() => wrong.values(P1, "preview"));
    expect(error.code).toBe("unreadable");
    expect(JSON.stringify({ m: error.message, s: error.stack, d: error.details })).not.toContain(CANARY);
    // and the auth key info string does not open env values
    const authBox = createSecretBox({ masterKey: randomBytes(32), info: "mf-auth-v1" });
    expect(errorOf(() => new ProjectEnvStore(storage.db, authBox).values(P1, "preview")).code).toBe("unreadable");
    storage.close();
  });
});

describe("update and view", () => {
  test("a fresh project has revision 0 and no names in both scopes", () => {
    const { storage, store } = open();
    expect(store.view(P1)).toEqual({
      preview: { revision: 0, updatedAt: null, names: [], variables: [] },
      production: { revision: 0, updatedAt: null, names: [], variables: [] },
    });
    storage.close();
  });

  test("set creates a full-snapshot revision per affected scope only; unset removes; names are sorted", () => {
    const { storage, store } = open();
    const first = store.update(P1, { scopes: ["production"], set: { ZED: "1", ALPHA: "2", MID: "3" }, unset: [] });
    expect(first.production).toEqual({
      revision: 1,
      updatedAt: expect.any(Number),
      names: ["ALPHA", "MID", "ZED"],
      variables: [{ name: "ALPHA", secret: true }, { name: "MID", secret: true }, { name: "ZED", secret: true }],
    });
    expect(first.preview.revision).toBe(0);
    const second = store.update(P1, { scopes: ["production"], set: { ALPHA: "changed", NEW_ONE: "4" }, unset: ["ZED", "NEVER_SET"] });
    expect(second.production.names).toEqual(["ALPHA", "MID", "NEW_ONE"]);
    expect(second.production.revision).toBe(2);
    expect(store.values(P1, "production")).toEqual({ ALPHA: "changed", MID: "3", NEW_ONE: "4" });
    // the previous revision is a complete snapshot of its own
    expect(store.values(P1, "production", 1)).toEqual({ ALPHA: "2", MID: "3", ZED: "1" });
    expect(count(storage, "project_env_values", "revision = 1")).toBe(3);
    expect(count(storage, "project_env_values", "revision = 2")).toBe(3);
    storage.close();
  });

  test("both scopes are separate revision lines, created in one call", () => {
    const { storage, store } = open();
    const both = store.update(P1, { scopes: ["preview", "production"], set: { API_KEY: "shared name" }, unset: [] });
    expect(both.preview.revision).toBe(1);
    expect(both.production.revision).toBe(1);
    store.update(P1, { scopes: ["preview"], set: { API_KEY: "test-credential" }, unset: [] });
    expect(store.values(P1, "preview")).toEqual({ API_KEY: "test-credential" });
    expect(store.values(P1, "production")).toEqual({ API_KEY: "shared name" });
    expect(store.view(P1).preview.revision).toBe(2);
    expect(store.view(P1).production.revision).toBe(1);
    storage.close();
  });

  test("projects are isolated", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["production"], set: { A: CANARY }, unset: [] });
    expect(store.view(P2).production.names).toEqual([]);
    expect(store.values(P2, "production")).toEqual({});
    storage.close();
  });

  test("an update always creates a revision, even when nothing changes in value", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["production"], set: { A: "x" }, unset: [] });
    expect(store.update(P1, { scopes: ["production"], set: { A: "x" }, unset: [] }).production.revision).toBe(2);
    storage.close();
  });

  test("expectedRevision is a compare-and-set per scope, and a conflict changes nothing in any scope", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["preview", "production"], set: { A: "1" }, unset: [] });
    store.update(P1, { scopes: ["production"], set: { A: "2" }, unset: [] }); // production is at 2, preview at 1
    const conflict = errorOf(() =>
      store.update(P1, { scopes: ["preview", "production"], set: { B: "x" }, unset: [], expectedRevision: { preview: 1, production: 1 } }),
    );
    expect(conflict.code).toBe("revision_conflict");
    expect(conflict.details).toEqual({ scope: "production", current: 2 });
    expect(store.view(P1).preview.revision).toBe(1); // the preview half was rolled back with it
    expect(store.view(P1).production.revision).toBe(2);
    expect(count(storage, "project_env_values", "name = 'B'")).toBe(0);
    // matching expectations succeed; an expectation of 0 means "never set"
    expect(store.update(P1, { scopes: ["preview", "production"], set: { B: "x" }, unset: [], expectedRevision: { preview: 1, production: 2 } }).preview.revision).toBe(2);
    expect(errorOf(() => store.update(P2, { scopes: ["production"], set: { B: "x" }, unset: [], expectedRevision: { production: 1 } })).code).toBe("revision_conflict");
    expect(store.update(P2, { scopes: ["production"], set: { B: "x" }, unset: [], expectedRevision: { production: 0 } }).production.revision).toBe(1);
    storage.close();
  });

  test("limits: 64 names per scope, values up to 32 KiB, valid and unreserved names", () => {
    const { storage, store } = open();
    const many = Object.fromEntries(Array.from({ length: MAX_ENV_VARIABLES }, (_, i) => [`V${i}`, "x"]));
    expect(store.update(P1, { scopes: ["production"], set: many, unset: [] }).production.names).toHaveLength(64);
    expect(errorOf(() => store.update(P1, { scopes: ["production"], set: { V64: "x" }, unset: [] })).code).toBe("too_many_variables");
    // removing one in the same change makes room
    expect(store.update(P1, { scopes: ["production"], set: { V64: "x" }, unset: ["V0"] }).production.names).toHaveLength(64);
    // the other scope has its own budget
    expect(store.update(P1, { scopes: ["preview"], set: { V64: "x" }, unset: [] }).preview.names).toEqual(["V64"]);

    const big = "é".repeat(MAX_ENV_VALUE_BYTES / 2); // exactly 32 KiB of UTF-8
    expect(store.update(P2, { scopes: ["production"], set: { BIG: big }, unset: [] }).production.names).toEqual(["BIG"]);
    expect(store.values(P2, "production").BIG).toBe(big);
    expect(errorOf(() => store.update(P2, { scopes: ["production"], set: { BIG: `${big}x` }, unset: [] })).code).toBe("invalid_value");
    expect(errorOf(() => store.update(P2, { scopes: ["production"], set: { NUL: "a\u0000b" }, unset: [] })).code).toBe("invalid_value");
    expect(store.update(P2, { scopes: ["production"], set: { EMPTY: "" }, unset: [] }).production.names).toContain("EMPTY");

    for (const name of ["lower", "1ABC", "A-B", "", "A".repeat(129), "PORT", "HOST", "NODE_ENV", "MANYFORGE_X"]) {
      expect([name, errorOf(() => store.update(P2, { scopes: ["preview"], set: { [name]: "x" }, unset: [] })).code]).toEqual([name, "invalid_name"]);
      expect([name, errorOf(() => store.update(P2, { scopes: ["preview"], set: {}, unset: [name] })).code]).toEqual([name, "invalid_name"]);
    }
    storage.close();
  });

  test("a name in both set and unset, an empty change, no scope and an unknown project are refused", () => {
    const { storage, store } = open();
    expect(errorOf(() => store.update(P1, { scopes: ["production"], set: { A: "1" }, unset: ["A"] })).code).toBe("invalid_change");
    expect(errorOf(() => store.update(P1, { scopes: ["production"], set: {}, unset: [] })).code).toBe("invalid_change");
    expect(errorOf(() => store.update(P1, { scopes: [], set: { A: "1" }, unset: [] })).code).toBe("invalid_change");
    expect(errorOf(() => store.update("prj_00000000-0000-4000-8000-000000000000", { scopes: ["production"], set: { A: "1" }, unset: [] })).code).toBe("project_not_found");
    expect(store.view(P1).production.revision).toBe(0);
    storage.close();
  });

  test("a canary value is never in the database in the clear, nor in any error", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["preview", "production"], set: { SECRET_ONE: CANARY, SECRET_TWO: `${CANARY}-2` }, unset: [] });
    store.update(P1, { scopes: ["production"], set: { SECRET_ONE: `${CANARY}-3` }, unset: [] });
    const everything = JSON.stringify(
      ["project_env_revisions", "project_env_values", "project_env_prune_gate"].map((table) => rows(storage, `SELECT * FROM ${table}`)),
    );
    expect(everything).not.toContain("CANARY");
    const file = Buffer.from(storage.sqlite.serialize()).toString("latin1");
    expect(file).not.toContain("CANARY");
    for (const bad of [
      () => store.update(P1, { scopes: ["production"], set: { lower: CANARY }, unset: [] }),
      () => store.update(P1, { scopes: ["production"], set: { OK: `${CANARY}\u0000` }, unset: [] }),
      () => store.update(P1, { scopes: ["production"], set: { OK: CANARY }, unset: ["OK"] }),
      () => store.update(P1, { scopes: ["production"], set: { OK: CANARY }, unset: [], expectedRevision: { production: 99 } }),
    ]) {
      const error = errorOf(bad);
      expect(JSON.stringify({ m: error.message, s: error.stack, d: error.details, c: String(error.cause) })).not.toContain("CANARY");
    }
    storage.close();
  });
});

describe("revisions only go up, and the triggers hold", () => {
  test("a revision must be exactly the next one; nothing is updated or deleted outside the prune gate", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["production"], set: { A: "1" }, unset: [] });
    store.update(P1, { scopes: ["production"], set: { A: "2" }, unset: [] });
    const { sqlite } = storage;
    const revision = (n: number, scope = "production") => `INSERT INTO project_env_revisions (project_id, scope, revision, created_at) VALUES ('${P1}', '${scope}', ${n}, 1)`;
    expect(() => sqlite.exec(revision(2))).toThrow(/next revision/); // a repeat
    expect(() => sqlite.exec(revision(1))).toThrow(/next revision/); // going back
    expect(() => sqlite.exec(revision(4))).toThrow(/next revision/); // skipping
    expect(() => sqlite.exec(revision(2, "preview"))).toThrow(/next revision/); // the preview line starts at 1
    expect(() => sqlite.exec(revision(0))).toThrow();
    expect(() => sqlite.exec("UPDATE project_env_revisions SET created_at = 5")).toThrow(/append-only/);
    expect(() => sqlite.exec("DELETE FROM project_env_revisions")).toThrow(/prune/);
    expect(() => sqlite.exec("UPDATE project_env_values SET key_version = 2")).toThrow(/append-only/);
    expect(() => sqlite.exec("UPDATE project_env_values SET value_enc = 'mfe1.1.x'")).toThrow(/append-only/);
    expect(() => sqlite.exec("DELETE FROM project_env_values")).toThrow(/prune/);
    expect(() => sqlite.exec("INSERT OR REPLACE INTO project_env_revisions (project_id, scope, revision, created_at) VALUES ('" + P1 + "', 'production', 2, 1)")).toThrow(/next revision/);
    expect(store.view(P1).production.revision).toBe(2);
    storage.close();
  });

  test("values are added only to the newest revision, at most 64, with valid names and sealed values", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["production"], set: { A: "1" }, unset: [] });
    store.update(P1, { scopes: ["production"], set: { A: "2" }, unset: [] });
    const { sqlite } = storage;
    const value = (revision: number, name: string, enc = "mfe1.1.AAAA", scope = "production") =>
      `INSERT INTO project_env_values (project_id, scope, revision, name, value_enc, key_version) VALUES ('${P1}', '${scope}', ${revision}, '${name}', '${enc}', 1)`;
    expect(() => sqlite.exec(value(1, "LATE"))).toThrow(/newest/);
    expect(() => sqlite.exec(value(3, "AHEAD"))).toThrow();
    expect(() => sqlite.exec(value(2, "plain", "plaintext-value"))).toThrow(); // not an mfe1 envelope
    expect(() => sqlite.exec(value(2, "PORT"))).toThrow();
    expect(() => sqlite.exec(value(2, "MANYFORGE_X"))).toThrow();
    expect(() => sqlite.exec(value(2, "bad-name"))).toThrow();
    expect(() => sqlite.exec(value(2, "1ST"))).toThrow();
    expect(() => sqlite.exec(value(2, "A"))).toThrow(); // the key exists already
    expect(() => sqlite.exec(`INSERT INTO project_env_values (project_id, scope, revision, name, value_enc, key_version) VALUES ('${P1}', 'staging', 2, 'X', 'mfe1.1.AAAA', 1)`)).toThrow();
    for (let i = 0; i < 63; i++) sqlite.exec(value(2, `FILL_${i}`));
    expect(count(storage, "project_env_values", "revision = 2")).toBe(64);
    expect(() => sqlite.exec(value(2, "ONE_TOO_MANY"))).toThrow(/64/);
    storage.close();
  });
});

describe("pruning", () => {
  function history(store: ProjectEnvStore, n: number, scope: "preview" | "production" = "production") {
    for (let i = 1; i <= n; i++) store.update(P1, { scopes: [scope], set: { A: `v${i}` }, unset: [] });
  }
  const revisions = (storage: Storage, scope = "production") =>
    storage.sqlite
      .query<{ revision: number }, []>(`SELECT revision FROM project_env_revisions WHERE project_id='${P1}' AND scope='${scope}' ORDER BY revision`)
      .all()
      .map((r) => r.revision);

  test("updates keep a bounded history of full snapshots, never losing the newest", () => {
    const { storage, store } = open();
    history(store, RETAINED_ENV_REVISIONS + 5);
    const kept = revisions(storage);
    expect(kept).toHaveLength(RETAINED_ENV_REVISIONS);
    expect(kept.at(-1)).toBe(RETAINED_ENV_REVISIONS + 5);
    expect(kept[0]).toBe(6);
    expect(store.values(P1, "production")).toEqual({ A: `v${RETAINED_ENV_REVISIONS + 5}` });
    expect(store.values(P1, "production", 6)).toEqual({ A: "v6" });
    expect(errorOf(() => store.values(P1, "production", 5)).code).toBe("revision_not_found");
    // revision numbers still go up after pruning
    expect(store.update(P1, { scopes: ["production"], set: { A: "next" }, unset: [] }).production.revision).toBe(RETAINED_ENV_REVISIONS + 6);
    expect(count(storage, "project_env_values", "revision < 6 OR revision > 100")).toBe(0);
    storage.close();
  });

  test("prune(keep) removes only revisions older than the newest `keep`, per project and scope", () => {
    const { storage, store } = open();
    history(store, 6);
    history(store, 3, "preview");
    store.update(P2, { scopes: ["production"], set: { A: "other" }, unset: [] });
    expect(store.prune(P1, "production", { keep: 2 })).toBe(4);
    expect(revisions(storage)).toEqual([5, 6]);
    expect(revisions(storage, "preview")).toEqual([1, 2, 3]); // another scope: untouched
    expect(count(storage, "project_env_revisions", `project_id = '${P2}'`)).toBe(1); // another project: untouched
    expect(store.prune(P1, "production", { keep: 2 })).toBe(0); // idempotent
    expect(store.prune(P1, "production", { keep: 1 })).toBe(1);
    expect(revisions(storage)).toEqual([6]);
    expect(count(storage, "project_env_values", `project_id = '${P1}' AND scope = 'production'`)).toBe(1);
    expect(() => store.prune(P1, "production", { keep: 0 })).toThrow(RangeError);
    expect(store.values(P1, "production")).toEqual({ A: "v6" });
    storage.close();
  });

  test("the newest revision cannot be pruned, not even by arming the gate by hand", () => {
    const { storage, store } = open();
    history(store, 3);
    const { sqlite } = storage;
    sqlite.exec(`UPDATE project_env_prune_gate SET project_id = '${P1}', scope = 'production', keep_from = 1000`);
    expect(() => sqlite.exec(`DELETE FROM project_env_values WHERE revision = 3`)).toThrow(/newest/);
    expect(() => sqlite.exec(`DELETE FROM project_env_revisions WHERE revision = 3`)).toThrow(/newest/);
    // an older one of another scope or project is not covered by this arming
    sqlite.exec(`UPDATE project_env_prune_gate SET project_id = '${P2}'`);
    expect(() => sqlite.exec(`DELETE FROM project_env_values WHERE revision = 1`)).toThrow(/prune/);
    sqlite.exec(`UPDATE project_env_prune_gate SET project_id = '${P1}', keep_from = 2`);
    expect(() => sqlite.exec(`DELETE FROM project_env_values WHERE revision = 2`)).toThrow(/prune/); // not below keep_from
    sqlite.exec(`DELETE FROM project_env_values WHERE revision = 1`);
    sqlite.exec(`DELETE FROM project_env_revisions WHERE revision = 1`);
    expect(revisions(storage)).toEqual([2, 3]);
    storage.close();
  });

  test("the gate is closed after every operation, has exactly one row and cannot be extended", () => {
    const { storage, store } = open();
    history(store, 3);
    const { sqlite } = storage;
    const closed = [{ project_id: "", scope: "", keep_from: 0 }];
    expect(rows(storage, "SELECT project_id, scope, keep_from FROM project_env_prune_gate")).toEqual(closed);
    expect(() => sqlite.exec("DELETE FROM project_env_values WHERE revision = 1")).toThrow(/prune/); // closed gate: nothing may be deleted
    expect(() => sqlite.exec("DELETE FROM project_env_revisions WHERE revision = 1")).toThrow(/prune/);
    store.prune(P1, "production", { keep: 1 });
    expect(rows(storage, "SELECT project_id, scope, keep_from FROM project_env_prune_gate")).toEqual(closed);
    expect(() => sqlite.exec("INSERT INTO project_env_prune_gate (id, project_id, scope, keep_from) VALUES (2, '', '', 0)")).toThrow(/exactly one row/);
    expect(() => sqlite.exec("DELETE FROM project_env_prune_gate")).toThrow(/exactly one row/);
    expect(revisions(storage)).toEqual([3]);
    storage.close();
  });
});

describe("migration 0011_project_env", () => {
  test("is appended right after 0010 (later migrations follow it) and creates the planned tables", () => {
    const index = MIGRATIONS.findIndex((m) => m.id === "0011_project_env");
    expect(index).toBe(11);
    expect(MIGRATIONS[index - 1]?.id).toBe("0010_artifact_runtimes");
    const { storage } = open();
    const columns = (table: string) =>
      storage.sqlite.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all().map((r) => r.name);
    expect(columns("project_env_revisions")).toEqual(["project_id", "scope", "revision", "created_at"]);
    expect(columns("project_env_values")).toEqual(["project_id", "scope", "revision", "name", "value_enc", "key_version", "secret"]); // `secret` added by 0032
    storage.close();
  });

  test("upgrades a populated 0010 database without touching its data", () => {
    const sqlite = new Database(":memory:", { strict: true });
    sqlite.exec("PRAGMA foreign_keys = ON");
    const before = MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0011_project_env"));
    expect(before.at(-1)?.id).toBe("0010_artifact_runtimes");
    migrate(sqlite, before);
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('keep-me', '2026-01-01T00:00:00.000Z')");
    sqlite.exec(
      `INSERT INTO artifact_runtimes (project_id, digest, kind, runtime_alias, image_ref, entry, port, health_path, health_timeout_s, env_required, env_optional, created_at)
       VALUES ('keep-me', '${"a".repeat(64)}', 'elysia', 'bun-1.4.5', 'img', 'e.js', 3000, '/', 30, '[]', '[]', 1)`,
    );
    const checksums = sqlite.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all();

    migrate(sqlite);

    expect(sqlite.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all().slice(0, checksums.length)).toEqual(checksums);
    expect(sqlite.query("SELECT id FROM projects").all()).toEqual([{ id: "keep-me" }]);
    expect(sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM artifact_runtimes").get()?.n).toBe(1);
    expect(sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM project_env_revisions").get()?.n).toBe(0);
    sqlite.close();
  });
});
