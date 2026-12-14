import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Worker } from "node:worker_threads";
import { MIGRATIONS, migrate } from "./migrations";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { PreviewStore } from "./preview-store";
import { RELEASE_RETENTION_COUNT, ReleaseStore } from "./release-store";

const open: Storage[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const digest = (n: number) => n.toString(16).padStart(64, "0");
const A = digest(0xa);
const B = digest(0xb);
const C = digest(0xc);

function setup() {
  const storage = openStorage(":memory:");
  open.push(storage);
  let now = 5_000;
  const releases = new ReleaseStore(storage.db, { clock: () => now });
  const previews = new PreviewStore(storage.db, { clock: () => now });
  const deployments = new DeploymentStore(storage.db);
  const project = deployments.createProject({ at: "2026-01-01T00:00:00.000Z" });
  const other = deployments.createProject({ at: "2026-01-01T00:00:00.000Z" });
  const preview = (projectId: string, d: string) => {
    const r = previews.create({ projectId, digest: d, ttlMs: 60_000 });
    if (!r.ok) throw new Error("preview failed");
    return r.previewId;
  };
  return {
    storage,
    releases,
    previews,
    project: project.id,
    other: other.id,
    preview,
    tick: (ms = 1) => void (now += ms),
  };
}

function ok(result: ReturnType<ReleaseStore["publish"]>) {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  return result;
}

describe("ReleaseStore publish and rollback", () => {
  test("publishes a previewed digest, then another, then rolls back without touching bytes", () => {
    const { releases, project, preview, tick } = setup();
    expect(releases.current(project)).toBeUndefined();

    preview(project, A);
    const first = ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    expect(first).toEqual({ ok: true, changed: true, release: { projectId: project, digest: A, seq: 1, at: 5_000 } });
    expect(releases.current(project)).toEqual(first.release);

    tick(10);
    preview(project, B);
    const second = ok(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A }));
    expect(second.release).toEqual({ projectId: project, digest: B, seq: 2, at: 5_010 });

    tick(10);
    const back = ok(releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: B }));
    expect(back).toEqual({ ok: true, changed: true, release: { projectId: project, digest: A, seq: 3, at: 5_020 } });
    expect(releases.current(project)?.digest).toBe(A);

    expect(releases.history(project)).toEqual([
      { projectId: project, seq: 3, digest: A, action: "rollback", at: 5_020, previousDigest: B, source: "preview" },
      { projectId: project, seq: 2, digest: B, action: "publish", at: 5_010, previousDigest: A, source: "preview" },
      { projectId: project, seq: 1, digest: A, action: "publish", at: 5_000, previousDigest: null, source: "preview" },
    ]);
  });

  test("a rolled-back digest can be republished even after its preview is deleted", () => {
    const { releases, project, preview, previews } = setup();
    const id = preview(project, A);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    preview(project, B);
    ok(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A }));
    expect(previews.delete(id)).toBe(true);
    ok(releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: B }));
    ok(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A }));
    expect(releases.current(project)?.digest).toBe(B);
  });

  test("rejects a digest that was never previewed or published, and writes nothing", () => {
    const { releases, project, storage } = setup();
    const result = releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null });
    expect(result).toEqual({ ok: false, error: { code: "digest_not_publishable", digest: A } });
    expect(releases.current(project)).toBeUndefined();
    expect(storage.sqlite.query("SELECT count(*) AS n FROM release_history").get()).toEqual({ n: 0 });
  });

  test("a preview of another project or a deleted preview does not make a digest publishable", () => {
    const { releases, project, other, preview, previews } = setup();
    preview(other, A);
    expect(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null })).toEqual({
      ok: false,
      error: { code: "digest_not_publishable", digest: A },
    });
    const id = preview(project, B);
    previews.delete(id);
    expect(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: null })).toEqual({
      ok: false,
      error: { code: "digest_not_publishable", digest: B },
    });
  });

  test("an expired but undeleted preview still makes its digest publishable", () => {
    const { releases, project, preview, tick } = setup();
    preview(project, A);
    tick(10 * 60_000);
    expect(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }).ok).toBe(true);
  });

  test("direct publishes a digest with no preview, records source direct, and writes the pointer", () => {
    const { releases, project, storage } = setup();
    const result = ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null, direct: true }));
    expect(result).toEqual({ ok: true, changed: true, release: { projectId: project, digest: A, seq: 1, at: 5_000 } });
    expect(releases.current(project)?.digest).toBe(A);
    expect(releases.history(project)[0]).toMatchObject({ seq: 1, digest: A, action: "publish", source: "direct" });
    expect(storage.sqlite.query("SELECT source FROM release_history").all()).toEqual([{ source: "direct" }]);
  });

  test("direct on a previewed digest does not skip anything, so it is recorded as a normal publish", () => {
    const { releases, project, preview } = setup();
    preview(project, A);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null, direct: true }));
    expect(releases.history(project)[0]?.source).toBe("preview");
  });

  test("direct relaxes only the preview rule: staleness is still checked and nothing is written", () => {
    const { releases, project, preview, storage } = setup();
    preview(project, A);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    expect(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: null, direct: true })).toEqual({
      ok: false,
      error: { code: "stale_current", current: A },
    });
    expect(releases.publish({ projectId: "prj_missing", digest: B, expectedCurrentDigest: null, direct: true })).toEqual({
      ok: false,
      error: { code: "project_not_found", projectId: "prj_missing" },
    });
    expect(storage.sqlite.query("SELECT count(*) AS n FROM release_history").get()).toEqual({ n: 1 });
  });

  test("direct does not widen rollback, and a direct digest can be rolled back to like any published one", () => {
    const { releases, project, preview } = setup();
    expect(releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: null })).toMatchObject({ ok: false });
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null, direct: true }));
    preview(project, B);
    ok(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A }));
    ok(releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: B }));
    expect(releases.history(project).map((e) => [e.action, e.source])).toEqual([
      ["rollback", "preview"],
      ["publish", "preview"],
      ["publish", "direct"],
    ]);
  });

  test("dryRun and publishIn honour direct and refuse a non-boolean flag", () => {
    const { releases, project, storage } = setup();
    expect(releases.dryRun("publish", { projectId: project, digest: A, expectedCurrentDigest: null })).toMatchObject({ ok: false });
    expect(releases.dryRun("publish", { projectId: project, digest: A, expectedCurrentDigest: null, direct: true })).toMatchObject({ ok: true });
    expect(releases.current(project)).toBeUndefined();
    const result = storage.db.transaction((tx) => releases.publishIn(tx, { projectId: project, digest: A, expectedCurrentDigest: null, direct: true }), { behavior: "immediate" });
    expect(result.ok).toBe(true);
    expect(() => releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A, direct: "yes" as never })).toThrow(RangeError);
  });

  test("a digest published by another project is not publishable or rollback-able here", () => {
    const { releases, project, other, preview } = setup();
    preview(other, A);
    ok(releases.publish({ projectId: other, digest: A, expectedCurrentDigest: null }));
    expect(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }).ok).toBe(false);
    expect(releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: null })).toEqual({
      ok: false,
      error: { code: "digest_not_published", digest: A },
    });
    expect(releases.current(project)).toBeUndefined();
  });

  test("rollback only accepts previously published digests; a previewed one is rejected", () => {
    const { releases, project, preview } = setup();
    preview(project, A);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    preview(project, B);
    expect(releases.rollback({ projectId: project, toDigest: B, expectedCurrentDigest: A })).toEqual({
      ok: false,
      error: { code: "digest_not_published", digest: B },
    });
    expect(releases.current(project)?.digest).toBe(A);
  });

  test("stale expectedCurrentDigest returns the real current digest and writes nothing", () => {
    const { releases, project, preview, storage } = setup();
    preview(project, A);
    preview(project, B);
    // Expecting a digest when nothing is published.
    expect(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: B })).toEqual({
      ok: false,
      error: { code: "stale_current", current: null },
    });
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    // Claiming nothing is published, or the wrong digest, after A went live.
    expect(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: null })).toEqual({
      ok: false,
      error: { code: "stale_current", current: A },
    });
    expect(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: C })).toEqual({
      ok: false,
      error: { code: "stale_current", current: A },
    });
    expect(releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: C }).ok).toBe(true); // already current
    ok(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A }));
    expect(releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: A })).toEqual({
      ok: false,
      error: { code: "stale_current", current: B },
    });
    expect(storage.sqlite.query("SELECT count(*) AS n FROM release_history").get()).toEqual({ n: 2 });
  });

  test("two writers racing from the same expected digest: exactly one wins", () => {
    const { releases, project, preview, storage } = setup();
    preview(project, A);
    preview(project, B);
    preview(project, C);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    const second = new ReleaseStore(storage.db, { clock: () => 6_000 });
    const one = releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A });
    const two = second.publish({ projectId: project, digest: C, expectedCurrentDigest: A });
    expect(one.ok).toBe(true);
    expect(two).toEqual({ ok: false, error: { code: "stale_current", current: B } });
  });

  test("publishing the current digest is idempotent and writes nothing", () => {
    const { releases, project, preview, tick } = setup();
    preview(project, A);
    const first = ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    tick(100);
    const again = ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    expect(again).toEqual({ ok: true, changed: false, release: first.release });
    // A retry whose caller still holds the pre-publish expectation also succeeds unchanged.
    const stale = ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: B }));
    expect(stale.changed).toBe(false);
    expect(releases.history(project)).toHaveLength(1);
  });

  test("rollback to the current digest is idempotent", () => {
    const { releases, project, preview } = setup();
    preview(project, A);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    const again = releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: A });
    expect(again.ok && !again.changed).toBe(true);
    expect(releases.history(project)).toHaveLength(1);
  });

  test("unknown project returns a typed error; malformed arguments throw RangeError", () => {
    const { releases, project } = setup();
    expect(releases.publish({ projectId: "prj_missing", digest: A, expectedCurrentDigest: null })).toEqual({
      ok: false,
      error: { code: "project_not_found", projectId: "prj_missing" },
    });
    expect(releases.rollback({ projectId: "prj_missing", toDigest: A, expectedCurrentDigest: null }).ok).toBe(false);
    expect(releases.current("prj_missing")).toBeUndefined();
    expect(releases.history("prj_missing")).toEqual([]);

    const bad = (input: unknown) => () => releases.publish(input as Parameters<ReleaseStore["publish"]>[0]);
    expect(bad({ projectId: "", digest: A, expectedCurrentDigest: null })).toThrow(RangeError);
    expect(bad({ projectId: project, digest: "A".repeat(64), expectedCurrentDigest: null })).toThrow(RangeError);
    expect(bad({ projectId: project, digest: A.slice(1), expectedCurrentDigest: null })).toThrow(RangeError);
    expect(bad({ projectId: project, digest: A })).toThrow(RangeError); // expected must be explicit
    expect(bad({ projectId: project, digest: A, expectedCurrentDigest: "nope" })).toThrow(RangeError);
    expect(() => releases.history(project, { limit: 0 })).toThrow(RangeError);
    expect(() => releases.history(project, { limit: 501 })).toThrow(RangeError);
    expect(() => releases.history(project, { beforeSeq: 0 })).toThrow(RangeError);
    expect(() => releases.isProtected(project, "x")).toThrow(RangeError);
  });

  test("the clock is read inside the write, validated, and a bad reading writes nothing", () => {
    const storage = openStorage(":memory:");
    open.push(storage);
    const project = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    const previews = new PreviewStore(storage.db, { clock: () => 1 });
    previews.create({ projectId: project, digest: A, ttlMs: 60_000 });
    let reads = 0;
    let value = -1;
    const releases = new ReleaseStore(storage.db, {
      clock: () => {
        reads++;
        return value;
      },
    });
    expect(() => releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null })).toThrow(RangeError);
    expect(releases.current(project)).toBeUndefined();
    expect(reads).toBe(1);
    value = 42;
    expect(ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null })).release.at).toBe(42);
    // Idempotent calls and reads do not consult the clock.
    releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null });
    releases.current(project);
    expect(reads).toBe(2);
  });
});

