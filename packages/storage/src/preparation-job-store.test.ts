import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { MIGRATIONS, migrate } from "./migrations";
import {
  MAX_LEASE_DURATION_MS,
  PreparationJobStore,
  type EpochMs,
} from "./preparation-job-store";
import * as schema from "./schema";

const at = "2026-01-01T00:00:00.000Z";
const T0 = 1_000_000;
const LEASE = 60_000;

const open: Storage[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "manyforge-jobs-"));
  dirs.push(dir);
  return join(dir, "control-plane.sqlite");
}

/** Deterministic, restartable nonce source: a fresh one repeats `n1, n2, ...`. */
function nonces() {
  let n = 0;
  return () => `n${++n}`;
}

type Clock = { now: EpochMs };

function connect(path = ":memory:", clock: Clock = { now: T0 }, now?: () => EpochMs) {
  const storage = openStorage(path);
  open.push(storage);
  let n = 0;
  const deployments = new DeploymentStore(storage.db, {
    generateId: (prefix) => `${prefix}_${path === ":memory:" ? "" : `${open.length}_`}${++n}`,
  });
  const jobs = new PreparationJobStore(storage.db, {
    clock: now ?? (() => clock.now),
    generateLeaseNonce: nonces(),
  });
  return { storage, deployments, jobs, clock };
}

/** Creates a deployment and drives it to `queued`, the state jobs are enqueued from. */
function queuedDeployment(
  deployments: DeploymentStore,
  projectId: string,
  key: string,
  advance = 2,
): string {
  const created = deployments.createDeployment({ projectId, idempotencyKey: key, kind: "source", at });
  if (!created.ok) throw new Error(created.error.code);
  const id = created.stored.deployment.id;
  const events = ["validation_started", "validation_passed"] as const;
  let revision = 0;
  for (const type of events.slice(0, advance)) {
    const r = deployments.applyEvent({ deploymentId: id, expectedRevision: revision, event: { type, at } });
    if (!r.ok) throw new Error(r.error.code);
    revision = r.stored.revision;
  }
  return id;
}

function setup() {
  const c = connect();
  const project = c.deployments.createProject({ at });
  const enqueueNew = (key: string): string => {
    const id = queuedDeployment(c.deployments, project.id, key);
    const r = c.jobs.enqueue({ deploymentId: id });
    if (!r.ok) throw new Error(r.error.code);
    return id;
  };
  return { ...c, project, enqueueNew };
}

function mustClaim(jobs: PreparationJobStore, leaseMs = LEASE) {
  const claimed = jobs.claimNext({ leaseMs });
  if (!claimed) throw new Error("nothing to claim");
  return claimed;
}

function rowCount(storage: Storage): number {
  return storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM preparation_jobs").get()?.n ?? -1;
}

const OK_TOKEN_SHAPE = /^mf1\.\d+\.\d+\.[A-Za-z0-9_-]{1,64}$/;

describe("enqueue", () => {
  test("persists a queued job for a queued deployment and replays idempotently", () => {
    const { jobs, deployments, project, storage, clock } = setup();
    const id = queuedDeployment(deployments, project.id, "k1");
    const first = jobs.enqueue({ deploymentId: id });
    expect(first).toEqual({
      ok: true,
      created: true,
      job: { deploymentId: id, sequence: 1, enqueuedAt: T0, attempts: 0, state: "queued" },
    });
    if (!first.ok) throw new Error(first.error.code);
    clock.now = T0 + 5_000;
    expect(jobs.enqueue({ deploymentId: id })).toEqual({ ok: true, created: false, job: first.job });
    expect(rowCount(storage)).toBe(1);
    expect(jobs.get(id)).toEqual(first.job);
    expect(jobs.get("nope")).toBeUndefined();
  });

  test("duplicate enqueue stays a single job in every state, including terminal ones", () => {
    const { jobs, storage, enqueueNew } = setup();
    const id = enqueueNew("k1");
    const { leaseToken } = mustClaim(jobs);
    expect(jobs.enqueue({ deploymentId: id })).toMatchObject({ ok: true, created: false });
    jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "succeeded" } });
    expect(jobs.enqueue({ deploymentId: id })).toMatchObject({
      ok: true,
      created: false,
      job: { state: "succeeded" },
    });
    expect(rowCount(storage)).toBe(1);
  });

  test("rejects unknown deployments and deployments that are not queued", () => {
    const { jobs, deployments, project, storage } = setup();
    expect(jobs.enqueue({ deploymentId: "dep_x" })).toEqual({
      ok: false,
      error: { code: "deployment_not_found", deploymentId: "dep_x" },
    });
    const early = queuedDeployment(deployments, project.id, "k1", 1);
    expect(jobs.enqueue({ deploymentId: early })).toEqual({
      ok: false,
      error: { code: "deployment_not_queued", deploymentId: early, status: "validating" },
    });
    expect(rowCount(storage)).toBe(0);
  });
});

