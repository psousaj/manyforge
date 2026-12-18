/**
 * The `secret` flag of an environment variable (migration 0032): the migration on a populated database, the flag rules of `update`
 * (bare string keeps it, object sets it, `markSecret` only turns it on, unknown names are refused), the flag as part of the revision
 * snapshot, and that a secret value never leaves `view` while a non-secret one does.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { createSecretBox } from "@manyforge/secrets";
import { openStorage, type Storage } from "./database";
import { MIGRATIONS, migrate } from "./migrations";
import { ENV_HKDF_INFO, EnvError, ProjectEnvStore, envAad, type EnvChange } from "./project-env-store";

const open_: Storage[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const storage of open_.splice(0)) storage.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const P1 = "prj_11111111-1111-4111-8111-111111111111";
const CANARY = "CANARY-secret-flag-value-9c2e-do-not-leak";

function open() {
  const storage = openStorage(":memory:");
  storage.sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${P1}', 'x')`);
  const box = createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO });
  let now = 1_000;
  const store = new ProjectEnvStore(storage.db, box, { clock: () => now++ });
  return { storage, box, store };
}

const change = (extra: Partial<EnvChange>): EnvChange => ({ scopes: ["production"], set: {}, unset: [], ...extra });
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    if (error instanceof EnvError) return error.code;
    throw error;
  }
  return undefined;
};
const flags = (storage: ReturnType<typeof open>["storage"], scope: string, revision: number) =>
  Object.fromEntries(
    storage.sqlite
      .query<{ name: string; secret: number }, [string, number]>("SELECT name, secret FROM project_env_values WHERE scope = ? AND revision = ? ORDER BY name")
      .all(scope, revision)
      .map((r) => [r.name, r.secret === 1]),
  );

/** A database file migrated up to 0031 with a project and the given revisions written the way the store did before the flag. */
function seedBeforeFlag(box: ReturnType<typeof createSecretBox>, revisions: Array<[scope: "preview" | "production", revision: number, values: Record<string, string>]>): string {
  const dir = mkdtempSync(join(tmpdir(), "manyforge-env-secret-"));
  dirs.push(dir);
  const path = join(dir, "db.sqlite");
  const ids = MIGRATIONS.map((m) => m.id);
  const sqlite = new Database(path, { create: true, strict: true });
  migrate(sqlite, MIGRATIONS.slice(0, ids.indexOf("0032_env_secret_flag")));
  expect(sqlite.query("SELECT 1 FROM pragma_table_info('project_env_values') WHERE name = 'secret'").get()).toBeNull();
  sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${P1}', 'x')`);
  for (const [scope, revision, values] of revisions) {
    sqlite.query("INSERT INTO project_env_revisions (project_id, scope, revision, created_at) VALUES (?, ?, ?, ?)").run(P1, scope, revision, 10 * revision);
    for (const [name, value] of Object.entries(values)) {
      const keyVersion = box.keyVersion;
      sqlite
        .query("INSERT INTO project_env_values (project_id, scope, revision, name, value_enc, key_version) VALUES (?, ?, ?, ?, ?, ?)")
        .run(P1, scope, revision, name, box.seal(value, envAad({ projectId: P1, scope, name, revision, keyVersion })), keyVersion);
    }
  }
  sqlite.close();
  return path;
}