describe("history paging", () => {
  test("is newest first, bounded, and pages with beforeSeq", () => {
    const { releases, project, preview } = setup();
    preview(project, A);
    preview(project, B);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    ok(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A }));
    ok(releases.rollback({ projectId: project, toDigest: A, expectedCurrentDigest: B }));
    expect(releases.history(project, { limit: 2 }).map((e) => e.seq)).toEqual([3, 2]);
    expect(releases.history(project, { limit: 2, beforeSeq: 2 }).map((e) => e.seq)).toEqual([1]);
  });
});

describe("history is append-only at the database level", () => {
  function seeded() {
    const ctx = setup();
    ctx.preview(ctx.project, A);
    ctx.preview(ctx.project, B);
    ok(ctx.releases.publish({ projectId: ctx.project, digest: A, expectedCurrentDigest: null }));
    ok(ctx.releases.publish({ projectId: ctx.project, digest: B, expectedCurrentDigest: A }));
    return ctx;
  }

  test("UPDATE, DELETE and INSERT OR REPLACE on release_history are rejected", () => {
    const { storage, project } = seeded();
    const { sqlite } = storage;
    expect(() => sqlite.query("UPDATE release_history SET digest = ? WHERE seq = 1").run(C)).toThrow(/append-only/);
    expect(() => sqlite.query("DELETE FROM release_history WHERE seq = 1").run()).toThrow(/append-only/);
    expect(() =>
      sqlite
        .query(
          "INSERT OR REPLACE INTO release_history (project_id, seq, digest, action, at, previous_digest) VALUES (?, 1, ?, 'publish', 0, NULL)",
        )
        .run(project, C),
    ).toThrow(/append-only|chain/); // either BEFORE INSERT trigger may fire first
    expect(sqlite.query("SELECT count(*) AS n FROM release_history").get()).toEqual({ n: 2 });
    expect(sqlite.query("SELECT digest FROM release_history WHERE seq = 1").get()).toEqual({ digest: A });
  });

  test("a new row must continue the chain: next seq, matching previous digest, rollback only to published", () => {
    const { storage, project } = seeded();
    const insert = (seq: number, d: string, action: string, previous: string | null) =>
      storage.sqlite
        .query(
          "INSERT INTO release_history (project_id, seq, digest, action, at, previous_digest) VALUES (?, ?, ?, ?, 1, ?)",
        )
        .run(project, seq, d, action, previous);
    expect(() => insert(4, C, "publish", B)).toThrow(/chain/); // gap
    expect(() => insert(3, C, "publish", A)).toThrow(/chain/); // wrong previous
    expect(() => insert(3, C, "publish", null)).toThrow(/chain/); // missing previous
    expect(() => insert(3, C, "rollback", B)).toThrow(/chain/); // never published
    expect(() => insert(3, B, "publish", B)).toThrow(); // previous equals digest
    expect(() => insert(3, A, "rollback", B)).not.toThrow();
  });

  test("the pointer moves with the history and cannot be edited, replaced, rewound or deleted directly", () => {
    const { storage, project } = seeded();
    const { sqlite } = storage;
    const pointer = () =>
      sqlite.query("SELECT digest, history_seq, updated_at FROM production_pointers WHERE project_id = ?").get(project);
    expect(pointer()).toEqual({ digest: B, history_seq: 2, updated_at: 5_000 });

    // Appending a history row (even by raw SQL) moves the pointer in the same statement.
    sqlite
      .query(
        "INSERT INTO release_history (project_id, seq, digest, action, at, previous_digest) VALUES (?, 3, ?, 'rollback', 7000, ?)",
      )
      .run(project, A, B);
    expect(pointer()).toEqual({ digest: A, history_seq: 3, updated_at: 7_000 });

    // A rejected history row leaves the pointer where it was.
    expect(() =>
      sqlite
        .query(
          "INSERT INTO release_history (project_id, seq, digest, action, at, previous_digest) VALUES (?, 9, ?, 'publish', 1, ?)",
        )
        .run(project, C, A),
    ).toThrow(/chain/);
    expect(pointer()).toEqual({ digest: A, history_seq: 3, updated_at: 7_000 });

    // Direct edits are refused: not the latest row, not forward, not deleted, not replaced.
    const update = (digestValue: string, seq: number) =>
      sqlite
        .query("UPDATE production_pointers SET digest = ?, history_seq = ? WHERE project_id = ?")
        .run(digestValue, seq, project);
    expect(() => update(B, 2)).toThrow(/latest/); // rewind
    expect(() => update(A, 3)).toThrow(/latest/); // no forward movement
    expect(() => update(C, 4)).toThrow(/latest/); // beyond the latest row
    expect(() => sqlite.query("DELETE FROM production_pointers").run()).toThrow(/never deleted/);
    expect(() =>
      sqlite
        .query("INSERT OR REPLACE INTO production_pointers (project_id, digest, history_seq, updated_at) VALUES (?, ?, 3, 0)")
        .run(project, A),
    ).toThrow(/moves only with release_history/);
    expect(pointer()).toEqual({ digest: A, history_seq: 3, updated_at: 7_000 });
  });

  test("a pointer cannot be created for a project except at its latest history row", () => {
    const { storage, other } = setup();
    expect(() =>
      storage.sqlite
        .query("INSERT INTO production_pointers (project_id, digest, history_seq, updated_at) VALUES (?, ?, 1, 0)")
        .run(other, A),
    ).toThrow();
    expect(storage.sqlite.query("SELECT count(*) AS n FROM production_pointers").get()).toEqual({ n: 0 });
  });

  test("a project with releases cannot be deleted", () => {
    const { storage, project } = seeded();
    expect(() => storage.sqlite.query("DELETE FROM projects WHERE id = ?").run(project)).toThrow();
  });
});

