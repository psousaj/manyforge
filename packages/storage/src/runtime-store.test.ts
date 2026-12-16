import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createSecretBox } from "@manyforge/secrets";
import { openStorage, type Storage } from "./database";
import { MIGRATIONS, migrate } from "./migrations";
import { hashPreviewId, PreviewStore } from "./preview-store";
import { ENV_HKDF_INFO, ProjectEnvStore } from "./project-env-store";
import { ReleaseStore } from "./release-store";
import {
  ProjectRuntimeStore,
  RolloutConflictError,
  RolloutStore,
  RuntimeInstanceStore,
} from "./runtime-store";

const P1 = "prj_11111111-1111-4111-8111-111111111111";
const P2 = "prj_22222222-2222-4222-8222-222222222222";
const D1 = "a".repeat(64);
const D2 = "b".repeat(64);
const D3 = "c".repeat(64);
const H1 = "1".repeat(64);

function open() {
  const storage = openStorage(":memory:");
  storage.sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${P1}', 'x'), ('${P2}', 'x')`);
  let now = 10_000;
  const clock = () => now++;
  return {
    storage,
    instances: new RuntimeInstanceStore(storage.db, { clock }),
    rollouts: new RolloutStore(storage.db, { clock }),
    releases: new ReleaseStore(storage.db, { clock }),
    previews: new PreviewStore(storage.db, { clock }),
    env: new ProjectEnvStore(storage.db, createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO }), { clock }),
  };
}

const instance = (n: number, over: Record<string, unknown> = {}) => ({
  id: `rin_${n}`,
  projectId: P1,
  kind: "production" as const,
  digest: D1,
  envRevision: 0,
  expiresAt: 1_000_000_000,
  ...over,
});
const rollout = (n: number, over: Record<string, unknown> = {}) => ({
  id: `rol_${n}`,
  projectId: P1,
  kind: "publish" as const,
  fromDigest: null,
  targetDigest: D1,
  envRevision: 0,
  ...over,
});
const count = (s: Storage, table: string, where = "1=1") =>
  s.sqlite.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get()?.n;

