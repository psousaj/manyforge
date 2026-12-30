/**
 * Changing a project's egress policy (ADR 0012, "Network egress"): the setting is read when a VM is created, so
 * `applyEgress` replaces a live production instance that has another policy through a health-gated `recycle` rollout,
 * a restarted preview gets the new policy, and the status always says what each live VM was created with.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { PREVIEW_STARTS_PER_WINDOW } from "./supervisor";
import { liveProduction, published, route, settle, startPreview, watchRoute } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

const OPEN = "public_internet" as const;
const set = (projectId: string, egress: "none" | "public_internet") => h.supervisor.setEgress({ projectId, egress, by: "admin_token" });
const apply = (projectId: string) => h.clock.until(h.supervisor.applyEgress({ projectId }));
/** The policy each live instance of the project was created with, by kind. */
const policies = (projectId: string, kind: "production" | "preview" = "production") =>
  h.supervisor.status().instances.filter((i) => i.projectId === projectId && i.kind === kind).map((i) => i.egress);
const networks = () => h.world.created.map((spec) => spec.network.mode);

describe("applying an egress change to the live production instance", () => {
  test("rolls the same digest into a fresh VM with the new network mode, with no failed request, both ways", async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h);
    expect(policies(projectId)).toEqual(["none"]);

    expect(set(projectId, OPEN)).toBe(true);
    // nothing changes by itself: the running VM keeps what it was created with, and the status says so
    expect(policies(projectId)).toEqual(["none"]);
    const opened = await watchRoute(h, projectId, h.supervisor.applyEgress({ projectId }));
    expect(opened.value).toMatchObject({ ok: true, rolloutId: expect.stringMatching(/^rol_/) });
    expect(opened.seen.filter((s) => !s.ok)).toEqual([]);
    expect(networks()).toEqual(["none", OPEN]);
    expect(policies(projectId)).toEqual([OPEN]);
    expect(h.world.sandboxes.size).toBe(1); // the old VM was drained and destroyed
    expect(h.rollouts.list(projectId)[0]).toMatchObject({ kind: "recycle", status: "completed", targetDigest: digest });
    expect(h.releases.current(projectId)?.digest).toBe(digest);

    expect(set(projectId, "none")).toBe(true);
    expect(await apply(projectId)).toMatchObject({ ok: true });
    expect(networks()).toEqual(["none", OPEN, "none"]);
    expect(policies(projectId)).toEqual(["none"]);
    expect(h.events.filter((e) => e.event === "egress_changed")).toMatchObject([
      { projectId, detail: OPEN, by: "admin_token" },
      { projectId, detail: "none", by: "admin_token" },
    ] as never);
  });

  test("the same value writes nothing and starts nothing", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    expect(set(projectId, "none")).toBe(false);
    const rollouts = h.rollouts.list(projectId).length;
    expect(await apply(projectId)).toMatchObject({ ok: true, changed: false, rolloutId: undefined });
    expect(h.rollouts.list(projectId)).toHaveLength(rollouts);
    expect(h.world.created).toHaveLength(1);
    expect(h.events.filter((e) => e.event === "egress_changed")).toEqual([]);
  });

  test("a failed rollout keeps the old instance with its old policy, visibly, and applying again retries", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    set(projectId, OPEN);
    expect(await apply(projectId)).toMatchObject({ ok: true });

    // closing access, and the candidate never becomes healthy: the live VM still has internet
    set(projectId, "none");
    h.world.onServed = (id) => h.world.setHealth(id, 500);
    expect(await apply(projectId)).toMatchObject({ ok: false, reason: "health_gate_failed" });
    expect(h.projectRuntime.egress(projectId)).toBe("none");
    expect(policies(projectId)).toEqual([OPEN]);
    expect(route(h, projectId)).toMatchObject({ ok: true });

    h.world.onServed = undefined;
    expect(set(projectId, "none")).toBe(false);
    expect(await apply(projectId)).toMatchObject({ ok: true, rolloutId: expect.stringMatching(/^rol_/) });
    expect(policies(projectId)).toEqual(["none"]);
  });

  test("nothing published, and a static release, need no rollout; the first instance gets the policy", async () => {
    h = await harness();
    const project = h.project();
    set(project, OPEN);
    expect(await apply(project)).toMatchObject({ ok: true, rolloutId: undefined });
    const site = await h.staticArtifact(project, "s");
    h.approve(project, site);
    await h.clock.until(h.supervisor.publish({ projectId: project, digest: site, expectedCurrentDigest: null }));
    expect(await apply(project)).toMatchObject({ ok: true, rolloutId: undefined });
    expect(h.world.created).toHaveLength(0);

    const app = await published(h, project, "v1");
    await h.clock.until(h.supervisor.publish({ projectId: project, digest: app, expectedCurrentDigest: site }));
    expect(networks()).toEqual([OPEN]);
  });

  test("a publish candidate already starting with the old policy does not stay live after the change resolves", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    h.world.onServed = (id) => {
      h.world.setHealth(id, undefined);
      h.clock.timer(2_000, () => h.world.setHealth(id, 200));
    };
    const publishing = h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 });
    for (let i = 0; i < 100 && h.world.created.length < 2; i++) await h.clock.advance(10);
    expect(networks()).toEqual(["none", "none"]);
    set(projectId, OPEN);
    const applying = h.supervisor.applyEgress({ projectId });
    const [published2, applied] = await h.clock.until(Promise.all([publishing, applying]));
    expect(published2).toMatchObject({ ok: true });
    expect(applied).toMatchObject({ ok: true, rolloutId: expect.stringMatching(/^rol_/) });
    expect(networks()).toEqual(["none", "none", OPEN]);
    expect(policies(projectId)).toEqual([OPEN]);
    expect(h.releases.current(projectId)?.digest).toBe(v2);
  });

  test("a VM being created while the policy changes (recovery after a restart) is replaced too", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    await h.clock.until(h.supervisor.close());
    h.restart();
    const create = h.world.runtime.create;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    Object.assign(h.world.runtime, {
      create: async (spec: Parameters<typeof create>[0]) => {
        if (!holding) {
          holding = true;
          await held;
        }
        return create(spec);
      },
    });
    const reconciling = h.supervisor.reconcile();
    for (let i = 0; i < 100 && !holding; i++) await h.clock.advance(10);
    expect(holding).toBe(true);
    set(projectId, OPEN);
    const applying = h.supervisor.applyEgress({ projectId });
    release();
    const [, applied] = await h.clock.until(Promise.all([reconciling, applying]));
    expect(applied).toMatchObject({ ok: true, rolloutId: expect.stringMatching(/^rol_/) });
    await settle(h);
    expect(policies(projectId)).toEqual([OPEN]);
    expect([...h.world.sandboxes.values()].map((s) => s.spec.network.mode)).toEqual([OPEN]);
  });

  test("a restart in the same VM keeps the old policy and says so; a crash loop's fresh VM takes the new one", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    set(projectId, OPEN);
    const crash = async () => {
      h.world.crash(h.world.running[0]!.id);
      await h.clock.advance(61_000);
    };
    await crash();
    expect(h.world.created).toHaveLength(1);
    expect(policies(projectId)).toEqual(["none"]);
    for (let i = 0; i < 4; i++) await crash();
    expect(networks()).toEqual(["none", OPEN]);
    expect(policies(projectId)).toEqual([OPEN]);
  });

  test("an old VM that could not be destroyed is reported until a retry confirms it gone", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    set(projectId, OPEN);
    expect(await apply(projectId)).toMatchObject({ ok: true });
    set(projectId, "none");
    const old = h.world.running[0]!.id;
    h.world.beforeDestroy = (id) => {
      h.world.failDestroy = id === old;
    };
    expect(await apply(projectId)).toMatchObject({ ok: true, cleanupPending: true });
    expect(h.supervisor.egressCleanupPending(projectId)).toBe(true);
    expect(h.supervisor.egressCleanupPendingProjects()).toEqual([projectId]);
    // asking again retries the destroy
    expect(await apply(projectId)).toMatchObject({ ok: true, rolloutId: undefined });
    expect(h.supervisor.egressCleanupPending(projectId)).toBe(true);
    h.world.beforeDestroy = undefined;
    h.world.failDestroy = false;
    expect(await apply(projectId)).toMatchObject({ ok: true });
    expect(h.supervisor.egressCleanupPending(projectId)).toBe(false);
    expect(h.supervisor.egressCleanupPendingProjects()).toEqual([]);
    expect(h.world.sandboxes.has(old)).toBe(false);
  });
});