describe("isProtected", () => {
  test("protects the current digest and the last N previously published ones, per project", () => {
    const { releases, project, other, preview } = setup();
    const digests = Array.from({ length: RELEASE_RETENTION_COUNT + 3 }, (_, i) => digest(100 + i));
    let current: string | null = null;
    for (const d of digests) {
      preview(project, d);
      ok(releases.publish({ projectId: project, digest: d, expectedCurrentDigest: current }));
      current = d;
    }
    const newestFirst = [...digests].reverse();
    // current + RELEASE_RETENTION_COUNT previous
    for (const d of newestFirst.slice(0, RELEASE_RETENTION_COUNT + 1)) {
      expect(releases.isProtected(project, d)).toBe(true);
    }
    for (const d of newestFirst.slice(RELEASE_RETENTION_COUNT + 1)) {
      expect(releases.isProtected(project, d)).toBe(false);
    }
    // Rolling back inside the window changes the order, not the set; it refreshes that digest.
    const oldestRetained = newestFirst[RELEASE_RETENTION_COUNT] as string;
    ok(releases.rollback({ projectId: project, toDigest: oldestRetained, expectedCurrentDigest: current }));
    for (const d of newestFirst.slice(0, RELEASE_RETENTION_COUNT + 1)) {
      expect(releases.isProtected(project, d)).toBe(true);
    }
    // One more distinct publish pushes out the least recently selected digest, which is now the
    // one that used to be second oldest, not the refreshed `oldestRetained`.
    preview(project, digest(500));
    ok(releases.publish({ projectId: project, digest: digest(500), expectedCurrentDigest: oldestRetained }));
    expect(releases.isProtected(project, oldestRetained)).toBe(true);
    expect(releases.isProtected(project, newestFirst[RELEASE_RETENTION_COUNT - 1] as string)).toBe(false);
    expect(releases.isProtected(project, digests[0] as string)).toBe(false);
    // Another project and never-published digests are unaffected.
    expect(releases.isProtected(other, oldestRetained)).toBe(false);
    expect(releases.isProtected(project, digest(999))).toBe(false);
    expect(releases.isProtected("prj_missing", oldestRetained)).toBe(false);
  });

  test("previewed-only digests are not protected by the release store", () => {
    const { releases, project, preview } = setup();
    preview(project, A);
    expect(releases.isProtected(project, A)).toBe(false);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    expect(releases.isProtected(project, A)).toBe(true);
  });
});

