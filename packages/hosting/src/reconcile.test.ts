import { afterEach, describe, expect, test } from "bun:test";
import { hashPreviewId } from "@manyforge/storage";
import { liveProduction, published, route, settle, startPreview } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";

let h: Harness;
afterEach(() => h.cleanup());

const pointer = (projectId: string) => h.releases.current(projectId)?.digest;

/** A controller crash: the old supervisor is dropped without a word, its VMs die with it. */
async function crash(keepVms = false) {
  await h.supervisor.close();
  if (!keepVms) h.world.sandboxes.clear();
}

describe("reconciliation after a restart", () => {
  test("known pending production cleanup does not prevent the preview credential scope from retrying", async () => {
    let blockedProject = "";
    const attempts: string[] = [];
    h = await harness({
      config: { maxInstances: 3, maxMemoryMiB: 768 },
      afterCleanupPump: async () => {
        const supervisor = h.supervisor;
        try {
          await supervisor.withCredentialMaintenance(blockedProject, "production", async () => {
            attempts.push("blocked-production");
          });
        } catch {
          // This scope remains ineligible until its known guest is confirmed absent.
        }
        await supervisor.withCredentialMaintenance(blockedProject, "preview", async () => {
          attempts.push("safe-preview-scope");
        });
      },
    });
    blockedProject = h.project();
    const digest = await h.dynamicArtifact(blockedProject, "cleanup-blocked-production");
    h.approve(blockedProject, digest);
    expect((await h.clock.until(h.supervisor.publish({
      projectId: blockedProject,
      digest,
      expectedCurrentDigest: null,
    }))).ok).toBe(true);
    const next = await h.dynamicArtifact(blockedProject, "cleanup-next-production");
    h.approve(blockedProject, next);
    attempts.length = 0;
    h.world.failDestroy = true;

    expect(await h.clock.until(h.supervisor.publish({
      projectId: blockedProject,
      digest: next,
      expectedCurrentDigest: digest,
    }))).toMatchObject({ ok: true, cleanupPending: true });
    await h.clock.advance(60_000);
    await settle(h);

    expect(attempts).toContain("safe-preview-scope");
    expect(attempts).not.toContain("blocked-production");
  });

  test("a known startup leftover blocks its recorded scope but not the other scope", async () => {
    let projectId = "";
    const allowed: string[] = [];
    h = await harness({
      afterCleanupPump: async () => {
        try {
          await h.supervisor.withCredentialMaintenance(projectId, "production", async () => {
            allowed.push("production");
          });
        } catch {
          // The captured production leftover remains unconfirmed.
        }
        try {
          await h.supervisor.withCredentialMaintenance(projectId, "preview", async () => {
            allowed.push("preview");
          });
        } catch {
          // Kept separate so a production cleanup failure cannot hide preview eligibility.
        }
      },
    });
    const production = await liveProduction(h, "known-startup-leftover");
    projectId = production.projectId;
    allowed.length = 0;
    await crash(true);
    const supervisor = h.restart();
    h.world.failDestroy = true;

    await expect(supervisor.reconcile()).rejects.toThrow("runtime leftovers could not be confirmed absent");
    supervisor.kick(projectId);
    await settle(h);

    expect(allowed).toContain("preview");
    expect(allowed).not.toContain("production");
  });

  test("does not treat leftover-sandbox list failure as an empty runtime", async () => {
    h = await harness();
    await liveProduction(h, "list-failure");
    await crash(true);
    const supervisor = h.restart();
    h.world.runtime.list = async () => { throw new Error("list unavailable"); };

    await expect(supervisor.reconcile()).rejects.toThrow("could not be confirmed absent");
  });

  test("does not count a rejected leftover destruction as confirmed cleanup", async () => {
    h = await harness();
    await liveProduction(h, "destroy-failure");
    await crash(true);
    const supervisor = h.restart();
    h.world.runtime.destroy = async () => { throw new Error("destroy unconfirmed"); };

    await expect(supervisor.reconcile()).rejects.toThrow("could not be confirmed absent");
  });

  test("a startup cleanup retry never destroys a guest started by the current controller", async () => {
    h = await harness({ config: { maxInstances: 3 } });
    const oldProject = h.project();
    const oldDigest = await h.dynamicArtifact(oldProject, "captured-old-runtime");
    await startPreview(h, oldProject, oldDigest);
    await crash(true);
    const supervisor = h.restart();
    h.world.failDestroy = true;

    await expect(supervisor.reconcile()).rejects.toThrow("could not be confirmed absent");

    const currentProject = h.project();
    const currentDigest = await h.dynamicArtifact(currentProject, "current-controller-runtime");
    const currentPreview = await startPreview(h, currentProject, currentDigest);
    await settle(h);
    const currentRoute = supervisor.routeFor({ kind: "preview", previewId: currentPreview.previewId });
    if (!currentRoute.ok) throw new Error("current-controller preview did not start");
    const currentSandbox = [...h.world.sandboxes.values()].find(
      (sandbox) => sandbox.spec.owner.deploymentId === currentRoute.instanceId,
    );
    if (currentSandbox === undefined) throw new Error("current-controller sandbox missing");

    h.world.failDestroy = false;
    supervisor.kick(oldProject);
    await settle(h);

    expect(h.world.sandboxes.has(currentSandbox.id)).toBe(true);
    expect(supervisor.routeFor({ kind: "preview", previewId: currentPreview.previewId })).toMatchObject({ ok: true });
  });

  test("waits for a pending managed credential intent before starting production", async () => {
    let ready = true;
    const managed = {
      hasIntent: () => true,
      forScope: () => ready
        ? { values: { DATABASE_URL: "postgres://managed" }, version: 1, extraSecrets: {}, privateAddresses: [] }
        : undefined,
    };
    h = await harness({ managed });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "db", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect((await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).ok).toBe(true);
    await crash();
    const supervisor = h.restart();
    const previous = h.world.serveCalls.length;
    ready = false;
    let finish!: (outcome: "ready") => void;
    const credentialsReady = new Promise<"ready">((resolve) => (finish = resolve));
    const reconciling = supervisor.reconcile({ managedCredentialsReady: credentialsReady });
    await h.clock.settle();
    expect(h.world.serveCalls).toHaveLength(previous);
    ready = true;
    finish("ready");
    await h.clock.until(reconciling);
    expect(h.world.serveCalls).toHaveLength(previous + 1);
  });

  test("recovers an accepted preview intent even when its first instance never became ready", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "first-attempt");
    const preview = h.approve(projectId, digest, 3 * 24 * 60 * 60 * 1000);
    const resolved = h.previews.resolve(preview.previewId)!;
    const hash = hashPreviewId(preview.previewId);
    const originalDeadline = h.clock.now() + 24 * 60 * 60 * 1000;
    expect(h.previewIntents.acceptPreviewIntent({
      previewGenerationId: resolved.generationId,
      previewIdHash: hash,
      projectId,
      digest,
      instanceDeadline: originalDeadline,
    })).toBe(true);
    h.instances.create({
      id: "rin_accepted_not_ready",
      projectId,
      kind: "preview",
      digest,
      previewIdHash: hash,
      previewGenerationId: resolved.generationId,
      envRevision: 0,
      expiresAt: originalDeadline,
    });
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);
    expect(h.instances.lostPreviews()).toHaveLength(0);
    await h.clock.advance(60 * 60 * 1000);
    await crash();
    const supervisor = h.restart();

    const report = await h.clock.until(supervisor.reconcile());

    expect(h.world.serveCalls.at(-1)?.request.argv[2]).toContain("server/entry.mjs");
    expect(report.previewsRecreated).toContain(hash);
    expect(supervisor.stateOf({ kind: "preview", previewId: preview.previewId })).toBe("ready");
    expect(supervisor.status().instances.filter((instance) => instance.kind === "preview")[0]?.expiresAt)
      .toBe(originalDeadline);
  });

  test("preview recovery consumes the later explicit-restart deadline without shortening or revising it", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "later-explicit-restart-deadline");
    const preview = h.approve(projectId, digest, 3 * 24 * 60 * 60 * 1000);
    const resolved = h.previews.resolve(preview.previewId)!;
    const originalDeadline = h.clock.now() + 24 * 60 * 60 * 1000;
    expect(h.previewIntents.acceptPreviewIntent({
      previewGenerationId: resolved.generationId,
      previewIdHash: hashPreviewId(preview.previewId),
      projectId,
      digest,
      instanceDeadline: originalDeadline,
    })).toBe(true);
    expect(h.previewIntents.replaceIntentDeadlineOnExplicitRestart(resolved.generationId, h.clock.now() + 36 * 60 * 60 * 1000)).toBe(true);
    const restartedIntent = h.previewIntents.previewIntents(projectId)[0]!;

    await crash();
    const supervisor = h.restart();
    await h.clock.until(supervisor.reconcile());

    expect(h.previewIntents.previewIntents(projectId)[0]).toEqual(restartedIntent);
    expect(h.instances.list(projectId, { kind: "preview", limit: 5 })[0]?.expiresAt).toBe(restartedIntent.instanceDeadline);
  });

  test("a generation deleted during credential readiness wait is isolated from another preview recovery", async () => {
    let platform: "pending" | "ready" = "pending";
    const managed = {
      hasIntent: () => true,
      readiness: () => platform,
      forScope: () => ({ values: { DATABASE_URL: "postgres://managed" }, version: 1, extraSecrets: {}, privateAddresses: [] }),
    };
    h = await harness({ managed });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "two-previews", { env: { required: ["DATABASE_URL"] } });
    const removed = h.approve(projectId, digest);
    const kept = h.approve(projectId, digest);
    for (const preview of [removed, kept]) {
      expect(await h.supervisor.previewCreated({ previewId: preview.previewId, projectId, digest, expiresAt: preview.expiresAt }))
        .toMatchObject({ ok: true, state: "starting" });
    }
    await h.clock.settle();
    expect(h.world.created).toHaveLength(0);

    let finish!: (state: "ready") => void;
    const ready = new Promise<"ready">((resolve) => (finish = resolve));
    const reconciling = h.supervisor.reconcile({ managedCredentialsReady: ready });
    await h.clock.settle();
    const removedGeneration = h.previews.resolve(removed.previewId)!.generationId;
    await h.supervisor.previewDeleted(removed.previewId, removedGeneration);
    h.previews.delete(removed.previewId);
    platform = "ready";
    finish("ready");

    const report = await h.clock.until(reconciling);
    await h.clock.until(h.supervisor.idle());

    expect(report.previewsRecreated).toEqual([hashPreviewId(kept.previewId)]);
    expect(h.supervisor.stateOf({ kind: "preview", previewId: removed.previewId })).toBe("unknown");
    expect(h.supervisor.stateOf({ kind: "preview", previewId: kept.previewId })).toBe("ready");
  });

  test("a kick during an in-flight production pass re-runs the pass from the current pointer", async () => {
    h = await harness();
    const projectId = h.project();
    const first = await h.dynamicArtifact(projectId, "pump-first");
    const second = await h.dynamicArtifact(projectId, "pump-second");
    h.approve(projectId, first);
    h.approve(projectId, second);
    expect(h.releases.publish({ projectId, digest: first, expectedCurrentDigest: null })).toMatchObject({ ok: true });
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    let firstCreate = true;
    h.world.beforeCreate = async () => {
      if (!firstCreate) return;
      firstCreate = false;
      enter();
      await held;
    };

    h.supervisor.kick(projectId);
    await entered;
    expect(h.releases.publish({ projectId, digest: second, expectedCurrentDigest: first })).toMatchObject({ ok: true });
    h.supervisor.kick(projectId);
    release();
    await h.clock.until(h.supervisor.idle());

    expect(h.releases.current(projectId)?.digest).toBe(second);
    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true, liveDigest: second });
    expect(h.instances.list(projectId, { kind: "production", limit: 1 })[0]?.digest).toBe(second);
  });

  test("late insufficient capacity blocks managed recovery but permits unrelated workload recovery", async () => {
    const projectsWithIntent = new Set<string>();
    const managed = {
      hasIntent: (projectId: string) => projectsWithIntent.has(projectId),
      forScope: (projectId: string) => projectsWithIntent.has(projectId)
        ? { values: { DATABASE_URL: "postgres://previously-ready" }, version: 7, extraSecrets: {}, privateAddresses: [] }
        : undefined,
    };
    h = await harness({ managed });
    const databaseProject = h.project();
    const staticProject = h.project();
    projectsWithIntent.add(databaseProject);
    const databaseDigest = await h.dynamicArtifact(databaseProject, "db", { env: { required: ["DATABASE_URL"] } });
    const staticDigest = await h.dynamicArtifact(staticProject, "static-runtime", { env: { required: ["TOKEN"] } });
    h.env.update(staticProject, { scopes: ["production"], set: { TOKEN: "static-workload" }, unset: [] });
    for (const [projectId, digest] of [[databaseProject, databaseDigest], [staticProject, staticDigest]] as const) {
      h.approve(projectId, digest);
      expect((await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).ok).toBe(true);
    }
    await crash();
    const supervisor = h.restart();
    const before = h.world.serveCalls.length;

    const report = await h.clock.until(supervisor.reconcile({
      managedCredentialsReady: Promise.resolve("unavailable"),
    }));

    expect(h.world.serveCalls).toHaveLength(before + 1);
    expect(h.world.serveCalls.at(-1)?.request.env?.TOKEN).toBe("static-workload");
    expect(supervisor.routeFor({ kind: "site", projectId: databaseProject })).toMatchObject({ ok: false });
    expect(report.productionRecreated).toEqual([staticProject]);
  });

  test("late insufficient capacity pauses lost previews without dropping their credential-waiting intent", async () => {
    const managed = {
      hasIntent: () => true,
      forScope: () => ({ values: { DATABASE_URL: "postgres://previously-ready" }, version: 4, extraSecrets: {}, privateAddresses: [] }),
    };
    h = await harness({ managed });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "preview-db", { env: { required: ["DATABASE_URL"] } });
    const preview = await startPreview(h, projectId, digest);
    const hash = hashPreviewId(preview.previewId);
    await crash();
    const supervisor = h.restart();
    const createdBeforeRecovery = h.world.created.length;

    const report = await h.clock.until(supervisor.reconcile({ managedCredentialsReady: Promise.resolve("unavailable") }));

    expect(h.world.created).toHaveLength(createdBeforeRecovery);
    expect(report.previewsPaused).toContain(hash);
    expect(h.previewIntents.previewIntents(projectId)).toMatchObject([
      { previewIdHash: hash, projectId, digest, instanceDeadline: preview.expiresAt },
    ]);
  });

  test("cancelled readiness starts no database-dependent recovery", async () => {
    const managed = {
      hasIntent: () => true,
      forScope: () => ({ values: { DATABASE_URL: "postgres://previously-ready" }, version: 1, extraSecrets: {}, privateAddresses: [] }),
    };
    h = await harness({ managed });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "db", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
    await crash();
    const supervisor = h.restart();
    const before = h.world.serveCalls.length;

    await h.clock.until(supervisor.reconcile({ managedCredentialsReady: Promise.resolve("cancelled") }));

    expect(h.world.serveCalls).toHaveLength(before);
    expect(supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: false });
  });

  test("a rejected readiness/reconciliation handoff fails closed as unavailable", async () => {
    const managed = {
      hasIntent: () => true,
      forScope: () => ({ values: { DATABASE_URL: "postgres://previously-ready" }, version: 1, extraSecrets: {}, privateAddresses: [] }),
    };
    h = await harness({ managed });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "db", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
    await crash();
    const supervisor = h.restart();
    const before = h.world.serveCalls.length;

    const report = await h.clock.until(supervisor.reconcile({
      managedCredentialsReady: Promise.reject(new Error("provisioner reconcile failed")),
    }));

    expect(report.productionFailed).toEqual([projectId]);
    expect(h.world.serveCalls).toHaveLength(before);
    expect(supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: false });
  });

  test("delayed managed recovery discards a release superseded while it waited", async () => {
    let credentialsAvailable = true;
    const managed = {
      hasIntent: () => true,
      forScope: () => credentialsAvailable
        ? { values: { DATABASE_URL: "postgres://managed" }, version: 1, extraSecrets: {}, privateAddresses: [] }
        : undefined,
    };
    h = await harness({ managed });
    const projectId = h.project();
    const first = await h.dynamicArtifact(projectId, "first", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, first);
    await h.clock.until(h.supervisor.publish({ projectId, digest: first, expectedCurrentDigest: null }));
    await crash();
    const supervisor = h.restart();
    credentialsAvailable = false;
    let finish!: (outcome: "ready") => void;
    const readiness = new Promise<"ready">((resolve) => (finish = resolve));
    const reconciling = supervisor.reconcile({ managedCredentialsReady: readiness });
    await h.clock.settle();

    credentialsAvailable = true;
    const second = await h.dynamicArtifact(projectId, "second", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, second);
    expect(h.releases.publish({ projectId, digest: second, expectedCurrentDigest: first })).toMatchObject({ ok: true });
    const servedAfterPublish = h.world.serveCalls.length;
    finish("ready");
    await h.clock.until(reconciling);

    expect(h.releases.current(projectId)?.digest).toBe(second);
    expect(h.world.serveCalls).toHaveLength(servedAfterPublish + 1);
    expect(h.instances.list(projectId, { kind: "production", limit: 1 })[0]?.digest).toBe(second);
    expect((await h.clock.until(supervisor.publish({ projectId, digest: second, expectedCurrentDigest: second }))).ok).toBe(true);
    expect(supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true, liveDigest: second });
  });

  test("credential-dependent recovery does not block unrelated hosting reconciliation", async () => {
    h = await harness();
    const credentialProject = h.project();
    const unrelatedProject = h.project();
    h.env.update(credentialProject, { scopes: ["production"], set: { DATABASE_URL: "postgres://db" }, unset: [] });
    h.env.update(unrelatedProject, { scopes: ["production"], set: { TOKEN: "token" }, unset: [] });
    for (const projectId of [credentialProject, unrelatedProject]) {
      const digest = await h.dynamicArtifact(
        projectId,
        "v1",
        projectId === credentialProject ? { env: { required: ["DATABASE_URL"] } } : { env: { required: ["TOKEN"] } },
      );
      h.approve(projectId, digest);
      expect((await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).ok).toBe(true);
    }
    await crash();
    const supervisor = h.restart();
    const previousServeCalls = h.world.serveCalls.length;
    let release!: (outcome: "ready") => void;
    const credentials = new Promise<"ready">((resolve) => (release = resolve));

    const reconciling = supervisor.reconcile({ managedCredentialsReady: credentials });
    await h.clock.settle();

    expect(h.world.serveCalls).toHaveLength(previousServeCalls + 1);
    release("ready");
    await h.clock.until(reconciling);
    expect(supervisor.status().instances.filter((instance) => instance.status === "ready")).toHaveLength(2);
  });

  test("every unfinished instance is lost, production is recreated from SQLite with the env revision of its last completed rollout", async () => {
    h = await harness();
    const projectId = h.project();
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "token-at-rollout" }, unset: [] });
    const digest = await h.dynamicArtifact(projectId, "v1", { env: { required: ["TOKEN"] } });
    h.approve(projectId, digest);
    await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }));
    h.env.update(projectId, { scopes: ["production"], set: { TOKEN: "newer-token-not-applied" }, unset: [] }); // revision 2, never applied
    const before = h.supervisor.status().instances.map((i) => i.id);
    await crash();

    const supervisor = h.restart();
    const report = await h.clock.until(supervisor.reconcile());
    expect(report).toMatchObject({ instancesLost: 1, productionRecreated: [projectId], productionFailed: [], rolloutsInterrupted: 0 });
    for (const id of before) expect(h.instances.get(id)?.status).toBe("lost");
    expect(h.world.serveCalls.at(-1)?.request.env).toMatchObject({ TOKEN: "token-at-rollout" }); // revision 1, not 2
    const now = supervisor.routeFor({ kind: "site", projectId });
    expect(now).toMatchObject({ ok: true, liveDigest: digest });
    expect(pointer(projectId)).toBe(digest);
    expect(supervisor.status().reconciled).toBe(true);
    // the recreated instance is a new one (instances are never resumed)
    expect((now as { instanceId: string }).instanceId).not.toBe(before[0]);
  });

  test("while it reconciles, production answers starting rather than unknown", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    await crash();
    const supervisor = h.restart();
    expect(supervisor.routeFor({ kind: "site", projectId })).toEqual({ ok: false, reason: "unavailable" }); // before reconcile
    const running = supervisor.reconcile();
    expect(supervisor.routeFor({ kind: "site", projectId })).toEqual({ ok: false, reason: "starting" });
    await h.clock.until(running);
    expect(supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true });
  });

  test("an interrupted rollout never moves the pointer: it fails as interrupted and the old release is recreated", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    // the controller dies after the rollout started and its candidate row was written, before any switch
    h.rollouts.begin({ id: "rol_dead", projectId, kind: "publish", fromDigest: v1, targetDigest: v2, envRevision: 0 });
    h.instances.create({ id: "rin_deadcandidate", projectId, kind: "production", digest: v2, envRevision: 0, expiresAt: h.clock.now() + 1_000_000 });
    h.rollouts.attachCandidate("rol_dead", "rin_deadcandidate");
    await crash();

    const supervisor = h.restart();
    const report = await h.clock.until(supervisor.reconcile());
    expect(report).toMatchObject({ rolloutsInterrupted: 1, rolloutsCompleted: 0 });
    expect(h.rollouts.get("rol_dead")).toMatchObject({ status: "failed", failureReason: "interrupted" });
    expect(h.events.filter((event) => event.event === "rollout_finished" && event.rolloutId === "rol_dead")).toEqual([
      { event: "rollout_finished", projectId, rolloutId: "rol_dead", outcome: "failed" },
    ]);
    expect(h.instances.get("rin_deadcandidate")?.status).toBe("lost");
    expect(pointer(projectId)).toBe(v1);
    expect(supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true, liveDigest: v1 });
    expect(h.releases.history(projectId)).toHaveLength(1);
    // and a new rollout for the project is possible again
    expect(await h.clock.until(supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }))).toMatchObject({ ok: true });
  });

  test("a rollout that had switched is completed, and production is recreated for the digest it moved to", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    // the controller dies right after the switch transaction (pointer moved, rollout switched), before promotion
    h.rollouts.begin({ id: "rol_switched", projectId, kind: "publish", fromDigest: v1, targetDigest: v2, envRevision: 0 });
    h.rollouts.markCandidateReady("rol_switched");
    h.rollouts.switch("rol_switched", (tx) => h.releases.publishIn(tx, { projectId, digest: v2, expectedCurrentDigest: v1 }));
    await crash();

    const supervisor = h.restart();
    const report = await h.clock.until(supervisor.reconcile());
    expect(report).toMatchObject({ rolloutsCompleted: 1, rolloutsInterrupted: 0 });
    expect(h.rollouts.get("rol_switched")?.status).toBe("completed");
    expect(h.events.filter((event) => event.event === "rollout_finished" && event.rolloutId === "rol_switched")).toEqual([
      { event: "rollout_finished", projectId, rolloutId: "rol_switched", outcome: "completed" },
    ]);
    expect(pointer(projectId)).toBe(v2);
    expect(supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true, liveDigest: v2 });
  });

  test("production first, one project at a time; then the previews that were ready, newest first, as many as fit; the rest are paused", async () => {
    h = await harness({ config: { maxInstances: 4, maxMemoryMiB: 1024 } });
    const live = await liveProduction(h);
    const p = h.project();
    const d = await h.dynamicArtifact(p, "p");
    const oldest = await startPreview(h, p, d);
    await h.clock.advance(1_000);
    const middle = await startPreview(h, p, d);
    await h.clock.advance(1_000);
    const newest = await startPreview(h, p, d);
    expect(h.supervisor.status().capacity.used).toBe(4);
    await crash();

    const supervisor = h.restart({ maxInstances: 2, maxMemoryMiB: 512 });
    const order: string[] = [];
    const created = h.world.created.length;
    const report = await h.clock.until(supervisor.reconcile());
    // production plus the newest preview fit
    expect(report.productionRecreated).toEqual([live.projectId]);
    expect(report.previewsRecreated).toEqual([hashPreviewId(newest.previewId)]);
    expect([...report.previewsPaused].sort()).toEqual([hashPreviewId(oldest.previewId), hashPreviewId(middle.previewId)].sort());
    expect(h.world.created.length - created).toBe(2);
    order.push(h.world.created[created]!.owner.projectId, h.world.created[created + 1]!.owner.projectId);
    expect(order).toEqual([live.projectId, p]); // production was created first
    expect(supervisor.routeFor({ kind: "preview", previewId: newest.previewId })).toMatchObject({ ok: true });
    expect(supervisor.routeFor({ kind: "preview", previewId: middle.previewId })).toEqual({ ok: false, reason: "paused" });
    expect(supervisor.routeFor({ kind: "preview", previewId: oldest.previewId })).toEqual({ ok: false, reason: "paused" });
    // a paused preview can come back through restart_preview once there is room
    await supervisor.previewDeleted(newest.previewId);
    expect(await supervisor.restartPreview(middle.previewId)).toMatchObject({ ok: true, state: "starting" });
  });

  test("with one slot, production is recreated before a formerly-ready preview and the preview remains paused", async () => {
    h = await harness({ config: { maxInstances: 2, maxMemoryMiB: 512 } });
    const production = await liveProduction(h);
    const preview = await startPreview(h, production.projectId, production.digest);
    await crash();

    const supervisor = h.restart({ maxInstances: 1, maxMemoryMiB: 256 });
    const report = await h.clock.until(supervisor.reconcile());

    expect(report.productionRecreated).toEqual([production.projectId]);
    expect(report.previewsRecreated).toEqual([]);
    expect(report.previewsPaused).toEqual([hashPreviewId(preview.previewId)]);
    expect(supervisor.routeFor({ kind: "site", projectId: production.projectId })).toMatchObject({ ok: true, liveDigest: production.digest });
    expect(supervisor.routeFor({ kind: "preview", previewId: preview.previewId })).toEqual({ ok: false, reason: "paused" });
    expect(supervisor.status().capacity.used).toBe(1);
  });

  test("capacity-refused production stays ahead of previews and retries when host capacity returns", async () => {
    h = await harness({ config: { maxInstances: 2, maxMemoryMiB: 512 } });
    const production = await liveProduction(h);
    const preview = await startPreview(h, production.projectId, production.digest);
    await crash();

    const supervisor = h.restart({ maxInstances: 2, maxMemoryMiB: 512 });
    const createdBeforeRetry = h.world.created.length;
    h.world.hostFreeDiskBytes = 1024 * 1024;
    await h.clock.until(supervisor.reconcile());

    expect(supervisor.routeFor({ kind: "site", projectId: production.projectId })).toEqual({ ok: false, reason: "unavailable" });
    expect(supervisor.routeFor({ kind: "preview", previewId: preview.previewId })).toEqual({ ok: false, reason: "paused" });
    expect(h.world.created).toHaveLength(createdBeforeRetry);

    h.world.hostFreeDiskBytes = 50 * 1024 ** 3;
    await h.clock.advance(60_000);
    await h.clock.until(supervisor.converge(production.projectId));

    const site = supervisor.routeFor({ kind: "site", projectId: production.projectId });
    expect(site).toMatchObject({
      ok: true,
      liveDigest: production.digest,
    });
    const retried = h.world.created.slice(createdBeforeRetry);
    const previewInstance = supervisor.status().instances.find((instance) => instance.kind === "preview");
    expect(retried).toHaveLength(2);
    expect(retried[0]?.owner.deploymentId).toBe(site.ok ? site.instanceId : undefined);
    expect(retried[1]?.owner.deploymentId).toBe(previewInstance?.id);
    expect(previewInstance?.status).not.toBe("failed");
  });

  test("a user-managed DATABASE_URL does not wait for the disabled managed database service", async () => {
    h = await harness();
    const projectId = h.project();
    h.env.update(projectId, { scopes: ["production"], set: { DATABASE_URL: "postgres://tenant-managed" }, unset: [] });
    const digest = await h.dynamicArtifact(projectId, "user-db", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect((await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).ok).toBe(true);
    await crash();

    const supervisor = h.restart();
    const report = await h.clock.until(supervisor.reconcile());

    expect(report.productionRecreated).toEqual([projectId]);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toBe("postgres://tenant-managed");
  });

  test("a preview that expired or was deleted while the controller was down is not recreated", async () => {
    h = await harness({ config: { maxInstances: 4, maxMemoryMiB: 1024 } });
    const p = h.project();
    const d = await h.dynamicArtifact(p, "p");
    const gone = await startPreview(h, p, d);
    const kept = await startPreview(h, p, d);
    await crash();
    h.previews.delete(gone.previewId);
    const supervisor = h.restart();
    const report = await h.clock.until(supervisor.reconcile());
    expect(report.previewsRecreated).toEqual([hashPreviewId(kept.previewId)]);
    expect(report.previewsPaused).toHaveLength(1);
    expect(supervisor.routeFor({ kind: "preview", previewId: gone.previewId })).toEqual({ ok: false, reason: "unknown" });
  });

  test("a VM that outlived the controller is destroyed, never adopted", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    await crash(true); // the VM is still there
    const orphan = [...h.world.sandboxes.keys()][0]!;
    const supervisor = h.restart();
    const report = await h.clock.until(supervisor.reconcile());
    expect(report.leftoverSandboxesDestroyed).toBe(1);
    expect(h.world.destroyed).toContain(orphan);
    expect(supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true });
    expect(h.world.sandboxes.has(orphan)).toBe(false);
  });

  test("production that cannot be recreated is failed (503), the other projects still come up, nothing is retried by itself", async () => {
    h = await harness({ config: { maxInstances: 4, maxMemoryMiB: 1024 } });
    const a = await liveProduction(h, "a", { health: { path: "/healthz", timeoutSeconds: 5 } });
    const b = await liveProduction(h, "b");
    await crash();
    const supervisor = h.restart();
    let n = 0;
    h.world.onServed = (id) => {
      if (n++ === 0) h.world.setHealth(id, 500); // the first project (id order) never becomes healthy
    };
    const report = await h.clock.until(supervisor.reconcile());
    const failedFirst = [a.projectId, b.projectId].sort()[0]!;
    expect(report.productionFailed).toEqual([failedFirst]);
    expect(report.productionRecreated).toEqual([[a.projectId, b.projectId].sort()[1]!]);
    expect(supervisor.routeFor({ kind: "site", projectId: failedFirst })).toEqual({ ok: false, reason: "failed" });
    expect(pointer(failedFirst)).toBe(failedFirst === a.projectId ? a.digest : b.digest); // the pointer is not moved: no automatic rollback
  });

  test("reconcile twice is harmless", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h);
    await crash();
    const supervisor = h.restart();
    await h.clock.until(supervisor.reconcile());
    const again = await h.clock.until(supervisor.reconcile());
    expect(again.instancesLost).toBe(0);
    expect(again.productionRecreated).toEqual([]);
    expect(supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true });
    expect(h.world.sandboxes.size).toBe(1);
  });

  test("a project whose current release is static gets no instance", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.staticArtifact(project, "s");
    h.approve(project, digest);
    await h.clock.until(h.supervisor.publish({ projectId: project, digest, expectedCurrentDigest: null }));
    await crash();
    const supervisor = h.restart();
    const report = await h.clock.until(supervisor.reconcile());
    expect(report.productionRecreated).toEqual([]);
    expect(h.world.created).toHaveLength(0);
    await settle(h);
  });
});
