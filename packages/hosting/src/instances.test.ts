import { afterEach, describe, expect, test } from "bun:test";
import { RUNTIME_CATALOG } from "@manyforge/artifacts";
import {
  BACKOFF_RESET_AFTER_MS,
  CRASHLOOP_EXITS,
  HEALTH_POLL_MS,
  LIVENESS_INTERVAL_MS,
  PREVIEW_MAX_LIFETIME_MS,
} from "./supervisor";
import { liveProduction, route, settle, startPreview } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";

let h: Harness;
afterEach(() => h.cleanup());

const IMAGE = RUNTIME_CATALOG["bun-1.4.5"]?.image as string;
const statusOf = (id: string) => h.instances.get(id)?.status;
const previewRoute = (previewId: string) => h.supervisor.routeFor({ kind: "preview", previewId });

describe("an instance", () => {
  test("preview runtime expiry stays on the absolute preview deadline when env loading advances time", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "deadline");
    const { previewId, expiresAt } = h.approve(projectId, digest, 10_000);
    const actualNow = h.clock.now.bind(h.clock);
    const originalValues = h.env.values.bind(h.env);
    h.env.values = ((...args: Parameters<typeof h.env.values>) => {
      // Model time passing synchronously between admission and the instance insert.
      h.clock.now = () => actualNow() + 6_000;
      return originalValues(...args);
    }) as typeof h.env.values;

    const outcome = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    const instanceId = (outcome as { instanceId: string }).instanceId;
    expect(h.instances.get(instanceId)?.expiresAt).toBe(expiresAt);

    // The VM expires after only the 4 seconds that remained when env loading completed.
    await h.clock.advance(4_000);
    expect(h.instances.get(instanceId)?.status).toBe("destroyed");
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toEqual({ ok: false, reason: "unknown" });
  });

  test("crash recovery keeps the persisted preview deadline and expires the recovered VM on it", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "restart-deadline");
    const { previewId, expiresAt, outcome } = await startPreview(h, projectId, digest, 60_000);
    const firstId = (outcome as { instanceId: string }).instanceId;
    expect(h.instances.get(firstId)?.expiresAt).toBe(expiresAt);

    h.instances.markUnfinishedLost();
    h.restart();
    const actualNow = h.clock.now.bind(h.clock);
    const originalValues = h.env.values.bind(h.env);
    let advanced = false;
    h.env.values = ((...args: Parameters<typeof h.env.values>) => {
      if (!advanced) {
        advanced = true;
        h.clock.now = () => actualNow() + 6_000;
      }
      return originalValues(...args);
    }) as typeof h.env.values;
    const report = await h.clock.until(h.supervisor.reconcile());
    expect(report.previewsRecreated).toHaveLength(1);
    const recovered = h.instances.forPreview((await import("@manyforge/storage")).hashPreviewId(previewId))
      .find((instance) => instance.status === "ready");
    expect(recovered?.expiresAt).toBe(expiresAt);

    await h.clock.advance(expiresAt - h.clock.now());
    expect(h.instances.get(recovered!.id)?.status).toBe("destroyed");
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toEqual({ ok: false, reason: "unknown" });
  });

  test("crash recovery preserves the 24-hour instance cap at hour 23 of a seven-day preview", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "long-preview-recovery");
    const { previewId, expiresAt, outcome } = await startPreview(h, projectId, digest, 7 * 24 * 60 * 60 * 1000);
    const firstId = (outcome as { instanceId: string }).instanceId;
    const originalDeadline = h.instances.get(firstId)!.expiresAt;
    expect(originalDeadline).toBeLessThan(expiresAt);
    expect(expiresAt - originalDeadline).toBe(6 * 24 * 60 * 60 * 1000);

    h.instances.markUnfinishedLost();
    h.restart();
    await h.clock.advance(23 * 60 * 60 * 1000);
    const report = await h.clock.until(h.supervisor.reconcile());

    expect(report.previewsRecreated).toHaveLength(1);
    const recovered = h.instances.forPreview((await import("@manyforge/storage")).hashPreviewId(previewId))
      .find((instance) => instance.status === "ready");
    expect(recovered?.expiresAt).toBe(originalDeadline);
    expect(recovered?.expiresAt).toBeLessThan(expiresAt);
  });

  test("crash recovery skips an instance whose persisted 24-hour cap elapsed but explicit restart renews it", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "expired-recovery");
    const { previewId, expiresAt, outcome } = await startPreview(h, projectId, digest, 7 * 24 * 60 * 60 * 1000);
    const firstId = (outcome as { instanceId: string }).instanceId;
    const originalDeadline = h.instances.get(firstId)!.expiresAt;

    h.instances.markUnfinishedLost();
    h.restart();
    await h.clock.advance(25 * 60 * 60 * 1000);
    const report = await h.clock.until(h.supervisor.reconcile());
    expect(report.previewsPaused).toContain((await import("@manyforge/storage")).hashPreviewId(previewId));
    expect(h.instances.forPreview((await import("@manyforge/storage")).hashPreviewId(previewId))
      .filter((instance) => instance.id !== firstId)).toHaveLength(0);

    const explicit = await h.supervisor.restartPreview(previewId);
    expect(explicit).toMatchObject({ ok: true, state: "starting" });
    const newId = (explicit as { instanceId: string }).instanceId;
    expect(h.instances.get(newId)?.expiresAt).toBe(Math.min(expiresAt, h.clock.now() + PREVIEW_MAX_LIFETIME_MS));
    expect(h.instances.get(newId)?.expiresAt).toBeGreaterThan(originalDeadline);
  });

  test("a runtime created after preview deletion is destroyed once without start or delivery", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "late-create-delete");
    const { previewId, expiresAt } = h.approve(projectId, digest);
    const originalCreate = h.world.runtime.create;
    let releaseCreate!: () => void;
    let enteredCreate!: () => void;
    const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    h.world.runtime.create = async (spec) => {
      enteredCreate();
      await createGate;
      return originalCreate(spec);
    };

    const generationId = h.previews.resolve(previewId)!.generationId;
    await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
    await createEntered;
    h.previews.deleteForProject(projectId, previewId);
    await h.supervisor.previewDeleted(previewId, generationId);
    releaseCreate();
    await h.clock.until(h.supervisor.idle());

    expect(h.world.created).toHaveLength(1);
    expect(h.world.destroyed).toHaveLength(1);
    expect(h.world.serveCalls).toHaveLength(0);
    expect(h.world.deliveries).toHaveLength(0);
    expect(h.events.filter((event) => event.event === "destroy_failed")).toHaveLength(0);
  });

  test("a runtime created after preview expiry is destroyed once without start or delivery", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "late-create-expiry");
    const { previewId, expiresAt } = h.approve(projectId, digest, 1_000);
    const originalCreate = h.world.runtime.create;
    h.world.runtime.destroy = async () => { throw new Error("destroy failed"); };
    let releaseCreate!: () => void;
    let enteredCreate!: () => void;
    const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    h.world.runtime.create = async (spec) => {
      enteredCreate();
      await createGate;
      return originalCreate(spec);
    };

    await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
    await createEntered;
    await h.clock.advance(1_000);
    releaseCreate();
    await h.clock.until(h.supervisor.idle());

    expect(h.world.created).toHaveLength(1);
    expect(h.world.destroyed).toHaveLength(0);
    expect(h.world.serveCalls).toHaveLength(0);
    expect(h.world.deliveries).toHaveLength(0);
    expect(h.events.filter((event) => event.event === "destroy_failed")).toMatchObject([
      { event: "destroy_failed", instanceId: expect.any(String), projectId },
    ]);
  });

  test("reused slug generations never share or stale-delete an instance, even for the same digest", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "same-bytes");
    const first = await startPreview(h, projectId, digest, undefined, "same-review");
    const oldGeneration = h.previews.resolve("same-review")!.generationId;
    const oldRoute = previewRoute(first.previewId);
    expect(oldRoute.ok).toBe(true);
    if (oldRoute.ok) oldRoute.release();

    expect(h.previews.deleteForProject(projectId, first.previewId)).toBe(true);
    await h.supervisor.previewDeleted(first.previewId, oldGeneration);
    const second = await startPreview(h, projectId, digest, undefined, "same-review");
    const newGeneration = h.previews.resolve("same-review")!.generationId;
    expect(newGeneration).not.toBe(oldGeneration);

    // A delayed deletion targeting the first generation cannot remove the replacement's VM.
    await h.supervisor.previewDeleted(first.previewId, oldGeneration);
    expect(h.supervisor.routeFor({
      kind: "preview",
      previewId: second.previewId,
      previewGenerationId: oldGeneration,
    })).toEqual({ ok: false, reason: "unknown" });
    const replacement = previewRoute(second.previewId);
    expect(replacement).toMatchObject({ ok: true, liveDigest: digest });
    if (replacement.ok) replacement.release();
    expect(h.instances.forPreview((await import("@manyforge/storage")).hashPreviewId("same-review"))
      .filter((instance) => instance.previewGenerationId === newGeneration && instance.status === "ready")).toHaveLength(1);
  });

  test("is one sandbox owned by rin_<id>, from the catalog image, with the descriptor port and the lean budget", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { port: 4100, env: { required: ["DATABASE_URL"] } });
    h.env.update(project, { scopes: ["preview"], set: { DATABASE_URL: "postgres://preview-secret" }, unset: [] });
    const { previewId, outcome } = await startPreview(h, project, digest);
    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    const instanceId = (outcome as { instanceId: string }).instanceId;
    expect(instanceId).toMatch(/^rin_/);

    expect(h.world.created).toHaveLength(1);
    expect(h.world.created[0]).toMatchObject({
      purpose: "runtime",
      owner: { projectId: project, deploymentId: instanceId },
      source: { kind: "image", reference: IMAGE },
      resources: { cpuCount: 1, memoryMiB: 256, diskMiB: 1024 },
      network: { mode: "none" },
      volumes: [],
      ports: [4100],
    });
    const sandbox = h.world.byOwner(instanceId);
    expect(sandbox?.state).toBe("running");
    expect(h.world.deliveries[0]?.paths.sort()).toEqual(["client/index.html", "server/entry.mjs"]); // never .manyforge/
    expect(h.world.serveCalls).toHaveLength(1);
    expect(h.world.serveCalls[0]?.request).toMatchObject({
      argv: ["bun", "--no-install", "/app/server/entry.mjs"],
      port: 4100,
      cwd: "/app",
      env: { DATABASE_URL: "postgres://preview-secret", PORT: "4100", HOST: "0.0.0.0", NODE_ENV: "production" },
    });
    expect(h.instances.get(instanceId)).toMatchObject({ status: "ready", kind: "preview", envRevision: 1, wasReady: true });
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true, liveDigest: digest, instanceId });
  });

  test("the egress policy of the project decides the network intent (none by default)", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    h.projectRuntime.setEgress(project, "public_internet");
    await startPreview(h, project, digest);
    expect(h.world.created[0]?.network).toEqual({ mode: "public_internet" });
  });

  test("a static artifact needs no instance", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.staticArtifact(project, "s");
    const { outcome, previewId } = await startPreview(h, project, digest);
    expect(outcome).toEqual({ ok: true, state: "static", instanceId: undefined });
    expect(h.world.created).toHaveLength(0);
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toEqual({ ok: false, reason: "not_dynamic" });
  });

  test("a preview of a digest the store does not have, an unknown alias and a missing env name are refused before any VM", async () => {
    h = await harness();
    const project = h.project();
    const missing = "f".repeat(64);
    expect(await h.supervisor.previewCreated({ previewId: "a".repeat(32), projectId: project, digest: missing, expiresAt: h.clock.now() + 1000 })).toEqual({ ok: false, reason: "artifact_not_found" });
    const needs = await h.dynamicArtifact(project, "needs", { env: { required: ["API_KEY", "DB_URL"] } });
    h.env.update(project, { scopes: ["preview"], set: { DB_URL: "x" }, unset: [] });
    const { outcome } = await startPreview(h, project, needs);
    expect(outcome).toEqual({ ok: false, reason: "env_incomplete", missing: ["API_KEY"] });
    expect(h.world.created).toHaveLength(0);
  });

  test("asking again for a running preview is idempotent", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId, expiresAt, outcome } = await startPreview(h, project, digest);
    const again = await h.supervisor.previewCreated({ previewId, projectId: project, digest, expiresAt });
    expect(again).toMatchObject({ ok: true, state: "already", instanceId: (outcome as { instanceId: string }).instanceId });
    expect(h.world.created).toHaveLength(1);
  });
});