describe("clock", () => {
  test("callers cannot supply time; the injected clock decides", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    clock.now = T0 + 50;
    // @ts-expect-error `now` is not an input: time comes from the store's clock
    const claimed = jobs.claimNext({ now: 1, leaseMs: 1_000 });
    expect(claimed?.job).toMatchObject({ deploymentId: id, leasedAt: T0 + 50, leaseExpiresAt: T0 + 1_050 });
  });

  test("invalid clock readings are rejected before anything is written", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const { jobs, enqueueNew, storage, clock } = setup();
      const id = enqueueNew("a");
      clock.now = bad;
      expect(() => jobs.claimNext({ leaseMs: LEASE })).toThrow(RangeError);
      expect(() => jobs.cancel({ deploymentId: id })).toThrow(RangeError);
      expect(() => jobs.recoverExpired()).toThrow(RangeError);
      expect(jobs.get(id)).toMatchObject({ state: "queued", attempts: 0 });
      expect(rowCount(storage)).toBe(1);
    }
    const { jobs, enqueueNew, clock } = setup();
    enqueueNew("a");
    clock.now = Number.MAX_SAFE_INTEGER;
    expect(() => jobs.claimNext({ leaseMs: LEASE })).toThrow(RangeError);
  });

  /** Reports whether another connection is currently refused the write lock. */
  function writeLockProbe(path: string): () => boolean {
    const probe = openStorage(path);
    open.push(probe);
    probe.sqlite.exec("PRAGMA busy_timeout = 0");
    return () => {
      try {
        probe.sqlite.exec("BEGIN IMMEDIATE");
        probe.sqlite.exec("ROLLBACK");
        return false;
      } catch (error) {
        if (!/locked|busy/i.test(String(error))) throw error;
        return true;
      }
    };
  }

  test("every operation samples the clock exactly once, while holding the write lock", () => {
    const path = tempDbPath();
    const seed = connect(path);
    const project = seed.deployments.createProject({ at });
    const ids = ["a", "b", "c"].map((k) => queuedDeployment(seed.deployments, project.id, k));
    const isWriteLocked = writeLockProbe(path);
    const lockedAtSample: boolean[] = [];
    const worker = connect(path, { now: T0 }, () => {
      lockedAtSample.push(isWriteLocked());
      return T0;
    });
    const [a, b, c] = ids as [string, string, string];

    expect(isWriteLocked()).toBe(false); // sanity: the probe sees an idle database as free
    worker.jobs.enqueue({ deploymentId: a });
    worker.jobs.enqueue({ deploymentId: b });
    worker.jobs.enqueue({ deploymentId: c });
    const first = mustClaim(worker.jobs, 1_000);
    worker.jobs.renewLease({ deploymentId: a, leaseToken: first.leaseToken, leaseMs: 2_000 });
    worker.jobs.complete({ deploymentId: a, leaseToken: first.leaseToken, outcome: { status: "succeeded" } });
    worker.jobs.cancel({ deploymentId: b });
    mustClaim(worker.jobs, 1_000);
    worker.jobs.recoverExpired();

    // enqueue x3, claim, renew, complete, cancel, claim, recover
    expect(lockedAtSample).toEqual(Array(9).fill(true));
    expect(isWriteLocked()).toBe(false); // nothing is left locked afterwards
  });

  test("an operation blocked on the write lock has not read the clock", () => {
    const path = tempDbPath();
    const holder = connect(path);
    const project = holder.deployments.createProject({ at });
    const id = queuedDeployment(holder.deployments, project.id, "k");
    holder.jobs.enqueue({ deploymentId: id });
    const claimed = mustClaim(holder.jobs, 10_000);

    let reads = 0;
    const waiter = connect(path, { now: T0 }, () => {
      reads++;
      return T0 + 1;
    });
    waiter.storage.sqlite.exec("PRAGMA busy_timeout = 0");
    const token = claimed.leaseToken;
    const operations: Array<[string, () => unknown]> = [
      ["enqueue", () => waiter.jobs.enqueue({ deploymentId: id })],
      ["claimNext", () => waiter.jobs.claimNext({ leaseMs: LEASE })],
      ["renewLease", () => waiter.jobs.renewLease({ deploymentId: id, leaseToken: token, leaseMs: LEASE })],
      ["complete", () => waiter.jobs.complete({ deploymentId: id, leaseToken: token, outcome: { status: "succeeded" } })],
      ["cancel", () => waiter.jobs.cancel({ deploymentId: id })],
      ["recoverExpired", () => waiter.jobs.recoverExpired()],
    ];

    holder.storage.sqlite.exec("BEGIN IMMEDIATE");
    for (const [name, run] of operations) {
      expect(run, name).toThrow(/locked|busy/i);
    }
    expect(reads).toBe(0);
    holder.storage.sqlite.exec("ROLLBACK");

    for (const [name, run] of operations.slice(0, 1)) {
      expect(run, name).not.toThrow();
    }
    expect(reads).toBe(1);
    // Nothing was written while blocked.
    expect(holder.jobs.get(id)).toEqual(claimed.job);
  });

  test("completion is rejected at the exact lease expiry", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    const { leaseToken } = mustClaim(jobs, 1_000);
    // The clock is read only once the transaction is open; whatever it says then decides.
    clock.now = T0 + 1_000;
    expect(jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "succeeded" } })).toMatchObject({
      ok: false,
      error: { code: "lease_expired" },
    });
    expect(jobs.get(id)).toMatchObject({ state: "leased" });
  });
});

