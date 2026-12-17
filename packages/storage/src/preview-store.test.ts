import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { MIGRATIONS, migrate } from "./migrations";
import { hashPreviewId, MAX_PREVIEW_TTL_MS, PreviewStore } from "./preview-store";
import { hashAccessCode } from "./preview-id";
import * as schema from "./schema";

const open: Storage[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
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
  test("migration quarantines historical slugs claimed by more than one project", () => {
    const sqlite = new Database(":memory:");
    try {
      const reservationMigration = MIGRATIONS.findIndex((migration) => migration.id === "0020_preview_slug_reservations");
      const generationMigration = MIGRATIONS.findIndex((migration) => migration.id === "0022_preview_generation_identity");
      migrate(sqlite, MIGRATIONS.slice(0, reservationMigration));
      const first = "prj_legacy_one";
      const second = "prj_legacy_two";
      const legacyId = "0123456789abcdef0123456789abcdef";
      sqlite.query("INSERT INTO projects (id, created_at) VALUES (?, ?), (?, ?)").run(first, "x", second, "x");
      sqlite.query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, slug) VALUES (?, ?, ?, 1, 1001, ?)")
        .run(hashPreviewId("historical-name"), first, DIGEST, "historical-name");
      sqlite.query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, slug) VALUES (?, ?, ?, 2000, 3000, ?)")
        .run(hashPreviewId("historical-name"), second, DIGEST, "historical-name");
      sqlite.query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, slug) VALUES (?, ?, ?, 4000, 5000, ?)")
        .run(hashPreviewId("historical-owned"), first, DIGEST, "historical-owned");
      sqlite.query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, 1, 1001)")
        .run(hashPreviewId(legacyId), first, DIGEST);
      sqlite.query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, slug) VALUES (?, ?, ?, 2000, 3000, ?)")
        .run(hashPreviewId(legacyId), second, DIGEST, legacyId);
      sqlite.query(`INSERT INTO runtime_instances
        (id, project_id, kind, digest, preview_id_hash, env_revision, status, was_ready, failure_reason, created_at, updated_at, expires_at)
        VALUES ('rin_legacy_ambiguous', ?, 'preview', ?, ?, 0, 'ready', 1, NULL, 2, 2, 1000),
               ('rin_legacy_lost', ?, 'preview', ?, ?, 0, 'lost', 1, NULL, 4002, 4002, 4999),
               ('rin_legacy_owned', ?, 'preview', ?, ?, 0, 'ready', 1, NULL, 4001, 4001, 4999)`)
        .run(first, DIGEST, hashPreviewId("historical-name"), first, DIGEST, hashPreviewId("historical-owned"), first, DIGEST, hashPreviewId("historical-owned"));
      migrate(sqlite, MIGRATIONS.slice(0, generationMigration));
      const ownedGenerationId = sqlite.query<{ id: number }, [string]>("SELECT id FROM previews WHERE slug = ?").get("historical-owned")?.id;
      if (ownedGenerationId === undefined) throw new Error("expected historical preview row");
      sqlite.query("INSERT INTO managed_preview_retries (preview_id_hash, project_id, digest, expires_at, updated_at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)")
        .run(hashPreviewId("historical-name"), first, DIGEST, 1001, 1, hashPreviewId("historical-owned"), first, DIGEST, 5000, 1);
      migrate(sqlite);
      expect(sqlite.query<{ id: string; preview_generation_id: number | null }, []>(
        "SELECT id, preview_generation_id FROM runtime_instances ORDER BY id",
      ).all()).toEqual([
        { id: "rin_legacy_ambiguous", preview_generation_id: null },
        { id: "rin_legacy_lost", preview_generation_id: ownedGenerationId },
        { id: "rin_legacy_owned", preview_generation_id: ownedGenerationId },
      ]);
      // The retry rows went through 0022's backfill without error; migration 0024 then removed the table (the retry machinery is gone).
      expect(sqlite.query("SELECT name FROM sqlite_master WHERE name = 'managed_preview_retries'").all()).toEqual([]);
      expect(() => sqlite.query(
        "INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, slug) VALUES (?, ?, ?, 6000, 7000, ?)",
      ).run(hashPreviewId("historical-owned"), second, DIGEST, "historical-owned")).toThrow(/reserved/);

      let now = 500;
      const store = new PreviewStore(drizzle(sqlite, { schema }), { clock: () => now });
      sqlite.query("INSERT INTO preview_access_codes (code_hash, preview_id, created_at, expires_at) SELECT ?, id, 1, 900 FROM previews WHERE slug = ? ORDER BY id LIMIT 1")
        .run(hashAccessCode("historical-access-code"), "historical-name");
      expect(store.resolve("historical-name")).toBeUndefined();
      expect(store.resolveByHash(hashPreviewId("historical-name"))).toBeUndefined();
      expect(store.createAccessCode("historical-name")).toBeUndefined();
      expect(store.verifyAccessCode("historical-name", "historical-access-code")).toBeUndefined();
      now = 2500;
      expect(store.resolve(legacyId)).toBeUndefined();
      expect(store.resolveByHash(hashPreviewId(legacyId))).toBeUndefined();
      expect(store.createAccessCode(legacyId)).toBeUndefined();
      expect(store.create({ projectId: first, digest: DIGEST, ttlMs: 1000, slug: legacyId })).toEqual({
        ok: false,
        error: { code: "slug_taken" },
      });
      expect(store.create({ projectId: first, digest: DIGEST, ttlMs: 1000, slug: "historical-name" })).toEqual({
        ok: false,
        error: { code: "slug_taken" },
      });
      expect(store.create({ projectId: second, digest: DIGEST, ttlMs: 1000, slug: "historical-name" })).toEqual({
        ok: false,
        error: { code: "slug_taken" },
      });

      sqlite.exec("PRAGMA recursive_triggers = OFF");
      expect(sqlite.query<{ recursive_triggers: number }, []>("PRAGMA recursive_triggers").get()?.recursive_triggers).toBe(0);
      expect(() => sqlite.query(
        "INSERT OR REPLACE INTO preview_slug_reservations (slug, project_id, ambiguous) VALUES (?, ?, 0)",
      ).run("historical-owned", second)).toThrow(/immutable/);
      expect(() => sqlite.query(
        "INSERT OR REPLACE INTO preview_slug_reservations (slug, project_id, ambiguous) VALUES (?, ?, 0)",
      ).run("historical-name", first)).toThrow(/immutable/);
      expect(sqlite.query<{ slug: string; project_id: string | null; ambiguous: number }, []>(
        "SELECT slug, project_id, ambiguous FROM preview_slug_reservations WHERE slug IN ('historical-owned', 'historical-name') ORDER BY slug",
      ).all()).toEqual([
        { slug: "historical-name", project_id: null, ambiguous: 1 },
        { slug: "historical-owned", project_id: first, ambiguous: 0 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  test("migration 0017 upgrades a populated 0016 previews table without losing rows, index, or guard triggers", () => {
    const sqlite = new Database(":memory:");
    try {
      const previewMigrationIndex = MIGRATIONS.findIndex((migration) => migration.id === "0017_preview_slugs_and_access_codes");
      expect(previewMigrationIndex).toBeGreaterThan(0);
      migrate(sqlite, MIGRATIONS.slice(0, previewMigrationIndex));
      expect(sqlite.query<{ id: string }, []>("SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1").get()?.id)
        .toBe("0016_release_source");
      expect(sqlite.query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('previews') WHERE name = 'slug'",
      ).get()?.name).toBeUndefined();
      expect(sqlite.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'preview_access_codes'",
      ).get()?.name).toBeUndefined();
      sqlite.query("INSERT INTO projects (id, created_at) VALUES (?, ?)").run("prj_upgrade", "2026-01-01T00:00:00.000Z");
      sqlite.query(
        "INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("1".repeat(64), "prj_upgrade", DIGEST, 1000, 61_000, null);
      sqlite.query(
        "INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("2".repeat(64), "prj_upgrade", "b".repeat(64), 2000, 62_000, 3000);
      const before = sqlite
        .query<Record<string, unknown>, []>("SELECT id_hash, project_id, digest, created_at, expires_at, deleted_at FROM previews ORDER BY rowid")
        .all();
      migrate(sqlite);

      const after = sqlite
        .query<Record<string, unknown>, []>("SELECT id_hash, project_id, digest, created_at, expires_at, deleted_at FROM previews ORDER BY id")
        .all();
      expect(after).toEqual(before);
      expect(
        sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'previews'").all().map((row) => row.name),
      ).toEqual(expect.arrayContaining(["previews_artifact", "previews_id_hash", "previews_slug"]));
      expect(
        sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'previews'").all().map((row) => row.name),
      ).toEqual(expect.arrayContaining(["previews_no_replace", "previews_no_delete", "previews_guard_update"]));
      expect(() =>
        sqlite.query("UPDATE previews SET digest = ? WHERE id_hash = ?").run("c".repeat(64), "1".repeat(64)),
      ).toThrow(/only deletion/);
      expect(() => sqlite.query("DELETE FROM previews").run()).toThrow(/never deleted/);
      // The upgraded uniqueness guard permits a hash to be reused once its former row is expired.
      sqlite.query("INSERT INTO preview_slug_reservations (slug, project_id, ambiguous) VALUES ('shop', 'prj_upgrade', 0)").run();
      sqlite.query(
        "INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, slug) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("2".repeat(64), "prj_upgrade", "c".repeat(64), 62_000, 122_000, "shop");
      expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  test("creates an opaque id, stores only its hash and resolves until expiry", () => {
    const { storage, store, project, advance } = setup();
    const created = mustCreate(store, project.id);
    expect(created.previewId).toMatch(/^[a-z0-9]{12}$/);
    expect(created.expiresAt).toBe(1_060_000);
    const rows = storage.sqlite.query<Record<string, unknown>, []>("SELECT * FROM previews").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id_hash).toBe(hashPreviewId(created.previewId));
    expect(JSON.stringify(rows)).not.toContain(created.previewId);

    expect(store.resolve(created.previewId)).toEqual({
      generationId: 1,
      projectId: project.id,
      digest: DIGEST,
      expiresAt: 1_060_000,
      slug: null,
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

  test("rows are never hard-deleted, and only deletion may be recorded; a reused slug adds a row instead of replacing", () => {
    const { storage, store, project } = setup();
    storage.sqlite.exec("PRAGMA recursive_triggers = OFF");
    expect(storage.sqlite.query<{ recursive_triggers: number }, []>("PRAGMA recursive_triggers").get()?.recursive_triggers).toBe(0);
    const created = mustCreate(store, project.id);
    const hash = hashPreviewId(created.previewId);
    // Hard delete is refused: rows are tombstones.
    expect(() => storage.sqlite.query("DELETE FROM previews WHERE id_hash = ?").run(hash)).toThrow(/never deleted/);
    expect(() => storage.sqlite.query("DELETE FROM previews").run()).toThrow(/never deleted/);
    // Reusing the hash after a soft deletion adds a NEW row; it never replaces the old one.
    expect(store.delete(created.previewId)).toBe(true);
    storage.sqlite
      .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, 1000000, 1060000)")
      .run(hash, project.id, "b".repeat(64));
    expect(storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM previews").get()?.n).toBe(2);
    // The original row is untouched and remains a tombstone.
    expect(
      storage.sqlite.query<{ deleted_at: number | null }, [string]>("SELECT deleted_at FROM previews WHERE id_hash = ? ORDER BY id LIMIT 1").get(hash)?.deleted_at,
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

  test("a slug becomes the preview id, resolves, and is stored (never the slug is leaked as a separate secret)", () => {
    const { storage, store, project } = setup();
    const created = store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug: "loja-do-ze" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.previewId).toBe("loja-do-ze");
    expect(store.resolve("loja-do-ze")).toEqual({ generationId: 1, projectId: project.id, digest: DIGEST, expiresAt: 1_060_000, slug: "loja-do-ze" });
    const row = storage.sqlite.query<{ slug: string | null }, [string]>("SELECT slug FROM previews WHERE id_hash = ?").get(hashPreviewId("loja-do-ze"));
    expect(row?.slug).toBe("loja-do-ze");
  });

  test("slug validation: format, reserved and guessable shapes are refused with slug_invalid", () => {
    const { store, project } = setup();
    const cases: Array<[string, "format" | "reserved" | "guessable"]> = [
      ["UPPER", "format"],
      ["a--b", "format"],
      ["-abc", "format"],
      ["abc-", "format"],
      ["a_b", "format"],
      ["x".repeat(41), "format"],
      ["www", "reserved"],
      ["api", "reserved"],
      ["admin", "reserved"],
      ["forge", "reserved"],
      ["static", "reserved"],
      ["prj-anything", "reserved"],
      ["prjfoo", "reserved"],
      ["0123456789ab", "guessable"],
      ["abcdefghijkl", "guessable"],
    ];
    for (const [slug, reason] of cases) {
      const result = store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toEqual({ code: "slug_invalid", reason });
    }
    // A well-formed slug is accepted.
    expect(store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug: "loja-do-ze" }).ok).toBe(true);
  });

  test("a slug remains reserved to its original project after deletion or expiry", () => {
    const { storage, store, project, advance } = setup();
    const other = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" });
    expect(store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug: "loja" }).ok).toBe(true);
    // Same slug, another project, while the first is live.
    const taken = store.create({ projectId: other.id, digest: DIGEST, ttlMs: 60_000, slug: "loja" });
    expect(taken).toEqual({ ok: false, error: { code: "slug_taken" } });
    // Same project, same slug, still live.
    expect(store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug: "loja" }).ok).toBe(false);

    // Deletion permits the owning project to reuse the name, but not a different project.
    expect(store.deleteForProject(project.id, "loja")).toBe(true);
    expect(store.create({ projectId: project.id, digest: "b".repeat(64), ttlMs: 60_000, slug: "loja" }).ok).toBe(true);
    expect(store.deleteForProject(project.id, "loja")).toBe(true);
    expect(store.create({ projectId: other.id, digest: DIGEST, ttlMs: 60_000, slug: "loja" })).toEqual({
      ok: false,
      error: { code: "slug_taken" },
    });

    // Expiry permits reuse only by the original project.
    expect(store.create({ projectId: project.id, digest: DIGEST, ttlMs: 1000, slug: "tempo" }).ok).toBe(true);
    advance(2000);
    expect(store.resolve("tempo")).toBeUndefined();
    expect(store.create({ projectId: project.id, digest: "c".repeat(64), ttlMs: 60_000, slug: "tempo" }).ok).toBe(true);
    expect(store.deleteForProject(project.id, "tempo")).toBe(true);
    expect(store.create({ projectId: other.id, digest: DIGEST, ttlMs: 60_000, slug: "tempo" })).toEqual({
      ok: false,
      error: { code: "slug_taken" },
    });
  });

  test("a reused slug resolves and revokes only its newest live preview row", () => {
    const { store, project, advance } = setup();
    const first = store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug: "shop" });
    if (!first.ok) throw new Error("first create failed");
    const oldCode = store.createAccessCode(first.previewId);
    expect(store.delete(first.previewId)).toBe(true);

    const second = store.create({ projectId: project.id, digest: "b".repeat(64), ttlMs: 60_000, slug: "shop" });
    if (!second.ok) throw new Error("second create failed");
    const newCode = store.createAccessCode(second.previewId);
    expect(store.resolve("shop")?.digest).toBe("b".repeat(64));
    expect(store.verifyAccessCode("shop", newCode as string)).toBe(second.expiresAt);
    expect(store.verifyAccessCode("shop", oldCode as string)).toBeUndefined();
    store.revokeAccessCodes("shop");
    expect(store.verifyAccessCode("shop", newCode as string)).toBeUndefined();

    // Expiry also releases the slug; the next row, not the expired row, is resolved.
    advance(60_001);
    const third = store.create({ projectId: project.id, digest: "c".repeat(64), ttlMs: 60_000, slug: "shop" });
    if (!third.ok) throw new Error("third create failed");
    expect(store.resolve("shop")?.digest).toBe("c".repeat(64));
  });

  test("an expired slug cannot be reassigned to another project", () => {
    const { storage, store, project, advance } = setup();
    const other = new DeploymentStore(storage.db).createProject({ at: "2026-01-02T00:00:00.000Z" });
    expect(store.create({ projectId: project.id, digest: DIGEST, ttlMs: 1000, slug: "reused" }).ok).toBe(true);
    advance(1001);
    const current = store.create({ projectId: other.id, digest: "b".repeat(64), ttlMs: 60_000, slug: "reused" });
    expect(current).toEqual({ ok: false, error: { code: "slug_taken" } });
    expect(store.create({ projectId: project.id, digest: "c".repeat(64), ttlMs: 60_000, slug: "reused" })).toMatchObject({ ok: true });
  });

  test("legacy-shaped slugs are valid unless a live preview already owns the same id", () => {
    const { storage, store, project, advance } = setup();
    const legacyId = "a".repeat(32);
    storage.sqlite
      .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(hashPreviewId(legacyId), project.id, DIGEST, 1_000_000, 1_060_000);
    expect(store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug: legacyId })).toEqual({
      ok: false,
      error: { code: "slug_taken" },
    });
    advance(60_001);
    expect(store.create({ projectId: project.id, digest: "b".repeat(64), ttlMs: 60_000, slug: legacyId })).toMatchObject({
      ok: true,
      previewId: legacyId,
    });
  });

  test("an expired legacy random id cannot be claimed as a slug by another project", () => {
    const { storage, store, project, advance } = setup();
    const other = new DeploymentStore(storage.db).createProject({ at: "2026-01-02T00:00:00.000Z" });
    const legacyId = "0123456789abcdef0123456789abcdef";
    storage.sqlite
      .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(hashPreviewId(legacyId), project.id, DIGEST, 1_000_000, 1_001_000);
    advance(2000);

    expect(store.create({ projectId: other.id, digest: DIGEST, ttlMs: 60_000, slug: legacyId })).toEqual({
      ok: false,
      error: { code: "slug_taken" },
    });
    expect(store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug: legacyId })).toMatchObject({
      ok: true,
      previewId: legacyId,
    });
  });

  test("the slug column is immutable and the stored slug shape is checked", () => {
    const { storage, store, project } = setup();
    const created = store.create({ projectId: project.id, digest: DIGEST, ttlMs: 60_000, slug: "loja-do-ze" });
    if (!created.ok) throw new Error("create failed");
    const hash = hashPreviewId(created.previewId);
    expect(() => storage.sqlite.query("UPDATE previews SET slug = 'other' WHERE id_hash = ?").run(hash)).toThrow(/only deletion/);
    // The CHECK refuses a malformed slug written directly.
    storage.sqlite.query("INSERT INTO preview_slug_reservations (slug, project_id, ambiguous) VALUES ('a--b', ?, 0), ('-bad', ?, 0)").run(project.id, project.id);
    expect(() =>
      storage.sqlite
        .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, slug) VALUES (?, ?, ?, 0, 60000, 'a--b')")
        .run("e".repeat(64), project.id, DIGEST),
    ).toThrow(/CHECK/);
    expect(() =>
      storage.sqlite
        .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, slug) VALUES (?, ?, ?, 0, 60000, '-bad')")
        .run("f".repeat(64), project.id, DIGEST),
    ).toThrow(/CHECK/);
  });

  describe("access codes", () => {
    test("issuing, verifying, revoking and expiry", () => {
      const { storage, store, project, advance } = setup();
      const created = mustCreate(store, project.id);
      const code = store.createAccessCode(created.previewId);
      expect(code).toMatch(/^[a-z0-9]{10}$/);
      // Stored only as a hash, bound to the preview's row id.
      const rows = storage.sqlite.query<{ code_hash: string; preview_id: number }, []>("SELECT code_hash, preview_id FROM preview_access_codes").all();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.preview_id).toBe(1);
      expect(rows[0]?.code_hash).not.toBe(code);
      expect(JSON.stringify(rows)).not.toContain(code);

      expect(store.verifyAccessCode(created.previewId, code as string)).toBe(created.expiresAt);
      // Wrong code, wrong preview, wrong shape: undefined.
      expect(store.verifyAccessCode(created.previewId, "0".repeat(10))).toBeUndefined();
      expect(store.verifyAccessCode("1".repeat(12), code as string)).toBeUndefined();
      expect(store.verifyAccessCode(created.previewId, "BAD-CODE-x")).toBeUndefined();

      // Revoke invalidates it.
      store.revokeAccessCodes(created.previewId);
      expect(store.verifyAccessCode(created.previewId, code as string)).toBeUndefined();

      // A fresh code is live until the preview expires.
      const code2 = store.createAccessCode(created.previewId);
      expect(code2).toMatch(/^[a-z0-9]{10}$/);
      expect(store.verifyAccessCode(created.previewId, code2 as string)).toBe(created.expiresAt);
      advance(60_000);
      expect(store.verifyAccessCode(created.previewId, code2 as string)).toBeUndefined();
    });

    test("deleting the preview invalidates every code, and no code can be issued for an unknown preview", () => {
      const { store, project } = setup();
      const created = mustCreate(store, project.id);
      const code = store.createAccessCode(created.previewId);
      expect(code).toBeDefined();
      expect(store.delete(created.previewId)).toBe(true);
      expect(store.verifyAccessCode(created.previewId, code as string)).toBeUndefined();
      expect(store.createAccessCode(created.previewId)).toBeUndefined();
      expect(store.createAccessCode("z".repeat(12))).toBeUndefined();
    });

    test("access-code rows are append-only and only revocation may be recorded", () => {
      const { storage, store, project } = setup();
      const created = mustCreate(store, project.id);
      const code = store.createAccessCode(created.previewId) as string;
      const hash = storage.sqlite
        .query<{ code_hash: string }, []>("SELECT code_hash FROM preview_access_codes LIMIT 1")
        .get()?.code_hash as string;
      expect(() => storage.sqlite.query("DELETE FROM preview_access_codes").run()).toThrow(/never deleted/);
      expect(() => storage.sqlite.query("UPDATE preview_access_codes SET expires_at = expires_at + 1").run()).toThrow(/only revocation/);
      expect(() =>
        storage.sqlite
          .query("INSERT INTO preview_access_codes (code_hash, preview_id, created_at, expires_at) VALUES (?, ?, 0, 60000)")
          .run(hash, 1),
      ).toThrow(/never replaced/);
      // Revocation is the one allowed change.
      store.revokeAccessCodes(created.previewId);
      expect(store.verifyAccessCode(created.previewId, code)).toBeUndefined();
      expect(() => storage.sqlite.query("UPDATE preview_access_codes SET revoked_at = NULL").run()).toThrow(/only revocation/);
    });
  });

  describe("slug race", () => {
    function tempDbPath(): string {
      const dir = mkdtempSync(join(tmpdir(), "manyforge-previews-"));
      dirs.push(dir);
      return join(dir, "control-plane.sqlite");
    }
    type Outcome =
      | { readonly kind: "result"; readonly result: ReturnType<PreviewStore["create"]> }
      | { readonly kind: "busy"; readonly message: string };

    function runWorker(workerData: {
      path: string;
      projectId: string;
      digest: string;
      slug: string;
      ttlMs: number;
      barrier: SharedArrayBuffer;
    }): Promise<Outcome> {
      return new Promise((resolve, reject) => {
        const worker = new Worker(new URL("./preview-slug-race-worker.fixture.ts", import.meta.url), { workerData });
        worker.once("message", (m: Outcome) => resolve(m));
        worker.once("error", reject);
      });
    }

    test("two concurrent creates for one slug: exactly one wins", async () => {
      const path = tempDbPath();
      const seed = openStorage(path);
      open.push(seed);
      const project = new DeploymentStore(seed.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;

      for (let round = 0; round < 8; round++) {
        const slug = `loja-${round}`;
        const barrier = new SharedArrayBuffer(8);
        const [a, b] = await Promise.all([
          runWorker({ path, projectId: project, digest: DIGEST, slug, ttlMs: 60_000, barrier }),
          runWorker({ path, projectId: project, digest: DIGEST, slug, ttlMs: 60_000, barrier }),
        ]);
        const outcomes = [a, b];
        const winners = outcomes.filter((o) => o.kind === "result" && o.result.ok);
        expect(winners, `round ${round}`).toHaveLength(1);
        for (const loser of outcomes.filter((o) => !winners.includes(o))) {
          if (loser.kind === "busy") expect(loser.message).toMatch(/locked|busy/i);
          else expect(loser.result).toEqual({ ok: false, error: { code: "slug_taken" } });
        }
      }
    });
  });
});
