import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeploymentEvent } from "@manyforge/domain";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { openStorage, type Storage } from "./database";
import * as schema from "./schema";
import { DeploymentStore, type StoredDeployment } from "./deployment-store";

const at = "2026-01-01T00:00:00.000Z";
const validate: DeploymentEvent = { type: "validation_started", at };
const accept: DeploymentEvent = { type: "validation_passed", at };
const startBuild: DeploymentEvent = { type: "build_started", at };
const buildDone: DeploymentEvent = { type: "build_succeeded", at };
const artifactAccepted: DeploymentEvent = { type: "artifact_accepted", at };

const open: Storage[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(path = ":memory:") {
  const storage = openStorage(path);
  open.push(storage);
  let n = 0;
  const store = new DeploymentStore(storage.db, {
    generateId: (prefix) => `${prefix}_${++n}`,
  });
  return { storage, store };
}

function mustCreate(
  store: DeploymentStore,
  projectId: string,
  key: string,
  kind: "source" | "artifact" = "source",
): StoredDeployment {
  const result = store.createDeployment({ projectId, idempotencyKey: key, kind, at });
  if (!result.ok) throw new Error(`create failed: ${result.error.code}`);
  return result.stored;
}

function mustApply(store: DeploymentStore, d: StoredDeployment, event: DeploymentEvent) {
  const r = store.applyEvent({ deploymentId: d.deployment.id, expectedRevision: d.revision, event });
  if (!r.ok) throw new Error(`apply failed: ${r.error.code}`);
  return r.stored;
}

function transitionCount(storage: Storage): number {
  return storage.sqlite
    .query<{ n: number }, []>("SELECT count(*) AS n FROM deployment_transitions")
    .get()?.n ?? -1;
}

describe("creation and idempotency", () => {
  test("creates a received deployment with a stable id under an existing project", () => {
    const { store } = setup();
    const project = store.createProject({ at });
    const stored = mustCreate(store, project.id, "k1");
    expect(stored.deployment).toEqual({ id: "dep_2", kind: "source", status: "received", history: [] });
    expect(stored.revision).toBe(0);
    expect(store.get("dep_2")).toEqual(stored);
    expect(store.get("nope")).toBeUndefined();
  });

  test("projectExists reports only real projects", () => {
    const { store } = setup();
    const project = store.createProject({ at });
    expect(store.projectExists(project.id)).toBe(true);
    expect(store.projectExists("prj_missing")).toBe(false);
    expect(store.projectExists("")).toBe(false);
  });

  test("rejects an unknown project", () => {
    const { store } = setup();
    expect(store.createDeployment({ projectId: "prj_x", idempotencyKey: "k", kind: "source", at })).toEqual({
      ok: false,
      error: { code: "project_not_found", projectId: "prj_x" },
    });
  });

  test("rejects empty and oversized idempotency keys", () => {
    const { store } = setup();
    const project = store.createProject({ at });
    for (const key of ["", "x".repeat(201)]) {
      expect(
        store.createDeployment({ projectId: project.id, idempotencyKey: key, kind: "source", at }),
      ).toEqual({ ok: false, error: { code: "invalid_idempotency_key" } });
    }
  });

  test("replaying the same key and input returns the existing deployment without a new row", () => {
    const { store, storage } = setup();
    const project = store.createProject({ at });
    const first = mustCreate(store, project.id, "k1");
    const advanced = mustApply(store, first, validate);

    const replay = store.createDeployment({ projectId: project.id, idempotencyKey: "k1", kind: "source", at });
    expect(replay).toEqual({ ok: true, created: false, stored: advanced });
    expect(
      storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM deployments").get()?.n,
    ).toBe(1);
  });

  test("the same key with different input is a typed conflict", () => {
    const { store } = setup();
    const project = store.createProject({ at });
    const first = mustCreate(store, project.id, "k1", "source");
    expect(
      store.createDeployment({ projectId: project.id, idempotencyKey: "k1", kind: "artifact", at }),
    ).toEqual({
      ok: false,
      error: { code: "idempotency_conflict", existingDeploymentId: first.deployment.id, existingKind: "source" },
    });
  });

  test("key bounds are in code points; NUL and unpaired surrogates are rejected", () => {
    const { store, storage } = setup();
    const project = store.createProject({ at });
    const create = (key: string) =>
      store.createDeployment({ projectId: project.id, idempotencyKey: key, kind: "source", at });
    const invalid = { ok: false, error: { code: "invalid_idempotency_key" } } as const;

    expect(create("a".repeat(200)).ok).toBe(true);
    // 200 astral code points = 400 UTF-16 units, and still within the limit.
    expect(create("\u{1F600}".repeat(200)).ok).toBe(true);
    expect(create("\u{1F600}".repeat(201))).toEqual(invalid);
    expect(create("a".repeat(201))).toEqual(invalid);
    expect(create("a\0b")).toEqual(invalid);
    expect(create("\0")).toEqual(invalid);
    expect(create("ok\uD800")).toEqual(invalid);
    expect(create("\uDC00ok")).toEqual(invalid);

    // The database refuses a NUL key even when bypassing the store.
    expect(() =>
      storage.sqlite
        .query(
          `INSERT INTO deployments (id, project_id, idempotency_key, kind, status, revision, created_at, updated_at)
           VALUES ('raw', ?, ?, 'source', 'received', 0, ?, ?)`,
        )
        .run(project.id, "a\0b", at, at),
    ).toThrow(/CHECK/);
  });

  test("keys are scoped per project", () => {
    const { store } = setup();
    const a = store.createProject({ at });
    const b = store.createProject({ at });
    const da = mustCreate(store, a.id, "same", "source");
    const db = mustCreate(store, b.id, "same", "artifact");
    expect(da.deployment.id).not.toBe(db.deployment.id);
    expect(db.deployment.kind).toBe("artifact");
  });
});

describe("transitions", () => {
  test("persists state and one audit row per transition through the source path", () => {
    const { store, storage } = setup();
    const project = store.createProject({ at });
    let d = mustCreate(store, project.id, "k");
    for (const event of [validate, accept, startBuild, buildDone]) d = mustApply(store, d, event);
    expect(d.deployment.status).toBe("ready");
    expect(d.revision).toBe(4);
    expect(store.get(d.deployment.id)).toEqual(d);
    expect(
      storage.sqlite
        .query("SELECT seq, from_status, to_status, event FROM deployment_transitions ORDER BY seq")
        .all(),
    ).toEqual([
      { seq: 1, from_status: "received", to_status: "validating", event: "validation_started" },
      { seq: 2, from_status: "validating", to_status: "queued", event: "validation_passed" },
      { seq: 3, from_status: "queued", to_status: "building", event: "build_started" },
      { seq: 4, from_status: "building", to_status: "ready", event: "build_succeeded" },
    ]);
  });

  test("artifact path skips the build", () => {
    const { store } = setup();
    const project = store.createProject({ at });
    let d = mustCreate(store, project.id, "k", "artifact");
    for (const event of [validate, accept, artifactAccepted]) d = mustApply(store, d, event);
    expect(d.deployment.status).toBe("ready");
  });

  test("failure and cancellation round-trip their context", () => {
    const { store } = setup();
    const project = store.createProject({ at });
    let f = mustCreate(store, project.id, "f");
    f = mustApply(store, f, validate);
    f = mustApply(store, f, { type: "failed", at, reason: "bad manifest" });
    expect(store.get(f.deployment.id)?.deployment).toMatchObject({
      status: "failed",
      during: "validating",
      reason: "bad manifest",
    });

    let c = mustCreate(store, project.id, "c");
    c = mustApply(store, c, { type: "cancelled", at });
    expect(store.get(c.deployment.id)?.deployment).toMatchObject({ status: "cancelled", during: "received" });
  });

  test("invalid transitions return the domain error and write nothing", () => {
    const { store, storage } = setup();
    const project = store.createProject({ at });
    const d = mustCreate(store, project.id, "k", "artifact");
    expect(store.applyEvent({ deploymentId: d.deployment.id, expectedRevision: 0, event: buildDone })).toEqual({
      ok: false,
      error: {
        code: "invalid_transition",
        transition: { code: "out_of_order", status: "received", event: "build_succeeded" },
      },
    });
    expect(transitionCount(storage)).toBe(0);
    expect(store.get(d.deployment.id)).toEqual(d);

    const failed = mustApply(store, d, { type: "failed", at, reason: "x" });
    const terminal = store.applyEvent({
      deploymentId: failed.deployment.id,
      expectedRevision: failed.revision,
      event: validate,
    });
    expect(terminal).toMatchObject({ ok: false, error: { code: "invalid_transition", transition: { code: "terminal" } } });
    expect(transitionCount(storage)).toBe(1);
  });

  test("a stale revision is a typed conflict and the first writer wins", () => {
    const { store, storage } = setup();
    const project = store.createProject({ at });
    const d = mustCreate(store, project.id, "k");
    const winner = mustApply(store, d, validate);

    const loser = store.applyEvent({
      deploymentId: d.deployment.id,
      expectedRevision: d.revision,
      event: { type: "cancelled", at },
    });
    expect(loser).toEqual({
      ok: false,
      error: { code: "stale_revision", expectedRevision: 0, actualRevision: 1 },
    });
    expect(store.get(d.deployment.id)).toEqual(winner);
    expect(transitionCount(storage)).toBe(1);

    for (const expectedRevision of [-1, 1.5, 99]) {
      expect(
        store.applyEvent({ deploymentId: d.deployment.id, expectedRevision, event: accept }),
      ).toMatchObject({ ok: false, error: { code: "stale_revision" } });
    }
  });

  test("unknown deployments are a typed error", () => {
    const { store } = setup();
    expect(store.applyEvent({ deploymentId: "dep_x", expectedRevision: 0, event: validate })).toEqual({
      ok: false,
      error: { code: "deployment_not_found", deploymentId: "dep_x" },
    });
  });

  test("a failure while writing the audit row rolls back the state change", () => {
    const { store, storage } = setup();
    const project = store.createProject({ at });
    const d = mustCreate(store, project.id, "k");
    storage.sqlite.exec(
      `CREATE TRIGGER sabotage BEFORE INSERT ON deployment_transitions
       BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    );
    expect(() =>
      store.applyEvent({ deploymentId: d.deployment.id, expectedRevision: 0, event: validate }),
    ).toThrow(/injected failure/);
    storage.sqlite.exec("DROP TRIGGER sabotage");

    expect(store.get(d.deployment.id)).toEqual(d);
    expect(transitionCount(storage)).toBe(0);
    // The deployment is still usable at the same revision afterwards.
    expect(mustApply(store, d, validate).revision).toBe(1);
  });
});

describe("get snapshot consistency", () => {
  test("a writer committing between the deployment and audit reads is not seen as corruption", () => {
    const dir = mkdtempSync(join(tmpdir(), "manyforge-store-"));
    dirs.push(dir);
    const path = join(dir, "control-plane.sqlite");

    const writer = setup(path);
    const project = writer.store.createProject({ at });
    const d = mustCreate(writer.store, project.id, "k");

    const readerStorage = openStorage(path);
    open.push(readerStorage);
    let committed: ReturnType<DeploymentStore["applyEvent"]> | undefined;
    // The logger runs before each statement, so this commits a writer on the
    // other connection exactly between the deployment read and the audit read.
    const readerDb = drizzle(readerStorage.sqlite, {
      schema,
      logger: {
        logQuery(query) {
          if (committed === undefined && /^select .* from "deployment_transitions"/i.test(query)) {
            committed = writer.store.applyEvent({
              deploymentId: d.deployment.id,
              expectedRevision: 0,
              event: validate,
            });
          }
        },
      },
    });
    const reader = new DeploymentStore(readerDb);

    const seen = reader.get(d.deployment.id);
    expect(committed?.ok).toBe(true);
    expect(seen).toEqual(d);
    expect(reader.get(d.deployment.id)?.revision).toBe(1);
  });
});

describe("restart", () => {
  test("state, history and idempotency survive closing and reopening a disposable file", () => {
    const dir = mkdtempSync(join(tmpdir(), "manyforge-store-"));
    dirs.push(dir);
    const path = join(dir, "control-plane.sqlite");

    const first = setup(path);
    const project = first.store.createProject({ at });
    let d = mustCreate(first.store, project.id, "k");
    d = mustApply(first.store, d, validate);
    d = mustApply(first.store, d, accept);
    first.storage.close();
    open.splice(open.indexOf(first.storage), 1);

    const second = setup(path);
    expect(second.store.get(d.deployment.id)).toEqual(d);
    expect(
      second.store.createDeployment({ projectId: project.id, idempotencyKey: "k", kind: "source", at }),
    ).toEqual({ ok: true, created: false, stored: d });
    expect(
      second.store.applyEvent({ deploymentId: d.deployment.id, expectedRevision: d.revision, event: startBuild }),
    ).toMatchObject({ ok: true, stored: { revision: 3, deployment: { status: "building" } } });
  });
});

describe("DeploymentStore.listProjects", () => {
  test("lists ids newest first, bounded by limit", () => {
    const storage = openStorage(":memory:");
    try {
      const store = new DeploymentStore(storage.db);
      const a = store.createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
      const b = store.createProject({ at: "2026-01-02T00:00:00.000Z" }).id;
      const c = store.createProject({ at: "2026-01-03T00:00:00.000Z" }).id;
      expect(store.listProjects()).toEqual([c, b, a]);
      expect(store.listProjects(2)).toEqual([c, b]);
      expect(store.listProjects(0)).toEqual([c]); // clamped to at least 1
      expect(store.listProjects(Number.NaN)).toEqual([c, b, a]);
    } finally {
      storage.close();
    }
  });
});