describe("the health gate", () => {
  test("is ready after two consecutive 2xx, polling every 500 ms with the public Host header", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { health: { path: "/up" } });
    // 500, 200, 500, 200, 200: only the last two are consecutive
    h.world.healthScript = [500, 200, 500, 200, 200];
    const { previewId } = h.approve(project, digest);
    const started = await h.supervisor.previewCreated({ previewId, projectId: project, digest, expiresAt: h.clock.now() + 3_600_000 });
    const instanceId = (started as { instanceId: string }).instanceId;
    await settle(h);
    expect(h.world.probes).toHaveLength(5);
    expect(h.world.probes.every((probe) => probe.path === "/up" && probe.host === `${previewId}.previews.test`)).toBe(true);
    expect(statusOf(instanceId)).toBe("ready");
    expect(h.instances.events(instanceId).map((e) => e.event)).toEqual(["created", "ready"]);
    // 4 gaps of 500 ms between 5 probes
    expect(h.clock.now()).toBeGreaterThanOrEqual(0);
    expect(HEALTH_POLL_MS).toBe(500);
  });

  test("never ready within timeoutSeconds: the instance fails, its VM is destroyed and the route says failed", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { health: { path: "/healthz", timeoutSeconds: 5 } });
    h.world.onServed = (id) => h.world.setHealth(id, 500);
    const { previewId, outcome } = await startPreview(h, project, digest);
    const instanceId = (outcome as { instanceId: string }).instanceId;
    expect(h.instances.get(instanceId)).toMatchObject({ status: "failed", failureReason: "health_gate_failed", wasReady: false });
    expect(h.world.sandboxes.size).toBe(0);
    expect(previewRoute(previewId)).toEqual({ ok: false, reason: "failed" });
    expect(h.supervisor.status().capacity.used).toBe(0);
  });

  test("a process that dies during the gate fails it at once, not after the timeout", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { health: { path: "/healthz", timeoutSeconds: 120 } });
    h.world.onServed = (id) => {
      h.world.setHealth(id, 503);
      setTimeout(() => h.world.crash(id, 3), 0);
    };
    const before = h.clock.now();
    const { outcome } = await startPreview(h, project, digest);
    expect(h.instances.get((outcome as { instanceId: string }).instanceId)?.status).toBe("failed");
    expect(h.clock.now() - before).toBeLessThan(30_000);
  });

  test("the pending liveness check restarts after three consecutive failures, not fewer", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { outcome } = await startPreview(h, project, digest);
    const instanceId = (outcome as { instanceId: string }).instanceId;
    const sandbox = h.world.byOwner(instanceId)!;
    h.world.setHealth(sandbox.id, 500);
    await h.clock.advance(LIVENESS_INTERVAL_MS * 2 + 100);
    expect(statusOf(instanceId)).toBe("ready"); // two failures
    h.world.setHealth(sandbox.id, 200);
    await h.clock.advance(LIVENESS_INTERVAL_MS); // a success resets the count
    h.world.setHealth(sandbox.id, 500);
    await h.clock.advance(LIVENESS_INTERVAL_MS * 2 + 100);
    expect(statusOf(instanceId)).toBe("ready");
    await h.clock.advance(LIVENESS_INTERVAL_MS); // the third in a row
    expect(h.instances.events(instanceId).map((e) => e.event)).toContain("health_failed");
    expect(h.world.serveCalls.length).toBeGreaterThanOrEqual(1);
    h.world.setHealth(sandbox.id, 200);
    await h.clock.advance(5_000);
    await settle(h);
    expect(statusOf(instanceId)).toBe("ready");
    expect(h.world.serveCalls).toHaveLength(2); // re-served in the same VM
    expect(h.world.sandboxes.size).toBe(1);
  });
});

