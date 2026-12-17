import { afterEach, describe, expect, test } from "bun:test";
import { DRAIN_TIMEOUT_MS, PRODUCTION_RECYCLE_AFTER_MS } from "./supervisor";
import { liveProduction, published, route, settle, startPreview, watchRoute } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";

let h: Harness;
afterEach(() => h.cleanup());

const pointer = (projectId: string) => h.releases.current(projectId)?.digest;
const rolloutsOf = (projectId: string) => h.rollouts.list(projectId);
const instancesOf = (projectId: string) => h.instances.list(projectId);
const terminalEventsFor = (rolloutId: string) => h.events.filter((event) => event.event === "rollout_finished" && event.rolloutId === rolloutId);

describe("publish", () => {
  test("one project actor serializes a publish and a competing rollout across an async create", async () => {
    h = await harness();
    const projectId = h.project();
    const firstDigest = await published(h, projectId, "actor-v1");
    const secondDigest = await published(h, projectId, "actor-v2");
    let entered!: () => void;
    let release!: () => void;
    const atCreate = new Promise<void>((resolve) => (entered = resolve));
    const continueCreate = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeCreate = async () => {
      entered();
      await continueCreate;
    };

    const first = h.supervisor.publish({ projectId, digest: firstDigest, expectedCurrentDigest: null });
    await atCreate;
    const second = h.supervisor.publish({ projectId, digest: secondDigest, expectedCurrentDigest: firstDigest });
    await Promise.resolve();

    expect(h.rollouts.list(projectId)).toHaveLength(1);
    expect(pointer(projectId)).toBeUndefined();
    release();
    const outcomes = await h.clock.until(Promise.all([first, second]));

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true]);
    expect(pointer(projectId)).toBe(secondDigest);
    expect(h.rollouts.list(projectId).map((rollout) => rollout.status)).toEqual(["completed", "completed"]);
    expect(h.world.sandboxes.size).toBe(1);
  });

  test("a managed credential missing after admission never creates or routes a rollout candidate", async () => {
    let reads = 0;
    h = await harness({ managed: {
      hasIntent: () => true,
      forScope: () => {
        if (++reads > 1) return undefined;
        return { values: { DATABASE_URL: "postgres://managed" }, version: 1, extraSecrets: {}, privateAddresses: [] };
      },
    } });
    const projectId = h.project();
    const digest = await published(h, projectId, "managed", { env: { required: ["DATABASE_URL"] } });

    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));

    expect(outcome).toMatchObject({ ok: false });
    expect(h.world.created).toHaveLength(0);
    expect(instancesOf(projectId)).toHaveLength(0);
    expect(pointer(projectId)).toBeUndefined();
    expect(route(h, projectId)).toMatchObject({ ok: false });
  });

  test("the first publish of a dynamic artifact: candidate, gate, pointer, route", async () => {
    h = await harness();
    const project = h.project();
    const digest = await published(h, project, "v1");
    expect(pointer(project)).toBeUndefined();
    const outcome = await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }));
    expect(outcome).toMatchObject({ ok: true, changed: true, release: { digest, seq: 1 } });
    expect(pointer(project)).toBe(digest);
    expect(route(h, project)).toMatchObject({ ok: true, liveDigest: digest });
    const rollout = rolloutsOf(project)[0]!;
    expect(rollout).toMatchObject({ kind: "publish", status: "completed", targetDigest: digest, fromDigest: null });
    expect(h.rollouts.events(rollout.id).map((e) => e.event)).toEqual(["admitted", "candidate_started", "health_gate_passed", "route_pending", "switched", "promoted", "drained", "completed"]);
    expect(terminalEventsFor(rollout.id)).toEqual([
      { event: "rollout_finished", projectId: project, rolloutId: rollout.id, outcome: "completed" },
    ]);
    expect(h.instances.get(rollout.candidateInstanceId!)).toMatchObject({ kind: "production", status: "ready", envRevision: 0 });
  });

  test("0 failed requests across the switch: the old instance serves until the new one is promoted, then the old one is drained and destroyed", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const oldId = (route(h, projectId) as { instanceId: string }).instanceId;
    const v2 = await published(h, projectId, "v2");
    // the candidate takes 3 s to become healthy
    h.world.onServed = (id) => {
      h.world.setHealth(id, undefined);
      h.clock.timer(3_000, () => h.world.setHealth(id, 200));
    };
    const { value, seen } = await watchRoute(h, projectId, h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(value).toMatchObject({ ok: true, changed: true });
    expect(seen.length).toBeGreaterThan(20);
    expect(seen.filter((s) => !s.ok)).toEqual([]); // not one failed lookup
    // v1 first, then v2, never back
    const digests = seen.map((s) => s.digest);
    const firstV2 = digests.indexOf(v2);
    expect(firstV2).toBeGreaterThan(0);
    expect(digests.slice(0, firstV2).every((d) => d === v1)).toBe(true);
    expect(digests.slice(firstV2).every((d) => d === v2)).toBe(true);
    expect(pointer(projectId)).toBe(v2);
    expect(h.instances.get(oldId)?.status).toBe("destroyed");
    expect(h.instances.events(oldId).map((e) => e.event)).toEqual(["created", "ready", "draining", "destroyed"]);
    expect(h.world.sandboxes.size).toBe(1);
  });

  test("a post-promotion destroy rejection remains a successful rollout with cleanup pending", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "cleanup-v1");
    const oldRoute = route(h, projectId);
    if (!oldRoute.ok) throw new Error("initial production route missing");
    const oldSandbox = [...h.world.sandboxes.values()].find((sandbox) => sandbox.spec.owner.deploymentId === oldRoute.instanceId);
    if (oldSandbox === undefined) throw new Error("initial production sandbox missing");
    const v2 = await published(h, projectId, "cleanup-v2");
    let entered!: () => void;
    let release!: () => void;
    const atDestroy = new Promise<void>((resolve) => (entered = resolve));
    const barrier = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeDestroy = async (id) => {
      if (id === oldSandbox.id) {
        entered();
        await barrier;
      }
    };

    const publishing = h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 });
    await h.clock.until(atDestroy);
    h.world.failDestroy = true;
    release();
    const outcome = await h.clock.until(publishing);

    expect(outcome).toMatchObject({ ok: true, cleanupPending: true });
    expect(pointer(projectId)).toBe(v2);
    const currentRoute = route(h, projectId);
    expect(currentRoute).toMatchObject({ ok: true, liveDigest: v2 });
    expect(h.rollouts.list(projectId)[0]).toMatchObject({ status: "completed" });
    expect(h.world.sandboxes.has(oldSandbox.id)).toBe(true);
  });

  test("a failed health gate leaves the pointer, the route and the old instance untouched; the candidate is destroyed", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1", { health: { path: "/healthz", timeoutSeconds: 5 } });
    const old = route(h, projectId) as { instanceId: string };
    const sandboxesBefore = [...h.world.sandboxes.keys()];
    const v2 = await published(h, projectId, "v2", { health: { path: "/healthz", timeoutSeconds: 5 } });
    h.world.onServed = (id) => h.world.setHealth(id, 500); // the candidate never becomes healthy
    const { value, seen } = await watchRoute(h, projectId, h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(value).toMatchObject({ ok: false, reason: "health_gate_failed" });
    expect(pointer(projectId)).toBe(v1);
    expect(h.releases.history(projectId)).toHaveLength(1);
    expect(seen.every((s) => s.ok && s.digest === v1)).toBe(true);
    expect(route(h, projectId)).toMatchObject({ ok: true, instanceId: old.instanceId });
    expect(h.instances.get(old.instanceId)?.status).toBe("ready"); // never touched
    expect([...h.world.sandboxes.keys()].filter((id) => sandboxesBefore.includes(id))).toEqual(sandboxesBefore);
    expect(h.world.sandboxes.size).toBe(1); // the candidate's VM is gone
    const rollout = rolloutsOf(projectId)[0]!;
    expect(rollout).toMatchObject({ status: "failed", failureReason: "health_gate_failed" });
    expect(h.instances.get(rollout.candidateInstanceId!)).toMatchObject({ status: "failed", failureReason: "health_gate_failed" });
    expect(terminalEventsFor(rollout.id)).toEqual([
      { event: "rollout_finished", projectId, rolloutId: rollout.id, outcome: "failed" },
    ]);
    expect(h.supervisor.status().unfinishedRollouts).toEqual([]);
  });

  test("a candidate that cannot be provisioned (delivery fails) is the same: old release kept", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h);
    const v2 = await published(h, projectId, "v2");
    h.world.failDeliver = true;
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(outcome).toMatchObject({ ok: false, reason: "provision_failed" });
    expect(pointer(projectId)).toBe(v1);
    expect(route(h, projectId)).toMatchObject({ ok: true });
    expect(h.world.sandboxes.size).toBe(1);
  });

  test("a capacity refusal after rollout admission emits one abandoned terminal event", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await published(h, projectId, "capacity-refusal");
    h.world.failNextCreate = "capacity_exhausted";

    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));

    expect(outcome).toMatchObject({ ok: false, reason: "provision_failed" });
    const rollout = rolloutsOf(projectId)[0]!;
    expect(rollout.status).toBe("failed");
    expect(terminalEventsFor(rollout.id)).toEqual([
      { event: "rollout_finished", projectId, rolloutId: rollout.id, outcome: "abandoned" },
    ]);
  });

  test("stale_current at admission: the caller's expectation is wrong, nothing starts", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    const v2 = await published(h, projectId, "v2");
    const vMismatch = "e".repeat(64);
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: vMismatch }));
    expect(outcome).toMatchObject({ ok: false, reason: "release", error: { code: "stale_current" } });
    expect(h.world.created).toHaveLength(1); // only the original production VM
    expect(rolloutsOf(projectId)).toHaveLength(1);
  });

  test("stale_current at the switch (the pointer moved while the candidate was starting): candidate destroyed, old kept, rollout failed", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    const v3 = await published(h, projectId, "v3");
    // while v2's candidate is starting, someone else publishes v3 straight through the store
    h.world.onServed = () => {
      expect(h.releases.publish({ projectId, digest: v3, expectedCurrentDigest: v1 }).ok).toBe(true);
    };
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(outcome).toMatchObject({ ok: false, reason: "release", error: { code: "stale_current", current: v3 } });
    expect(pointer(projectId)).toBe(v3); // exactly what the other writer set; ours wrote nothing
    expect(h.releases.history(projectId).map((e) => e.digest)).toEqual([v3, v1]);
    const failed = rolloutsOf(projectId)[0]!;
    expect(failed).toMatchObject({ status: "failed", failureReason: "stale_current" });
    expect(terminalEventsFor(failed.id)).toEqual([
      { event: "rollout_finished", projectId, rolloutId: failed.id, outcome: "failed" },
    ]);
    expect(h.instances.get(failed.candidateInstanceId!)?.status).toBe("destroyed");
    expect(h.world.sandboxes.size).toBe(1); // the v1 production instance; the candidate is gone
  });

  test("publishing the digest that is already live and healthy is an idempotent no-op", async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h);
    const again = await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
    expect(again).toMatchObject({ ok: true, changed: false, release: { digest } });
    expect(h.world.created).toHaveLength(1);
    expect(rolloutsOf(projectId)).toHaveLength(1);
  });

  test("publishing the live digest while its instance has failed recycles it (a new VM, the pointer unchanged)", async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h);
    // kill it for good: crash loop with nothing to recover
    h.world.serveScript = Array.from({ length: 20 }, () => "exit:1");
    h.world.crash([...h.world.sandboxes.values()][0]!.id, 1);
    await h.clock.advance(200_000);
    await settle(h);
    expect(route(h, projectId)).toEqual({ ok: false, reason: "failed" });
    h.world.serveScript = [];
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: digest }));
    expect(outcome).toMatchObject({ ok: true, changed: false });
    expect(route(h, projectId)).toMatchObject({ ok: true, liveDigest: digest });
    expect(rolloutsOf(projectId)[0]).toMatchObject({ kind: "recycle", status: "completed" });
    expect(pointer(projectId)).toBe(digest);
  });

  test("env must be complete: 409-style env_incomplete names what is missing, and no VM or rollout is created", async () => {
    h = await harness();
    const project = h.project();
    const digest = await published(h, project, "v1", { env: { required: ["A_KEY", "B_KEY"] } });
    h.env.update(project, { scopes: ["production"], set: { B_KEY: "b" }, unset: [] });
    const outcome = await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }));
    expect(outcome).toEqual({ ok: false, reason: "env_incomplete", missing: ["A_KEY"] });
    expect(h.world.created).toHaveLength(0);
    expect(rolloutsOf(project)).toHaveLength(0);
    // the preview scope is separate: its values do not satisfy production
    h.env.update(project, { scopes: ["preview"], set: { A_KEY: "a" }, unset: [] });
    expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }))).toMatchObject({ reason: "env_incomplete" });
    h.env.update(project, { scopes: ["production"], set: { A_KEY: "a" }, unset: [] });
    expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: true });
  });

  test("an artifact whose alias is not in the catalog is refused (unknown_runtime)", async () => {
    h = await harness();
    const project = h.project();
    const digest = await published(h, project, "v1");
    h.storage.sqlite.exec("DROP TRIGGER artifact_runtimes_no_update");
    h.storage.sqlite.exec("UPDATE artifact_runtimes SET runtime_alias = 'bun-0.0.1'");
    const outcome = await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }));
    expect(outcome).toEqual({ ok: false, reason: "unknown_runtime" });
    expect(h.world.created).toHaveLength(0);
  });

  test("a digest that is not publishable (no preview) or an artifact the store lacks is refused before any VM", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "unapproved"); // no preview of it exists
    expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: false, reason: "release", error: { code: "digest_not_publishable" } });
    expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest: "9".repeat(64), expectedCurrentDigest: null }))).toMatchObject({ ok: false, reason: "release" });
    expect(h.world.created).toHaveLength(0);
  });

  describe("direct publish (no preview)", () => {
    test("without the flag an unapproved dynamic digest is still refused; with it the full rollout runs and history says direct", async () => {
      h = await harness();
      const project = h.project();
      const digest = await h.dynamicArtifact(project, "unapproved"); // never previewed
      expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: false, reason: "release", error: { code: "digest_not_publishable" } });
      expect(h.world.created).toHaveLength(0);
      const outcome = await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null, direct: true }));
      expect(outcome).toMatchObject({ ok: true, changed: true, release: { digest, seq: 1 } });
      expect(pointer(project)).toBe(digest);
      expect(route(h, project)).toMatchObject({ ok: true, liveDigest: digest });
      expect(h.releases.history(project)[0]).toMatchObject({ digest, action: "publish", source: "direct" });
      const rollout = rolloutsOf(project)[0]!;
      expect(h.rollouts.events(rollout.id).map((e) => e.event)).toEqual(["admitted", "candidate_started", "health_gate_passed", "route_pending", "switched", "promoted", "drained", "completed"]);
    });

    test("the health gate still applies: a candidate that never gets healthy leaves the pointer, the route and the history unmoved", async () => {
      h = await harness();
      const { projectId, digest: v1 } = await liveProduction(h, "v1", { health: { path: "/healthz", timeoutSeconds: 5 } });
      const old = route(h, projectId) as { instanceId: string };
      const v2 = await h.dynamicArtifact(projectId, "v2", { health: { path: "/healthz", timeoutSeconds: 5 } }); // not approved
      h.world.onServed = (id) => h.world.setHealth(id, 500);
      const { value, seen } = await watchRoute(h, projectId, h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1, direct: true }));
      expect(value).toMatchObject({ ok: false, reason: "health_gate_failed" });
      expect(pointer(projectId)).toBe(v1);
      expect(h.releases.history(projectId)).toHaveLength(1);
      expect(seen.every((s) => s.ok && s.digest === v1)).toBe(true);
      expect(route(h, projectId)).toMatchObject({ ok: true, instanceId: old.instanceId });
      expect(rolloutsOf(projectId)[0]).toMatchObject({ status: "failed", failureReason: "health_gate_failed" });
    });

    test("env completeness still applies: missing production variables refuse it before any VM", async () => {
      h = await harness();
      const project = h.project();
      const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["A_KEY"] } });
      expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null, direct: true }))).toEqual({ ok: false, reason: "env_incomplete", missing: ["A_KEY"] });
      expect(h.world.created).toHaveLength(0);
      expect(h.releases.history(project)).toHaveLength(0);
    });

    test("a static digest goes straight to production too, without a VM", async () => {
      h = await harness();
      const project = h.project();
      const digest = await h.staticArtifact(project, "static"); // never previewed
      const outcome = await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null, direct: true }));
      expect(outcome).toMatchObject({ ok: true, changed: true });
      expect(pointer(project)).toBe(digest);
      expect(h.world.created).toHaveLength(0);
      expect(h.releases.history(project)[0]).toMatchObject({ source: "direct" });
    });

    test("an artifact the project does not have is still refused (the store lookup is project-scoped), and so is a stale expectation", async () => {
      h = await harness();
      const project = h.project();
      const other = h.project();
      const foreign = await h.dynamicArtifact(other, "theirs");
      expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest: foreign, expectedCurrentDigest: null, direct: true }))).toEqual({ ok: false, reason: "artifact_not_found" });
      expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest: "9".repeat(64), expectedCurrentDigest: null, direct: true }))).toEqual({ ok: false, reason: "artifact_not_found" });
      const mine = await h.dynamicArtifact(project, "mine");
      expect(await h.clock.until(h.supervisor.publish({ projectId: project, digest: mine, expectedCurrentDigest: "e".repeat(64), direct: true }))).toMatchObject({ ok: false, reason: "release", error: { code: "stale_current" } });
      expect(h.world.created).toHaveLength(0);
      expect(h.releases.history(project)).toHaveLength(0);
    });
  });

  test("a static digest moves the pointer without a VM and retires the old dynamic instance", async () => {
    h = await harness();
    const { projectId, digest: dyn } = await liveProduction(h);
    const staticDigest = await h.staticArtifact(projectId, "static");
    h.approve(projectId, staticDigest);
    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: staticDigest, expectedCurrentDigest: dyn }));
    expect(outcome).toMatchObject({ ok: true, changed: true });
    expect(pointer(projectId)).toBe(staticDigest);
    expect(route(h, projectId)).toEqual({ ok: false, reason: "not_dynamic" });
    expect(h.world.sandboxes.size).toBe(0);
    expect(h.world.created).toHaveLength(1);
  });

  test("one unfinished rollout per project: a rollout row left behind refuses the next with rollout_in_progress", async () => {
    h = await harness();
    const project = h.project();
    const digest = await published(h, project, "v1");
    h.rollouts.begin({ id: "rol_stuck", projectId: project, kind: "publish", fromDigest: null, targetDigest: digest, envRevision: 0 });
    const outcome = await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }));
    expect(outcome).toEqual({ ok: false, reason: "rollout_in_progress" });
    expect(h.world.created).toHaveLength(0);
  });

  test("two publishes at once for one project are serialized in memory, not raced", async () => {
    h = await harness();
    const project = h.project();
    const a = await published(h, project, "a");
    const b = await published(h, project, "b");
    const first = h.supervisor.publish({ projectId: project, digest: a, expectedCurrentDigest: null });
    const second = h.supervisor.publish({ projectId: project, digest: b, expectedCurrentDigest: a });
    const [one, two] = await h.clock.until(Promise.all([first, second]));
    expect(one).toMatchObject({ ok: true });
    expect(two).toMatchObject({ ok: true, changed: true });
    expect(pointer(project)).toBe(b);
    expect(rolloutsOf(project).map((r) => r.status)).toEqual(["completed", "completed"]);
  });
});

