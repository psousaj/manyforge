import { afterEach, describe, expect, test } from "bun:test";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { hashPreviewId, MAX_PREVIEW_TTL_MS, PreviewStore } from "./preview-store";

const open: Storage[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

const DIGEST = "a".repeat(64);

function setup() {
  const storage = openStorage(":memory:");
  open.push(storage);
  let now = 1_000_000;
  const store = new PreviewStore(storage.db, { clock: () => now });
  const project = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" });
  return { storage, store, project, advance: (ms: number) => void (now += ms) };
}

function mustCreate(store: PreviewStore, projectId: string, ttlMs = 60_000) {
  const r = store.create({ projectId, digest: DIGEST, ttlMs });
  if (!r.ok) throw new Error("create failed");
  return r;
}

describe("PreviewStore", () => {
  test("creates an opaque id, stores only its hash and resolves until expiry", () => {
    const { storage, store, project, advance } = setup();
    const created = mustCreate(store, project.id);
    expect(created.previewId).toMatch(/^[0-9a-f]{32}$/);
    expect(created.expiresAt).toBe(1_060_000);
    const rows = storage.sqlite.query<Record<string, unknown>, []>("SELECT * FROM previews").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id_hash).toBe(hashPreviewId(created.previewId));
    expect(JSON.stringify(rows)).not.toContain(created.previewId);

    expect(store.resolve(created.previewId)).toEqual({
      projectId: project.id,
      digest: DIGEST,
      expiresAt: 1_060_000,
    });
    advance(59_999);
    expect(store.resolve(created.previewId)).toBeDefined();
    advance(1);
    expect(store.resolve(created.previewId)).toBeUndefined();
  });

  test("ids are unique and unknown or malformed ids do not resolve", () => {
    const { store, project } = setup();
    const a = mustCreate(store, project.id);
    const b = mustCreate(store, project.id);
    expect(a.previewId).not.toBe(b.previewId);
    expect(store.resolve("0".repeat(32))).toBeUndefined();
    for (const bad of ["", "A".repeat(32), a.previewId.toUpperCase(), `${a.previewId}0`, a.previewId.slice(1), "%".repeat(32)]) {
      expect(store.resolve(bad)).toBeUndefined();
    }
  });

  test("delete is idempotent and makes the preview unresolvable", () => {
    const { store, project } = setup();
    const created = mustCreate(store, project.id);
    expect(store.delete(created.previewId)).toBe(true);
    expect(store.delete(created.previewId)).toBe(false);
    expect(store.delete("nope")).toBe(false);
    expect(store.resolve(created.previewId)).toBeUndefined();
  });

  test("deleteForProject matches the project, ignores expiry and is idempotent", () => {
    const { storage, store, project, advance } = setup();
    const other = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" });
    const live = mustCreate(store, project.id);
    expect(store.deleteForProject(other.id, live.previewId)).toBe(false);
    expect(store.resolve(live.previewId)).toBeDefined();
    expect(store.deleteForProject("bad id!", live.previewId)).toBe(false);
    expect(store.deleteForProject(project.id, "nope")).toBe(false);

    const expiring = mustCreate(store, project.id, 1000);
    advance(5000);
    expect(store.resolve(expiring.previewId)).toBeUndefined();
    expect(store.deleteForProject(other.id, expiring.previewId)).toBe(false);
    expect(store.deleteForProject(project.id, expiring.previewId)).toBe(true);
    expect(store.deleteForProject(project.id, expiring.previewId)).toBe(false);
    const row = storage.sqlite
      .query<{ deleted_at: number | null }, [string]>("SELECT deleted_at FROM previews WHERE id_hash = ?")
      .get(hashPreviewId(expiring.previewId));
    expect(row?.deleted_at).toBe(1_005_000);
  });

  test("requires an existing project and a bounded explicit ttl", () => {
    const { store, project } = setup();
    expect(store.create({ projectId: "prj_missing", digest: DIGEST, ttlMs: 60_000 })).toEqual({
      ok: false,
      error: { code: "project_not_found", projectId: "prj_missing" },
    });
    for (const ttlMs of [0, 999, -1, 1.5, Number.NaN, Infinity, MAX_PREVIEW_TTL_MS + 1, undefined as unknown as number]) {
      expect(() => store.create({ projectId: project.id, digest: DIGEST, ttlMs })).toThrow(RangeError);
    }
    expect(store.create({ projectId: project.id, digest: DIGEST, ttlMs: MAX_PREVIEW_TTL_MS }).ok).toBe(true);
    expect(() => store.create({ projectId: project.id, digest: "ABC", ttlMs: 60_000 })).toThrow(RangeError);
    expect(() => store.create({ projectId: "../x", digest: DIGEST, ttlMs: 60_000 })).toThrow(RangeError);
  });

  test("database rejects rewriting a preview target or lifetime and un-deleting", () => {
    const { storage, store, project } = setup();
    const created = mustCreate(store, project.id);
    const hash = hashPreviewId(created.previewId);
    expect(() =>
      storage.sqlite.query("UPDATE previews SET expires_at = expires_at + 1 WHERE id_hash = ?").run(hash),
    ).toThrow(/only deletion/);
    expect(() =>
      storage.sqlite.query("UPDATE previews SET digest = ? WHERE id_hash = ?").run("b".repeat(64), hash),
    ).toThrow(/only deletion/);
    store.delete(created.previewId);
    expect(() => storage.sqlite.query("UPDATE previews SET deleted_at = NULL WHERE id_hash = ?").run(hash)).toThrow();
    expect(() =>
      storage.sqlite
        .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, 0, ?)")
        .run("c".repeat(64), project.id, DIGEST, MAX_PREVIEW_TTL_MS + 1),
    ).toThrow();
  });

  test("rows are never replaced, ignored or removed, even with recursive triggers off", () => {
    const { storage, store, project } = setup();
    storage.sqlite.exec("PRAGMA recursive_triggers = OFF");
    expect(storage.sqlite.query<{ recursive_triggers: number }, []>("PRAGMA recursive_triggers").get()?.recursive_triggers).toBe(0);
    const created = mustCreate(store, project.id);
    const hash = hashPreviewId(created.previewId);
    const insert = (verb: string) =>
      storage.sqlite
        .query(
          `${verb} INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, 0, 60000)`,
        )
        .run(hash, project.id, "b".repeat(64));
    for (const verb of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE", "INSERT OR ABORT"]) {
      expect(() => insert(verb)).toThrow(/never replaced/);
    }
    expect(() => storage.sqlite.query("DELETE FROM previews WHERE id_hash = ?").run(hash)).toThrow(/never deleted/);
    expect(() => storage.sqlite.query("DELETE FROM previews").run()).toThrow(/never deleted/);
    expect(() => storage.sqlite.query("REPLACE INTO previews VALUES (?, ?, ?, 0, 60000, NULL)").run(hash, project.id, DIGEST)).toThrow(/never replaced/);
    // The original row is untouched and PreviewStore.delete (a soft delete) still works.
    expect(store.resolve(created.previewId)?.digest).toBe(DIGEST);
    expect(store.delete(created.previewId)).toBe(true);
    expect(storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM previews").get()?.n).toBe(1);
    expect(
      storage.sqlite.query<{ deleted_at: number | null }, []>("SELECT deleted_at FROM previews").get()?.deleted_at,
    ).toBe(1_000_000);
  });

  test("database enforces a minimum lifetime and deletion not before creation", () => {
    const { storage, store, project, advance } = setup();
    const insert = (createdAt: number, expiresAt: number, deletedAt: number | null, id = "d") =>
      storage.sqlite
        .query(
          "INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(id.repeat(64), project.id, DIGEST, createdAt, expiresAt, deletedAt);
    expect(() => insert(1000, 1999, null)).toThrow(/CHECK/);
    expect(() => insert(1000, 2000, 999, "e")).toThrow(/CHECK/);
    insert(1000, 2000, 1000, "f");
    insert(1000, 2000, null, "1");
    // A clock that stepped backwards cannot make delete fail or record a time before creation.
    const created = mustCreate(store, project.id);
    advance(-500_000);
    expect(store.delete(created.previewId)).toBe(true);
    expect(
      storage.sqlite
        .query<{ deleted_at: number }, [string]>("SELECT deleted_at FROM previews WHERE id_hash = ?")
        .get(hashPreviewId(created.previewId))?.deleted_at,
    ).toBe(1_000_000);
  });
});
