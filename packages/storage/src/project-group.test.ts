/** The optional project group label (migration 0027): schema, validation, set/clear, listing and the deletion rules. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { openStorage, type Storage } from "./database";
import { DeploymentStore, PROJECT_GROUP, isProjectGroup } from "./deployment-store";
import { MIGRATIONS, migrate } from "./migrations";

const open: Storage[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

const AT = "2026-01-01T00:00:00.000Z";

function setup() {
  const storage = openStorage(":memory:");
  open.push(storage);
  let n = 0;
  const store = new DeploymentStore(storage.db, { generateId: (prefix) => `${prefix}_${++n}`, clock: () => 10_000 });
  return { storage, store };
}

describe("project group (migration 0027)", () => {
  test("is the next contiguous migration and a project written before it has no group", () => {
    const ids = MIGRATIONS.map((m) => m.id);
    // 0027 is the one after 0026 (later migrations are appended after it)
    expect(ids[ids.indexOf("0027_project_group") - 1]).toBe("0026_artifact_runtime_memory");
    const sqlite = new Database(":memory:", { strict: true });
    migrate(sqlite, MIGRATIONS.slice(0, ids.indexOf("0027_project_group")));
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('p1', 'x')");
    migrate(sqlite);
    expect(sqlite.query<{ group_label: string | null }, []>("SELECT group_label FROM projects").get()?.group_label).toBeNull();
    sqlite.close();
  });

  test("the column's CHECK accepts and refuses exactly what the API's pattern does", () => {
    const { storage } = setup();
    const accepted = ["a", "0", "clinicare", "clinicare-api", "a-b-c", "a--b", "x".repeat(40), "9a9"];
    const refused = ["", "-a", "a-", "-", "A", "Clinicare", "a_b", "a b", "a.b", "x".repeat(41), "é", "a\n", "a/b"];
    let i = 0;
    for (const value of accepted) {
      expect(PROJECT_GROUP.test(value)).toBe(true);
      expect(() => storage.sqlite.exec(`INSERT INTO projects (id, created_at, group_label) VALUES ('ok${i++}', 'x', '${value}')`)).not.toThrow();
    }
    for (const value of refused) {
      expect(PROJECT_GROUP.test(value)).toBe(false);
      expect(() => storage.sqlite.query("INSERT INTO projects (id, created_at, group_label) VALUES (?, 'x', ?)").run(`bad${i++}`, value)).toThrow();
    }
  });

  test("createProject with and without a group; an invalid one is refused before anything is written", () => {
    const { store, storage } = setup();
    expect(store.createProject({ at: AT })).toMatchObject({ id: "prj_1", createdAt: AT, group: null, name: null, siteSlug: null });
    expect(store.createProject({ at: AT, group: null }).group).toBeNull();
    expect(store.createProject({ at: AT, group: "clinicare" })).toMatchObject({ id: "prj_3", createdAt: AT, group: "clinicare", name: null, siteSlug: null });
    expect(store.projectGroup("prj_1")).toBeNull();
    expect(store.projectGroup("prj_3")).toBe("clinicare");
    expect(() => store.createProject({ at: AT, group: "Bad Group" })).toThrow(RangeError);
    expect(storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM projects").get()?.n).toBe(3);
  });

  test("set, change and clear; the identity and deletion marks stay protected", () => {
    const { store, storage } = setup();
    const { id } = store.createProject({ at: AT });
    expect(store.setProjectGroup(id, "clinicare")).toBe(true);
    expect(store.projectGroup(id)).toBe("clinicare");
    expect(store.setProjectGroup(id, "other")).toBe(true);
    expect(store.projectGroup(id)).toBe("other");
    expect(store.setProjectGroup(id, null)).toBe(true);
    expect(store.projectGroup(id)).toBeNull();
    expect(() => store.setProjectGroup(id, "UPPER")).toThrow(RangeError);
    expect(() => storage.sqlite.exec(`UPDATE projects SET created_at = 'y' WHERE id = '${id}'`)).toThrow();
    expect(store.setProjectGroup("prj_unknown", "x")).toBe(false);
    expect(store.setProjectGroup("", "x")).toBe(false);
  });

  test("a project that is being deleted or deleted refuses a change; the tombstone is not listed, a deleting project still is", () => {
    const { store } = setup();
    const a = store.createProject({ at: AT, group: "g" }).id;
    const b = store.createProject({ at: AT, group: "g" }).id;
    const c = store.createProject({ at: AT, group: "h" }).id;
    store.createProject({ at: AT });
    expect(store.groupedProjects()).toEqual([
      { projectId: a, group: "g" },
      { projectId: b, group: "g" },
      { projectId: c, group: "h" },
    ]);
    store.beginProjectDeletion(a);
    expect(store.setProjectGroup(a, "other")).toBe(false);
    expect(store.setProjectGroup(a, null)).toBe(false);
    expect(store.projectGroup(a)).toBe("g");
    expect(store.groupedProjects().map((p) => p.projectId)).toEqual([a, b, c]); // may still hold instances
    store.completeProjectDeletion(a);
    expect(store.setProjectGroup(a, "other")).toBe(false);
    expect(store.groupedProjects().map((p) => p.projectId)).toEqual([b, c]);
  });

  test("isProjectGroup accepts only strings of the pattern", () => {
    expect(isProjectGroup("clinicare")).toBe(true);
    for (const value of [undefined, null, 1, {}, [], "", "A", "-a"]) expect(isProjectGroup(value)).toBe(false);
  });
});