describe("a destroy in flight", () => {
  /** Internet access is on, then turned off while the crash loop's destroy of that VM has not answered yet. */
  async function heldDestroy() {
    h = await harness();
    const { projectId } = await liveProduction(h);
    set(projectId, OPEN);
    expect(await apply(projectId)).toMatchObject({ ok: true });
    const old = h.world.running[0]!.id;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let destroying = false;
    h.world.beforeDestroy = async (id) => {
      if (id !== old) return;
      destroying = true;
      await held;
    };
    for (let i = 0; i < 5 && !destroying; i++) {
      h.world.crash(old);
      await h.clock.advance(61_000);
    }
    expect(destroying).toBe(true);
    set(projectId, "none");
    // no instance claims that VM any more, and it may still be running with internet
    expect(policies(projectId)).toEqual([undefined]);
    expect(h.supervisor.egressCleanupPending(projectId)).toBe(true);
    expect(h.supervisor.status().capacity).toMatchObject({ used: 1, memoryMiB: 256 });
    let answered = false;
    const applying = h.supervisor.applyEgress({ projectId }).then((outcome) => ((answered = true), outcome));
    await h.clock.advance(5_000);
    expect(answered).toBe(false);
    return { projectId, old, release, applying };
  }

  test("is waited for by applyEgress, and nothing is left when it succeeds", async () => {
    const { projectId, old, release, applying } = await heldDestroy();
    release();
    expect(await h.clock.until(applying)).toMatchObject({ ok: true });
    await settle(h);
    expect(h.supervisor.egressCleanupPending(projectId)).toBe(false);
    expect(h.world.sandboxes.has(old)).toBe(false);
    expect([...h.world.sandboxes.values()].map((s) => s.spec.network.mode)).toEqual(["none"]);
    expect(policies(projectId)).toEqual(["none"]);
  });

  test("is reported as cleanup pending when it then fails", async () => {
    const { projectId, old, release, applying } = await heldDestroy();
    h.world.failDestroy = true;
    release();
    expect(await h.clock.until(applying)).toMatchObject({ ok: true });
    expect(h.supervisor.egressCleanupPending(projectId)).toBe(true);
    expect(h.world.sandboxes.has(old)).toBe(true);
    h.world.failDestroy = false;
    await h.clock.advance(120_000);
    await settle(h);
    expect(h.supervisor.egressCleanupPending(projectId)).toBe(false);
  });
});

