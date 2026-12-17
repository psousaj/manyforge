/**
 * Two promises of the production rollout path:
 *
 *  1. After the release pointer has moved, a rejected destroy of the old guest does not fail the rollout (`cleanupPending: true`); the
 *     guest is retried in the background with a bounded backoff, and it holds its capacity slot until it is confirmed gone.
 *  2. Publishing the digest that is already live answers success at once with no rollout, even while another rollout of
 *     the project is running.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { DESTROY_RETRY_DELAYS_MS, DESTROY_RETRY_MAX_ATTEMPTS } from "./supervisor";
import { liveProduction, published, route, settle } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";

let h: Harness;
afterEach(() => h?.cleanup());

const pointer = (projectId: string) => h.releases.current(projectId)?.digest;
const used = () => h.supervisor.status().capacity.used;
const recover = () => {
  h.world.beforeDestroy = undefined;
  h.world.failDestroy = false;
};

async function afterSwitchDestroyRejected(options: Parameters<typeof harness>[0] = {}) {
  h = await harness(options);
  const { projectId, digest: v1 } = await liveProduction(h, "v1");
  const oldRoute = route(h, projectId);
  if (!oldRoute.ok) throw new Error("no production route");
  const oldInstance = oldRoute.instanceId;
  const oldSandbox = [...h.world.sandboxes.values()].find((s) => s.spec.owner.deploymentId === oldInstance);
  if (oldSandbox === undefined) throw new Error("no old sandbox");
  oldRoute.release();
  const v2 = await published(h, projectId, "v2");
  // only the old guest's destroy is rejected; the candidate was created without trouble
  h.world.beforeDestroy = (id) => {
    h.world.failDestroy = id === oldSandbox.id;
  };
  return { projectId, v1, v2, oldInstance, oldSandbox };
}

describe("cleanupPending", () => {
  test("a rejected destroy after the switch is a successful publish with cleanupPending, and the old guest is retried until it is gone", async () => {
    const { projectId, v1, v2, oldInstance, oldSandbox } = await afterSwitchDestroyRejected();

    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));

    expect(outcome).toMatchObject({ ok: true, changed: true, cleanupPending: true, release: { digest: v2 } });
    expect(pointer(projectId)).toBe(v2);
    expect(route(h, projectId)).toMatchObject({ ok: true, liveDigest: v2 });
    expect(h.rollouts.list(projectId)[0]).toMatchObject({ status: "completed" });
    // the old VM is still there and the instance is not claimed to be destroyed
    expect(h.world.sandboxes.has(oldSandbox.id)).toBe(true);
    expect(h.instances.get(oldInstance)?.status).toBe("draining");
    expect(h.events.filter((e) => e.event === "cleanup_pending")).toMatchObject([{ instanceId: oldInstance }]);

    // the runtime recovers: the next retry (driven by the clock, no sleeps) destroys it
    recover();
    await h.clock.advance(DESTROY_RETRY_DELAYS_MS[0] as number);
    await settle(h);

    expect(h.world.sandboxes.has(oldSandbox.id)).toBe(false);
    expect(h.instances.get(oldInstance)?.status).toBe("destroyed");
    expect(h.instances.events(oldInstance).map((e) => e.event)).toEqual(["created", "ready", "draining", "destroyed"]);
    expect(h.events.filter((e) => e.event === "cleanup_confirmed")).toMatchObject([{ instanceId: oldInstance }]);
    // the new release is untouched by all of it
    expect(route(h, projectId)).toMatchObject({ ok: true, liveDigest: v2 });
  });

  test("the slot is held until the guest is destroyed, then released", async () => {
    const { projectId, v1, v2, oldSandbox } = await afterSwitchDestroyRejected({ config: { maxInstances: 2, maxMemoryMiB: 1024 } });
    expect(used()).toBe(1);
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(outcome).toMatchObject({ ok: true, cleanupPending: true });
    // one running instance and one guest that may still run: both slots are taken
    expect(h.supervisor.status().capacity).toMatchObject({ used: 2, max: 2 });

    // a rollout that needs a second slot is refused while the old guest cannot be confirmed gone
    const v3 = await published(h, projectId, "v3");
    const refused = await h.clock.until(h.supervisor.publish({ projectId, digest: v3, expectedCurrentDigest: v2 }));
    expect(refused).toMatchObject({ ok: false, reason: "runtime_capacity" });
    expect(used()).toBe(2);

    // confirmed gone: the slot is back and the same rollout now goes through
    recover();
    await h.clock.advance(DESTROY_RETRY_DELAYS_MS[0] as number);
    await settle(h);
    expect(h.world.sandboxes.has(oldSandbox.id)).toBe(false);
    expect(used()).toBe(1);
    const again = await h.clock.until(h.supervisor.publish({ projectId, digest: v3, expectedCurrentDigest: v2 }));
    expect(again).toMatchObject({ ok: true, changed: true, release: { digest: v3 } });
    expect(again).not.toHaveProperty("cleanupPending");
  });

  test("retries back off and are bounded: after the last attempt the guest stays held and an alert event is emitted", async () => {
    const { projectId, v1, v2, oldSandbox } = await afterSwitchDestroyRejected();
    await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    let attempts = 0;
    h.world.beforeDestroy = (id) => {
      if (id === oldSandbox.id) attempts += 1;
      h.world.failDestroy = id === oldSandbox.id;
    };
    const tail = DESTROY_RETRY_DELAYS_MS.at(-1) as number;
    const total = DESTROY_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) + (DESTROY_RETRY_MAX_ATTEMPTS - DESTROY_RETRY_DELAYS_MS.length) * tail;
    await h.clock.advance(total + 1_000);
    await settle(h);
    expect(attempts).toBe(DESTROY_RETRY_MAX_ATTEMPTS);
    expect(h.events.filter((e) => e.event === "cleanup_abandoned")).toHaveLength(1);
    expect(h.world.sandboxes.has(oldSandbox.id)).toBe(true);
    expect(used()).toBe(2); // never released on a guess
    await h.clock.advance(60 * 60_000);
    expect(attempts).toBe(DESTROY_RETRY_MAX_ATTEMPTS); // and no more attempts
  });

  test("a rollback and an environment apply share the path: same success, same flag", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }))).toMatchObject({ ok: true });
    const failOldGuestOfNextRollout = () => {
      const current = route(h, projectId);
      if (!current.ok) throw new Error("no route");
      current.release();
      const sandbox = [...h.world.sandboxes.values()].find((s) => s.spec.owner.deploymentId === current.instanceId);
      if (sandbox === undefined) throw new Error("no sandbox");
      h.world.beforeDestroy = (id) => {
        h.world.failDestroy = id === sandbox.id;
      };
      return sandbox;
    };

    const first = failOldGuestOfNextRollout();
    const rolledBack = await h.clock.until(h.supervisor.rollback({ projectId, toDigest: v1, expectedCurrentDigest: v2 }));
    expect(rolledBack).toMatchObject({ ok: true, changed: true, cleanupPending: true, release: { digest: v1 } });
    recover();
    await h.clock.advance(DESTROY_RETRY_DELAYS_MS[0] as number);
    await settle(h);
    expect(h.world.sandboxes.has(first.id)).toBe(false);

    // an env_change rollout replaces the live instance the same way
    h.env.update(projectId, { scopes: ["production"], set: { GREETING: "hello" }, unset: [] });
    const second = failOldGuestOfNextRollout();
    const applied = await h.clock.until(h.supervisor.applyEnv({ projectId }));
    expect(applied).toMatchObject({ ok: true, changed: false, cleanupPending: true, rolloutId: expect.any(String) }); // the release does not change
    recover();
    await h.clock.advance(DESTROY_RETRY_DELAYS_MS[0] as number);
    await settle(h);
    expect(h.world.sandboxes.has(second.id)).toBe(false);
  });

  test("a project deletion does not call the runtime clean while a guest is unconfirmed; a repeat finishes it", async () => {
    const { projectId, v1, v2, oldSandbox } = await afterSwitchDestroyRejected();
    await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(await h.clock.until(h.supervisor.retireProject(projectId))).toBe(false);
    expect(h.world.sandboxes.has(oldSandbox.id)).toBe(true);
    recover();
    expect(await h.clock.until(h.supervisor.retireProject(projectId))).toBe(true);
    expect(h.world.sandboxes.size).toBe(0);
    expect(used()).toBe(0);
  });
});

describe("idempotent publish", () => {
  test("publishing the live dynamic digest again is success at once: changed false, no rollout, no instance", async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h, "v1");
    const rollouts = h.rollouts.list(projectId).length;
    const created = h.world.created.length;
    for (const expectedCurrentDigest of [null, digest, "f".repeat(64)]) {
      const outcome = await h.supervisor.publish({ projectId, digest, expectedCurrentDigest });
      expect(outcome).toMatchObject({ ok: true, changed: false, rolloutId: undefined, release: { digest } });
    }
    expect(h.rollouts.list(projectId)).toHaveLength(rollouts);
    expect(h.world.created).toHaveLength(created);
    expect(h.releases.history(projectId)).toHaveLength(1);
  });

  test("it does not wait for, or fail because of, rollouts of the same project that are running or queued", async () => {
    h = await harness({ config: { maxInstances: 4, maxMemoryMiB: 1024 } });
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    const v3 = await published(h, projectId, "v3");
    // v2's candidate stays unhealthy for a while, so its rollout is running (and one more is queued behind it)
    h.world.onServed = (id) => {
      h.world.setHealth(id, undefined);
      h.clock.timer(10_000, () => h.world.setHealth(id, 200));
    };
    const running = h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 });
    const queued = h.supervisor.publish({ projectId, digest: v3, expectedCurrentDigest: v2 });
    await h.clock.advance(1_000);
    expect(h.rollouts.unfinishedFor(projectId)).toBeDefined();
    // the queue is full: any other changing publish is 409 rollout_in_progress ...
    expect(await h.supervisor.publish({ projectId, digest: v3, expectedCurrentDigest: v2 })).toMatchObject({ ok: false, reason: "rollout_in_progress" });
    // ... but the digest that is live right now is answered from the pointer, at once, without waiting for any of them
    const rolloutsBefore = h.rollouts.list(projectId).length;
    const created = h.world.created.length;
    const answer = await h.supervisor.publish({ projectId, digest: v1, expectedCurrentDigest: v1 });
    expect(answer).toMatchObject({ ok: true, changed: false, rolloutId: undefined, release: { digest: v1 } });
    expect(h.rollouts.list(projectId)).toHaveLength(rolloutsBefore);
    expect(h.world.created).toHaveLength(created);
    // the running rollouts are unaffected
    expect(await h.clock.until(running)).toMatchObject({ ok: true, changed: true });
    expect(await h.clock.until(queued)).toMatchObject({ ok: true, changed: true });
  });

  test("a live digest whose instance is not healthy is not 'already live': publishing it repairs it with a recycle rollout", async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h, "v1");
    const sandbox = [...h.world.sandboxes.values()][0]!;
    h.world.crash(sandbox.id, 1);
    await h.clock.advance(1);
    const unhealthy = !h.supervisor.productionHealthy(projectId);
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: digest }));
    expect(outcome).toMatchObject({ ok: true });
    await settle(h);
    expect(h.supervisor.productionHealthy(projectId)).toBe(true);
    if (unhealthy) expect(outcome).toMatchObject({ rolloutId: expect.any(String) });
  });

  test("a static live digest needs no instance and is answered at once too", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.staticArtifact(projectId, "static v1");
    h.approve(projectId, digest);
    h.releases.publish({ projectId, digest, expectedCurrentDigest: null });
    const outcome = await h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null });
    expect(outcome).toMatchObject({ ok: true, changed: false, rolloutId: undefined, release: { digest } });
    expect(h.rollouts.list(projectId)).toHaveLength(0);
    expect(h.world.created).toHaveLength(0);
  });

  test("it never applies to a different digest or a project without a release", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await published(h, projectId, "v1");
    // no release yet: this is the first publish, a real rollout
    const first = await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
    expect(first).toMatchObject({ ok: true, changed: true, rolloutId: expect.any(String) });
    const v2 = await published(h, projectId, "v2");
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: "e".repeat(64) }))).toMatchObject({
      ok: false,
      reason: "release",
      error: { code: "stale_current" },
    });
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: "d".repeat(64), expectedCurrentDigest: digest }))).toMatchObject({ ok: false });
  });
});