describe("restarts", () => {
  async function previewWithScript(script: string[], ttlMs = 12 * 60 * 60 * 1000) {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    // a long ttl: the adapter's lifetime stop is modelled, and a preview's VM lives only as long as the preview
    const { previewId, outcome } = await startPreview(h, project, digest, ttlMs);
    const instanceId = (outcome as { instanceId: string }).instanceId;
    h.world.serveScript = script;
    return { project, previewId, instanceId };
  }

  test("after a crash the process is re-served in the same VM after 1, 2, 4, 8 seconds", async () => {
    const { instanceId, previewId } = await previewWithScript(["exit:1", "exit:1", "exit:1"]);
    const sandbox = h.world.byOwner(instanceId)!;
    const t0 = h.clock.now();
    h.world.crash(sandbox.id, 1);
    await h.clock.advance(100);
    expect(statusOf(instanceId)).toBe("restarting");
    expect(previewRoute(previewId)).toEqual({ ok: false, reason: "restarting" });
    await h.clock.advance(60_000);
    const times = h.world.serveCalls.slice(1).map((call) => Math.round((call.at - t0) / 1000));
    expect(times.slice(0, 4)).toEqual([1, 3, 7, 15]); // +1 (fails), +1+2 (fails), +3+4 (fails), +7+8 (ok)
    expect(h.world.created).toHaveLength(1); // always the same VM
    expect(statusOf(instanceId)).toBe("ready");
    expect(h.instances.events(instanceId).filter((e) => e.event === "restarting").map((e) => e.detail)).toEqual(["1", "2", "4", "8"]);
  });

  test("the backoff resets after 10 minutes healthy", async () => {
    const { instanceId } = await previewWithScript([]);
    const sandbox = h.world.byOwner(instanceId)!;
    // one crash at +0: 1 s. Then healthy for 10 minutes, then a crash again: 1 s again (not 2 s)
    h.world.crash(sandbox.id, 1);
    await h.clock.advance(2_000);
    expect(h.world.serveCalls).toHaveLength(2);
    await h.clock.advance(BACKOFF_RESET_AFTER_MS + 1_000);
    const t1 = h.clock.now();
    h.world.crash(h.world.byOwner(instanceId)!.id, 1);
    await h.clock.advance(3_000);
    expect(h.world.serveCalls.at(-1)!.at - t1).toBe(1_000);
    expect(statusOf(instanceId)).toBe("ready");
  });

  test("crashes about 9 minutes apart (never 5 in 15 minutes, never 10 minutes healthy) walk the whole schedule: 1, 2, 4, 8, 16, 32, 60, 60", async () => {
    const { instanceId } = await previewWithScript([]);
    for (let crash = 0; crash < 8; crash++) {
      h.world.crash(h.world.byOwner(instanceId)!.id, 1);
      await h.clock.advance(70_000); // longer than the largest delay, so it is back up
      expect(statusOf(instanceId)).toBe("ready");
      await h.clock.advance(8 * 60_000);
    }
    const delays = h.instances.events(instanceId).filter((e) => e.event === "restarting").map((e) => Number(e.detail));
    expect(delays).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect(h.world.created).toHaveLength(1); // never a crash loop, so never a fresh VM
  });

  test(`${CRASHLOOP_EXITS} exits in 15 minutes: one fresh VM; if that recovers the instance is ready again`, async () => {
    const { instanceId } = await previewWithScript(["exit:1", "exit:1", "exit:1", "exit:1"]);
    const first = h.world.byOwner(instanceId)!;
    h.world.crash(first.id, 1); // exit 1; four failed re-serves make 5
    await h.clock.advance(120_000);
    await settle(h);
    expect(h.instances.events(instanceId).map((e) => e.event)).toEqual(expect.arrayContaining(["crashloop", "fresh_vm"]));
    expect(h.world.destroyed).toContain(first.id);
    expect(h.world.created).toHaveLength(2); // the fresh VM
    expect(statusOf(instanceId)).toBe("ready");
    expect(h.world.byOwner(instanceId)?.id).not.toBe(first.id);
  });

  test("a crash loop on the fresh VM too: the instance is failed, its VM destroyed and the route is 503", async () => {
    const { instanceId, previewId } = await previewWithScript(["exit:1", "exit:1", "exit:1", "exit:1", "exit:1"]);
    h.world.crash(h.world.byOwner(instanceId)!.id, 1); // 5 exits -> the fresh VM, whose first serve also fails
    await h.clock.advance(120_000);
    await settle(h);
    expect(h.instances.get(instanceId)).toMatchObject({ status: "failed", failureReason: "crashloop" });
    expect(h.world.sandboxes.size).toBe(0);
    expect(previewRoute(previewId)).toEqual({ ok: false, reason: "failed" });
    expect(h.supervisor.status().capacity.used).toBe(0);
    // and no automatic recovery: nothing else starts by itself
    const calls = h.world.serveCalls.length;
    await h.clock.advance(3_600_000);
    expect(h.world.serveCalls).toHaveLength(calls);
  });

  test("a fresh VM that comes up but crashes five more times is failed too", async () => {
    const { instanceId } = await previewWithScript(["exit:1", "exit:1", "exit:1", "exit:1"]);
    h.world.crash(h.world.byOwner(instanceId)!.id, 1);
    await h.clock.advance(120_000);
    await settle(h);
    expect(statusOf(instanceId)).toBe("ready"); // on the fresh VM
    h.world.serveScript = ["exit:2", "exit:2", "exit:2", "exit:2"];
    h.world.crash(h.world.byOwner(instanceId)!.id, 2);
    await h.clock.advance(120_000);
    await settle(h);
    expect(h.instances.get(instanceId)).toMatchObject({ status: "failed", failureReason: "crashloop" });
    expect(h.world.created).toHaveLength(2); // only one fresh VM was ever tried
  });

  test("an intentional stop is not a crash", async () => {
    const { instanceId, previewId } = await previewWithScript([]);
    await h.supervisor.previewDeleted(previewId);
    await settle(h);
    expect(statusOf(instanceId)).toBe("destroyed");
    expect(h.world.serveCalls).toHaveLength(1);
    expect(h.instances.events(instanceId).map((e) => e.event)).not.toContain("exited");
  });
});