describe("what a replacement keeps, and what ends it", () => {
  test("the live env revision, not a newer one stored without applying", async () => {
    h = await harness();
    const projectId = h.project();
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "first-token-value" }, unset: [] });
    const digest = await published(h, projectId, "v1");
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: true });
    await settle(h);
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "second-token-value" }, unset: [] });
    set(projectId, OPEN);
    expect(await apply(projectId)).toMatchObject({ ok: true, rolloutId: expect.stringMatching(/^rol_/) });
    expect(h.world.serveCalls.map((call) => call.request.env?.TOKEN)).toEqual(["first-token-value", "first-token-value"]);
    expect(h.supervisor.status().instances.map((i) => [i.envRevision, i.egress])).toEqual([[1, OPEN]]);
  });

  test("the app database's address, in both network modes", async () => {
    const gate = "10.250.47.2";
    const managed = { values: { DATABASE_URL: `postgres://u:password-value@${gate}:5432/db` }, extraSecrets: {}, privateAddresses: [gate] };
    h = await harness({ managed: { forScope: () => managed } });
    const { projectId } = await liveProduction(h);
    for (const egress of [OPEN, "none"] as const) {
      set(projectId, egress);
      expect(await apply(projectId)).toMatchObject({ ok: true });
    }
    expect(h.world.created.map((spec) => spec.network)).toEqual([
      { mode: "none", privateAddresses: [gate] },
      { mode: OPEN, privateAddresses: [gate] },
      { mode: "none", privateAddresses: [gate] },
    ]);
  });

  test("a project deletion racing the apply leaves no VM, whichever came first", async () => {
    for (const first of ["apply", "delete"] as const) {
      await h?.cleanup();
      h = await harness();
      const { projectId } = await liveProduction(h);
      set(projectId, OPEN);
      let applying: ReturnType<Harness["supervisor"]["applyEgress"]>;
      let deleting: Promise<boolean>;
      if (first === "apply") {
        applying = h.supervisor.applyEgress({ projectId });
        for (let i = 0; i < 100 && h.world.created.length < 2; i++) await h.clock.advance(10);
        deleting = h.supervisor.retireProject(projectId);
      } else {
        deleting = h.supervisor.retireProject(projectId);
        applying = h.supervisor.applyEgress({ projectId });
      }
      const [, gone] = await h.clock.until(Promise.all([applying, deleting]));
      await settle(h);
      expect([first, gone, h.world.sandboxes.size, h.supervisor.status().instances.length]).toEqual([first, true, 0, 0]);
      expect(h.world.created.length).toBe(first === "apply" ? 2 : 1);
    }
  });

  test("after a restart of ManyForge every VM it brings back has the stored policy", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    set(projectId, OPEN); // stored, never applied
    await h.clock.until(h.supervisor.close());
    h.restart();
    await h.clock.until(h.supervisor.reconcile());
    expect(policies(projectId)).toEqual([OPEN]);
    expect([...h.world.sandboxes.values()].map((s) => s.spec.network.mode)).toEqual([OPEN]);
  });
});

