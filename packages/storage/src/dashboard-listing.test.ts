/**
 * Storage behind the operator dashboard (migrations 0028 to 0030): project names, the project listing, the sealed preview id and its
 * listing, and the session store (hash-only, absolute expiry, bounded live sessions, restart survival).
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretBox } from "@manyforge/secrets";
import { DashboardSessionStore } from "./dashboard-session-store";
import { openStorage, type Storage } from "./database";
import { DeploymentStore, normalizeProjectName } from "./deployment-store";
import { MIGRATIONS, migrate } from "./migrations";
import { hashPreviewId, PREVIEW_ID_HKDF_INFO, PreviewStore } from "./preview-store";

const open: Storage[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const AT = "2026-01-01T00:00:00.000Z";
const DIGEST = "a".repeat(64);
const mem = () => {
  const storage = openStorage(":memory:");
  open.push(storage);
  return storage;
};

describe("migrations 0028 to 0030", () => {
  const ids = MIGRATIONS.map((m) => m.id);
  test("are appended in order with the expected names", () => {
    expect(ids.slice(ids.indexOf("0027_project_group"))).toEqual(["0027_project_group", "0028_project_name", "0029_preview_id_listing", "0030_dashboard_sessions", "0031_project_site_hosts", "0032_env_secret_flag", "0033_binary_artifact_runtimes"]);
  });

  test("a populated 0027 database upgrades keeping every row: names and sealed ids start NULL", () => {
    const sqlite = new Database(":memory:", { strict: true });
    migrate(sqlite, MIGRATIONS.slice(0, ids.indexOf("0028_project_name")));
    sqlite.exec("INSERT INTO projects (id, created_at, group_label) VALUES ('p1', 'x', 'g')");
    sqlite
      .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, 'p1', ?, 1, 1001)")
      .run(hashPreviewId("abcdefghijkl"), DIGEST);
    const before = sqlite.query("SELECT rowid AS rid, * FROM previews").all();
    migrate(sqlite);
    expect(sqlite.query<{ name: string | null; group_label: string }, []>("SELECT name, group_label FROM projects").get()).toEqual({ name: null, group_label: "g" });
    const after = sqlite.query<Record<string, unknown>, []>("SELECT rowid AS rid, * FROM previews").all();
    expect(after).toEqual(before.map((row) => ({ ...(row as object), preview_id_enc: null })));
    sqlite.close();
  });

  test("the name CHECK is the API's rule: 1 to 64 characters, trimmed, no control characters", () => {
    const sqlite = mem().sqlite;
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('p1', 'x')");
    const set = (name: string | null) => sqlite.query("UPDATE projects SET name = ?").run(name);
    for (const ok of ["x", "x".repeat(64), "😀".repeat(64), "Clínica Vida", null]) expect(() => set(ok)).not.toThrow();
    for (const bad of ["", "x".repeat(65), "😀".repeat(65), " x", "x ", "a\u0000b", "a\nb", "a\u0001b", "a\u007Fb"]) {
      expect([JSON.stringify(bad), (() => { try { set(bad); return "accepted"; } catch { return "refused"; } })()]).toEqual([JSON.stringify(bad), "refused"]);
    }
    expect(sqlite.query("SELECT name FROM projects").get()).toEqual({ name: null }); // the last accepted value; every refusal changed nothing
  });

  test("the sealed id column is write-once and only takes an envelope", () => {
    const sqlite = mem().sqlite;
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('p1', 'x')");
    sqlite
      .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, preview_id_enc) VALUES (?, 'p1', ?, 1, 1001, 'mfe1.1.AAAA')")
      .run(hashPreviewId("abcdefghijkl"), DIGEST);
    expect(() => sqlite.exec("UPDATE previews SET preview_id_enc = 'mfe1.1.BBBB'")).toThrow();
    expect(() => sqlite.exec("UPDATE previews SET preview_id_enc = NULL")).toThrow();
    expect(() =>
      sqlite.query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at, preview_id_enc) VALUES (?, 'p1', ?, 1, 1001, 'plain-id')").run(hashPreviewId("zzzzzzzzzzzz"), DIGEST),
    ).toThrow();
  });

  test("0030 on a populated oauth_audit keeps every row and id, continues the sequence, stays append-only and accepts the dashboard events", () => {
    const sqlite = new Database(":memory:", { strict: true });
    migrate(sqlite, MIGRATIONS.slice(0, ids.indexOf("0030_dashboard_sessions")));
    const insert = sqlite.query("INSERT INTO oauth_audit (id, at, event, ip_bucket) VALUES (?, ?, ?, ?)");
    insert.run(1, 100, "login_failed", "203.0.113.0/24");
    insert.run(2, 200, "lockout", "203.0.113.0/24");
    insert.run(10, 300, "unlock", null); // an id gap: the sequence must continue from 10
    const before = sqlite.query("SELECT * FROM oauth_audit ORDER BY id").all();
    const triggersBefore = sqlite.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'oauth_audit' ORDER BY name").all();
    expect(triggersBefore).toHaveLength(3);
    expect(() => insert.run(11, 400, "dashboard_login", null)).toThrow(); // not yet an event
    migrate(sqlite);
    expect(sqlite.query("SELECT * FROM oauth_audit ORDER BY id").all()).toEqual(before);
    expect(sqlite.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'oauth_audit' ORDER BY name").all()).toEqual(triggersBefore);
    expect(sqlite.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'oauth_audit' AND name = 'oauth_audit_at'").all()).toHaveLength(1);
    // the sequence continues, and both new events are accepted
    sqlite.query("INSERT INTO oauth_audit (at, event) VALUES (500, 'dashboard_login')").run();
    sqlite.query("INSERT INTO oauth_audit (at, event) VALUES (600, 'dashboard_logout')").run();
    expect(sqlite.query("SELECT id, event FROM oauth_audit WHERE id > 10 ORDER BY id").all()).toEqual([
      { id: 11, event: "dashboard_login" },
      { id: 12, event: "dashboard_logout" },
    ]);
    expect(() => sqlite.query("INSERT INTO oauth_audit (at, event) VALUES (700, 'not_an_event')").run()).toThrow();
    // still append-only
    expect(() => sqlite.exec("UPDATE oauth_audit SET at = at + 1")).toThrow();
    expect(() => sqlite.exec("DELETE FROM oauth_audit")).toThrow();
    expect(() => sqlite.query("INSERT INTO oauth_audit (id, at, event) VALUES (1, 800, 'unlock')").run()).toThrow();
    sqlite.close();
  });
});

describe("project names and the project listing", () => {
  test("normalizeProjectName trims and refuses what it must", () => {
    expect(normalizeProjectName("  Loja  ")).toBe("Loja");
    expect(normalizeProjectName("x".repeat(64))).toBe("x".repeat(64));
    expect(normalizeProjectName("😀".repeat(64))).toBe("😀".repeat(64));
    for (const bad of ["", "   ", "x".repeat(65), "😀".repeat(65), "a\u0000b", "a\tb", "a​b", "a b", "a b", "\uD800", 5, null, undefined, {}]) {
      expect([String(bad), normalizeProjectName(bad)]).toEqual([String(bad), undefined]);
    }
  });

  test("createProject, setProjectName and projectName; a deleted project is not renamed", () => {
    const storage = mem();
    let n = 0;
    const store = new DeploymentStore(storage.db, { generateId: (prefix) => `${prefix}_${++n}` });
    expect(store.createProject({ at: AT, name: " Vida " })).toMatchObject({ id: "prj_1", createdAt: AT, group: null, name: "Vida" });
    expect(() => store.createProject({ at: AT, name: "" })).toThrow(RangeError);
    expect(storage.sqlite.query("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 1 });
    expect(store.setProjectName("prj_1", "Novo")).toBe(true);
    expect(store.projectName("prj_1")).toBe("Novo");
    expect(store.setProjectName("prj_1", null)).toBe(true);
    expect(store.projectName("prj_1")).toBeNull();
    expect(() => store.setProjectName("prj_1", "")).toThrow(RangeError);
    expect(store.setProjectName("prj_nope", "x")).toBe(false);
    storage.sqlite.query("UPDATE projects SET deleting_at = 1 WHERE id = 'prj_1'").run();
    expect(store.setProjectName("prj_1", "again")).toBe(false);
  });

  test("listProjects is newest first by (createdAt, id), keyset paged, and leaves out deleting and deleted projects", () => {
    const storage = mem();
    let n = 0;
    const store = new DeploymentStore(storage.db, { generateId: (prefix) => `${prefix}_${++n}` });
    for (const at of ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:03.000Z", "2026-01-01T00:00:04.000Z"]) {
      store.createProject({ at });
    }
    storage.sqlite.query("UPDATE projects SET deleting_at = 5 WHERE id = 'prj_4'").run();
    storage.sqlite.query("UPDATE projects SET deleting_at = 5, deleted_at = 6 WHERE id = 'prj_1'").run();
    const all = store.listProjects({ limit: 10 }).map((p) => p.id);
    expect(all).toEqual(["prj_5", "prj_3", "prj_2"]);
    const first = store.listProjects({ limit: 1 });
    const second = store.listProjects({ limit: 1, after: { createdAt: first[0]!.createdAt, id: first[0]!.id } });
    const third = store.listProjects({ limit: 5, after: { createdAt: second[0]!.createdAt, id: second[0]!.id } });
    expect([first[0]?.id, second[0]?.id, third.map((p) => p.id)]).toEqual(["prj_5", "prj_3", ["prj_2"]]);
    for (const limit of [0, -1, 1.5, 501, NaN]) expect(() => store.listProjects({ limit })).toThrow(RangeError);
    expect(store.getProject("prj_3")?.id).toBe("prj_3");
    expect(store.getProject("prj_4")).toBeUndefined();
    expect(store.getProject("prj_1")).toBeUndefined();
    expect(store.getProject("nope")).toBeUndefined();
  });
});

describe("preview listing and the sealed preview id", () => {
  const box = () => createSecretBox({ masterKey: new Uint8Array(32).fill(5), info: PREVIEW_ID_HKDF_INFO });
  function fixture(idBox?: ReturnType<typeof box>) {
    const storage = mem();
    let now = 1_000_000;
    const store = new PreviewStore(storage.db, { clock: () => now, ...(idBox !== undefined ? { idBox } : {}) });
    const deployments = new DeploymentStore(storage.db);
    const a = deployments.createProject({ at: AT });
    const b = deployments.createProject({ at: AT });
    return { storage, store, a, b, advance: (ms: number) => void (now += ms) };
  }

  test("with a box the generated id is listed back, newest first, and is never in the clear in the database", () => {
    const { storage, store, a, b, advance } = fixture(box());
    const first = store.create({ projectId: a.id, digest: DIGEST, ttlMs: 60_000 });
    advance(10);
    const second = store.create({ projectId: a.id, digest: DIGEST, ttlMs: 60_000, slug: "loja-do-ze" });
    store.create({ projectId: b.id, digest: DIGEST, ttlMs: 60_000 });
    if (!first.ok || !second.ok) throw new Error("create failed");
    expect(store.listForProject(a.id, 10).map((p) => p.previewId)).toEqual(["loja-do-ze", first.previewId]);
    expect(JSON.stringify(storage.sqlite.query("SELECT * FROM previews WHERE project_id = ?").all(a.id))).not.toContain(first.previewId);
    expect(store.listForProject(a.id, 1)).toHaveLength(1);
    expect(store.listForProject("nope", 10)).toEqual([]);
    // a listing never crosses projects, and only live previews are listed
    advance(59_995); // 5 ms before the second one expires; the first expired 5 ms ago
    expect(store.listForProject(a.id, 10).map((p) => p.previewId)).toEqual(["loja-do-ze"]);
    advance(5);
    expect(store.listForProject(a.id, 10)).toEqual([]);
  });

  test("without a box nothing but the hash is stored: a generated id lists as null, a slug is still known", () => {
    const { storage, store, a } = fixture();
    const generated = store.create({ projectId: a.id, digest: DIGEST, ttlMs: 60_000 });
    store.create({ projectId: a.id, digest: DIGEST, ttlMs: 60_000, slug: "named" });
    if (!generated.ok) throw new Error("create failed");
    expect(storage.sqlite.query("SELECT preview_id_enc FROM previews WHERE slug IS NULL").get()).toEqual({ preview_id_enc: null });
    expect(store.listForProject(a.id, 10).map((p) => p.previewId).sort()).toEqual([null, "named"].sort());
  });

  test("a sealed id that another key sealed, or that does not match its row, lists as null rather than failing", () => {
    const { storage, a } = fixture(box());
    const sealer = new PreviewStore(storage.db, { clock: () => 1_000_000, idBox: box() });
    const created = sealer.create({ projectId: a.id, digest: DIGEST, ttlMs: 60_000 });
    if (!created.ok) throw new Error("create failed");
    const otherKey = new PreviewStore(storage.db, { clock: () => 1_000_000, idBox: createSecretBox({ masterKey: new Uint8Array(32).fill(6), info: PREVIEW_ID_HKDF_INFO }) });
    expect(otherKey.listForProject(a.id, 10).map((p) => p.previewId)).toEqual([null]);
    expect(sealer.listForProject(a.id, 10).map((p) => p.previewId)).toEqual([created.previewId]);
  });
});

describe("DashboardSessionStore", () => {
  function fixture(options: { ttlMs?: number; maxLive?: number } = {}) {
    const storage = mem();
    let now = 1_000_000;
    const store = new DashboardSessionStore(storage.db, { clock: () => now, ...options });
    return { storage, store, advance: (ms: number) => void (now += ms), at: () => now };
  }

  test("a session is 256 random bits, stored only as a hash, live until its absolute expiry", () => {
    const { storage, store, advance, at } = fixture();
    const created = store.create();
    expect(created.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.expiresAt).toBe(at() + 12 * 3_600_000);
    expect(JSON.stringify(storage.sqlite.query("SELECT * FROM dashboard_sessions").all())).not.toContain(created.secret);
    expect(store.create().secret).not.toBe(created.secret);
    expect(store.authenticate(created.secret)).toEqual({ expiresAt: created.expiresAt });
    advance(12 * 3_600_000 - 1);
    expect(store.authenticate(created.secret)).toBeDefined();
    advance(1);
    expect(store.authenticate(created.secret)).toBeUndefined();
    // no sliding: using it did not extend it
    expect(store.countLive()).toBe(0);
  });

  test("malformed or unknown secrets authenticate to nothing, and revoke is idempotent", () => {
    const { store } = fixture();
    const { secret } = store.create();
    for (const bad of ["", "x", "A".repeat(42), "A".repeat(44), "A".repeat(43), `${secret}\n`, `${secret.slice(0, 42)}!`, 5 as unknown as string]) {
      expect([String(bad), store.authenticate(bad)]).toEqual([String(bad), undefined]);
    }
    expect(store.revoke(secret)).toBe(true);
    expect(store.revoke(secret)).toBe(false);
    expect(store.authenticate(secret)).toBeUndefined();
    expect(store.revoke("nope")).toBe(false);
  });

  test("at most maxLive are live: the oldest is revoked first; expired and revoked rows are pruned on create", () => {
    const { storage, store, advance } = fixture({ maxLive: 3 });
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
      advance(10);
      made.push(store.create().secret);
    }
    expect(store.countLive()).toBe(3);
    expect(made.map((secret) => store.authenticate(secret) !== undefined)).toEqual([false, false, true, true, true]);
    advance(13 * 3_600_000);
    store.create();
    expect(storage.sqlite.query("SELECT count(*) AS n FROM dashboard_sessions").get()).toEqual({ n: 1 });
  });

  test("revokeAll ends every live session; the table's triggers keep rows from being rewritten", () => {
    const { storage, store } = fixture();
    const a = store.create().secret;
    store.create();
    expect(store.revokeAll()).toBe(2);
    expect(store.authenticate(a)).toBeUndefined();
    expect(() => storage.sqlite.exec("UPDATE dashboard_sessions SET expires_at = expires_at + 1000000000")).toThrow();
  });

  test("sessions survive closing and reopening the database file", () => {
    const dir = mkdtempSync(join(tmpdir(), "mf-dash-"));
    dirs.push(dir);
    const file = join(dir, "db.sqlite");
    const first = openStorage(file);
    const created = new DashboardSessionStore(first.db, { clock: () => 1_000_000 }).create();
    first.close();
    const second = openStorage(file);
    open.push(second);
    expect(new DashboardSessionStore(second.db, { clock: () => 1_000_001 }).authenticate(created.secret)).toEqual({ expiresAt: created.expiresAt });
  });

  test("invalid options are refused", () => {
    const storage = mem();
    expect(() => new DashboardSessionStore(storage.db, { ttlMs: 0 })).toThrow(RangeError);
    expect(() => new DashboardSessionStore(storage.db, { maxLive: 0 })).toThrow(RangeError);
  });
});
