import { afterEach, describe, expect, test } from "bun:test";
import { ProjectAppDatabaseStore } from "@manyforge/storage";
import type { ManagedEnvSource } from "./managed-env";
import { RECYCLE_RETRY_MS } from "./supervisor";
import { liveProduction, settle, startPreview } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";
import { FakeManagedEnv } from "./testing/fake-managed-env";
import { Redactor } from "./logs";

const GATE = "10.250.47.2";
const PASSWORD = "managed-password-9f3a1b2c";
const managedValue = (version: number, url = `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable`) => ({
  values: Object.freeze({ DATABASE_URL: url }),
  version,
  extraSecrets: Object.freeze({ DATABASE_PASSWORD: PASSWORD }),
  privateAddresses: Object.freeze([GATE]),
});

let h: Harness;
afterEach(() => h.cleanup());

/** A mutable managed source, like the provisioner-backed one: `ready` gates the whole scope. */
type MutableReadiness = { value: boolean; listeners?: Set<() => void> };

function managedSource(ready: MutableReadiness, version: { value: number }, url: { value: string }): ManagedEnvSource {
  return {
    forScope(_projectId, _scope) {
      if (!ready.value) return undefined;
      return {
        values: Object.freeze({ DATABASE_URL: url.value }),
        version: version.value,
        extraSecrets: Object.freeze({ DATABASE_PASSWORD: PASSWORD }),
        privateAddresses: Object.freeze([GATE]),
      };
    },
    subscribe(listener) {
      ready.listeners ??= new Set();
      ready.listeners.add(listener);
      return () => ready.listeners?.delete(listener);
    },
  };
}
const notifyManaged = (ready: MutableReadiness) => {
  for (const listener of ready.listeners ?? []) listener();
};