describe("claim", () => {
  test("is FIFO by enqueue order regardless of the clock", () => {
    const { jobs, enqueueNew, clock } = setup();
    clock.now = T0 + 900;
    const a = enqueueNew("a");
    clock.now = T0;
    const b = enqueueNew("b");
    clock.now = T0 + 500;
    const c = enqueueNew("c");
    const order = [mustClaim(jobs), mustClaim(jobs), mustClaim(jobs)].map((x) => x.job.deploymentId);
    expect(order).toEqual([a, b, c]);
    expect(jobs.claimNext({ leaseMs: LEASE })).toBeUndefined();
  });

  test("grants a bounded lease with an opaque, claim-bound token and counts the attempt", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    clock.now = T0 + 10;
    const claimed = mustClaim(jobs, 5_000);
    expect(claimed.leaseToken).toBe("mf1.1.1.n1");
    expect(claimed.leaseToken).toMatch(OK_TOKEN_SHAPE);
    expect(claimed.leaseToken.length).toBeLessThanOrEqual(128);
    expect(claimed.job).toEqual({
      deploymentId: id,
      sequence: 1,
      enqueuedAt: T0,
      attempts: 1,
      state: "leased",
      leasedAt: T0 + 10,
      leaseExpiresAt: T0 + 5_010,
    });
    expect(JSON.stringify(jobs.get(id))).not.toContain("n1");
  });

  test("a leased job is not claimable again, even after its lease has lapsed, until recovered", () => {
    const { jobs, enqueueNew, clock } = setup();
    enqueueNew("a");
    mustClaim(jobs, 1_000);
    clock.now = T0 + 1_000;
    expect(jobs.claimNext({ leaseMs: LEASE })).toBeUndefined();
  });

  test("rejects unbounded, zero and fractional lease durations", () => {
    const { jobs, enqueueNew } = setup();
    const id = enqueueNew("a");
    for (const leaseMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_LEASE_DURATION_MS + 1]) {
      expect(() => jobs.claimNext({ leaseMs })).toThrow(RangeError);
    }
    expect(jobs.get(id)?.state).toBe("queued");
    expect(jobs.claimNext({ leaseMs: MAX_LEASE_DURATION_MS })?.job.leaseExpiresAt).toBe(
      T0 + MAX_LEASE_DURATION_MS,
    );
  });
});

describe("lease tokens", () => {
  test("a restarted nonce source cannot reproduce an earlier claim's token", () => {
    const path = tempDbPath();
    const first = connect(path);
    const project = first.deployments.createProject({ at });
    const id = queuedDeployment(first.deployments, project.id, "k");
    first.jobs.enqueue({ deploymentId: id });
    const old = mustClaim(first.jobs, 1_000);
    first.storage.close();
    open.splice(open.indexOf(first.storage), 1);

    // Reopen: a fresh store whose injected nonce generator starts over at n1.
    const second = connect(path);
    second.clock.now = T0 + 1_000;
    expect(second.jobs.recoverExpired()).toHaveLength(1);
    // Immediately re-claim; no other claim happens in between.
    const fresh = mustClaim(second.jobs);
    expect(old.leaseToken).toBe("mf1.1.1.n1");
    expect(fresh.leaseToken).toBe("mf1.1.2.n1"); // same nonce, different claim number
    expect(fresh.leaseToken).not.toBe(old.leaseToken);

    expect(
      second.jobs.complete({ deploymentId: id, leaseToken: old.leaseToken, outcome: { status: "succeeded" } }),
    ).toEqual({ ok: false, error: { code: "stale_lease_token", deploymentId: id } });
    expect(
      second.jobs.renewLease({ deploymentId: id, leaseToken: old.leaseToken, leaseMs: LEASE }),
    ).toEqual({ ok: false, error: { code: "stale_lease_token", deploymentId: id } });
    expect(second.jobs.get(id)).toMatchObject({ state: "leased", attempts: 2 });
    expect(
      second.jobs.complete({ deploymentId: id, leaseToken: fresh.leaseToken, outcome: { status: "succeeded" } }),
    ).toMatchObject({ ok: true, job: { state: "succeeded", attempts: 2 } });
  });

  test("tokens differ across jobs even when the nonce repeats", () => {
    const { jobs, enqueueNew } = setup();
    enqueueNew("a");
    enqueueNew("b");
    const a = mustClaim(jobs);
    const b = mustClaim(jobs);
    expect([a.leaseToken, b.leaseToken]).toEqual(["mf1.1.1.n1", "mf1.2.1.n2"]);
  });

  test("an invalid nonce is rejected without leasing anything", () => {
    for (const nonce of ["", "x".repeat(65), "a.b", "a b", "a\0b", "é", "ok\n"]) {
      const storage = openStorage(":memory:");
      open.push(storage);
      const deployments = new DeploymentStore(storage.db);
      const jobs = new PreparationJobStore(storage.db, { generateLeaseNonce: () => nonce });
      const project = deployments.createProject({ at });
      const id = queuedDeployment(deployments, project.id, "k");
      jobs.enqueue({ deploymentId: id });
      expect(() => jobs.claimNext({ leaseMs: LEASE }), JSON.stringify(nonce)).toThrow(RangeError);
      expect(jobs.get(id)).toMatchObject({ state: "queued", attempts: 0 });
    }
    const storage = openStorage(":memory:");
    open.push(storage);
    const deployments = new DeploymentStore(storage.db);
    const jobs = new PreparationJobStore(storage.db, { generateLeaseNonce: () => "x".repeat(64) });
    const id = queuedDeployment(deployments, deployments.createProject({ at }).id, "k");
    jobs.enqueue({ deploymentId: id });
    const claimed = jobs.claimNext({ leaseMs: LEASE });
    expect(claimed?.leaseToken.length).toBeLessThanOrEqual(128);
  });

  test("malformed tokens are rejected as arguments before touching the database", () => {
    const { jobs, enqueueNew, storage } = setup();
    const id = enqueueNew("a");
    const claimed = mustClaim(jobs);
    const malformed = ["", "forged", "mf1.1.1.", "mf1.1.1.a.b", "mf1.x.1.a", `mf1.1.1.${"a".repeat(65)}`, "mf1.1.1.a\0"];
    for (const leaseToken of malformed) {
      expect(() =>
        jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "succeeded" } }),
      ).toThrow(RangeError);
      expect(() => jobs.renewLease({ deploymentId: id, leaseToken, leaseMs: LEASE })).toThrow(RangeError);
    }
    expect(jobs.get(id)).toEqual(claimed.job);
    expect(rowCount(storage)).toBe(1);
  });
});