describe("retained rollback", () => {
  function releaseMany(count: number) {
    const ctx = setup();
    const digests = Array.from({ length: count }, (_, i) => digest(100 + i));
    let current: string | null = null;
    for (const d of digests) {
      ctx.preview(ctx.project, d);
      ok(ctx.releases.publish({ projectId: ctx.project, digest: d, expectedCurrentDigest: current }));
      current = d;
    }
    return { ...ctx, digests, current: current as string };
  }

  test("rollback or republish of a digest outside the retention set is digest_not_retained", () => {
    const { releases, project, digests, current, storage } = releaseMany(RELEASE_RETENTION_COUNT + 3);
    const old = digests[0] as string;
    const before = storage.sqlite.query("SELECT count(*) AS n FROM release_history").get();
    expect(releases.rollback({ projectId: project, toDigest: old, expectedCurrentDigest: current })).toEqual({
      ok: false,
      error: { code: "digest_not_retained", digest: old },
    });
    // The preview of the old digest is still live, but it was published, so retention applies.
    expect(releases.publish({ projectId: project, digest: old, expectedCurrentDigest: current })).toEqual({
      ok: false,
      error: { code: "digest_not_retained", digest: old },
    });
    expect(releases.current(project)?.digest).toBe(current);
    expect(storage.sqlite.query("SELECT count(*) AS n FROM release_history").get()).toEqual(before);
  });

  test("the boundary: the oldest retained digest is allowed, the next one older is not", () => {
    const { releases, project, digests, current } = releaseMany(RELEASE_RETENTION_COUNT + 3);
    const newestFirst = [...digests].reverse();
    const edgeIn = newestFirst[RELEASE_RETENTION_COUNT] as string;
    const edgeOut = newestFirst[RELEASE_RETENTION_COUNT + 1] as string;
    expect(releases.rollback({ projectId: project, toDigest: edgeOut, expectedCurrentDigest: current }).ok).toBe(false);
    expect(releases.isProtected(project, edgeOut)).toBe(false);
    ok(releases.rollback({ projectId: project, toDigest: edgeIn, expectedCurrentDigest: current }));
    expect(releases.current(project)?.digest).toBe(edgeIn);
  });

  test("the current digest is always allowed, and exactly RELEASE_RETENTION_COUNT releases before it can be rolled back to", () => {
    const { releases, project, digests, current } = releaseMany(RELEASE_RETENTION_COUNT + 1);
    // Retention + current = all of them: even the very first is still reachable.
    ok(releases.rollback({ projectId: project, toDigest: digests[0] as string, expectedCurrentDigest: current }));
    const again = releases.rollback({
      projectId: project,
      toDigest: digests[0] as string,
      expectedCurrentDigest: digests[0] as string,
    });
    expect(again.ok && !again.changed).toBe(true);
  });

  test("a previewed, never-published digest is not subject to retention", () => {
    const { releases, project, preview, current } = releaseMany(RELEASE_RETENTION_COUNT + 3);
    preview(project, digest(900));
    ok(releases.publish({ projectId: project, digest: digest(900), expectedCurrentDigest: current }));
  });

  test("a rejected retention check writes nothing and reads no clock", () => {
    const storage = openStorage(":memory:");
    open.push(storage);
    const project = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    const previews = new PreviewStore(storage.db, { clock: () => 1 });
    let reads = 0;
    const releases = new ReleaseStore(storage.db, { clock: () => ++reads });
    const ds = Array.from({ length: RELEASE_RETENTION_COUNT + 2 }, (_, i) => digest(300 + i));
    let current: string | null = null;
    for (const d of ds) {
      previews.create({ projectId: project, digest: d, ttlMs: 60_000 });
      ok(releases.publish({ projectId: project, digest: d, expectedCurrentDigest: current }));
      current = d;
    }
    const readsBefore = reads;
    expect(
      releases.rollback({ projectId: project, toDigest: ds[0] as string, expectedCurrentDigest: current }).ok,
    ).toBe(false);
    expect(reads).toBe(readsBefore);
  });
});