describe("migration 0032_env_secret_flag", () => {
  test("is the one after 0031 and adds one NOT NULL column defaulting to 1 with a 0/1 CHECK", () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids[ids.indexOf("0032_env_secret_flag") - 1]).toBe("0031_project_site_hosts");
    const { storage } = open();
    const column = storage.sqlite
      .query<{ name: string; type: string; notnull: number; dflt_value: string }, []>("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('project_env_values') WHERE name = 'secret'")
      .get();
    expect(column).toEqual({ name: "secret", type: "INTEGER", notnull: 1, dflt_value: "1" });
    storage.sqlite.exec(`INSERT INTO project_env_revisions (project_id, scope, revision, created_at) VALUES ('${P1}', 'production', 1, 1)`);
    expect(() => storage.sqlite.exec(`INSERT INTO project_env_values (project_id, scope, revision, name, value_enc, key_version, secret) VALUES ('${P1}', 'production', 1, 'A', 'x', 1, 2)`)).toThrow(/CHECK/);
    storage.close();
  });

  test("a populated 0031 database upgrades: every variable of every revision is secret, still readable, with the append-only triggers intact", () => {
    const box = createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO });
    const path = seedBeforeFlag(box, [
      ["production", 1, { API_KEY: "old-1", PUBLIC_URL: "https://old" }],
      ["production", 2, { API_KEY: "old-2", PUBLIC_URL: "https://example.com" }],
      ["preview", 1, { API_KEY: "preview-key" }],
    ]);
    const storage = openStorage(path); // runs the migrations
    open_.push(storage);
    const rows = storage.sqlite.query<{ scope: string; revision: number; name: string; secret: number }, []>("SELECT scope, revision, name, secret FROM project_env_values ORDER BY scope, revision, name").all();
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.secret === 1)).toBe(true);
    expect(() => storage.sqlite.exec("UPDATE project_env_values SET secret = 0")).toThrow(/append-only/);

    const store = new ProjectEnvStore(storage.db, box, { clock: () => 100 });
    // no value is shown for a variable that existed before the flag, even a URL
    expect(store.view(P1).production).toEqual({
      revision: 2,
      updatedAt: 20,
      names: ["API_KEY", "PUBLIC_URL"],
      variables: [{ name: "API_KEY", secret: true }, { name: "PUBLIC_URL", secret: true }],
    });
    expect(store.view(P1).preview.variables).toEqual([{ name: "API_KEY", secret: true }]);
    // the runtime still reads every old revision
    expect(store.values(P1, "production", 1)).toEqual({ API_KEY: "old-1", PUBLIC_URL: "https://old" });
    expect(store.values(P1, "production")).toEqual({ API_KEY: "old-2", PUBLIC_URL: "https://example.com" });

    // the first update after the upgrade carries every variable forward as secret; the object form makes one visible
    const next = store.update(P1, change({ set: { API_KEY: "new", PUBLIC_URL: { value: "https://new", secret: false } } }));
    expect(next.production.variables).toEqual([{ name: "API_KEY", secret: true }, { name: "PUBLIC_URL", secret: false, value: "https://new" }]);
    expect(flags(storage, "production", 2)).toEqual({ API_KEY: true, PUBLIC_URL: true }); // the old snapshot is untouched
    expect(flags(storage, "production", 3)).toEqual({ API_KEY: true, PUBLIC_URL: false });
    expect(store.values(P1, "production", 2)).toEqual({ API_KEY: "old-2", PUBLIC_URL: "https://example.com" });
  });

  test("migrating again is a no-op and a project without variables is unaffected", () => {
    const box = createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO });
    const path = seedBeforeFlag(box, []);
    const first = openStorage(path);
    first.close();
    const second = openStorage(path);
    open_.push(second);
    migrate(second.sqlite);
    expect(new ProjectEnvStore(second.db, box).view(P1).production).toEqual({ revision: 0, updatedAt: null, names: [], variables: [] });
  });
});