describe("completion and stale owners", () => {
  test("the lease holder finishes the job as succeeded", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    const { leaseToken } = mustClaim(jobs);
    clock.now = T0 + 100;
    const done = jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "succeeded" } });
    expect(done).toEqual({
      ok: true,
      job: { deploymentId: id, sequence: 1, enqueuedAt: T0, attempts: 1, state: "succeeded", finishedAt: T0 + 100 },
    });
    expect(jobs.claimNext({ leaseMs: LEASE })).toBeUndefined();
  });

  test("records a failed outcome with a bounded reason and schedules nothing", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    const { leaseToken } = mustClaim(jobs);
    expect(() =>
      jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "failed", reason: "" } }),
    ).toThrow(RangeError);
    expect(() =>
      jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "failed", reason: "x".repeat(1001) } }),
    ).toThrow(RangeError);
    expect(jobs.get(id)?.state).toBe("leased");
    clock.now = T0 + 1;
    const done = jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "failed", reason: "boom" } });
    expect(done).toMatchObject({ ok: true, job: { state: "failed", reason: "boom", finishedAt: T0 + 1 } });
    expect(jobs.claimNext({ leaseMs: LEASE })).toBeUndefined();
  });

  test("a second completion is rejected as not_leased and changes nothing", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    const { leaseToken } = mustClaim(jobs);
    clock.now = T0 + 1;
    jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "succeeded" } });
    clock.now = T0 + 2;
    const again = jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "failed", reason: "late" } });
    expect(again).toEqual({ ok: false, error: { code: "not_leased", deploymentId: id, state: "succeeded" } });
    expect(jobs.get(id)).toMatchObject({ state: "succeeded", finishedAt: T0 + 1 });
  });

  test("rejects a wrong token and an unknown job without writing", () => {
    const { jobs, enqueueNew } = setup();
    const id = enqueueNew("a");
    const claimed = mustClaim(jobs);
    expect(
      jobs.complete({ deploymentId: id, leaseToken: "mf1.1.1.forged", outcome: { status: "succeeded" } }),
    ).toEqual({ ok: false, error: { code: "stale_lease_token", deploymentId: id } });
    expect(
      jobs.complete({ deploymentId: "dep_x", leaseToken: "mf1.1.1.forged", outcome: { status: "succeeded" } }),
    ).toEqual({ ok: false, error: { code: "job_not_found", deploymentId: "dep_x" } });
    expect(jobs.get(id)).toEqual(claimed.job);
  });

  test("the lease is valid strictly before expiry; an expired owner cannot complete or renew", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    const { leaseToken } = mustClaim(jobs, 1_000);
    const expired = {
      ok: false,
      error: { code: "lease_expired", deploymentId: id, leaseExpiresAt: T0 + 1_000 },
    } as const;
    clock.now = T0 + 1_000;
    expect(jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "succeeded" } })).toEqual(expired);
    expect(jobs.renewLease({ deploymentId: id, leaseToken, leaseMs: LEASE })).toEqual(expired);
    expect(jobs.get(id)).toMatchObject({ state: "leased", leaseExpiresAt: T0 + 1_000 });
    clock.now = T0 + 999;
    expect(jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "succeeded" } })).toMatchObject({
      ok: true,
    });
  });

  test("a stale owner is rejected after the job was recovered and re-claimed", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    const first = mustClaim(jobs, 1_000);
    clock.now = T0 + 1_000;
    expect(jobs.recoverExpired().map((j) => j.deploymentId)).toEqual([id]);

    // Between recovery and re-claim the old owner sees a queued job.
    clock.now = T0 + 1_001;
    expect(
      jobs.complete({ deploymentId: id, leaseToken: first.leaseToken, outcome: { status: "succeeded" } }),
    ).toEqual({ ok: false, error: { code: "not_leased", deploymentId: id, state: "queued" } });

    clock.now = T0 + 1_002;
    const second = mustClaim(jobs);
    expect(second.leaseToken).not.toBe(first.leaseToken);
    expect(second.job.attempts).toBe(2);
    clock.now = T0 + 1_003;
    expect(
      jobs.complete({ deploymentId: id, leaseToken: first.leaseToken, outcome: { status: "succeeded" } }),
    ).toEqual({ ok: false, error: { code: "stale_lease_token", deploymentId: id } });
    expect(jobs.renewLease({ deploymentId: id, leaseToken: first.leaseToken, leaseMs: LEASE })).toEqual({
      ok: false,
      error: { code: "stale_lease_token", deploymentId: id },
    });
    expect(jobs.get(id)).toEqual(second.job);
    expect(
      jobs.complete({ deploymentId: id, leaseToken: second.leaseToken, outcome: { status: "succeeded" } }),
    ).toMatchObject({ ok: true, job: { state: "succeeded", attempts: 2 } });
  });
});