describe("concurrent connections", () => {
  function tempDbPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "manyforge-releases-"));
    dirs.push(dir);
    return join(dir, "control-plane.sqlite");
  }

  type Outcome =
    | { readonly kind: "result"; readonly result: ReturnType<ReleaseStore["publish"]> }
    | { readonly kind: "busy"; readonly message: string };

  function runWorker(workerData: {
    path: string;
    op: "publish" | "rollback";
    projectId: string;
    digest: string;
    expected: string | null;
    barrier: SharedArrayBuffer;
  }): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./release-race-worker.fixture.ts", import.meta.url), { workerData });
      worker.once("message", (m: Outcome) => resolve(m));
      worker.once("error", reject);
    });
  }

  test("a write lock held elsewhere blocks a move instead of racing it, and the move then proceeds", () => {
    const path = tempDbPath();
    const a = openStorage(path);
    const b = openStorage(path);
    open.push(a, b);
    const releasesA = new ReleaseStore(a.db);
    const releasesB = new ReleaseStore(b.db);
    const project = new DeploymentStore(a.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    new PreviewStore(a.db).create({ projectId: project, digest: A, ttlMs: 60_000 });
    b.sqlite.exec("PRAGMA busy_timeout = 0");
    a.sqlite.exec("BEGIN IMMEDIATE");
    expect(() => releasesB.publish({ projectId: project, digest: A, expectedCurrentDigest: null })).toThrow(/locked|busy/i);
    a.sqlite.exec("ROLLBACK");
    expect(releasesA.current(project)).toBeUndefined();
    expect(releasesB.publish({ projectId: project, digest: A, expectedCurrentDigest: null }).ok).toBe(true);
  });

  test("a publish racing a rollback from the same expected digest: exactly one wins, every round", async () => {
    const path = tempDbPath();
    const seed = openStorage(path);
    open.push(seed);
    const releases = new ReleaseStore(seed.db);
    const previews = new PreviewStore(seed.db);
    const project = new DeploymentStore(seed.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
    const preview = (d: string) => previews.create({ projectId: project, digest: d, ttlMs: 600_000 });
    for (const d of [A, B]) preview(d);
    ok(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }));
    ok(releases.publish({ projectId: project, digest: B, expectedCurrentDigest: A }));

    for (let round = 0; round < 8; round++) {
      const current = releases.current(project);
      if (!current) throw new Error("no current release");
      const previousRelease = releases.history(project)[1];
      if (!previousRelease) throw new Error("no previous release");
      const fresh = digest(1000 + round);
      preview(fresh);
      const before = releases.history(project, { limit: 500 }).length;

      const barrier = new SharedArrayBuffer(8);
      const [publishing, rollingBack] = await Promise.all([
        runWorker({ path, op: "publish", projectId: project, digest: fresh, expected: current.digest, barrier }),
        runWorker({
          path,
          op: "rollback",
          projectId: project,
          digest: previousRelease.digest,
          expected: current.digest,
          barrier,
        }),
      ]);

      const outcomes = [publishing, rollingBack];
      const winners = outcomes.filter((o) => o.kind === "result" && o.result.ok && o.result.changed);
      const losers = outcomes.filter((o) => !winners.includes(o));
      expect(winners, `round ${round}`).toHaveLength(1);
      for (const loser of losers) {
        if (loser.kind === "busy") expect(loser.message).toMatch(/locked|busy/i);
        else {
          expect(loser.result.ok).toBe(false);
          if (!loser.result.ok) expect(loser.result.error.code).toBe("stale_current");
        }
      }

      const history = releases.history(project, { limit: 500 });
      expect(history.length, `round ${round}`).toBe(before + 1);
      const latest = history[0];
      expect(releases.current(project)?.digest).toBe(latest?.digest);
      expect(latest?.previousDigest).toBe(current.digest);
      const winner = winners[0];
      if (winner?.kind === "result" && winner.result.ok) {
        expect(winner.result.release.digest).toBe(latest?.digest as string);
      }
    }
  });
});

describe("migration 0016 release source", () => {
  test("existing history rows become 'preview', the history stays append-only and only the two sources are accepted", () => {
    const sqlite = new Database(":memory:", { strict: true });
    sqlite.exec("PRAGMA foreign_keys = ON");
    migrate(sqlite, MIGRATIONS.slice(0, -1));
    sqlite.exec("INSERT INTO projects (id, created_at) VALUES ('prj_a', '2026-01-01T00:00:00.000Z')");
    sqlite.query("INSERT INTO release_history (project_id, seq, digest, action, at, previous_digest) VALUES ('prj_a', 1, ?, 'publish', 1, NULL)").run(A);
    migrate(sqlite);
    expect(sqlite.query("SELECT source FROM release_history").all()).toEqual([{ source: "preview" }]);
    expect(() => sqlite.exec("UPDATE release_history SET source = 'direct'")).toThrow(/append-only/);
    expect(() =>
      sqlite.query("INSERT INTO release_history (project_id, seq, digest, action, at, previous_digest, source) VALUES ('prj_a', 2, ?, 'publish', 2, ?, 'other')").run(B, A),
    ).toThrow();
    sqlite.close();
  });
});