describe("flag rules of update", () => {
  test("a new variable is secret; a bare string keeps the flag of an existing one; the object form sets it", () => {
    const { storage, store } = open();
    const first = store.update(P1, change({ set: { NEW_ONE: "a", PLAIN: { value: "visible", secret: false }, SECR: { value: "s", secret: true } } }));
    expect(first.production.variables).toEqual([
      { name: "NEW_ONE", secret: true },
      { name: "PLAIN", secret: false, value: "visible" },
      { name: "SECR", secret: true },
    ]);
    const second = store.update(P1, change({ set: { PLAIN: "changed", NEW_ONE: "b" } }));
    expect(second.production.variables.find((v) => v.name === "PLAIN")).toEqual({ name: "PLAIN", secret: false, value: "changed" }); // flag kept
    expect(second.production.variables.find((v) => v.name === "NEW_ONE")).toEqual({ name: "NEW_ONE", secret: true });
    expect(store.values(P1, "production")).toEqual({ NEW_ONE: "b", PLAIN: "changed", SECR: "s" });
    storage.close();
  });

  test("secret -> non-secret is possible only with the new value in the object form; and back", () => {
    const { storage, store } = open();
    store.update(P1, change({ set: { TOKEN: CANARY } }));
    expect(store.view(P1).production.variables).toEqual([{ name: "TOKEN", secret: true }]);
    const shown = store.update(P1, change({ set: { TOKEN: { value: "now-public", secret: false } } }));
    expect(shown.production.variables).toEqual([{ name: "TOKEN", secret: false, value: "now-public" }]);
    expect(JSON.stringify(shown)).not.toContain("CANARY");
    const hidden = store.update(P1, change({ set: { TOKEN: { value: "private-again", secret: true } } }));
    expect(hidden.production.variables).toEqual([{ name: "TOKEN", secret: true }]);
    expect(JSON.stringify(hidden)).not.toContain("private-again");
    storage.close();
  });

  test("markSecret flips existing variables to secret without changing their values, each time a new revision", () => {
    const { storage, store } = open();
    store.update(P1, change({ set: { A: { value: "va", secret: false }, B: { value: "vb", secret: false } } }));
    const marked = store.update(P1, change({ markSecret: ["A"] }));
    expect(marked.production.revision).toBe(2);
    expect(marked.production.variables).toEqual([{ name: "A", secret: true }, { name: "B", secret: false, value: "vb" }]);
    expect(store.values(P1, "production")).toEqual({ A: "va", B: "vb" }); // the value did not change
    expect(flags(storage, "production", 1)).toEqual({ A: false, B: false }); // the old revision keeps its snapshot
    expect(flags(storage, "production", 2)).toEqual({ A: true, B: false });
    // already secret: still a new revision, nothing else changes
    expect(store.update(P1, change({ markSecret: ["A"] })).production.revision).toBe(3);
    storage.close();
  });

  test("markSecret of a name that does not exist is invalid_change and writes nothing, in any scope of the change", () => {
    const { storage, store } = open();
    store.update(P1, { scopes: ["production"], set: { ONLY_PROD: { value: "x", secret: false } }, unset: [] });
    expect(code(() => store.update(P1, change({ markSecret: ["NOPE"] })))).toBe("invalid_change");
    // present in production only: a `both` change is refused as a whole
    expect(code(() => store.update(P1, { scopes: ["preview", "production"], set: {}, unset: [], markSecret: ["ONLY_PROD"] }))).toBe("invalid_change");
    expect(store.view(P1).preview.revision).toBe(0);
    expect(store.view(P1).production.revision).toBe(1);
    const message = (() => {
      try {
        store.update(P1, change({ markSecret: ["SOME_UNKNOWN_NAME"] }));
      } catch (error) {
        return String((error as Error).message) + JSON.stringify((error as EnvError).details ?? {});
      }
      return "";
    })();
    expect(message).not.toContain("SOME_UNKNOWN_NAME");
    storage.close();
  });

  test("markSecret together with set or unset of the same name is invalid_change; invalid names and bad entries are refused", () => {
    const { storage, store } = open();
    store.update(P1, change({ set: { A: "1" } }));
    expect(code(() => store.update(P1, change({ set: { A: "2" }, markSecret: ["A"] })))).toBe("invalid_change");
    expect(code(() => store.update(P1, change({ unset: ["A"], markSecret: ["A"] })))).toBe("invalid_change");
    expect(code(() => store.update(P1, change({ markSecret: ["lowercase"] })))).toBe("invalid_name");
    expect(code(() => store.update(P1, change({ markSecret: ["PORT"] })))).toBe("invalid_name"); // reserved
    expect(code(() => store.update(P1, change({ set: { A: { value: "x" } as never } })))).toBe("invalid_value");
    expect(code(() => store.update(P1, change({ set: { A: { value: 5, secret: true } as never } })))).toBe("invalid_value");
    expect(code(() => store.update(P1, change({ set: { A: { value: "x", secret: "yes" } as never } })))).toBe("invalid_value");
    expect(code(() => store.update(P1, change({ set: { A: { value: "a\u0000b", secret: false } } })))).toBe("invalid_value");
    expect(code(() => store.update(P1, change({})))).toBe("invalid_change"); // nothing at all
    expect(store.view(P1).production.revision).toBe(1);
    storage.close();
  });

  test("expectedRevision applies to a flag-only change like to a value change", () => {
    const { storage, store } = open();
    store.update(P1, change({ set: { A: { value: "v", secret: false } } }));
    expect(code(() => store.update(P1, change({ markSecret: ["A"], expectedRevision: { production: 0 } })))).toBe("revision_conflict");
    expect(store.view(P1).production.variables).toEqual([{ name: "A", secret: false, value: "v" }]);
    expect(store.update(P1, change({ markSecret: ["A"], expectedRevision: { production: 1 } })).production.variables).toEqual([{ name: "A", secret: true }]);
    storage.close();
  });

  test("scope both writes the same flags to each scope as separate revisions", () => {
    const { storage, store } = open();
    const both = store.update(P1, { scopes: ["preview", "production"], set: { URL: { value: "https://x", secret: false }, KEY: "k" }, unset: [] });
    for (const scope of ["preview", "production"] as const) {
      expect(both[scope].variables).toEqual([{ name: "KEY", secret: true }, { name: "URL", secret: false, value: "https://x" }]);
    }
    expect(flags(storage, "preview", 1)).toEqual({ KEY: true, URL: false });
    storage.close();
  });
});