describe("previews and the egress policy", () => {
  test("a running preview keeps its policy; restarting it starts a new instance with the new one", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId } = await startPreview(h, project, digest);
    set(project, OPEN);
    expect(await apply(project)).toMatchObject({ ok: true, rolloutId: undefined });
    expect(policies(project, "preview")).toEqual(["none"]);

    const restarted = await h.clock.until(h.supervisor.restartPreview(previewId));
    expect(restarted).toMatchObject({ ok: true, state: "starting" });
    await settle(h);
    expect(networks()).toEqual(["none", OPEN]);
    expect(policies(project, "preview")).toEqual([OPEN]);
    expect(h.world.sandboxes.size).toBe(1);

    // same policy: nothing to replace
    expect(await h.clock.until(h.supervisor.restartPreview(previewId))).toMatchObject({ ok: true, state: "already" });
    expect(h.world.created).toHaveLength(2);
  });

  test("a restart with no room for the new instance leaves the running preview as it is", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId } = await startPreview(h, project, digest);
    set(project, OPEN);
    h.world.hostMemAvailableMiB = 100;
    expect(await h.clock.until(h.supervisor.restartPreview(previewId))).toMatchObject({ ok: false, reason: "runtime_capacity", refusal: "memory_floor" });
    expect(policies(project, "preview")).toEqual(["none"]);
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true });
    expect(h.world.created).toHaveLength(1);
  });

  test("a restart that would be refused leaves the running preview as it is", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId } = await startPreview(h, project, digest);
    for (let i = 1; i < PREVIEW_STARTS_PER_WINDOW; i++) {
      set(project, i % 2 === 1 ? OPEN : "none");
      expect(await h.clock.until(h.supervisor.restartPreview(previewId))).toMatchObject({ ok: true, state: "starting" });
      await settle(h);
    }
    const before = policies(project, "preview");
    set(project, before[0] === OPEN ? "none" : OPEN);
    expect(await h.clock.until(h.supervisor.restartPreview(previewId))).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(policies(project, "preview")).toEqual(before);
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true });
  });
});
