/**
 * Site hosts (migration 0031): the backfill of the short id on a populated database, the immutability and uniqueness guarantees, the
 * slug rules in the store (validation, reserved names, case-insensitive uniqueness, a race, reuse after a clear or a deletion) and the
 * label resolution that only ever names a live project.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { MIGRATIONS, migrate } from "./migrations";
import { SiteSlugError, isSiteShortId } from "./site-id";

const open: Storage[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const AT = "2026-01-01T00:00:00.000Z";

function setup(options: ConstructorParameters<typeof DeploymentStore>[1] = {}) {
  const storage = openStorage(":memory:");
  open.push(storage);
  let n = 0;
  const store = new DeploymentStore(storage.db, { generateId: (prefix) => `${prefix}_${++n}`, clock: () => 10_000, ...options });
  return { storage, store };
}

const slugCode = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof SiteSlugError) return error.code;
    throw error;
  }
};

describe("migration 0031_project_site_hosts", () => {
  test("is the one after 0030 and a project written before it gets a short id and no slug", () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids[ids.indexOf("0031_project_site_hosts") - 1]).toBe("0030_dashboard_sessions");
    const sqlite = new Database(":memory:", { strict: true });
    migrate(sqlite, MIGRATIONS.slice(0, ids.indexOf("0031_project_site_hosts")));
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('p1', 'x')");
    migrate(sqlite);
    const row = sqlite.query<{ site_short_id: string | null; site_slug: string | null }, []>("SELECT site_short_id, site_slug FROM projects").get();
    expect(row?.site_slug).toBeNull();
    expect(isSiteShortId(row?.site_short_id)).toBe(true);
    sqlite.close();
  });

  test("backfills every row of a populated database (tombstones and grouped projects included) with a distinct id that stays put", () => {
    const dir = mkdtempSync(join(tmpdir(), "manyforge-site-hosts-"));
    dirs.push(dir);
    const path = join(dir, "db.sqlite");
    const ids = MIGRATIONS.map((m) => m.id);

    const before = new Database(path, { create: true, strict: true });
    migrate(before, MIGRATIONS.slice(0, ids.indexOf("0031_project_site_hosts")));
    const total = 300;
    for (let i = 0; i < total; i++) {
      before.query("INSERT INTO projects (id, created_at, group_label, name) VALUES (?, ?, ?, ?)").run(`prj_${i}`, AT, i % 3 === 0 ? "g" : null, i % 5 === 0 ? `Name ${i}` : null);
    }
    before.exec("UPDATE projects SET deleting_at = 5 WHERE id = 'prj_7'");
    before.exec("UPDATE projects SET deleting_at = 5, deleted_at = 6 WHERE id = 'prj_8'");
    before.close();

    const upgraded = new Database(path, { strict: true });
    migrate(upgraded);
    const rows = upgraded.query<{ id: string; site_short_id: string | null; site_slug: string | null; group_label: string | null; name: string | null }, []>(
      "SELECT id, site_short_id, site_slug, group_label, name FROM projects ORDER BY rowid",
    ).all();
    expect(rows).toHaveLength(total);
    for (const row of rows) {
      expect(isSiteShortId(row.site_short_id), row.id).toBe(true);
      expect(row.site_slug).toBeNull();
    }
    expect(new Set(rows.map((r) => r.site_short_id)).size).toBe(total); // distinct
    // the rest of every row is untouched
    expect(rows[0]).toMatchObject({ id: "prj_0", group_label: "g", name: "Name 0" });
    expect(rows[7]).toMatchObject({ id: "prj_7", group_label: null, name: null });
    // the character set really is spread over the alphabet (not just hex): 300 ids x 12 characters
    const alphabet = new Set(rows.flatMap((r) => [...(r.site_short_id as string).slice(2)]));
    expect([...alphabet].some((c) => /[g-z]/.test(c))).toBe(true);
    upgraded.close();

    // stable after the backfill: reopening, migrating again and using the store never changes an id
    const again = openStorage(path);
    open.push(again);
    migrate(again.sqlite);
    const store = new DeploymentStore(again.db);
    for (const row of rows) expect(store.siteHosts(row.id)).toEqual({ slug: null, shortId: row.site_short_id as string });
    expect(
      again.sqlite.query<{ id: string; site_short_id: string }, []>("SELECT id, site_short_id FROM projects ORDER BY rowid").all().map((r) => r.site_short_id),
    ).toEqual(rows.map((r) => r.site_short_id as string));
    // a new project after the migration gets its own, distinct id
    const fresh = store.createProject({ at: AT });
    expect(rows.map((r) => r.site_short_id as string)).not.toContain(fresh.siteShortId);
  });

  test("the short id is immutable (and unique) while the slug is free to change; the identity and deletion guards still hold", () => {
    const { storage, store } = setup();
    const a = store.createProject({ at: AT });
    const b = store.createProject({ at: AT });
    expect(() => storage.sqlite.exec(`UPDATE projects SET site_short_id = 's-aaaaaaaaaaaa' WHERE id = '${a.id}'`)).toThrow(/immutable/);
    expect(() => storage.sqlite.exec(`UPDATE projects SET site_short_id = NULL WHERE id = '${a.id}'`)).toThrow(/immutable/);
    expect(() => storage.sqlite.exec(`UPDATE projects SET created_at = 'y' WHERE id = '${a.id}'`)).toThrow();
    // setting the same value is not a change
    expect(() => storage.sqlite.exec(`UPDATE projects SET site_short_id = site_short_id WHERE id = '${a.id}'`)).not.toThrow();
    // unique across all rows
    expect(() => storage.sqlite.query("INSERT INTO projects (id, created_at, site_short_id) VALUES ('dup', 'x', ?)").run(b.siteShortId)).toThrow(/UNIQUE/);
    // the slug is a plain column
    expect(() => storage.sqlite.exec(`UPDATE projects SET site_slug = 'free' WHERE id = '${a.id}'`)).not.toThrow();
    expect(store.siteHosts(a.id)).toEqual({ slug: "free", shortId: a.siteShortId });
  });
});

describe("createProject and siteHosts", () => {
  test("every project gets a short id, a slug is optional and stored lowercase", () => {
    const { store } = setup();
    const a = store.createProject({ at: AT });
    expect(a).toMatchObject({ id: "prj_1", siteSlug: null });
    expect(a.siteShortId).toMatch(/^s-[a-z0-9]{12}$/);
    const b = store.createProject({ at: AT, slug: "Meu-Judoca" });
    expect(b.siteSlug).toBe("meu-judoca");
    expect(b.siteShortId).not.toBe(a.siteShortId);
    expect(store.createProject({ at: AT, slug: null }).siteSlug).toBeNull();
    expect(store.siteHosts(b.id)).toEqual({ slug: "meu-judoca", shortId: b.siteShortId });
    expect(store.siteHosts("prj_unknown")).toBeUndefined();
    expect(store.siteHosts("")).toBeUndefined();
    expect(store.getProject(b.id)).toMatchObject({ siteSlug: "meu-judoca", siteShortId: b.siteShortId });
    expect(store.listProjects({ limit: 10 }).map((p) => [p.id, p.siteSlug] as const)).toEqual([
      ["prj_3", null],
      ["prj_2", "meu-judoca"],
      ["prj_1", null],
    ]);
  });

  test("a bad slug creates nothing: invalid, reserved, taken", () => {
    const { store, storage } = setup({ siteReservedLabels: ["memory"] });
    store.createProject({ at: AT, slug: "loja" });
    const count = () => storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM projects").get()?.n;
    expect(count()).toBe(1);
    expect(slugCode(() => store.createProject({ at: AT, slug: "bad slug" }))).toBe("invalid");
    expect(slugCode(() => store.createProject({ at: AT, slug: "a--b" }))).toBe("invalid");
    expect(slugCode(() => store.createProject({ at: AT, slug: "www" }))).toBe("reserved");
    expect(slugCode(() => store.createProject({ at: AT, slug: "memory" }))).toBe("reserved");
    expect(slugCode(() => store.createProject({ at: AT, slug: "loja" }))).toBe("taken");
    expect(slugCode(() => store.createProject({ at: AT, slug: "LOJA" }))).toBe("taken");
    expect(count()).toBe(1);
  });

  test("a short id that is already taken is refused by the unique index (the store retries its own random draws)", () => {
    const { storage } = setup();
    storage.sqlite.exec("INSERT INTO projects (id, created_at, site_short_id) VALUES ('fixed', 'x', 's-aaaaaaaaaaaa')");
    expect(() => storage.sqlite.exec("INSERT INTO projects (id, created_at, site_short_id) VALUES ('fixed2', 'x', 's-aaaaaaaaaaaa')")).toThrow(/UNIQUE/);
  });
});

describe("setSiteSlug", () => {
  test("set, change, clear; the same value again is fine", () => {
    const { store } = setup();
    const { id } = store.createProject({ at: AT });
    expect(store.setSiteSlug(id, "loja")).toBe(true);
    expect(store.siteHosts(id)?.slug).toBe("loja");
    expect(store.setSiteSlug(id, "loja")).toBe(true);
    expect(store.setSiteSlug(id, "Loja-Nova")).toBe(true);
    expect(store.siteHosts(id)?.slug).toBe("loja-nova");
    expect(store.setSiteSlug(id, null)).toBe(true);
    expect(store.siteHosts(id)?.slug).toBeNull();
    expect(store.setSiteSlug(id, null)).toBe(true);
  });

  test("invalid and reserved values throw before anything is written; unknown and malformed project ids are false", () => {
    const { store } = setup({ siteReservedLabels: ["Memory"] });
    const { id } = store.createProject({ at: AT, slug: "keep" });
    for (const [value, code] of [
      ["", "invalid"],
      ["-x", "invalid"],
      ["a b", "invalid"],
      ["x".repeat(41), "invalid"],
      ["s-abc", "reserved"],
      ["prj-abc", "reserved"],
      ["pv-abc", "reserved"],
      ["abcdefghijkl", "reserved"],
      ["0123456789abcdef0123456789abcdef", "reserved"],
      ["memory", "reserved"], // the operator's list is lowercased
      ["admin", "reserved"],
    ] as const) {
      expect(slugCode(() => store.setSiteSlug(id, value)), value).toBe(code);
    }
    expect(store.siteHosts(id)?.slug).toBe("keep");
    expect(store.setSiteSlug("prj_unknown", "free")).toBe(false);
    expect(store.setSiteSlug("", "free")).toBe(false);
    expect(store.setSiteSlug("x".repeat(200), "free")).toBe(false);
  });

  test("unique across live projects, case-insensitively: the second holder is refused, the first keeps it", () => {
    const { store } = setup();
    const a = store.createProject({ at: AT }).id;
    const b = store.createProject({ at: AT }).id;
    expect(store.setSiteSlug(a, "loja")).toBe(true);
    expect(slugCode(() => store.setSiteSlug(b, "loja"))).toBe("taken");
    expect(slugCode(() => store.setSiteSlug(b, "LOJA"))).toBe("taken");
    expect(store.siteHosts(a)?.slug).toBe("loja");
    expect(store.siteHosts(b)?.slug).toBeNull();
  });

  test("a slug is free the moment its holder clears or changes it", () => {
    const { store } = setup();
    const a = store.createProject({ at: AT }).id;
    const b = store.createProject({ at: AT }).id;
    store.setSiteSlug(a, "loja");
    store.setSiteSlug(a, null);
    expect(store.setSiteSlug(b, "loja")).toBe(true);
    store.setSiteSlug(b, "loja-2");
    expect(store.setSiteSlug(a, "loja")).toBe(true);
    expect(store.resolveSiteLabel("loja")).toBe(a);
    expect(store.resolveSiteLabel("loja-2")).toBe(b);
  });

  test("a project whose deletion began (or finished) releases its slug, refuses a new one and is no longer resolved", () => {
    const { store, storage } = setup();
    const a = store.createProject({ at: AT, slug: "loja" });
    const b = store.createProject({ at: AT }).id;
    expect(store.resolveSiteLabel("loja")).toBe(a.id);
    expect(store.resolveSiteLabel(a.siteShortId)).toBe(a.id);

    expect(store.beginProjectDeletion(a.id)).toBe("deleting");
    expect(store.resolveSiteLabel("loja")).toBeUndefined();
    expect(store.resolveSiteLabel(a.siteShortId)).toBeUndefined();
    expect(store.setSiteSlug(a.id, "other")).toBe(false); // not live: no change
    expect(store.setSiteSlug(b, "loja")).toBe(true); // released at once
    expect(store.resolveSiteLabel("loja")).toBe(b);

    // the tombstone keeps its row and its short id (never reused), and finishing the deletion changes nothing about the slug's owner
    expect(store.completeProjectDeletion(a.id)).toBe(true);
    expect(store.resolveSiteLabel("loja")).toBe(b);
    expect(store.siteHosts(a.id)?.shortId).toBe(a.siteShortId);
    expect(storage.sqlite.query<{ n: number }, [string]>("SELECT count(*) AS n FROM projects WHERE site_short_id = ?").get(a.siteShortId)?.n).toBe(1);
  });

  test("two connections racing for one slug: exactly one wins, the other is `taken` (or busy)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "manyforge-site-slug-"));
    dirs.push(dir);
    const path = join(dir, "control-plane.sqlite");
    const seed = openStorage(path);
    open.push(seed);
    const store = new DeploymentStore(seed.db);
    type Outcome = { kind: "result"; ok: boolean; code?: string } | { kind: "busy"; message: string };
    const run = (projectId: string, slug: string, barrier: SharedArrayBuffer) =>
      new Promise<Outcome>((resolve, reject) => {
        const worker = new Worker(new URL("./site-slug-race-worker.fixture.ts", import.meta.url), { workerData: { path, projectId, slug, barrier } });
        worker.once("message", (m: Outcome) => resolve(m));
        worker.once("error", reject);
      });

    for (let round = 0; round < 8; round++) {
      const a = store.createProject({ at: AT }).id;
      const b = store.createProject({ at: AT }).id;
      const slug = `race-${round}`;
      const barrier = new SharedArrayBuffer(8);
      const outcomes = await Promise.all([run(a, slug, barrier), run(b, slug, barrier)]);
      const winners = outcomes.filter((o) => o.kind === "result" && o.ok);
      expect(winners, `round ${round}`).toHaveLength(1);
      for (const loser of outcomes.filter((o) => !winners.includes(o))) {
        if (loser.kind === "busy") expect(loser.message).toMatch(/locked|busy/i);
        else expect(loser).toEqual({ kind: "result", ok: false, code: "taken" });
      }
      const holders = [a, b].filter((id) => store.siteHosts(id)?.slug === slug);
      expect(holders, `round ${round}`).toHaveLength(1);
    }
  });
});

describe("resolveSiteLabel", () => {
  test("a slug and a short id name their live project; nothing else resolves", () => {
    const { store } = setup();
    const a = store.createProject({ at: AT, slug: "meu-judoca" });
    const b = store.createProject({ at: AT });
    expect(store.resolveSiteLabel("meu-judoca")).toBe(a.id);
    expect(store.resolveSiteLabel(a.siteShortId)).toBe(a.id);
    expect(store.resolveSiteLabel(b.siteShortId)).toBe(b.id);
    for (const label of ["", "unknown", "Meu-Judoca", "s-aaaaaaaaaaaa", "S-AAAAAAAAAAAA", a.siteShortId.toUpperCase(), "x".repeat(64), "a.b", "meu-judoca.", "prj-00000000-0000-4000-8000-000000000000"]) {
      expect(store.resolveSiteLabel(label), label).toBeUndefined();
    }
    for (const bad of [undefined, null, 1] as unknown[]) expect(store.resolveSiteLabel(bad as string)).toBeUndefined();
  });

  test("a short id resolves through the short id column and a slug through the slug column", () => {
    const { store } = setup();
    const a = store.createProject({ at: AT, slug: "loja" });
    expect(store.resolveSiteLabel(a.siteShortId)).toBe(a.id);
    expect(store.resolveSiteLabel("loja")).toBe(a.id);
  });
});