describe("renew", () => {
  test("the holder replaces the expiry with clock + leaseMs", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    const { leaseToken } = mustClaim(jobs, 1_000);
    clock.now = T0 + 500;
    const renewed = jobs.renewLease({ deploymentId: id, leaseToken, leaseMs: 2_000 });
    expect(renewed).toMatchObject({
      ok: true,
      job: { state: "leased", leasedAt: T0 + 500, leaseExpiresAt: T0 + 2_500, attempts: 1 },
    });
    clock.now = T0 + 1_500;
    expect(jobs.recoverExpired()).toEqual([]);
    clock.now = T0 + 2_500;
    expect(jobs.recoverExpired()).toHaveLength(1);
  });
});

describe("cancellation", () => {
  test("cancelling a queued job records it and removes it from the queue", () => {
    const { jobs, enqueueNew, clock } = setup();
    const a = enqueueNew("a");
    const b = enqueueNew("b");
    clock.now = T0 + 7;
    expect(jobs.cancel({ deploymentId: a })).toEqual({
      ok: true,
      changed: true,
      job: { deploymentId: a, sequence: 1, enqueuedAt: T0, attempts: 0, state: "cancelled", finishedAt: T0 + 7, whileLeased: false },
    });
    expect(mustClaim(jobs).job.deploymentId).toBe(b);
    expect(jobs.claimNext({ leaseMs: LEASE })).toBeUndefined();
  });

  test("cancelling a leased job revokes the lease and rejects the worker's later calls", () => {
    const { jobs, enqueueNew, clock } = setup();
    const id = enqueueNew("a");
    const { leaseToken } = mustClaim(jobs);
    clock.now = T0 + 1;
    expect(jobs.cancel({ deploymentId: id })).toMatchObject({
      ok: true,
      changed: true,
      job: { state: "cancelled", whileLeased: true, attempts: 1, finishedAt: T0 + 1 },
    });
    const notLeased = {
      ok: false,
      error: { code: "not_leased", deploymentId: id, state: "cancelled" },
    } as const;
    clock.now = T0 + 2;
    expect(jobs.complete({ deploymentId: id, leaseToken, outcome: { status: "succeeded" } })).toEqual(notLeased);
    expect(jobs.renewLease({ deploymentId: id, leaseToken, leaseMs: LEASE })).toEqual(notLeased);
    clock.now = T0 + LEASE * 10;
    expect(jobs.recoverExpired()).toEqual([]);
    expect(jobs.get(id)).toMatchObject({ state: "cancelled", whileLeased: true });
  });

  test("is idempotent when cancelled, refused when finished, and typed when unknown", () => {
    const { jobs, enqueueNew, clock } = setup();
    const a = enqueueNew("a");
    clock.now = T0 + 1;
    jobs.cancel({ deploymentId: a });
    clock.now = T0 + 99;
    expect(jobs.cancel({ deploymentId: a })).toMatchObject({
      ok: true,
      changed: false,
      job: { state: "cancelled", finishedAt: T0 + 1 },
    });

    const b = enqueueNew("b");
    const { leaseToken } = mustClaim(jobs);
    jobs.complete({ deploymentId: b, leaseToken, outcome: { status: "succeeded" } });
    expect(jobs.cancel({ deploymentId: b })).toEqual({
      ok: false,
      error: { code: "already_finished", deploymentId: b, state: "succeeded" },
    });
    expect(jobs.cancel({ deploymentId: "dep_x" })).toEqual({
      ok: false,
      error: { code: "job_not_found", deploymentId: "dep_x" },
    });
  });
});