describe("rollback", () => {
  test("goes through the same candidate and gate, and moves the pointer back only when it is healthy", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    const outcome = await h.clock.until(h.supervisor.rollback({ projectId, toDigest: v1, expectedCurrentDigest: v2 }));
    expect(outcome).toMatchObject({ ok: true, changed: true, release: { digest: v1 } });
    expect(route(h, projectId)).toMatchObject({ ok: true, liveDigest: v1 });
    expect(rolloutsOf(projectId)[0]).toMatchObject({ kind: "rollback", status: "completed" });
    expect(h.world.sandboxes.size).toBe(1);
  });

  test("a rollback target that fails its gate leaves the current release serving", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1", { health: { path: "/healthz", timeoutSeconds: 5 } });
    const v2 = await published(h, projectId, "v2", { health: { path: "/healthz", timeoutSeconds: 5 } });
    await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    h.world.onServed = (id) => h.world.setHealth(id, 500);
    const outcome = await h.clock.until(h.supervisor.rollback({ projectId, toDigest: v1, expectedCurrentDigest: v2 }));
    expect(outcome).toMatchObject({ ok: false, reason: "health_gate_failed" });
    expect(pointer(projectId)).toBe(v2);
    expect(route(h, projectId)).toMatchObject({ ok: true, liveDigest: v2 });
  });

  test("a digest that was never published cannot be rolled back to", async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h);
    const other = await published(h, projectId, "never-live");
    expect(await h.clock.until(h.supervisor.rollback({ projectId, toDigest: other, expectedCurrentDigest: digest }))).toMatchObject({ ok: false, reason: "release", error: { code: "digest_not_published" } });
  });
});

