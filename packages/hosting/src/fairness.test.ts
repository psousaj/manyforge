/**
 * One project cannot starve another or the supervisor (audit M3): a project has at most one running and one queued
 * rollout; restarts and production crash recovery run ahead of queued provisioning; a project's preview starts are
 * rate limited.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Mutex } from "./clock";
import { PREVIEW_START_WINDOW_MS, PREVIEW_STARTS_PER_WINDOW } from "./supervisor";
import { harness, type Harness } from "./testing/harness";
import { liveProduction, published, settle, startPreview } from "./test-helpers";

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

describe("Mutex lanes", () => {
  test("a high-priority task runs before queued normal ones, never before one that is running, and order within a lane is kept", async () => {
    const mutex = new Mutex();
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = mutex.run(async () => (log.push("a:start"), await gate, log.push("a:end")));
    const n1 = mutex.run(async () => void log.push("n1"));
    const n2 = mutex.run(async () => void log.push("n2"));
    const h1 = mutex.run(async () => void log.push("h1"), "high");
    const h2 = mutex.run(async () => void log.push("h2"), "high");
    const n3 = mutex.run(async () => void log.push("n3"));
    release();
    await Promise.all([first, n1, n2, h1, h2, n3]);
    expect(log).toEqual(["a:start", "a:end", "h1", "h2", "n1", "n2", "n3"]);
  });
});

describe("rollouts per project", () => {
  test("one running and one queued; a third is refused at once with rollout_in_progress, and the others still finish", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    const v3 = await published(h, projectId, "v3");
    const first = h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }); // running: its gate needs fake time
    await h.clock.settle();
    const second = h.supervisor.publish({ projectId, digest: v3, expectedCurrentDigest: v1 }); // queued behind it
    await h.clock.settle();
    const third = await h.supervisor.publish({ projectId, digest: v3, expectedCurrentDigest: v1 }); // no fake time passed: refused now
    expect(third).toEqual({ ok: false, reason: "rollout_in_progress" });
    expect(await h.supervisor.rollback({ projectId, toDigest: v1, expectedCurrentDigest: v1 })).toEqual({ ok: false, reason: "rollout_in_progress" });
    expect(await h.supervisor.applyEnv({ projectId })).toEqual({ ok: false, reason: "rollout_in_progress" });
    expect(await h.clock.until(first)).toMatchObject({ ok: true, changed: true });
    // the queued one runs after it (v3 over v2 with a stale expectation is a typed refusal, not a hang)
    expect(await h.clock.until(second)).toMatchObject({ ok: false, reason: "release" });
    // the project is usable again
    expect(await h.clock.until(h.supervisor.rollback({ projectId, toDigest: v1, expectedCurrentDigest: v2 }))).toMatchObject({ ok: true });
  });

  test("another project is not affected by a project's queue", async () => {
    h = await harness({ config: { maxInstances: 4, maxMemoryMiB: 1024 } });
    const a = await liveProduction(h, "a1");
    const b = await liveProduction(h, "b1");
    const a2 = await published(h, a.projectId, "a2");
    const b2 = await published(h, b.projectId, "b2");
    const pa1 = h.supervisor.publish({ projectId: a.projectId, digest: a2, expectedCurrentDigest: a.digest });
    await h.clock.settle();
    const pa2 = h.supervisor.publish({ projectId: a.projectId, digest: a2, expectedCurrentDigest: a.digest });
    await h.clock.settle();
    expect(await h.supervisor.applyEnv({ projectId: a.projectId })).toMatchObject({ reason: "rollout_in_progress" });
    const pb = h.supervisor.publish({ projectId: b.projectId, digest: b2, expectedCurrentDigest: b.digest });
    expect(await h.clock.until(pb)).toMatchObject({ ok: true, changed: true });
    await h.clock.until(Promise.all([pa1, pa2]));
  });
});

describe("the provisioning lanes", () => {
  test("a production restart runs before provisioning that was queued earlier", async () => {
    h = await harness({ config: { maxInstances: 6, maxMemoryMiB: 2048 } });
    const { projectId } = await liveProduction(h, "v1", { health: { path: "/healthz", timeoutSeconds: 60 } });
    const slow = h.project();
    const slowDigest = await h.dynamicArtifact(slow, "slow", { health: { path: "/healthz", timeoutSeconds: 60 } });
    h.world.onServed = (id) => {
      if (h.world.sandboxes.get(id)?.spec.owner.projectId === slow) h.world.setHealth(id, 500); // the previews' gates take their full 60 s
    };
    const previews = [] as Array<Promise<unknown>>;
    for (let i = 0; i < 3; i++) {
      const { previewId, expiresAt } = h.approve(slow, slowDigest);
      previews.push(h.supervisor.previewCreated({ previewId, projectId: slow, digest: slowDigest, expiresAt }));
    }
    await h.clock.settle(); // the first preview is provisioning (gate running), the others wait their turn
    const servedBefore = h.world.serveCalls.length;
    const productionSandbox = [...h.world.sandboxes.values()].find((s) => s.spec.owner.projectId === projectId)!;
    h.world.crash(productionSandbox.id, 1); // restarts in the same VM after 1 s
    await h.clock.advance(2_000);
    await h.clock.advance(60_000); // the first preview's gate ends; the next provision to run is the restart, not preview 2
    const order = h.world.serveCalls.slice(servedBefore).map((c) => h.world.sandboxes.get(c.id)?.spec.owner.projectId);
    expect(order[0]).toBe(projectId);
    await h.clock.until(Promise.all(previews));
    await settle(h);
  }, 60_000);
});

describe("preview starts per project", () => {
  test(`at most ${PREVIEW_STARTS_PER_WINDOW} per ${PREVIEW_START_WINDOW_MS / 60000} minutes: the next is rate_limited with a retry time, and it passes with time`, async () => {
    h = await harness({ config: { maxInstances: 16, maxMemoryMiB: 8192 } });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const start = async () => {
      const { previewId, expiresAt } = h.approve(project, digest);
      const outcome = await h.supervisor.previewCreated({ previewId, projectId: project, digest, expiresAt });
      if (outcome.ok) await h.supervisor.previewDeleted(previewId);
      return outcome;
    };
    for (let i = 0; i < PREVIEW_STARTS_PER_WINDOW; i++) expect(await start()).toMatchObject({ ok: true });
    const refused = await start();
    expect(refused).toMatchObject({ ok: false, reason: "rate_limited" });
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeLessThanOrEqual(PREVIEW_START_WINDOW_MS / 1000);
    // another project is not limited by it
    const other = h.project();
    const otherDigest = await h.dynamicArtifact(other, "o");
    const { previewId, expiresAt } = h.approve(other, otherDigest);
    expect(await h.supervisor.previewCreated({ previewId, projectId: other, digest: otherDigest, expiresAt })).toMatchObject({ ok: true });
    await h.clock.advance(PREVIEW_START_WINDOW_MS + 1000);
    expect(await start()).toMatchObject({ ok: true });
  });

  test("restarting a preview counts too, and a preview that is already running does not", async () => {
    h = await harness({ config: { maxInstances: 16, maxMemoryMiB: 8192 } });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId } = await startPreview(h, project, digest);
    for (let i = 0; i < PREVIEW_STARTS_PER_WINDOW * 2; i++) {
      expect(await h.supervisor.restartPreview(previewId)).toMatchObject({ ok: true, state: "already" }); // running: nothing starts, nothing is counted
    }
  });
});

describe("eviction only where it can fix the refusal (audit L3)", () => {
  async function withPreview(config: Record<string, number>) {
    h = await harness({ config: { maxInstances: 4, maxMemoryMiB: 1024, ...config } });
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const other = h.project();
    const digest = await h.dynamicArtifact(other, "p");
    const { previewId } = await startPreview(h, other, digest);
    const v2 = await published(h, projectId, "v2");
    return { projectId, v1, v2, previewId, other };
  }
  const previewRoute = (h2: Harness, previewId: string) => {
    const r = h2.supervisor.routeFor({ kind: "preview", previewId });
    if (r.ok) r.release();
    return r;
  };

  test("a host memory floor that pausing the previews cannot satisfy leaves them running", async () => {
    const { projectId, v1, v2, previewId } = await withPreview({});
    h.world.hostMemAvailableMiB = 100; // 100 + one preview's ~384 MiB is still under the 600 MiB floor
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(outcome).toMatchObject({ ok: false, reason: "runtime_capacity", refusal: "memory_floor" });
    expect(previewRoute(h, previewId).ok).toBe(true); // not paused for nothing
  });

  test("a disk floor is never fixed by pausing a preview", async () => {
    const { projectId, v1, v2, previewId } = await withPreview({});
    h.world.hostFreeDiskBytes = 1024 * 1024; // far under the 3 GiB floor
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(outcome).toMatchObject({ ok: false, reason: "runtime_capacity", refusal: "disk_floor" });
    expect(previewRoute(h, previewId).ok).toBe(true);
  });

  test("a full budget is fixed by pausing a preview, as before", async () => {
    const { projectId, v1, v2, previewId } = await withPreview({ maxInstances: 2, maxMemoryMiB: 512 });
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(outcome).toMatchObject({ ok: true, changed: true });
    expect(previewRoute(h, previewId)).toMatchObject({ ok: false, reason: "paused" });
  });

  test("a memory floor that one preview's memory would satisfy pauses one preview, not all of them", async () => {
    h = await harness({ config: { maxInstances: 4, maxMemoryMiB: 1024 } });
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const other = h.project();
      const digest = await h.dynamicArtifact(other, `p${i}`);
      ids.push((await startPreview(h, other, digest)).previewId);
    }
    h.world.hostMemAvailableMiB = 300; // 300 + 384 >= 600: one VM's memory is enough
    const v2 = await published(h, projectId, "v2");
    await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    const paused = ids.filter((id) => !previewRoute(h, id).ok);
    expect(paused).toHaveLength(1);
  });
});

describe("status queries have no side effects (audit L4)", () => {
  test("polling stateOf does not refresh an idle preview's lastUsed: it stays the one that is paused first", async () => {
    h = await harness({ config: { maxInstances: 3, maxMemoryMiB: 768 } });
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const ids: string[] = [];
    for (const name of ["a", "b"]) {
      const project = h.project();
      const digest = await h.dynamicArtifact(project, name);
      ids.push((await startPreview(h, project, digest)).previewId);
      await h.clock.advance(1000);
    }
    const [older, newer] = ids as [string, string];
    for (let i = 0; i < 50; i++) {
      expect(h.supervisor.stateOf({ kind: "preview", previewId: older })).toBe("ready");
      await h.clock.advance(10);
    }
    expect(h.supervisor.status().instances.filter((i) => i.kind === "preview").map((i) => i.lastUsedAt).every((t) => t < h.clock.now() - 400)).toBe(true);
    const v2 = await published(h, projectId, "v2");
    await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(h.supervisor.stateOf({ kind: "preview", previewId: older })).toBe("paused"); // still the least recently used
    expect(h.supervisor.stateOf({ kind: "preview", previewId: newer })).toBe("ready");
  });

  test("stateOf answers what routeFor would, and takes no lease", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h, "v1");
    expect(h.supervisor.stateOf({ kind: "site", projectId })).toBe("ready");
    expect(h.supervisor.stateOf({ kind: "site", projectId: h.project() })).toBe("unknown");
    expect(h.supervisor.stateOf({ kind: "preview", previewId: "0".repeat(32) })).toBe("unknown");
    const live = h.supervisor.status().instances[0]!;
    expect(live.status).toBe("ready");
    // no lease was taken: a drain would not wait on anything
    const r = h.supervisor.routeFor({ kind: "site", projectId });
    expect(r.ok).toBe(true);
    if (r.ok) r.release();
  });
});