describe("recovery", () => {
  test("requeues only expired leases, keeps FIFO position and attempts, and revokes tokens", () => {
    const { jobs, enqueueNew, clock } = setup();
    const a = enqueueNew("a");
    const b = enqueueNew("b");
    const c = enqueueNew("c");
    const claimA = mustClaim(jobs, 1_000);
    mustClaim(jobs, 10_000); // b stays leased longer
    clock.now = T0 + 999;
    expect(jobs.recoverExpired()).toEqual([]);

    clock.now = T0 + 1_000;
    expect(jobs.recoverExpired()).toEqual([
      { deploymentId: a, sequence: 1, enqueuedAt: T0, attempts: 1, state: "queued" },
    ]);
    expect(jobs.get(b)).toMatchObject({ state: "leased" });

    clock.now = T0 + 1_001;
    const next = mustClaim(jobs); // a again, ahead of never-claimed c
    expect(next.job).toMatchObject({ deploymentId: a, attempts: 2 });
    expect(next.leaseToken).not.toBe(claimA.leaseToken);
    expect(mustClaim(jobs).job.deploymentId).toBe(c);
  });

  test("recovers several expired leases in FIFO order", () => {
    const { jobs, enqueueNew, clock } = setup();
    const ids = ["a", "b", "c"].map((k) => enqueueNew(k));
    for (const _ of ids) mustClaim(jobs, 100);
    clock.now = T0 + 100;
    expect(jobs.recoverExpired().map((j) => j.deploymentId)).toEqual(ids);
  });
});

describe("persistence and exclusivity", () => {
  test("state, leases and tokens survive closing and reopening the database file", () => {
    const path = tempDbPath();
    const first = connect(path);
    const project = first.deployments.createProject({ at });
    const id = queuedDeployment(first.deployments, project.id, "k");
    first.jobs.enqueue({ deploymentId: id });
    const claimed = mustClaim(first.jobs, 1_000);
    first.storage.close();
    open.splice(open.indexOf(first.storage), 1);

    const second = connect(path);
    second.clock.now = T0 + 10;
    expect(second.jobs.get(id)).toEqual(claimed.job);
    expect(second.jobs.claimNext({ leaseMs: LEASE })).toBeUndefined();
    // The crashed worker's lease is recovered once it lapses; its token is dead.
    second.clock.now = T0 + 1_000;
    expect(second.jobs.recoverExpired()).toHaveLength(1);
    second.clock.now = T0 + 1_001;
    expect(
      second.jobs.complete({ deploymentId: id, leaseToken: claimed.leaseToken, outcome: { status: "succeeded" } }),
    ).toMatchObject({ ok: false, error: { code: "not_leased" } });
    second.clock.now = T0 + 1_002;
    expect(mustClaim(second.jobs).job).toMatchObject({ deploymentId: id, attempts: 2 });
  });

  test("two connections never lease the same job and see each other's state", () => {
    const path = tempDbPath();
    const a = connect(path);
    const b = connect(path);
    const project = a.deployments.createProject({ at });
    const ids = [1, 2, 3, 4].map((n) => queuedDeployment(a.deployments, project.id, `k${n}`));
    for (const id of ids) a.jobs.enqueue({ deploymentId: id });

    const claimed = [mustClaim(a.jobs), mustClaim(b.jobs), mustClaim(a.jobs), mustClaim(b.jobs)];
    expect(claimed.map((c) => c.job.deploymentId)).toEqual(ids);
    expect(new Set(claimed.map((c) => c.leaseToken)).size).toBe(ids.length);
    expect(a.jobs.claimNext({ leaseMs: LEASE })).toBeUndefined();
    expect(b.jobs.claimNext({ leaseMs: LEASE })).toBeUndefined();
    expect(b.jobs.get(ids[0] ?? "")).toMatchObject({ state: "leased" });
  });

  test("a claim waits for the single writer: a competing write lock blocks it instead of double-leasing", () => {
    const path = tempDbPath();
    const a = connect(path);
    const b = connect(path);
    const project = a.deployments.createProject({ at });
    const id = queuedDeployment(a.deployments, project.id, "k");
    a.jobs.enqueue({ deploymentId: id });

    b.storage.sqlite.exec("PRAGMA busy_timeout = 0");
    a.storage.sqlite.exec("BEGIN IMMEDIATE");
    expect(() => b.jobs.claimNext({ leaseMs: LEASE })).toThrow(/locked|busy/i);
    a.storage.sqlite.exec("ROLLBACK");
    expect(b.jobs.get(id)?.state).toBe("queued");
    expect(mustClaim(b.jobs).job.deploymentId).toBe(id);
  });

  test("concurrent workers (separate threads and connections) lease each job exactly once", async () => {
    const path = tempDbPath();
    const seed = connect(path);
    const project = seed.deployments.createProject({ at });
    const ids: string[] = [];
    for (let i = 0; i < 24; i++) {
      const id = queuedDeployment(seed.deployments, project.id, `k${i}`);
      seed.jobs.enqueue({ deploymentId: id });
      ids.push(id);
    }

    const results = await Promise.all(
      [0, 1, 2, 3].map(
        () =>
          new Promise<string[]>((resolve, reject) => {
            const worker = new Worker(new URL("./preparation-job-claim-worker.fixture.ts", import.meta.url), {
              workerData: { path, leaseMs: LEASE },
            });
            worker.once("message", (m: string[]) => resolve(m));
            worker.once("error", reject);
          }),
      ),
    );
    const all = results.flat();
    expect(all).toHaveLength(ids.length);
    expect([...all].sort()).toEqual([...ids].sort());
    expect(
      seed.storage.sqlite
        .query<{ n: number }, []>("SELECT count(*) AS n FROM preparation_jobs WHERE state = 'leased' AND attempts = 1")
        .get()?.n,
    ).toBe(ids.length);
  });
});