describe("migrations 0012-0014", () => {
  test("follow 0011 in order and create the planned tables", () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.slice(11, 15)).toEqual(["0011_project_env", "0012_runtime_instances", "0013_runtime_rollouts", "0014_project_runtime"]);
    const { storage } = open();
    const tables = storage.sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const table of ["runtime_instances", "runtime_instance_events", "runtime_rollouts", "runtime_rollout_events", "project_runtime"]) expect(tables).toContain(table);
    storage.close();
  });

  test("upgrade a populated 0011 database without touching its data", () => {
    const sqlite = new Database(":memory:", { strict: true });
    sqlite.exec("PRAGMA foreign_keys = ON");
    const before = MIGRATIONS.slice(0, 12);
    expect(before.at(-1)?.id).toBe("0011_project_env");
    migrate(sqlite, before);
    sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('keep-me', 'x')`);
    sqlite.exec(`INSERT INTO project_env_revisions (project_id, scope, revision, created_at) VALUES ('keep-me', 'production', 1, 5)`);
    sqlite.exec(`INSERT INTO project_env_values (project_id, scope, revision, name, value_enc, key_version) VALUES ('keep-me', 'production', 1, 'A', 'mfe1.1.AAAA', 1)`);
    const checksums = sqlite.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all();
    migrate(sqlite);
    expect(sqlite.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all().slice(0, checksums.length)).toEqual(checksums);
    expect(sqlite.query("SELECT project_id, revision FROM project_env_revisions").all()).toEqual([{ project_id: "keep-me", revision: 1 }]);
    expect(sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM runtime_instances").get()?.n).toBe(0);
    sqlite.close();
  });
});

describe("RuntimeInstanceStore", () => {
  test("create records a provisioning instance and its created event; identity never changes", () => {
    const { storage, instances } = open();
    const created = instances.create(instance(1));
    expect(created).toMatchObject({ id: "rin_1", status: "provisioning", wasReady: false, failureReason: null, envRevision: 0 });
    expect(instances.events("rin_1").map((e) => e.event)).toEqual(["created"]);
    for (const change of ["digest = 'f'", "project_id = 'x'", "kind = 'preview'", "env_revision = 3", "expires_at = 1", "created_at = 1", "id = 'rin_9'"]) {
      expect(() => storage.sqlite.exec(`UPDATE runtime_instances SET ${change}`)).toThrow(/immutable/);
    }
    expect(() => storage.sqlite.exec("DELETE FROM runtime_instances")).toThrow(/never deleted/);
    storage.close();
  });

  test("status moves with events, remembers it was ready, and a terminal status is final", () => {
    const { storage, instances } = open();
    instances.create(instance(1));
    expect(instances.setStatus("rin_1", "ready", { event: "ready" })).toMatchObject({ status: "ready", wasReady: true });
    expect(instances.setStatus("rin_1", "restarting", { event: "exited", detail: 137 })).toMatchObject({ status: "restarting", wasReady: true });
    expect(instances.setStatus("rin_1", "failed", { reason: "crashloop", event: "failed", detail: "crashloop" })).toMatchObject({ status: "failed", failureReason: "crashloop" });
    expect(instances.events("rin_1").map((e) => [e.event, e.detail])).toEqual([["created", null], ["ready", null], ["exited", "137"], ["failed", "crashloop"]]);
    expect(() => instances.setStatus("rin_1", "ready")).toThrow(/final/);
    expect(() => instances.setStatus("rin_1", "failed")).toThrow(RangeError); // a failed instance needs a reason
    storage.close();
  });

  test("failure reasons and event details are fixed codes, never free text", () => {
    const { storage, instances } = open();
    instances.create(instance(1));
    expect(() => instances.setStatus("rin_1", "failed", { reason: "Some tenant text", event: "failed" })).toThrow(RangeError);
    expect(() => instances.event("rin_1", "exited", "leaked secret value")).toThrow(RangeError);
    expect(() => instances.event("rin_1", "exited", "x".repeat(100))).toThrow(RangeError);
    instances.event("rin_1", "exited", 9);
    storage.close();
  });

  test("events are append-only", () => {
    const { storage, instances } = open();
    instances.create(instance(1));
    for (const sql of ["UPDATE runtime_instance_events SET at = 1", "DELETE FROM runtime_instance_events", "INSERT INTO runtime_instance_events (instance_id, seq, at, event) VALUES ('rin_1', 1, 1, 'ready')"]) {
      expect(() => storage.sqlite.exec(sql)).toThrow(/append-only/);
    }
    storage.close();
  });

  test("a preview instance needs its preview hash and a production one must not have it", () => {
    const { storage, instances, previews } = open();
    expect(() => instances.create(instance(1, { kind: "preview" }))).toThrow();
    expect(() => instances.create(instance(2, { previewIdHash: H1 }))).toThrow();
    const preview = previews.create({ projectId: P1, digest: D1, ttlMs: 60_000, slug: "preview-kind" });
    if (!preview.ok) throw new Error("preview not created");
    const resolved = previews.resolve(preview.previewId);
    if (resolved === undefined) throw new Error("preview not resolvable");
    const hash = hashPreviewId(preview.previewId);
    instances.create(instance(3, { kind: "preview", previewIdHash: hash, previewGenerationId: resolved.generationId, expiresAt: preview.expiresAt }));
    expect(instances.forPreview(hash).map((i) => i.id)).toEqual(["rin_3"]);
    storage.close();
  });

  test("a preview instance generation is immutable", () => {
    const { storage, instances, previews } = open();
    const preview = previews.create({ projectId: P1, digest: D1, ttlMs: 60_000, slug: "immutable-preview" });
    if (!preview.ok) throw new Error("preview not created");
    const resolved = previews.resolve(preview.previewId);
    if (resolved === undefined) throw new Error("preview not resolvable");
    const record = instances.create(instance(1, {
      kind: "preview",
      previewIdHash: hashPreviewId(preview.previewId),
      previewGenerationId: resolved.generationId,
      expiresAt: preview.expiresAt,
    }));
    expect(record.previewGenerationId).toBe(resolved.generationId);
    expect(() => storage.sqlite.query("UPDATE runtime_instances SET preview_generation_id = 8 WHERE id = ?").run(record.id))
      .toThrow(/identity is immutable/);
    storage.close();
  });

  test("a preview instance must match its immutable generation, project and digest", () => {
    const { storage, instances, previews } = open();
    const created = previews.create({ projectId: P1, digest: D1, ttlMs: 60_000, slug: "bound-preview" });
    if (!created.ok) throw new Error("preview not created");
    const generation = previews.resolve(created.previewId)?.generationId;
    if (generation === undefined) throw new Error("preview not resolvable");
    expect(() => instances.create(instance(9, {
      kind: "preview",
      previewIdHash: hashPreviewId(created.previewId),
      previewGenerationId: generation + 1,
      expiresAt: created.expiresAt,
    }))).toThrow(/generation/);
    storage.close();
  });

  test("markUnfinishedLost marks every non-terminal instance lost and returns them as they were", () => {
    const { storage, instances } = open();
    instances.create(instance(1));
    instances.setStatus("rin_1", "ready");
    instances.create(instance(2, { projectId: P2 }));
    instances.create(instance(3));
    instances.setStatus("rin_3", "destroyed", { event: "destroyed" });
    const before = instances.markUnfinishedLost();
    expect(before.map((i) => [i.id, i.status, i.wasReady])).toEqual([["rin_1", "ready", true], ["rin_2", "provisioning", false]]);
    expect(instances.unfinished()).toEqual([]);
    expect(instances.get("rin_1")?.status).toBe("lost");
    expect(instances.get("rin_3")?.status).toBe("destroyed");
    expect(instances.markUnfinishedLost()).toEqual([]);
    storage.close();
  });

  test("lostPreviews lists previews whose newest instance was ready and lost, newest first", () => {
    const { storage, instances, previews } = open();
    const makePreview = (slug: string) => {
      const created = previews.create({ projectId: P1, digest: D1, ttlMs: 60_000, slug });
      if (!created.ok) throw new Error("preview not created");
      const resolved = previews.resolve(created.previewId);
      if (resolved === undefined) throw new Error("preview not resolvable");
      return { hash: hashPreviewId(created.previewId), generation: resolved.generationId, expiresAt: created.expiresAt };
    };
    const p1 = makePreview("lost-one");
    const p2 = makePreview("lost-two");
    const p3 = makePreview("lost-three");
    instances.create(instance(1, { kind: "preview", previewIdHash: p1.hash, previewGenerationId: p1.generation, expiresAt: p1.expiresAt }));
    instances.setStatus("rin_1", "ready");
    instances.create(instance(2, { kind: "preview", previewIdHash: p2.hash, previewGenerationId: p2.generation, expiresAt: p2.expiresAt }));
    instances.setStatus("rin_2", "ready");
    instances.create(instance(3, { kind: "preview", previewIdHash: p3.hash, previewGenerationId: p3.generation, expiresAt: p3.expiresAt })); // never ready
    instances.markUnfinishedLost();
    expect(instances.lostPreviews().map((i) => i.id)).toEqual(["rin_2", "rin_1"]);
    storage.close();
  });

  test("lostPreviews excludes failed replacements while explicit managed retries can find them separately", () => {
    const { storage, instances, previews } = open();
    const preview = previews.create({ projectId: P1, digest: D1, ttlMs: 60_000, slug: "failed-replacement" });
    if (!preview.ok) throw new Error("preview not created");
    const resolved = previews.resolve(preview.previewId);
    if (resolved === undefined) throw new Error("preview not resolvable");
    const hash = hashPreviewId(preview.previewId);
    const previewFields = { kind: "preview" as const, previewIdHash: hash, previewGenerationId: resolved.generationId, expiresAt: preview.expiresAt };
    instances.create(instance(1, previewFields));
    instances.setStatus("rin_1", "ready");
    instances.setStatus("rin_1", "destroyed", { event: "destroyed" });
    instances.create(instance(2, previewFields));
    instances.setStatus("rin_2", "failed", { reason: "workload_exited", event: "failed" });

    expect(instances.lostPreviews()).toEqual([]);
    expect(instances.failedPreviewReplacements().map((record) => record.id)).toEqual(["rin_2"]);
    storage.close();
  });
});

describe("RolloutStore", () => {
  test("one unfinished rollout per project; a second is a RolloutConflictError, another project is fine", () => {
    const { storage, rollouts } = open();
    rollouts.begin(rollout(1));
    expect(() => rollouts.begin(rollout(2))).toThrow(RolloutConflictError);
    rollouts.begin(rollout(3, { projectId: P2 }));
    expect(rollouts.unfinishedFor(P1)?.id).toBe("rol_1");
    rollouts.fail("rol_1", "health_gate_failed");
    expect(rollouts.unfinishedFor(P1)).toBeUndefined();
    rollouts.begin(rollout(4)); // free again once the first finished
    expect(() => storage.sqlite.exec(`INSERT INTO runtime_rollouts (id, project_id, kind, target_digest, env_revision, status, created_at, updated_at) VALUES ('rol_9', '${P1}', 'recycle', '${D1}', 0, 'starting', 1, 1)`)).toThrow(/UNIQUE/);
    storage.close();
  });

  test("status only moves forward, terminal states are final, identity is immutable", () => {
    const { storage, rollouts, instances } = open();
    rollouts.begin(rollout(1));
    const { sqlite } = storage;
    expect(() => sqlite.exec("UPDATE runtime_rollouts SET status = 'switched'")).toThrow(/forward/); // skipping candidate_ready
    expect(() => sqlite.exec("UPDATE runtime_rollouts SET status = 'completed'")).toThrow(/forward/);
    for (const change of ["target_digest = 'f'", "kind = 'recycle'", "env_revision = 4", "project_id = 'x'", "from_digest = 'f'"]) {
      expect(() => sqlite.exec(`UPDATE runtime_rollouts SET ${change}`)).toThrow(/immutable|forward/);
    }
    instances.create(instance(1));
    rollouts.attachCandidate("rol_1", "rin_1");
    expect(() => sqlite.exec("UPDATE runtime_rollouts SET candidate_instance_id = NULL")).toThrow();
    rollouts.markCandidateReady("rol_1");
    expect(() => sqlite.exec("UPDATE runtime_rollouts SET status = 'starting'")).toThrow(/forward/);
    expect(() => sqlite.exec("DELETE FROM runtime_rollouts")).toThrow(/never deleted/);
    rollouts.fail("rol_1", "candidate_lost");
    expect(() => sqlite.exec("UPDATE runtime_rollouts SET status = 'completed'")).toThrow();
    expect(() => rollouts.complete("rol_1")).toThrow();
    storage.close();
  });

  test("a switched rollout can no longer fail; it completes", () => {
    const { storage, rollouts } = open();
    rollouts.begin(rollout(1));
    rollouts.markCandidateReady("rol_1");
    const switched = rollouts.switch("rol_1", undefined);
    expect(switched).toMatchObject({ switched: true, changed: false, rollout: { status: "switched" } });
    expect(() => rollouts.fail("rol_1", "x_late")).toThrow();
    expect(rollouts.complete("rol_1").status).toBe("completed");
    expect(rollouts.events("rol_1").map((e) => e.event)).toEqual(["admitted", "health_gate_passed", "route_pending", "switched", "completed"]);
    storage.close();
  });

  test("switch moves the release pointer and sets switched in one transaction", () => {
    const { storage, rollouts, releases, previews } = open();
    previews.create({ projectId: P1, digest: D1, ttlMs: 60_000 });
    rollouts.begin(rollout(1, { targetDigest: D1 }));
    rollouts.markCandidateReady("rol_1");
    const result = rollouts.switch("rol_1", (tx) => releases.publishIn(tx, { projectId: P1, digest: D1, expectedCurrentDigest: null }));
    expect(result).toMatchObject({ switched: true, changed: true });
    expect(releases.current(P1)?.digest).toBe(D1);
    expect(rollouts.get("rol_1")?.status).toBe("switched");
    storage.close();
  });

  test("a refused move (stale_current) writes nothing and fails the rollout in the same transaction", () => {
    const { storage, rollouts, releases, previews } = open();
    previews.create({ projectId: P1, digest: D1, ttlMs: 60_000 });
    previews.create({ projectId: P1, digest: D2, ttlMs: 60_000 });
    releases.publish({ projectId: P1, digest: D1, expectedCurrentDigest: null });
    rollouts.begin(rollout(1, { targetDigest: D2, fromDigest: null }));
    rollouts.markCandidateReady("rol_1");
    const result = rollouts.switch("rol_1", (tx) => releases.publishIn(tx, { projectId: P1, digest: D2, expectedCurrentDigest: null }));
    expect(result).toMatchObject({ switched: false, code: "stale_current", rollout: { status: "failed", failureReason: "stale_current" } });
    expect(releases.current(P1)?.digest).toBe(D1); // the pointer never moved
    expect(count(storage, "release_history")).toBe(1);
    storage.close();
  });

  test("an exception inside the move rolls the whole switch back", () => {
    const { storage, rollouts, releases, previews } = open();
    previews.create({ projectId: P1, digest: D1, ttlMs: 60_000 });
    rollouts.begin(rollout(1));
    rollouts.markCandidateReady("rol_1");
    expect(() =>
      rollouts.switch("rol_1", (tx) => {
        releases.publishIn(tx, { projectId: P1, digest: D1, expectedCurrentDigest: null });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(releases.current(P1)).toBeUndefined();
    expect(rollouts.get("rol_1")?.status).toBe("candidate_ready");
    storage.close();
  });

  test("a project whose release moves outside a rollout (a plain publish) still works: the pointer has one writer per call", () => {
    const { storage, releases, previews } = open();
    previews.create({ projectId: P1, digest: D1, ttlMs: 60_000 });
    expect(releases.publish({ projectId: P1, digest: D1, expectedCurrentDigest: null }).ok).toBe(true);
    storage.close();
  });

  test("reconcileAfterCrash completes switched rollouts and fails the others as interrupted", () => {
    const { storage, rollouts } = open();
    rollouts.begin(rollout(1)); // starting
    rollouts.begin(rollout(2, { projectId: P2 }));
    rollouts.markCandidateReady("rol_2");
    rollouts.switch("rol_2", undefined); // switched
    const done = rollouts.reconcileAfterCrash();
    expect(done.completed.map((r) => [r.id, r.status])).toEqual([["rol_2", "completed"]]);
    expect(done.interrupted.map((r) => [r.id, r.status, r.failureReason])).toEqual([["rol_1", "failed", "interrupted"]]);
    expect(rollouts.reconcileAfterCrash()).toEqual({ completed: [], interrupted: [] });
    expect(rollouts.lastCompleted(P2)?.id).toBe("rol_2");
    expect(rollouts.lastCompleted(P1)).toBeUndefined();
    storage.close();
  });

  test("rollout events are append-only", () => {
    const { storage, rollouts } = open();
    rollouts.begin(rollout(1));
    for (const sql of ["UPDATE runtime_rollout_events SET at = 1", "DELETE FROM runtime_rollout_events"]) expect(() => storage.sqlite.exec(sql)).toThrow(/append-only/);
    storage.close();
  });
});

describe("environment revisions are pinned", () => {
  function history(env: ProjectEnvStore, n: number, scope: "production" | "preview" = "production") {
    for (let i = 1; i <= n; i++) env.update(P1, { scopes: [scope], set: { A: `v${i}` }, unset: [] });
  }
  const revisions = (s: Storage, scope = "production") =>
    s.sqlite.query<{ revision: number }, []>(`SELECT revision FROM project_env_revisions WHERE project_id='${P1}' AND scope='${scope}' ORDER BY revision`).all().map((r) => r.revision);

  test("a live instance and an unfinished rollout keep their revision through pruning; terminal ones release it", () => {
    const { storage, env, instances, rollouts, previews } = open();
    history(env, 3);
    instances.create(instance(1, { envRevision: 1 }));
    const preview = previews.create({ projectId: P1, digest: D1, ttlMs: 60_000, slug: "revision-pin" });
    if (!preview.ok) throw new Error("preview not created");
    const resolved = previews.resolve(preview.previewId);
    if (resolved === undefined) throw new Error("preview not resolvable");
    instances.create(instance(2, {
      envRevision: 2,
      kind: "preview",
      previewIdHash: hashPreviewId(preview.previewId),
      previewGenerationId: resolved.generationId,
      expiresAt: preview.expiresAt,
    })); // another scope: does not pin production
    rollouts.begin(rollout(1, { envRevision: 2 }));
    expect(env.prune(P1, "production", { keep: 1 })).toBe(0); // revisions 1 (instance) and 2 (rollout) are pinned
    expect(revisions(storage)).toEqual([1, 2, 3]);
    expect(env.values(P1, "production", 1)).toEqual({ A: "v1" });

    rollouts.fail("rol_1", "health_gate_failed");
    expect(env.prune(P1, "production", { keep: 1 })).toBe(1); // 2 is free now; 1 is still pinned by the instance
    expect(revisions(storage)).toEqual([1, 3]);
    instances.setStatus("rin_1", "destroyed", { event: "destroyed" });
    expect(env.prune(P1, "production", { keep: 1 })).toBe(1);
    expect(revisions(storage)).toEqual([3]);
    storage.close();
  });

  test("an update's automatic pruning also skips a pinned revision", () => {
    const { storage, env, instances } = open();
    history(env, 1);
    instances.create(instance(1, { envRevision: 1 }));
    history(env, 14);
    const kept = revisions(storage);
    expect(kept[0]).toBe(1);
    expect(kept.at(-1)).toBe(15);
    expect(kept.length).toBe(11); // the newest ten plus the pinned one
    expect(env.values(P1, "production", 1)).toEqual({ A: "v1" });
    storage.close();
  });

  test("the last completed rollout's revision is pinned too (what a restart recreates production from)", () => {
    const { storage, env, rollouts } = open();
    history(env, 2);
    rollouts.begin(rollout(1, { envRevision: 1 }));
    rollouts.markCandidateReady("rol_1");
    rollouts.switch("rol_1", undefined);
    rollouts.complete("rol_1");
    history(env, 1);
    expect(env.prune(P1, "production", { keep: 1 })).toBe(1); // revision 2 goes; 1 stays
    expect(revisions(storage)).toEqual([1, 3]);
    rollouts.begin(rollout(2, { envRevision: 3 }));
    rollouts.markCandidateReady("rol_2");
    rollouts.switch("rol_2", undefined);
    rollouts.complete("rol_2");
    expect(env.prune(P1, "production", { keep: 1 })).toBe(1); // a newer completed rollout releases revision 1
    expect(revisions(storage)).toEqual([3]);
    storage.close();
  });

  test("the database refuses to delete a pinned revision even with the prune gate armed by hand", () => {
    const { storage, env, instances } = open();
    history(env, 3);
    instances.create(instance(1, { envRevision: 1 }));
    const { sqlite } = storage;
    sqlite.exec(`UPDATE project_env_prune_gate SET project_id = '${P1}', scope = 'production', keep_from = 3`);
    expect(() => sqlite.exec("DELETE FROM project_env_values WHERE revision = 1")).toThrow(/pinned/);
    expect(() => sqlite.exec("DELETE FROM project_env_revisions WHERE revision = 1")).toThrow(/pinned/);
    sqlite.exec("DELETE FROM project_env_values WHERE revision = 2"); // not pinned
    sqlite.exec("DELETE FROM project_env_revisions WHERE revision = 2");
    storage.close();
  });
});

describe("ProjectRuntimeStore", () => {
  test("egress defaults to none, can be set to public_internet and back, and a bad value is refused", () => {
    const { storage } = open();
    const runtime = new ProjectRuntimeStore(storage.db, { clock: () => 5 });
    expect(runtime.egress(P1)).toBe("none");
    runtime.setEgress(P1, "public_internet");
    expect(runtime.egress(P1)).toBe("public_internet");
    expect(runtime.egress(P2)).toBe("none");
    runtime.setEgress(P1, "none");
    expect(runtime.egress(P1)).toBe("none");
    expect(() => runtime.setEgress(P1, "allowlist" as never)).toThrow(RangeError);
    expect(() => storage.sqlite.exec("DELETE FROM project_runtime")).toThrow(/never deleted/);
    expect(() => storage.sqlite.exec("UPDATE project_runtime SET project_id = 'x'")).toThrow(/immutable/);
    storage.close();
  });
});