describe("managed environment (the app database's DATABASE_URL)", () => {
  test("a preview create that reaches the credential gate releases its one-VM slot but keeps its intent", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed, config: { maxInstances: 1, maxMemoryMiB: 256 } });
    const projectId = h.project();
    managed.set(projectId, "preview", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "preview-wait-at-create", { env: { required: ["DATABASE_URL"] } });
    const preview = h.approve(projectId, digest);
    h.world.beforeServe = async () => managed.setReadiness("unavailable");

    expect(await h.supervisor.previewCreated({
      previewId: preview.previewId,
      projectId,
      digest,
      expiresAt: preview.expiresAt,
    })).toMatchObject({ ok: true, state: "starting" });
    await settle(h);

    expect(h.world.sandboxes.size).toBe(0);
    expect(h.supervisor.status().instances.filter((instance) => instance.projectId === projectId)).toHaveLength(0);
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);

    h.world.beforeServe = undefined;
    managed.setReadiness("ready");
    await settle(h);
    expect(h.supervisor.status().instances.filter((instance) => instance.projectId === projectId)).toMatchObject([{ status: "ready" }]);
    expect(h.world.serveCalls.every((call) => call.request.env?.DATABASE_URL === managedValue(1).values.DATABASE_URL)).toBe(true);
  });

  test("a production create that reaches the credential gate releases its one-VM slot and preserves the release", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed, config: { maxInstances: 1, maxMemoryMiB: 256 } });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "production-wait-at-create", { env: { required: ["DATABASE_URL"] } });
    const preview = h.approve(projectId, digest);
    expect(h.releases.publish({ projectId, digest, expectedCurrentDigest: null }).ok).toBe(true);
    managed.set(projectId, "production", managedValue(1));
    h.world.beforeServe = async () => managed.setReadiness("unavailable");
    await settle(h);

    expect(h.world.sandboxes.size).toBe(0);
    expect(h.supervisor.status().instances.filter((instance) => instance.projectId === projectId)).toHaveLength(0);
    expect(h.releases.current(projectId)?.digest).toBe(digest);

    h.world.beforeServe = undefined;
    managed.setReadiness("ready");
    await settle(h);
    expect(h.supervisor.status().instances.filter((instance) => instance.projectId === projectId)).toMatchObject([{ status: "ready" }]);
    expect(h.world.serveCalls.every((call) => call.request.env?.DATABASE_URL === managedValue(1).values.DATABASE_URL)).toBe(true);
    void preview;
  });

  test("a globally waiting production recovery keeps a later unrelated preview from taking the only slot", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed, config: { maxInstances: 1, maxMemoryMiB: 256 } });
    const productionProject = h.project();
    const previewProject = h.project();
    const productionDigest = await h.dynamicArtifact(productionProject, "production-global-wait", { env: { required: ["DATABASE_URL"] } });
    const previewDigest = await h.dynamicArtifact(previewProject, "preview-global-wait");
    h.approve(productionProject, productionDigest);
    managed.set(productionProject, "production", managedValue(1));
    managed.setReadiness("pending");
    expect(h.releases.publish({ projectId: productionProject, digest: productionDigest, expectedCurrentDigest: null }).ok).toBe(true);
    h.supervisor.kick(productionProject);
    await settle(h);

    const preview = await startPreview(h, previewProject, previewDigest);
    await settle(h);
    expect(preview.outcome).toMatchObject({ ok: true, state: "starting" });
    expect(h.world.sandboxes.size).toBe(0);
    expect(h.instances.list(previewProject, { kind: "preview", limit: 5 })).toHaveLength(0);

    managed.setReadiness("ready");
    await settle(h);
    expect(h.instances.list(productionProject, { kind: "production", limit: 5 })).toMatchObject([{ status: "ready" }]);
    expect(h.world.sandboxes.size).toBe(1);
  });

  test("same-VM readiness refusal retires the guest, preserves intent, and lets the same version recover", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "preview", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "same-version-readiness-return", { env: { required: ["DATABASE_URL"] } });
    const preview = await startPreview(h, projectId, digest);
    expect(preview.outcome).toMatchObject({ ok: true, state: "starting" });

    const sandboxId = [...h.world.sandboxes.keys()][0]!;
    h.world.crash(sandboxId);
    let firstProbe = true;
    h.world.afterProbe = () => {
      if (firstProbe) {
        firstProbe = false;
        managed.setReadiness("unavailable");
      }
    };
    await h.clock.advance(1_000);
    await settle(h);

    expect(h.world.sandboxes.size).toBe(0);
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);
    expect(h.instances.list(projectId, { kind: "preview", limit: 10 }).every((instance) => instance.status !== "restarting")).toBe(true);

    h.world.afterProbe = undefined;
    managed.setReadiness("ready");
    await settle(h);
    expect(h.world.sandboxes.size).toBe(1);
    expect(h.instances.list(projectId, { kind: "preview", limit: 10 })[0]).toMatchObject({ status: "ready" });
    expect([...h.world.sandboxes.values()][0]?.served?.request.env?.DATABASE_URL).toBe(managedValue(1).values.DATABASE_URL);
  });

  test("a failed preview boot preserves its intent when a newer managed credential version is ready", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "preview", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "failed-boot-new-credential", { env: { required: ["DATABASE_URL"] } });
    h.world.serveScript = ["exit:1"];
    h.world.beforeServe = async () => managed.setSilently(projectId, "preview", managedValue(2));
    const preview = await startPreview(h, projectId, digest);
    expect(preview.outcome).toMatchObject({ ok: true, state: "starting" });
    await settle(h);

    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);
    managed.notify();
    await settle(h);
    expect(h.instances.list(projectId, { kind: "preview", limit: 10 })[0]).toMatchObject({ status: "ready" });
    expect([...h.world.sandboxes.values()][0]?.served?.request.env?.DATABASE_URL).toBe(managedValue(2).values.DATABASE_URL);
  });

  test("close cancels a queued converge waiter and ignores late managed notifications", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    const waiting = h.supervisor.converge(projectId, { scope: "preview" });
    await h.supervisor.close();

    expect(await waiting).toEqual({ converged: false });
    const createdBefore = h.world.created.length;
    managed.set(projectId, "preview", managedValue(1));
    h.supervisor.kick(projectId);
    await h.supervisor.idle();
    expect(h.world.created).toHaveLength(createdBefore);
  });

  test("credential maintenance drains every workload in its scope before running the operation", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "production", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "maintenance-drain", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: true });
    expect(h.world.sandboxes.size).toBe(1);

    const entered = await h.supervisor.withCredentialMaintenance(projectId, "production", async () => ({
      liveGuests: h.world.sandboxes.size,
      route: h.supervisor.routeFor({ kind: "site", projectId }),
    }));

    expect(entered.liveGuests).toBe(0);
    expect(entered.route).toMatchObject({ ok: false });
  });

  test("an actor-serialized no-op decision does not drain a live workload", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "production", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "maintenance-noop", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: true });
    const initialRoute = h.supervisor.routeFor({ kind: "site", projectId });
    if (!initialRoute.ok) throw new Error("production route missing before no-op maintenance");
    const originalInstance = initialRoute.instanceId;
    const withPreflight = h.supervisor.withCredentialMaintenance as unknown as (
      id: string,
      scope: "production",
      operation: () => Promise<string>,
      shouldMaintain: () => Promise<boolean>,
    ) => Promise<string>;

    const result = await withPreflight(projectId, "production", async () => "already-ready", async () => false);

    expect(result).toBe("already-ready");
    expect(h.world.sandboxes.size).toBe(1);
    const finalRoute = h.supervisor.routeFor({ kind: "site", projectId });
    expect(finalRoute.ok && finalRoute.instanceId).toBe(originalInstance);
  });

  test("credential maintenance refuses its mutation when sandbox destruction is unconfirmed", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "production", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "maintenance-destroy-refusal", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: true });
    const oldInstanceId = h.instances.list(projectId, { kind: "production", limit: 1 })[0]!.id;

    h.world.failDestroy = true;
    let mutated = false;
    await expect(h.supervisor.withCredentialMaintenance(projectId, "production", async () => {
      mutated = true;
    })).rejects.toThrow();

    expect(mutated).toBe(false);
    expect(h.world.sandboxes.size).toBe(1);
    h.world.failDestroy = false;
    h.supervisor.kick(projectId);
    await settle(h);
    expect(h.instances.get(oldInstanceId)?.status).toBe("destroyed");
  });

  test("startup adapter survivors keep credential writers blocked even when active listing is empty", async () => {
    h = await harness({ startupCleanupUnknown: true });
    const projectId = h.project();
    h.world.startupSurvivorsRemain = true;
    await h.supervisor.reconcile();

    await expect(h.supervisor.withCredentialMaintenance(projectId, "production", async () => "wrote"))
      .rejects.toThrow(/startup sandbox cleanup is unconfirmed/);
  });

  test("startup survivor verification retries on a later pump pass and unblocks credential writers when gone", async () => {
    h = await harness({ startupCleanupUnknown: true });
    const projectId = h.project();
    h.world.startupSurvivorsRemain = true;
    const orphan = await h.world.runtime.create({
      purpose: "runtime",
      owner: { projectId, deploymentId: "startup-survivor" },
      source: { kind: "image", reference: "test-image" },
      resources: { cpuCount: 1, memoryMiB: 256, diskMiB: 256, maxLifetimeSeconds: 3600 },
      network: { mode: "none" },
      volumes: [],
      ports: [3000],
    });
    h.world.failDestroy = true;
    await expect(h.supervisor.reconcile()).rejects.toThrow(/could not be confirmed absent/);
    expect(h.supervisor.status().startupCleanup).toEqual({ blocked: true });
    await expect(h.supervisor.withCredentialMaintenance(projectId, "production", async () => "wrote")).rejects.toThrow();

    h.world.failDestroy = false;
    h.supervisor.recheckStartupCleanup();
    await settle(h);
    expect(h.world.sandboxes.has(orphan.id)).toBe(false);
    expect(h.supervisor.status().startupCleanup).toEqual({ blocked: true });
    h.world.startupSurvivorsRemain = false;
    h.supervisor.recheckStartupCleanup();
    await settle(h);
    expect(h.supervisor.status().startupCleanup).toEqual({ blocked: false });
    await expect(h.supervisor.withCredentialMaintenance(projectId, "production", async () => "wrote")).resolves.toBe("wrote");
  });

  test("credential maintenance joins an expiry/delete destruction already in flight", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "preview", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "maintenance-pending-destroy", { env: { required: ["DATABASE_URL"] } });
    const preview = await startPreview(h, projectId, digest);

    let entered!: () => void;
    let release!: () => void;
    const atDestroy = new Promise<void>((resolve) => (entered = resolve));
    const continueDestroy = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeDestroy = async () => {
      entered();
      await continueDestroy;
    };
    const deleting = h.supervisor.previewDeleted(preview.previewId);
    await atDestroy;
    let mutated = false;
    const maintenance = h.supervisor.withCredentialMaintenance(projectId, "preview", async () => {
      mutated = true;
    });
    await Promise.resolve();
    expect(mutated).toBe(false);
    release();
    await Promise.all([deleting, maintenance]);
    expect(mutated).toBe(true);
    expect(h.world.sandboxes.size).toBe(0);
  });

  test("credential maintenance refuses mutation when a previously-started destroy rejects", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "preview", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "maintenance-pending-rejection", { env: { required: ["DATABASE_URL"] } });
    const preview = await startPreview(h, projectId, digest);
    let entered!: () => void;
    let release!: () => void;
    const atDestroy = new Promise<void>((resolve) => (entered = resolve));
    const continueDestroy = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeDestroy = async () => {
      entered();
      await continueDestroy;
    };
    const deleting = h.supervisor.previewDeleted(preview.previewId);
    await atDestroy;
    h.world.failDestroy = true;
    let mutated = false;
    const maintenance = h.supervisor.withCredentialMaintenance(projectId, "preview", async () => {
      mutated = true;
    });
    release();
    const [deleteFailed, maintenanceFailed] = await Promise.all([
      deleting.then(() => false, () => true),
      maintenance.then(() => false, () => true),
    ]);
    expect(deleteFailed).toBe(true);
    expect(maintenanceFailed).toBe(true);
    expect(mutated).toBe(false);
    expect(h.world.sandboxes.size).toBe(1);
  });

  test("credential rotation waits for a long rollout, drains it, then starts only with the new credential", async () => {
    let database!: ProjectAppDatabaseStore;
    const listeners = new Set<() => void>();
    let url = "postgres://tenant-v1@10.250.47.2:5432/app";
    const managed: ManagedEnvSource = {
      hasIntent(projectId, scope) {
        const row = database.get(projectId, scope);
        return row !== undefined && row.deletedAt === null;
      },
      forScope(projectId, scope) {
        const row = database.get(projectId, scope);
        return row?.state === "ready" ? managedValue(row.secretVersion, url) : undefined;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    h = await harness({ managed });
    const projectId = h.project();
    database = new ProjectAppDatabaseStore(h.storage.db, { clock: () => h.clock.now() });
    database.onChange(() => {
      for (const listener of listeners) listener();
    });
    const databaseName = `mfp_${projectId.slice(4).replaceAll("-", "")}`;
    database.ensureIntent(projectId, "production", () => ({
      dbName: databaseName,
      roleName: databaseName,
      passwordEnc: "mfe1.sealed-v1",
      keyVersion: 1,
      quotaBytes: 1024 * 1024,
    }));
    database.markReady(projectId, "production");
    const digest = await h.dynamicArtifact(projectId, "rotation-rollout-race", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: true });

    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeCreate = async () => {
      enter();
      await held;
    };
    const recycling = h.supervisor.recycleProduction({ projectId });
    await entered;

    let mutationObservedGuests = -1;
    const maintenance = h.supervisor.withCredentialMaintenance(projectId, "production", async () => {
      mutationObservedGuests = h.world.sandboxes.size;
      expect(database.beginRotation(projectId, "production", { passwordEnc: "mfe1.sealed-v2", keyVersion: 1 })?.secretVersion).toBe(2);
      url = "postgres://tenant-v2@10.250.47.2:5432/app";
      expect(database.markReady(projectId, "production")).toBe(true);
    });
    release();

    const rollout = await h.clock.until(recycling);
    await h.clock.until(maintenance);
    const result = await h.clock.until(h.supervisor.converge(projectId, { scope: "production" }));

    expect(rollout.ok).toBe(true);
    expect(mutationObservedGuests).toBe(0);
    expect(result.converged).toBe(true);
    expect(h.supervisor.status().instances.filter((instance) => instance.projectId === projectId && instance.kind === "production"))
      .toMatchObject([{ managedVersion: 2, status: "ready" }]);
    expect(h.world.serveCalls.slice(0, -1).every((call) => call.request.env?.DATABASE_URL === "postgres://tenant-v1@10.250.47.2:5432/app")).toBe(true);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toBe("postgres://tenant-v2@10.250.47.2:5432/app");
  });

  test("a recycle candidate cannot switch onto a release pointer that changed while it was starting", async () => {
    h = await harness();
    const projectId = h.project();
    const v1 = await h.dynamicArtifact(projectId, "recycle-cas-v1");
    const p1 = h.approve(projectId, v1);
    expect(h.releases.publish({ projectId, digest: v1, expectedCurrentDigest: null }).ok).toBe(true);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: v1, expectedCurrentDigest: v1 })).then((r) => r.ok)).toBe(true);
    const v2 = await h.dynamicArtifact(projectId, "recycle-cas-v2");
    h.approve(projectId, v2);

    let entered!: () => void;
    let release!: () => void;
    const atCreate = new Promise<void>((resolve) => (entered = resolve));
    const continueCreate = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeCreate = async () => {
      entered();
      await continueCreate;
    };
    const recycling = h.supervisor.recycleProduction({ projectId });
    await atCreate;
    expect(h.releases.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }).ok).toBe(true);
    release();

    const outcome = await h.clock.until(recycling);
    expect(outcome).toMatchObject({ ok: false, reason: "release" });
    expect(h.releases.current(projectId)?.digest).toBe(v2);
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "production" && instance.digest === v1))
      .toMatchObject([{ status: "ready" }]);
    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: false });
    void p1;
  });

  test("rollout rechecks credential readiness after candidate ready and before moving the release pointer", async () => {
    const managed = new FakeManagedEnv();
    let hRef: Harness | undefined;
    const v2Digest = { value: "" };
    h = await harness({
      managed,
      onEvent: (event) => {
        if (event.event !== "ready" || event.instanceId === undefined || hRef === undefined) return;
        if (hRef.instances.get(event.instanceId)?.digest === v2Digest.value) managed.setReadiness("unavailable");
      },
    });
    hRef = h;
    const projectId = h.project();
    managed.set(projectId, "production", managedValue(1));
    const v1 = await h.dynamicArtifact(projectId, "credential-switch-v1", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, v1);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: v1, expectedCurrentDigest: null }))).toMatchObject({ ok: true });
    managed.setReadiness("ready");
    const v2 = await h.dynamicArtifact(projectId, "credential-switch-v2", { env: { required: ["DATABASE_URL"] } });
    v2Digest.value = v2;
    h.approve(projectId, v2);

    const result = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(result).toMatchObject({ ok: false, reason: "provision_failed" });
    expect(h.releases.current(projectId)?.digest).toBe(v1);
    expect(h.instances.list(projectId, { kind: "production", limit: 10 }).some((instance) =>
      instance.digest === v2 && instance.status === "failed",
    )).toBe(true);
  });

  test("rollout does not promote a candidate that exits from its ready event", async () => {
    let hRef: Harness | undefined;
    const candidateDigest = { value: "" };
    h = await harness({
      onEvent: (event) => {
        if (event.event !== "ready" || event.instanceId === undefined || hRef === undefined) return;
        if (hRef.instances.get(event.instanceId)?.digest === candidateDigest.value) {
          const sandbox = [...hRef.world.sandboxes.values()].find((item) => item.spec.owner.deploymentId === event.instanceId);
          if (sandbox !== undefined) hRef.world.crash(sandbox.id);
        }
      },
    });
    hRef = h;
    const projectId = h.project();
    const v1 = await h.dynamicArtifact(projectId, "exit-switch-v1");
    h.approve(projectId, v1);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: v1, expectedCurrentDigest: null }))).toMatchObject({ ok: true });
    const v2 = await h.dynamicArtifact(projectId, "exit-switch-v2");
    candidateDigest.value = v2;
    h.approve(projectId, v2);

    const result = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(result).toMatchObject({ ok: false, reason: "provision_failed" });
    expect(h.releases.current(projectId)?.digest).toBe(v1);
  });

  test("quota suspension writes complete while a project actor is held and stale candidates stay unroutable", async () => {
    let database!: ProjectAppDatabaseStore;
    const listeners = new Set<() => void>();
    const managed: ManagedEnvSource = {
      hasIntent(projectId, scope) {
        const row = database.get(projectId, scope);
        return row !== undefined && row.deletedAt === null;
      },
      forScope(projectId, scope) {
        const row = database.get(projectId, scope);
        return row?.state === "ready" ? managedValue(row.secretVersion) : undefined;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    h = await harness({ managed });
    const projectId = h.project();
    database = new ProjectAppDatabaseStore(h.storage.db, { clock: () => h.clock.now() });
    database.onChange(() => {
      for (const listener of listeners) listener();
    });
    const databaseName = `mfp_${projectId.slice(4).replaceAll("-", "")}`;
    database.ensureIntent(projectId, "production", () => ({
      dbName: databaseName,
      roleName: databaseName,
      passwordEnc: "mfe1.sealed-v1",
      keyVersion: 1,
      quotaBytes: 1024 * 1024,
    }));
    database.markReady(projectId, "production");
    const digest = await h.dynamicArtifact(projectId, "quota-suspension-race", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: true });

    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeCreate = async () => {
      enter();
      await held;
    };
    const recycling = h.supervisor.recycleProduction({ projectId });
    await entered;

    expect(database.suspend(projectId, "production")).toBe(true);
    expect(database.get(projectId, "production")?.state).toBe("suspended");
    release();
    const outcome = await h.clock.until(recycling);
    await settle(h);

    expect(outcome).toMatchObject({ ok: false });
    expect(h.supervisor.status().instances.filter((instance) => instance.projectId === projectId && instance.kind === "production"))
      .toMatchObject([{ managedVersion: 1, status: "ready" }]);
    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true });
  });

  test("a credential snapshot that disappears after admission keeps intent and starts when credentials return", async () => {
    let reads = 0;
    let restored = false;
    const listeners = new Set<() => void>();
    const managed: ManagedEnvSource = {
      hasIntent: () => true,
      forScope: () => {
        if (restored) return managedValue(1);
        if (++reads > 1) return undefined;
        return managedValue(1);
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    h = await harness({ managed });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "preview", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest, 3 * 24 * 60 * 60 * 1000);

    const outcome = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });

    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    await settle(h);
    expect(h.world.created).toHaveLength(0);
    expect(h.previewIntents.previewIntents(projectId)).toMatchObject([{ projectId, digest }]);
    restored = true;
    for (const listener of listeners) listener();
    await h.clock.until(h.supervisor.converge(projectId, { scope: "preview" }));
    await settle(h);
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview"))
      .toMatchObject([{ status: "ready", managedVersion: 1 }]);
  });

  test("a managed intent requires DATABASE_URL even when the artifact only lists another required variable", async () => {
    h = await harness({ managed: {
      hasIntent: () => true,
      forScope: () => ({ values: {}, version: 3, extraSecrets: {}, privateAddresses: [] }),
    } });
    const projectId = h.project();
    h.env.update(projectId, { scopes: ["preview"], set: { TOKEN: "workload-token" }, unset: [] });
    const digest = await h.dynamicArtifact(projectId, "managed-intent", { env: { required: ["TOKEN"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);

    const outcome = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });

    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    await settle(h);
    expect(h.world.created).toHaveLength(0);
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);
  });

  test("current platform readiness blocks a new guest before startup reconciliation has run", async () => {
    h = await harness({ managed: {
      readiness: () => "unavailable",
      hasIntent: () => true,
      forScope: () => ({
        values: { DATABASE_URL: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` },
        version: 1,
        extraSecrets: { DATABASE_PASSWORD: PASSWORD },
        privateAddresses: [GATE],
      }),
    } });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "capacity-unavailable", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);

    const outcome = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });

    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    await settle(h);
    expect(h.world.created).toHaveLength(0);
  });

  test("an unavailable restart stays unroutable and resumes on a managed readiness kick", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "production", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "restart-kick", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest: null }))).toMatchObject({ ok: true });
    await settle(h);
    const prior = h.world.running[0];
    if (prior === undefined) throw new Error("expected a running production");
    h.world.crash(prior.id);
    managed.setReadiness("unavailable");
    await h.clock.advance(1000);
    await settle(h);

    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: false });
    expect(h.world.serveCalls).toHaveLength(1);

    managed.set(projectId, "production", managedValue(2));
    managed.setReadiness("ready");
    await settle(h);

    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true, liveDigest: digest });
    expect(h.supervisor.status().instances).toMatchObject([{ status: "ready", managedVersion: 2 }]);
    expect(h.world.serveCalls).toHaveLength(2);
  });

  test("credential rotation during VM creation destroys the stale guest before serve and retains preview intent", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "preview", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "create-fence", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);
    let entered!: () => void;
    let release!: () => void;
    const atCreate = new Promise<void>((resolve) => (entered = resolve));
    const continueCreate = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeCreate = async () => {
      entered();
      await continueCreate;
    };

    const admitted = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
    expect(admitted).toMatchObject({ ok: true, state: "starting" });
    await atCreate;
    managed.set(projectId, "preview", managedValue(2, `postgres://mfp_x:rotated-${PASSWORD}@${GATE}:5432/mfp_x`));
    release();
    await settle(h);

    expect(h.world.destroyed.length).toBeGreaterThan(0);
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true });
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview"))
      .toMatchObject([{ status: "ready", managedVersion: 2 }]);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toContain("rotated-");
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);
  });

  test("credential rotation while serve is in flight cannot commit a stale preview ready", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "preview", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "ready-fence", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);
    let entered!: () => void;
    let release!: () => void;
    const atServe = new Promise<void>((resolve) => (entered = resolve));
    const continueServe = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeServe = async () => {
      entered();
      await continueServe;
    };

    await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
    await atServe;
    managed.set(projectId, "preview", managedValue(2, `postgres://mfp_x:rotated-${PASSWORD}@${GATE}:5432/mfp_x`));
    release();
    await settle(h);

    expect(h.world.destroyed.length).toBeGreaterThan(0);
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true });
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview"))
      .toMatchObject([{ status: "ready", managedVersion: 2 }]);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toContain("rotated-");
  });

  test("a delayed startup cannot adopt an explicit restart intent with the same deadline", async () => {
    h = await harness();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "same-deadline-restart");
    const { previewId, expiresAt } = h.approve(projectId, digest, 60_000);
    let entered!: () => void;
    let release!: () => void;
    const atServe = new Promise<void>((resolve) => (entered = resolve));
    const continueServe = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeServe = async () => {
      entered();
      await continueServe;
    };

    await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
    await atServe;
    expect(await h.supervisor.restartPreview(previewId)).toMatchObject({ ok: true, state: "starting" });
    release();
    await settle(h);

    const instances = h.instances.list(projectId, { kind: "preview", limit: 10 });
    expect(instances.length).toBeGreaterThanOrEqual(2);
    expect(instances[0]).toMatchObject({ status: "ready" });
    expect(instances.slice(1).every((instance) => instance.status !== "ready")).toBe(true);
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);
  });

  test("a ready database counts as present, adds its gate address and is injected", async () => {
    const ready = { value: true };
    const version = { value: 3 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    const { previewId, outcome } = await startPreview(h, project, digest);
    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    const instanceId = h.supervisor.status().instances[0]?.id as string;

    // The gate address is in the network intent, and only the gate address.
    expect(h.world.created[0]?.network).toEqual({ mode: "none", privateAddresses: [GATE] });
    // The managed URL is injected (and wins over nothing): the app reads DATABASE_URL.
    expect(h.world.serveCalls[0]?.request.env?.DATABASE_URL).toBe(url.value);
    expect(h.world.serveCalls[0]?.request.env).toMatchObject({ PORT: "3000", HOST: "0.0.0.0", NODE_ENV: "production" });
    expect(h.instances.get(instanceId)).toMatchObject({ status: "ready" });
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true });
  });

  test("a slug preview injects the preview-scoped database URL into its dynamic instance", async () => {
    const scopes: string[] = [];
    const previewUrl = `postgres://mfp_project:preview-secret@${GATE}:5432/mfp_project_pv?sslmode=disable`;
    h = await harness({ managed: {
      forScope(_projectId, scope) {
        scopes.push(scope);
        return {
          values: Object.freeze({ DATABASE_URL: scope === "preview" ? previewUrl : `postgres://mfp_project:production-secret@${GATE}:5432/mfp_project?sslmode=disable` }),
          version: 1,
          extraSecrets: Object.freeze({ DATABASE_PASSWORD: scope === "preview" ? "preview-secret" : "production-secret" }),
          privateAddresses: Object.freeze([GATE]),
        };
      },
    } });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "slug-preview", { kind: "astro-ssr", env: { required: ["DATABASE_URL"] } });
    const { previewId, outcome } = await startPreview(h, project, digest, undefined, "appdb-review");

    expect(previewId).toBe("appdb-review");
    expect(scopes).toContain("preview");
    expect(h.world.serveCalls[0]?.request.env?.DATABASE_URL).toBe(previewUrl);
    expect(h.world.serveCalls[0]?.request.env?.DATABASE_URL).toContain("/mfp_project_pv?");
    expect(outcome).toMatchObject({ ok: true });
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true });
  });

  test("a database that is not ready is not counted and adds no address (env_incomplete)", async () => {
    const ready = { value: false };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    const { outcome } = await startPreview(h, project, digest);
    expect(outcome).toMatchObject({ ok: false, reason: "env_incomplete", missing: ["DATABASE_URL"] });
    expect(h.world.created).toHaveLength(0);
  });

  test("the managed value wins over an agent-set value of the same name", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    // An agent value the same name (the API refuses it, but the supervisor must not let it win either).
    h.env.update(project, { scopes: ["preview"], set: { DATABASE_URL: "postgres://agent-value" }, unset: [] });
    await startPreview(h, project, digest);
    expect(h.world.serveCalls[0]?.request.env?.DATABASE_URL).toBe(url.value);
  });

  test("log redaction covers the whole URL and the bare password", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    const { previewId } = await startPreview(h, project, digest);
    const sandboxId = h.world.serveCalls[0]?.id as string;
    h.world.emit(sandboxId, "stdout", `connecting to ${url.value} with password ${PASSWORD}\n`);
    const logs = await h.supervisor.logs({ kind: "preview", previewId }, { tail: 10 });
    const text = logs.lines.map((line) => line.text).join("\n");
    expect(text).toContain("[REDACTED:DATABASE_URL]");
    expect(text).toContain("[REDACTED:DATABASE_PASSWORD]");
    expect(text).not.toContain(PASSWORD);
  });

  test("redacts tenant and managed passwords with the same label", () => {
    const tenantPassword = "tenant-pass-9d4a";
    const managedPassword = "managed-pass-7c2b";
    const redactor = new Redactor([
      { name: "DATABASE_PASSWORD", value: tenantPassword },
      { name: "DATABASE_PASSWORD", value: managedPassword },
    ]);

    const text = redactor.push(`${tenantPassword} ${managedPassword}`) + redactor.flush();
    expect(text).not.toContain(tenantPassword);
    expect(text).not.toContain(managedPassword);
    expect(text).toContain("[REDACTED:DATABASE_PASSWORD]");
  });

  test("a rotation recycles production onto the new credentials", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const { projectId } = await liveProduction(h, "v1", { env: { required: ["DATABASE_URL"] } });
    expect(h.world.serveCalls[h.world.serveCalls.length - 1]?.request.env?.DATABASE_URL).toBe(url.value);

    // Rotate: the same scope now reports a new URL and version.
    url.value = `postgres://mfp_x:rotated-password-12345@${GATE}:5432/mfp_x?sslmode=disable`;
    version.value = 2;
    const outcome = await h.clock.until(h.supervisor.recycleProduction({ projectId }));
    expect(outcome).toMatchObject({ ok: true });
    await settle(h);
    expect(h.world.serveCalls[h.world.serveCalls.length - 1]?.request.env?.DATABASE_URL).toBe(url.value);
  });

  test("a rotation converges in place when the only instance slot is occupied", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ config: { maxInstances: 1 }, managed: managedSource(ready, version, url) });
    const { projectId } = await liveProduction(h, "v1", { env: { required: ["DATABASE_URL"] } });
    const before = h.supervisor.status().instances[0]?.id;
    version.value = 2;
    url.value = `postgres://mfp_x:rotated-password-12345@${GATE}:5432/mfp_x?sslmode=disable`;

    const result = await h.clock.until(h.supervisor.recycleProduction({ projectId }));

    expect(result).toMatchObject({ ok: true });
    expect(h.supervisor.status().instances).toHaveLength(1);
    expect(h.supervisor.status().instances[0]).toMatchObject({ id: before, managedVersion: 2, status: "ready" });
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toBe(url.value);
  });

  test("parked production is not retried by the safety tick but a credential version bump un-parks it", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed });
    const projectId = h.project();
    managed.set(projectId, "production", managedValue(1));
    const digest = await h.dynamicArtifact(projectId, "parked", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    expect(h.releases.publish({ projectId, digest, expectedCurrentDigest: null })).toMatchObject({ ok: true });
    let createAttempts = 0;
    h.world.beforeCreate = async () => {
      createAttempts += 1;
    };
    h.world.failCreate = "unavailable_runtime";

    h.supervisor.kick(projectId);
    await h.clock.until(h.supervisor.idle());
    expect(createAttempts).toBe(1);
    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: false });

    h.world.failCreate = undefined;
    expect((await h.supervisor.converge(projectId, { scope: "production" })).converged).toBe(false);
    expect(createAttempts).toBe(1);
    await h.clock.advance(60_000);
    await h.clock.until(h.supervisor.idle());
    expect(createAttempts).toBe(1);

    managed.set(projectId, "production", managedValue(2, `postgres://mfp_x:rotated-${PASSWORD}@${GATE}:5432/mfp_x`));
    await h.clock.until(h.supervisor.idle());
    expect(createAttempts).toBe(2);
    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true, liveDigest: digest });
    expect(h.supervisor.status().instances).toMatchObject([{ managedVersion: 2, status: "ready" }]);
  });

  test("a parked failed production release does not defer another project's preview", async () => {
    const managed = new FakeManagedEnv();
    h = await harness({ managed, config: { maxInstances: 2 } });
    const productionProject = h.project();
    managed.set(productionProject, "production", managedValue(1));
    const badProduction = await h.dynamicArtifact(productionProject, "parked-production", {
      env: { required: ["DATABASE_URL"] },
    });
    h.approve(productionProject, badProduction);
    expect(h.releases.publish({ projectId: productionProject, digest: badProduction, expectedCurrentDigest: null }))
      .toMatchObject({ ok: true });
    h.world.failCreate = "unavailable_runtime";
    h.supervisor.kick(productionProject);
    await h.clock.until(h.supervisor.idle());

    h.world.failCreate = undefined;
    const previewProject = h.project();
    const previewDigest = await h.dynamicArtifact(previewProject, "unrelated-preview");
    const preview = await startPreview(h, previewProject, previewDigest);
    await settle(h);

    expect(preview.outcome).toMatchObject({ ok: true });
    expect(h.supervisor.status().instances.some(
      (instance) => instance.projectId === previewProject && instance.kind === "preview" && instance.status === "ready",
    )).toBe(true);
    expect(h.supervisor.status().capacity.used).toBe(1);
  });

  test("preview restart reports convergence only after the replacement is ready", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "preview", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest, 3 * 24 * 60 * 60 * 1000);
    const started = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
    expect(started.ok).toBe(true);
    await settle(h);
    const oldDeadline = h.previewIntents.previewIntents(projectId)[0]!.instanceDeadline;
    version.value = 2;
    url.value = `postgres://mfp_x:rotated-password-12345@${GATE}:5432/mfp_x?sslmode=disable`;
    h.world.serveScript.push("exit:1");

    const converged = await h.clock.until(h.supervisor.converge(projectId, { scope: "preview" }));

    expect(converged.converged).toBe(false);
    await settle(h);
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(0);
    await h.clock.advance(1000);
    expect(await h.supervisor.restartPreview(previewId)).toMatchObject({ ok: true, state: "starting" });
    await settle(h);
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview" && instance.status === "ready"))
      .toMatchObject([{ managedVersion: 2 }]);
    expect(h.previewIntents.previewIntents(projectId)[0]?.instanceDeadline).toBeGreaterThan(oldDeadline);
  });

  test("a non-credential replacement failure drops the preview intent and is not retried by safety ticks", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const firstUrl = `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable`;
    const rotatedUrl = `postgres://mfp_x:rotated-password-12345@${GATE}:5432/mfp_x?sslmode=disable`;
    const url = { value: firstUrl };
    h = await harness({ managed: managedSource(ready, version, url) });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "preview", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);
    expect(await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt })).toMatchObject({ ok: true });
    await settle(h);

    version.value = 2;
    url.value = rotatedUrl;
    // The replacement's workload exits before it is ready: this is not a credential wait.
    h.world.serveScript.push("exit:1");
    expect((await h.clock.until(h.supervisor.converge(projectId, { scope: "preview" }))).converged).toBe(false);
    await settle(h);
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(0);
    const servedAttempts = h.world.serveCalls.length;

    await h.clock.advance(RECYCLE_RETRY_MS);
    await h.clock.until(h.supervisor.idle(), { maxMs: 60_000 });

    expect(version.value).toBe(2);
    expect(url.value).toBe(rotatedUrl);
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview")).toHaveLength(0);
    expect(h.world.serveCalls).toHaveLength(servedAttempts);
  });

  test("a durable preview intent survives an unavailable credential interval and is re-driven when credentials return", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const firstUrl = `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable`;
    const nextUrl = `postgres://mfp_x:restored-password-12345@${GATE}:5432/mfp_x?sslmode=disable`;
    const url = { value: firstUrl };
    h = await harness({ managed: { ...managedSource(ready, version, url), hasIntent: () => true } });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "retry-only-preview", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);
    expect(await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt })).toMatchObject({ ok: true });
    await settle(h);

    ready.value = false;
    version.value = 2;
    notifyManaged(ready);
    expect((await h.supervisor.converge(projectId, { scope: "preview" })).converged).toBe(false);
    const saved = h.previewIntents.previewIntents(projectId);
    expect(saved).toHaveLength(1);
    const createdBeforeRetry = h.world.created.length;

    expect(h.world.created).toHaveLength(createdBeforeRetry);
    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);

    ready.value = true;
    url.value = nextUrl;
    notifyManaged(ready);
    await h.clock.until(h.supervisor.idle(), { maxMs: 60_000 });

    expect(h.previewIntents.previewIntents(projectId)).toHaveLength(1);
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview"))
      .toMatchObject([{ status: "ready", managedVersion: 2 }]);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toBe(nextUrl);
  });

  test("closing the supervisor waits for in-flight preview provisioning without leaking a live instance", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "preview", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);
    expect(await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt })).toMatchObject({ ok: true });
    await settle(h);

    version.value = 2;
    url.value = `postgres://mfp_x:rotated-password-12345@${GATE}:5432/mfp_x?sslmode=disable`;
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    h.world.beforeServe = async () => {
      enter();
      await held;
    };
    const converging = h.supervisor.converge(projectId, { scope: "preview" });
    await entered;
    const closing = h.supervisor.close();
    release();
    await h.clock.until(Promise.all([closing, converging]), { maxMs: 120_000 });

    expect(h.supervisor.status().instances).toHaveLength(0);
  });

  test("controller restart adopts the durable desired managed credential version", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const { projectId } = await liveProduction(h, "v1", { env: { required: ["DATABASE_URL"] } });
    version.value = 2;
    url.value = `postgres://mfp_x:rotated-password-12345@${GATE}:5432/mfp_x?sslmode=disable`;

    h.supervisor = h.restart();
    await h.clock.until(h.supervisor.reconcile());
    await settle(h);

    expect(h.supervisor.status().instances.filter((instance) => instance.projectId === projectId && instance.kind === "production"))
      .toMatchObject([{ managedVersion: 2, status: "ready" }]);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toBe(url.value);
  });
});