describe("environment", () => {
  test("applyEnv starts a candidate with the newest revision, swaps, and is a no-op when nothing changed", async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h, "v1", { env: { required: ["TOKEN"] } }).catch(async () => {
      const projectId = h.project();
      h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "first-token-value" }, unset: [] });
      const digest = await h.dynamicArtifact(projectId, "v1", { env: { required: ["TOKEN"] } });
      h.approve(projectId, digest);
      await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
      return { projectId, digest };
    });
    expect(h.world.serveCalls.at(-1)?.request.env).toMatchObject({ TOKEN: "first-token-value" });
    expect(await h.clock.until(h.supervisor.applyEnv({ projectId }))).toMatchObject({ ok: true, changed: false });
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "second-token-value" }, unset: [] });
    const { value, seen } = await watchRoute(h, projectId, h.supervisor.applyEnv({ projectId }));
    expect(value).toMatchObject({ ok: true, changed: false, release: { digest } }); // the digest did not change
    expect(seen.every((s) => s.ok)).toBe(true);
    expect(h.world.serveCalls.at(-1)?.request.env).toMatchObject({ TOKEN: "second-token-value" });
    expect(rolloutsOf(projectId)[0]).toMatchObject({ kind: "env_change", status: "completed", envRevision: 2 });
    expect(h.releases.history(projectId)).toHaveLength(1); // the pointer was not touched
    expect(h.world.sandboxes.size).toBe(1);
  });

  test("applyEnv refuses an environment that no longer satisfies the descriptor, and a failing candidate keeps the old env running", async () => {
    h = await harness();
    const projectId = h.project();
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "first-token-value" }, unset: [] });
    const digest = await h.dynamicArtifact(projectId, "v1", { env: { required: ["TOKEN"] }, health: { path: "/healthz", timeoutSeconds: 5 } });
    h.approve(projectId, digest);
    await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
    h.env.update(projectId, { scopes: ["production"], set: {}, unset: ["TOKEN"] });
    expect(await h.clock.until(h.supervisor.applyEnv({ projectId }))).toEqual({ ok: false, reason: "env_incomplete", missing: ["TOKEN"] });
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "broken-value" }, unset: [] });
    h.world.onServed = (id) => h.world.setHealth(id, 500);
    expect(await h.clock.until(h.supervisor.applyEnv({ projectId }))).toMatchObject({ ok: false, reason: "health_gate_failed" });
    expect(route(h, projectId)).toMatchObject({ ok: true });
    expect([...h.supervisor.status().instances].filter((i) => i.kind === "production" && i.status === "ready").map((i) => i.envRevision)).toEqual([1]);
  });

  test("environment revisions used by live instances and rollouts survive any number of updates", async () => {
    h = await harness();
    const projectId = h.project();
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "first-token-value" }, unset: [] });
    const digest = await h.dynamicArtifact(projectId, "v1", { env: { required: ["TOKEN"] } });
    h.approve(projectId, digest);
    await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
    for (let i = 0; i < 25; i++) h.env.update(projectId, { scopes: ["production"], set: { TOKEN: `token-number-${i}` }, unset: [] });
    // revision 1 is what the running instance and the last completed rollout use
    expect(h.env.values(projectId, "production", 1)).toEqual({ TOKEN: "first-token-value" });
    // once a newer rollout completes, revision 1 is released and pruned by the next update
    await h.clock.until(h.supervisor.applyEnv({ projectId }));
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "one-more-token" }, unset: [] });
    expect(() => h.env.values(projectId, "production", 1)).toThrow();
  });
});