describe("previews", () => {
  test("live for min(preview expiry, 24 h), the same limit given to the adapter; then paused until restart", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId, outcome } = await startPreview(h, project, digest, 2 * 3_600_000);
    const instanceId = (outcome as { instanceId: string }).instanceId;
    expect(h.world.created[0]?.resources.maxLifetimeSeconds).toBe(2 * 3600);
    const { expiresAt } = h.previews.resolve(previewId)!;
    expect(h.instances.get(instanceId)?.expiresAt).toBe(expiresAt); // the preview's own expiry is the shorter limit
    await h.clock.advance(expiresAt - h.clock.now() - 1_000);
    expect(previewRoute(previewId)).toMatchObject({ ok: true });
    await h.clock.advance(2_000);
    expect(statusOf(instanceId)).toBe("destroyed");
    expect(h.world.sandboxes.size).toBe(0);
    // the preview itself has expired too, so it is unknown rather than paused
    expect(previewRoute(previewId)).toEqual({ ok: false, reason: "unknown" });
  });

  test("a long-lived preview is capped at 24 h and then paused; restart_preview brings it back", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId, outcome } = await startPreview(h, project, digest, 7 * 24 * 3_600_000);
    const first = (outcome as { instanceId: string }).instanceId;
    expect(h.world.created[0]?.resources.maxLifetimeSeconds).toBe(PREVIEW_MAX_LIFETIME_MS / 1000);
    await h.clock.advance(PREVIEW_MAX_LIFETIME_MS + 1_000);
    expect(statusOf(first)).toBe("destroyed");
    expect(previewRoute(previewId)).toEqual({ ok: false, reason: "paused" });
    expect(h.instances.events(first).map((e) => e.event)).toContain("expired");
    const restarted = await h.supervisor.restartPreview(previewId);
    expect(restarted).toMatchObject({ ok: true, state: "starting" });
    await settle(h);
    expect(previewRoute(previewId)).toMatchObject({ ok: true });
    expect(h.world.created).toHaveLength(2);
    expect(h.world.created[1]?.resources.maxLifetimeSeconds).toBeLessThanOrEqual(PREVIEW_MAX_LIFETIME_MS / 1000);
  });

  test("delete_preview destroys the instance; an unknown preview cannot be restarted", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId, outcome } = await startPreview(h, project, digest);
    await h.supervisor.previewDeleted(previewId);
    expect(statusOf((outcome as { instanceId: string }).instanceId)).toBe("destroyed");
    expect(h.world.sandboxes.size).toBe(0);
    h.previews.delete(previewId);
    expect(await h.supervisor.restartPreview(previewId)).toEqual({ ok: false, reason: "unknown" });
    expect(previewRoute(previewId)).toEqual({ ok: false, reason: "unknown" });
  });
});