describe("what leaves the store, and how it is sealed", () => {
  test("a secret value is in no view; a non-secret value is stored encrypted like any other", () => {
    const { storage, store } = open();
    const view = store.update(P1, change({ set: { HIDDEN: CANARY, SHOWN: { value: "shown-value-4411", secret: false } } }));
    expect(JSON.stringify(view)).not.toContain("CANARY");
    expect(JSON.stringify(view)).toContain("shown-value-4411");
    const file = Buffer.from(storage.sqlite.serialize()).toString("latin1");
    expect(file).not.toContain("CANARY");
    expect(file).not.toContain("shown-value-4411"); // never in the clear on disk, whatever the flag
    storage.close();
  });

  test("flipping the flag in the database makes the value unreadable instead of revealing it", () => {
    const { storage, store } = open();
    store.update(P1, change({ set: { HIDDEN: CANARY, SHOWN: { value: "shown", secret: false } } }));
    storage.sqlite.exec("DROP TRIGGER project_env_values_no_update");
    storage.sqlite.exec("UPDATE project_env_values SET secret = 0 WHERE name = 'HIDDEN'");
    expect(code(() => store.view(P1))).toBe("unreadable"); // the secret row now claims to be plain: it does not open under the plain AAD
    storage.sqlite.exec("UPDATE project_env_values SET secret = 1 WHERE name = 'HIDDEN'");
    storage.sqlite.exec("UPDATE project_env_values SET secret = 1 WHERE name = 'SHOWN'");
    expect(code(() => store.values(P1, "production"))).toBe("unreadable"); // and the other way round
    storage.close();
  });

  test("the plain AAD differs from the secret one only by its suffix", () => {
    const base = { projectId: P1, scope: "production", name: "A", revision: 3, keyVersion: 1 } as const;
    expect(envAad(base)).toBe(envAad({ ...base, secret: true }));
    expect(envAad({ ...base, secret: false })).not.toBe(envAad(base));
  });

  test("retained revisions keep their own flags and pruning never changes them", () => {
    const { storage, store } = open();
    for (let i = 0; i < 12; i++) store.update(P1, change({ set: { A: { value: `v${i}`, secret: i % 2 === 0 } } }));
    expect(store.view(P1).production.revision).toBe(12);
    // revisions 3..12 are retained (10), each with the flag it was written with (odd i -> non-secret)
    for (let revision = 3; revision <= 12; revision++) expect(flags(storage, "production", revision)).toEqual({ A: (revision - 1) % 2 === 0 });
    expect(store.values(P1, "production", 4)).toEqual({ A: "v3" });
    storage.close();
  });
});