describe("recycle", () => {
  test("production is replaced after 6 days 23 hours by a health-gated recycle rollout", { timeout: 20_000 }, async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h);
    const first = (route(h, projectId) as { instanceId: string }).instanceId;
    expect(h.world.created[0]?.resources.maxLifetimeSeconds).toBe(7 * 24 * 3600);
    await h.clock.advance(PRODUCTION_RECYCLE_AFTER_MS - 60_000);
    expect(h.instances.get(first)?.status).toBe("ready");
    expect(rolloutsOf(projectId)).toHaveLength(1);
    const { seen } = await watchRoute(h, projectId, h.clock.advance(120_000));
    await settle(h);
    expect(seen.every((s) => s.ok)).toBe(true);
    const second = (route(h, projectId) as { instanceId: string }).instanceId;
    expect(second).not.toBe(first);
    expect(h.instances.get(first)?.status).toBe("destroyed");
    expect(rolloutsOf(projectId)[0]).toMatchObject({ kind: "recycle", status: "completed", targetDigest: digest });
    expect(pointer(projectId)).toBe(digest);
  });

  test("a recycle that cannot run (runtime full) is retried later and the old instance keeps serving", { timeout: 20_000 }, async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    const other = await liveProduction(h); // a second production fills the runtime (2 of 2)
    const first = (route(h, projectId) as { instanceId: string }).instanceId;
    await h.clock.advance(PRODUCTION_RECYCLE_AFTER_MS + 1_000);
    await settle(h);
    expect(h.instances.get(first)?.status).toBe("ready");
    expect(rolloutsOf(projectId)).toHaveLength(1); // no candidate could start
    expect(route(h, other.projectId)).toMatchObject({ ok: true });
  });
});