describe("migration 0001", () => {
  const required = <T,>(value: T | undefined): T => {
    if (value === undefined) throw new Error("expected migrations 0000 and 0001");
    return value;
  };
  const first = required(MIGRATIONS[0]);
  const second = required(MIGRATIONS[1]);

  /** A database at exactly migration 0000 holding real deployments with real audit history. */
  function seedAt0000(path: string) {
    const sqlite = new Database(path, { create: true, strict: true });
    sqlite.exec("PRAGMA foreign_keys = ON");
    migrate(sqlite, [first]);
    let n = 0;
    const store = new DeploymentStore(drizzle(sqlite, { schema }), {
      generateId: (prefix) => `${prefix}_seed${++n}`,
    });
    // A project row as migration 0000 knows it (createProject writes the later columns too, which this schema does not have).
    const project = { id: "prj_seed0" };
    sqlite.query("INSERT INTO projects (id, created_at) VALUES (?, ?)").run(project.id, at);
    const queued = queuedDeployment(store, project.id, "queued-one");
    const early = queuedDeployment(store, project.id, "validating-one", 1);
    return { sqlite, store, queued, early };
  }

  function snapshot(sqlite: Database) {
    return {
      // The columns of 0000 only: later migrations add the project deletion marks (0025), NULL on every existing row.
      projects: sqlite.query("SELECT id, created_at FROM projects ORDER BY id").all(),
      deployments: sqlite.query("SELECT * FROM deployments ORDER BY id").all(),
      transitions: sqlite.query("SELECT * FROM deployment_transitions ORDER BY deployment_id, seq").all(),
    };
  }

  const jobObjects = (sqlite: Database) =>
    sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE '%preparation_jobs%' ORDER BY name")
      .all()
      .map((r) => r.name);

  test("0001 is registered after 0000", () => {
    expect(MIGRATIONS.slice(0, 2).map((m) => m.id)).toEqual(["0000_projects_deployments", "0001_preparation_jobs"]);
  });

  test("upgrades a database holding real 0000 data and keeps every row and audit entry", () => {
    const path = tempDbPath();
    const seed = seedAt0000(path);
    const before = snapshot(seed.sqlite);
    const domainBefore = [seed.queued, seed.early].map((id) => seed.store.get(id));
    expect(before.transitions).toHaveLength(3); // 2 for the queued deployment, 1 for the other
    expect(jobObjects(seed.sqlite)).toEqual([]);
    seed.sqlite.close();

    const storage = openStorage(path);
    open.push(storage);
    expect(storage.sqlite.query("SELECT id FROM schema_migrations ORDER BY id").all()).toEqual(
      MIGRATIONS.map((m) => ({ id: m.id })),
    );
    expect(snapshot(storage.sqlite)).toEqual(before);
    const store = new DeploymentStore(storage.db);
    expect([seed.queued, seed.early].map((id) => store.get(id))).toEqual(domainBefore);
    expect(rowCount(storage)).toBe(0);

    const jobs = new PreparationJobStore(storage.db);
    expect(jobs.enqueue({ deploymentId: seed.queued })).toMatchObject({ ok: true, created: true });
    expect(jobs.enqueue({ deploymentId: seed.early })).toMatchObject({
      ok: false,
      error: { code: "deployment_not_queued" },
    });
  });

  test("a 0001 that fails midway rolls back completely, leaves 0000 intact, and a later upgrade succeeds", () => {
    const path = tempDbPath();
    const seed = seedAt0000(path);
    const before = snapshot(seed.sqlite);

    // Test-only failure injection: the real 0001 DDL (so partial objects exist when it
    // fails), then a statement that cannot run.
    const failing = { id: second.id, sql: `${second.sql}\nCREATE TABLE preparation_jobs_extra (x INTEGER);\nTHIS IS NOT SQL;` };
    expect(() => migrate(seed.sqlite, [first, failing])).toThrow();

    expect(jobObjects(seed.sqlite)).toEqual([]);
    expect(seed.sqlite.query("SELECT id FROM schema_migrations").all()).toEqual([{ id: first.id }]);
    expect(snapshot(seed.sqlite)).toEqual(before);
    expect(seed.store.get(seed.queued)?.deployment.history).toHaveLength(2);
    seed.sqlite.close();

    const storage = openStorage(path);
    open.push(storage);
    expect(storage.sqlite.query("SELECT id FROM schema_migrations ORDER BY id").all()).toEqual(
      MIGRATIONS.map((m) => ({ id: m.id })),
    );
    expect(jobObjects(storage.sqlite)).toEqual(
      expect.arrayContaining(["preparation_jobs", "preparation_jobs_ready"]),
    );
    expect(jobObjects(storage.sqlite)).not.toContain("preparation_jobs_extra");
    expect(snapshot(storage.sqlite)).toEqual(before);
    const jobs = new PreparationJobStore(storage.db);
    expect(jobs.enqueue({ deploymentId: seed.queued })).toMatchObject({ ok: true, created: true });
  });
});