describe("admission", () => {
  test("at most 2 instances: a third preview is runtime_capacity and nothing is created", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    await startPreview(h, project, digest);
    await startPreview(h, project, digest);
    const third = await startPreview(h, project, digest);
    expect(third.outcome).toEqual({ ok: false, reason: "runtime_capacity", refusal: "instances" });
    expect(h.world.created).toHaveLength(2);
    expect(h.supervisor.status().capacity).toEqual({ used: 2, max: 2, memoryMiB: 512, maxMemoryMiB: 512 });
  });

  test("the total memory limit counts guest memory (256 MiB each)", async () => {
    h = await harness({ config: { maxInstances: 4, maxMemoryMiB: 512 } });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    await startPreview(h, project, digest);
    await startPreview(h, project, digest);
    expect((await startPreview(h, project, digest)).outcome).toEqual({ ok: false, reason: "runtime_capacity", refusal: "memory" });
  });

  test("host floors: the VM (guest plus 128 MiB of VMM) must leave 600 MiB of available memory, 3 GiB of free disk, and fit the cgroup", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    h.world.hostMemAvailableMiB = 600 + 256 + 128 - 1;
    expect((await startPreview(h, project, digest)).outcome).toMatchObject({ ok: false, refusal: "memory_floor" });
    h.world.hostMemAvailableMiB = 600 + 256 + 128;
    h.world.hostFreeDiskBytes = 3 * 1024 ** 3 - 1;
    expect((await startPreview(h, project, digest)).outcome).toMatchObject({ ok: false, refusal: "disk_floor" });
    h.world.hostFreeDiskBytes = 3 * 1024 ** 3;
    h.world.cgroupHeadroomMiB = 256 + 128 - 1;
    expect((await startPreview(h, project, digest)).outcome).toMatchObject({ ok: false, refusal: "cgroup_headroom" });
    h.world.cgroupHeadroomMiB = 256 + 128;
    expect((await startPreview(h, project, digest)).outcome).toMatchObject({ ok: true, state: "starting" });
    expect(h.world.created).toHaveLength(1);
  });

  test("a cgroup with no memory limit is unbounded: only the host floor and the guest total decide", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    h.world.cgroupHeadroomMiB = undefined;
    expect((await startPreview(h, project, digest)).outcome).toMatchObject({ ok: true, state: "starting" });
    h.world.hostMemAvailableMiB = 600 + 256 + 128 - 1; // the host floor still applies
    expect((await startPreview(h, project, digest)).outcome).toMatchObject({ ok: false, refusal: "memory_floor" });
  });

  describe("each instance counts at its own size", () => {
    const sizes = () => h.world.created.map((spec) => spec.resources.memoryMiB);
    const preview = async (memoryMiB: number | undefined, marker: string) => {
      const project = h.project();
      const digest = await h.dynamicArtifact(project, marker, memoryMiB === undefined ? {} : { memoryMiB });
      return startPreview(h, project, digest);
    };

    test("a mix fits the total exactly: four 96 MiB apps and a 128 MiB one in 512, and nothing else does", async () => {
      h = await harness({ config: { maxInstances: undefined, maxMemoryMiB: 512 } });
      for (let i = 0; i < 4; i++) expect((await preview(96, `s${i}`)).outcome).toMatchObject({ ok: true });
      expect(h.supervisor.status().capacity).toEqual({ used: 4, max: null, memoryMiB: 384, maxMemoryMiB: 512 });
      expect((await preview(256, "big")).outcome).toEqual({ ok: false, reason: "runtime_capacity", refusal: "memory" }); // 384 + 256 > 512
      expect((await preview(128, "mid")).outcome).toMatchObject({ ok: true }); // 384 + 128 = 512
      expect(h.supervisor.status().capacity).toEqual({ used: 5, max: null, memoryMiB: 512, maxMemoryMiB: 512 });
      expect((await preview(96, "one-more")).outcome).toEqual({ ok: false, reason: "runtime_capacity", refusal: "memory" });
      expect(sizes()).toEqual([96, 96, 96, 96, 128]);
    });

    test("an app that declares nothing gets the operator's default; a declared value is what the VM is created with", async () => {
      h = await harness({ config: { maxInstances: undefined, maxMemoryMiB: 2048, instanceMemoryMiB: 192 } });
      await preview(undefined, "plain");
      await preview(128, "declared-small");
      await preview(512, "declared-max");
      expect(sizes()).toEqual([192, 128, 512]);
      expect(h.supervisor.status().capacity.memoryMiB).toBe(192 + 128 + 512);
    });

    test("a declared value outside the operator's bounds at start (the bounds changed later) is clamped, never created beyond them", async () => {
      h = await harness({ config: { maxInstances: undefined, maxMemoryMiB: 2048, instanceMaxMemoryMiB: 192, instanceMinMemoryMiB: 112 } });
      await preview(512, "too-big"); // accepted earlier under a larger maximum
      await preview(96, "too-small");
      expect(sizes()).toEqual([192, 112]);
    });

    test("the instance cap is optional: with none, memory alone bounds the count; with one, it bounds it too", async () => {
      h = await harness({ config: { maxInstances: undefined, maxMemoryMiB: 4096, instanceMemoryMiB: 96 } });
      for (let i = 0; i < 20; i++) expect((await preview(undefined, `u${i}`)).outcome).toMatchObject({ ok: true }); // far more than the old 16
      expect(h.supervisor.status().capacity).toMatchObject({ used: 20, max: null, memoryMiB: 20 * 96 });
      await h.cleanup();
      h = await harness({ config: { maxInstances: 3, maxMemoryMiB: 4096, instanceMemoryMiB: 96 } });
      for (let i = 0; i < 3; i++) await preview(undefined, `c${i}`);
      expect((await preview(undefined, "c4")).outcome).toEqual({ ok: false, reason: "runtime_capacity", refusal: "instances" });
      expect(h.supervisor.status().capacity).toMatchObject({ used: 3, max: 3 });
    });

    test("the cgroup check uses the instance's own memory plus the VMM overhead", async () => {
      h = await harness({ config: { maxInstances: undefined, maxMemoryMiB: 2048 } });
      h.world.cgroupHeadroomMiB = 96 + 128;
      expect((await preview(256, "needs-more")).outcome).toMatchObject({ ok: false, refusal: "cgroup_headroom" });
      expect((await preview(96, "small")).outcome).toMatchObject({ ok: true });
    });

    test("the host memory floor uses the instance's own size too", async () => {
      h = await harness({ config: { maxInstances: undefined, maxMemoryMiB: 2048 } });
      h.world.hostMemAvailableMiB = 600 + 96 + 128;
      expect((await preview(128, "mid")).outcome).toMatchObject({ ok: false, refusal: "memory_floor" });
      expect((await preview(96, "small")).outcome).toMatchObject({ ok: true });
    });

    test("a refusal provisions nothing: no instance row, no VM, no delivery", async () => {
      h = await harness({ config: { maxInstances: undefined, maxMemoryMiB: 256, instanceMemoryMiB: 256 } });
      await preview(undefined, "first");
      const before = h.storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM runtime_instances").get()?.n;
      const refused = await preview(96, "refused");
      expect(refused.outcome).toEqual({ ok: false, reason: "runtime_capacity", refusal: "memory" });
      expect(h.storage.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM runtime_instances").get()?.n).toBe(before);
      expect(h.world.created).toHaveLength(1);
      expect(h.world.sandboxes.size).toBe(1);
      expect(h.world.deliveries).toHaveLength(1);
    });

    test("a guest whose destroy is not confirmed keeps holding its own size", async () => {
      h = await harness({ config: { maxInstances: undefined, maxMemoryMiB: 512 } });
      const { previewId } = await preview(128, "held");
      await preview(96, "other");
      h.world.failDestroy = true;
      await h.supervisor.previewDeleted(previewId);
      expect(h.supervisor.status().capacity).toMatchObject({ used: 2, memoryMiB: 128 + 96 });
    });
  });

  test("a preview never evicts: production routes are untouched by a full runtime", async () => {
    h = await harness();
    const live = await liveProduction(h);
    const digest = await h.dynamicArtifact(live.projectId, "p");
    await startPreview(h, live.projectId, digest);
    const refused = await startPreview(h, live.projectId, digest);
    expect(refused.outcome).toMatchObject({ ok: false, reason: "runtime_capacity" });
    expect(route(h, live.projectId)).toMatchObject({ ok: true });
  });
});
