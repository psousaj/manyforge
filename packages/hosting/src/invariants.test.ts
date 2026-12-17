/**
 * Property test of the rollout invariants (see the supervisor's module comment):
 *
 *  (a) the release pointer never names a dynamic digest that has not passed a health gate (a ready instance of
 *      that digest existed), unless some other writer moved it, which the test records and exempts;
 *  (b) after any operation completes, routing agrees with the pointer: a served request goes to a ready instance
 *      of exactly the pointer's digest;
 *  (c) no more VMs than the budget, and every VM belongs to a non-terminal instance (nothing leaks);
 *  (d) no rollout is left unfinished once the operation that started it has returned.
 *
 * The operations are random: publishes (some with a wrong expectation), rollbacks, environment changes and applies,
 * candidates that never become healthy or cannot be delivered, workload crashes, other writers moving the pointer,
 * time passing, and controller restarts (crash plus reconcile).
 */
import { afterEach, expect, test } from "bun:test";
import { harness, type Harness } from "./testing/harness";
import { settle } from "./test-helpers";

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const TERMINAL = ["failed", "lost", "destroyed"];

async function scenario(seed: number): Promise<string[]> {
  const rand = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
  h = await harness({ config: { maxInstances: 3, maxMemoryMiB: 768 } });
  const projects = [h.project(), h.project()];
  const digests = new Map<string, string[]>();
  const exempt = new Set<string>();
  /** Projects whose pointer another writer moved behind the supervisor's back: routing may lag until the next rollout or restart. */
  const diverged = new Set<string>();
  for (const projectId of projects) {
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "initial-token-value" }, unset: [] });
    const list: string[] = [];
    for (const marker of ["a", "b", "c"]) {
      const digest = await h.dynamicArtifact(projectId, `${marker}-${projectId}`, { env: { required: ["TOKEN"] }, health: { path: "/healthz", timeoutSeconds: 5 } });
      h.approve(projectId, digest);
      list.push(digest);
    }
    const staticDigest = await h.staticArtifact(projectId, `s-${projectId}`);
    h.approve(projectId, staticDigest);
    list.push(staticDigest);
    digests.set(projectId, list);
  }
  const log: string[] = [];
  let supervisor = h.supervisor;

  const gated = (projectId: string): Set<string> =>
    new Set(h!.instances.list(projectId, { kind: "production", limit: 500 }).filter((i) => i.wasReady).map((i) => i.digest));

  const check = async (op: string) => {
    await settle(h!);
    for (const projectId of projects) {
      const current = h!.releases.current(projectId)?.digest;
      const staticDigest = digests.get(projectId)![3];
      if (current !== undefined && current !== staticDigest) {
        const ok = gated(projectId).has(current) || exempt.has(current);
        if (!ok) throw new Error(`(a) pointer ${current.slice(0, 8)} of ${projectId} never passed a health gate after ${op}`);
      }
      const routed = supervisor.routeFor({ kind: "site", projectId });
      if (routed.ok && diverged.has(projectId)) routed.release();
      if (routed.ok && !diverged.has(projectId)) {
        if (routed.liveDigest !== current) throw new Error(`(b) routed ${routed.liveDigest.slice(0, 8)} but the pointer is ${current?.slice(0, 8)} after ${op}`);
        if (h!.instances.get(routed.instanceId)?.status !== "ready") throw new Error(`(b) routed to a non-ready instance after ${op}`);
        routed.release();
      }
      if (supervisor.status().unfinishedRollouts.some((r) => r.projectId === projectId)) throw new Error(`(d) unfinished rollout after ${op}`);
      if (h!.rollouts.unfinishedFor(projectId) !== undefined) throw new Error(`(d) unfinished rollout row after ${op}`);
    }
    if (h!.world.sandboxes.size > (h!.config.maxInstances ?? Number.POSITIVE_INFINITY)) throw new Error(`(c) ${h!.world.sandboxes.size} VMs after ${op}`);
    for (const sandbox of h!.world.sandboxes.values()) {
      const instance = h!.instances.get(sandbox.spec.owner.deploymentId);
      if (instance === undefined || TERMINAL.includes(instance.status)) throw new Error(`(c) a VM of a terminal instance leaked after ${op}`);
    }
  };

  for (let step = 0; step < 14; step++) {
    const projectId = pick(projects);
    const list = digests.get(projectId)!;
    const current = h.releases.current(projectId)?.digest ?? null;
    const operation = pick(["publish", "publish", "publish", "rollback", "env", "apply", "crash", "time", "restart", "race", "faulty", "faulty"] as const);
    const label = `${step}:${operation}`;
    log.push(label);
    switch (operation) {
      case "publish": {
        const target = pick(list);
        const expected = rand() < 0.2 ? "0".repeat(64) : current;
        if ((await h.clock.until(supervisor.publish({ projectId, digest: target, expectedCurrentDigest: expected }))).ok) diverged.delete(projectId);
        break;
      }
      case "rollback": {
        const target = pick(list);
        if ((await h.clock.until(supervisor.rollback({ projectId, toDigest: target, expectedCurrentDigest: current }))).ok) diverged.delete(projectId);
        break;
      }
      case "env":
        if (rand() < 0.15) h.env.update(projectId, { scopes: ["production"], set: {}, unset: ["TOKEN"] });
        else h.env.update(projectId, { scopes: ["production"], set: { TOKEN: `token-${step}-${Math.floor(rand() * 1000)}` }, unset: [] });
        break;
      case "apply":
        await h.clock.until(supervisor.applyEnv({ projectId }));
        break;
      case "crash": {
        const live = [...h.world.sandboxes.values()].filter((s) => s.served?.alive === true);
        if (live.length > 0) h.world.crash(pick(live).id, 1 + Math.floor(rand() * 3));
        await h.clock.advance(Math.floor(rand() * 90_000));
        break;
      }
      case "time":
        await h.clock.advance(Math.floor(rand() * 400_000));
        break;
      case "restart": {
        await supervisor.close();
        if (rand() < 0.7) h.world.sandboxes.clear();
        supervisor = h.restart();
        await h.clock.until(supervisor.reconcile());
        diverged.clear();
        break;
      }
      case "race": {
        const target = pick(list);
        const result = h.releases.publish({ projectId, digest: target, expectedCurrentDigest: current });
        if (result.ok) {
          exempt.add(target);
          diverged.add(projectId);
        }
        break;
      }
      case "faulty": {
        const mode = pick(["unhealthy", "deliver", "ok"] as const);
        h.world.failDeliver = mode === "deliver";
        h.world.onServed = mode === "unhealthy" ? (id) => h!.world.setHealth(id, 500) : undefined;
        break;
      }
    }
    await check(label);
  }
  return log;
}

test("invariants (a)-(d) hold over random operation sequences with faults and restarts", async () => {
  let ran = 0;
  for (let seed = 1; seed <= 40; seed++) {
    try {
      await scenario(seed);
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`);
    } finally {
      await h?.cleanup();
      h = undefined;
    }
    ran++;
  }
  expect(ran).toBe(40);
}, 120_000);