describe("database constraints", () => {
  function raw() {
    const { storage, deployments, project } = setup();
    const id = queuedDeployment(deployments, project.id, "k");
    const insert = (cols: string, vals: unknown[], seq = 1) =>
      storage.sqlite
        .query(
          `INSERT INTO preparation_jobs (seq, deployment_id, enqueued_at, ${cols}) VALUES (?, ?, 0, ${vals.map(() => "?").join(", ")})`,
        )
        .run(seq, id, ...(vals as never[]));
    return { storage, id, insert };
  }
  const cols =
    "state, attempts, cancelled_while_leased, lease_token, leased_at, lease_expires_at, finished_at, failure_reason";

  test("enforces the foreign key, uniqueness and restricted deployment deletion", () => {
    const { storage, id, insert } = raw();
    expect(() =>
      storage.sqlite
        .query("INSERT INTO preparation_jobs (deployment_id, state, enqueued_at, attempts, cancelled_while_leased) VALUES ('missing', 'queued', 0, 0, 0)")
        .run(),
    ).toThrow(/FOREIGN KEY/);
    insert("state, attempts, cancelled_while_leased", ["queued", 0, 0]);
    expect(() => insert("state, attempts, cancelled_while_leased", ["queued", 0, 0], 2)).toThrow(
      /UNIQUE constraint failed: preparation_jobs\.deployment_id/,
    );
    expect(() => storage.sqlite.query("DELETE FROM deployments WHERE id = ?").run(id)).toThrow(/FOREIGN KEY/);
  });

  test("rejects inconsistent lease, outcome and bound combinations", () => {
    const { insert } = raw();
    // leased without a lease, lease on a queued job, unbounded lease, expiry not after grant
    expect(() => insert(cols, ["leased", 1, 0, null, null, null, null, null])).toThrow(/CHECK/);
    expect(() => insert(cols, ["queued", 0, 0, "mf1.1.0.t", 1, 2, null, null])).toThrow(/CHECK/);
    expect(() => insert(cols, ["leased", 1, 0, "mf1.1.1.t", 1, 1 + MAX_LEASE_DURATION_MS + 1, null, null])).toThrow(/CHECK/);
    expect(() => insert(cols, ["leased", 1, 0, "mf1.1.1.t", 5, 5, null, null])).toThrow(/CHECK/);
    // finished without finished_at, failed without reason, succeeded without a claim, bad flag
    expect(() => insert(cols, ["succeeded", 1, 0, null, null, null, null, null])).toThrow(/CHECK/);
    expect(() => insert(cols, ["failed", 1, 0, null, null, null, 5, null])).toThrow(/CHECK/);
    expect(() => insert(cols, ["succeeded", 0, 0, null, null, null, 5, null])).toThrow(/CHECK/);
    expect(() => insert(cols, ["queued", 0, 1, null, null, null, null, null])).toThrow(/CHECK/);
    expect(() => insert(cols, ["bogus", 0, 0, null, null, null, null, null])).toThrow(/CHECK/);
    // the largest allowed lease is accepted
    expect(insert(cols, ["leased", 1, 0, "mf1.1.1.t", 1, 1 + MAX_LEASE_DURATION_MS, null, null]).changes).toBe(1);
  });

  test("a stored token must be bound to the row's sequence and claim number and be well-formed", () => {
    const { insert, storage } = raw();
    const leased = (token: string) => insert(cols, ["leased", 2, 0, token, 1, 10, null, null]);
    for (const bad of [
      "t", // no binding at all
      "mf1.1.1.t", // right sequence, stale claim number
      "mf1.2.2.t", // wrong sequence
      "mf1.1.2.", // empty nonce
      `mf1.1.2.${"a".repeat(65)}`, // oversized nonce
      "mf1.1.2.a.b", // separator in nonce
      "mf1.1.2.a b", // outside the nonce alphabet
      "mf1.1.20.a", // claim number only prefix-matches
      "mf1.1.2.a\0b",
    ]) {
      expect(() => leased(bad), JSON.stringify(bad)).toThrow(/CHECK/);
    }
    expect(leased("mf1.1.2.Ab_-9").changes).toBe(1);
    expect(rowCount(storage)).toBe(1);
  });

  test("terminal rows, job identity and impossible transitions are immutable", () => {
    const { storage, insert } = raw();
    insert("state, attempts, cancelled_while_leased", ["queued", 0, 0]);
    const update = (set: string) => storage.sqlite.query(`UPDATE preparation_jobs SET ${set}`).run();
    expect(() => update("state = 'succeeded', finished_at = 1, attempts = 1")).toThrow(/invalid job update/);
    expect(() => update("enqueued_at = 9")).toThrow(/invalid job update/);
    expect(() => update("deployment_id = 'other'")).toThrow(/invalid job update/);
    update("state = 'cancelled', finished_at = 1");
    expect(() => update("state = 'queued', finished_at = NULL")).toThrow(/invalid job update/);
    expect(() => update("finished_at = 2")).toThrow(/invalid job update/);
  });
});