describe("eviction", () => {
  test("a production rollout pauses the least recently used preview (any project) to make room", async () => {
    h = await harness();
    const live = await liveProduction(h, "v1");
    const other = h.project();
    const odigest = await h.dynamicArtifact(other, "p");
    const { previewId } = await startPreview(h, other, odigest);
    expect(h.supervisor.status().capacity.used).toBe(2);
    const v2 = await published(h, live.projectId, "v2");
    const outcome = await h.clock.until(h.supervisor.publish({ projectId: live.projectId, digest: v2, expectedCurrentDigest: live.digest }));
    expect(outcome).toMatchObject({ ok: true });
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toEqual({ ok: false, reason: "paused" });
    const evicted = h.instances.forPreview((await import("@manyforge/storage")).hashPreviewId(previewId))[0]!;
    expect(evicted.status).toBe("destroyed");
    expect(h.instances.events(evicted.id).map((e) => e.event)).toContain("evicted");
    // and it can be restarted once there is room
    expect(await h.supervisor.restartPreview(previewId)).toMatchObject({ ok: true, state: "starting" });
  });

  test("the least recently routed preview goes first", async () => {
    h = await harness({ config: { maxInstances: 3, maxMemoryMiB: 768 } });
    const live = await liveProduction(h, "v1");
    const p = h.project();
    const d = await h.dynamicArtifact(p, "p");
    const a = await startPreview(h, p, d);
    const b = await startPreview(h, p, d);
    h.supervisor.routeFor({ kind: "preview", previewId: a.previewId })!; // a is used after b started
    await h.clock.advance(1_000);
    (h.supervisor.routeFor({ kind: "preview", previewId: a.previewId }) as { release(): void }).release();
    const v2 = await published(h, live.projectId, "v2");
    await h.clock.until(h.supervisor.publish({ projectId: live.projectId, digest: v2, expectedCurrentDigest: live.digest }));
    expect(h.supervisor.routeFor({ kind: "preview", previewId: b.previewId })).toEqual({ ok: false, reason: "paused" });
    expect(h.supervisor.routeFor({ kind: "preview", previewId: a.previewId })).toMatchObject({ ok: true });
  });

  test("another project's production is never evicted: with nothing to pause the rollout is runtime_capacity and the pointer stays", async () => {
    h = await harness();
    const a = await liveProduction(h, "a1");
    const b = await liveProduction(h, "b1");
    const a2 = await published(h, a.projectId, "a2");
    const outcome = await h.clock.until(h.supervisor.publish({ projectId: a.projectId, digest: a2, expectedCurrentDigest: a.digest }));
    expect(outcome).toMatchObject({ ok: false, reason: "runtime_capacity", refusal: "instances" });
    expect(pointer(a.projectId)).toBe(a.digest);
    expect(route(h, a.projectId)).toMatchObject({ ok: true, liveDigest: a.digest });
    expect(route(h, b.projectId)).toMatchObject({ ok: true });
    expect(h.world.destroyed).toHaveLength(0);
    expect(rolloutsOf(a.projectId)).toHaveLength(1); // no rollout row for a refused admission
  });
});

describe("drain", () => {
  test("waits for in-flight requests (leases) before destroying the old instance, at most 30 s", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const lease = route(h, projectId) as { release(): void; instanceId: string };
    const v2 = await published(h, projectId, "v2");
    const outcome = h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 });
    await h.clock.advance(10_000);
    expect(pointer(projectId)).toBe(v2);
    expect(h.instances.get(lease.instanceId)?.status).toBe("draining");
    expect(h.world.sandboxes.size).toBe(2);
    lease.release();
    expect(await h.clock.until(outcome)).toMatchObject({ ok: true });
    expect(h.instances.get(lease.instanceId)?.status).toBe("destroyed");
  });

  test("a lease that is never released does not hold the old instance past 30 s", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const lease = route(h, projectId) as { instanceId: string };
    const v2 = await published(h, projectId, "v2");
    const started = h.clock.now();
    await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(h.instances.get(lease.instanceId)?.status).toBe("destroyed");
    expect(h.clock.now() - started).toBeLessThan(DRAIN_TIMEOUT_MS + 15_000);
  });
});
