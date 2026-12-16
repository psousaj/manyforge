import { afterEach, describe, expect, test } from "bun:test";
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
function managedSource(ready: { value: boolean }, version: { value: number }, url: { value: string }): ManagedEnvSource {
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
  };
}

describe("managed environment (the app database's DATABASE_URL)", () => {
  test("a credential snapshot that disappears after preview admission creates no guest and keeps durable retry intent", async () => {
    let reads = 0;
    const managed: ManagedEnvSource = {
      hasIntent: () => true,
      forScope: () => {
        if (++reads > 1) return undefined;
        return {
          values: Object.freeze({ DATABASE_URL: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` }),
          version: 1,
          extraSecrets: Object.freeze({ DATABASE_PASSWORD: PASSWORD }),
          privateAddresses: Object.freeze([GATE]),
        };
      },
    };
    h = await harness({ managed });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "preview", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);

    const outcome = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });

    expect(outcome).toMatchObject({ ok: false, reason: "env_incomplete", missing: ["DATABASE_URL"] });
    expect(h.world.created).toHaveLength(0);
    expect(h.instances.managedPreviewRetries(projectId)).toMatchObject([
      { projectId, digest, expiresAt },
    ]);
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

    expect(outcome).toMatchObject({ ok: false, reason: "env_incomplete", missing: ["DATABASE_URL"] });
    expect(h.world.created).toHaveLength(0);
    expect(h.instances.managedPreviewRetries(projectId)).toHaveLength(1);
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

    expect(outcome).toMatchObject({ ok: false, reason: "env_incomplete", missing: ["DATABASE_URL"] });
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

    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: false, reason: "restarting" });
    expect(h.world.serveCalls).toHaveLength(1);

    managed.set(projectId, "production", managedValue(2));
    managed.setReadiness("ready");
    await settle(h);

    expect(h.supervisor.routeFor({ kind: "site", projectId })).toMatchObject({ ok: true, liveDigest: digest });
    expect(h.supervisor.status().instances).toMatchObject([{ status: "ready", managedVersion: 2 }]);
    expect(h.world.serveCalls).toHaveLength(2);
  });

  test("credential rotation during VM creation destroys the stale guest before serve and retains retry intent", async () => {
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
    expect(h.instances.managedPreviewRetries(projectId)).toHaveLength(0);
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

  test("a ready database counts as present, adds its gate address and is injected", async () => {
    const ready = { value: true };
    const version = { value: 3 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    const { previewId, outcome } = await startPreview(h, project, digest);
    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    const instanceId = (outcome as { instanceId: string }).instanceId;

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

  test("preview restart reports convergence only after the replacement is ready", async () => {
    const ready = { value: true };
    const version = { value: 1 };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, version, url) });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "preview", { env: { required: ["DATABASE_URL"] } });
    const { previewId, expiresAt } = h.approve(projectId, digest);
    const started = await h.supervisor.previewCreated({ previewId, projectId, digest, expiresAt });
    expect(started.ok).toBe(true);
    await settle(h);
    version.value = 2;
    url.value = `postgres://mfp_x:rotated-password-12345@${GATE}:5432/mfp_x?sslmode=disable`;
    h.world.serveScript.push("exit:1");

    const converged = await h.clock.until(h.supervisor.restartProjectPreviews(projectId));

    expect(converged).toBe(false);
    await h.supervisor.close();
    h.world.sandboxes.clear();
    h.supervisor = h.restart();
    const recovered = await h.clock.until(h.supervisor.reconcile());
    expect(recovered.previewsRecreated).toHaveLength(1);
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview" && instance.status === "ready"))
      .toMatchObject([{ managedVersion: 2 }]);
  });

  test("a scheduled managed retry converges a preview whose first replacement failed", async () => {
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
    // The replacement's workload exits before it is ready: the pass reports no convergence and schedules a retry.
    h.world.serveScript.push("exit:1");
    expect(await h.clock.until(h.supervisor.restartProjectPreviews(projectId))).toBe(false);

    // The retry (15 minutes later, on the fake clock) must drive the same replacement to completion. It is a
    // background task tracked by the supervisor, so a bounded `idle` is the evidence that it resolved at all.
    await h.clock.advance(RECYCLE_RETRY_MS);
    await h.clock.until(h.supervisor.idle(), { maxMs: 60_000 });

    // Converged on the durable desired version; the retry re-drove the replacement and rotated nothing again.
    expect(version.value).toBe(2);
    expect(url.value).toBe(rotatedUrl);
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview"))
      .toMatchObject([{ status: "ready", managedVersion: 2 }]);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toBe(rotatedUrl);
  });

  test("a preview retry survives an unavailable credential interval and is re-driven when credentials return", async () => {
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
    expect(await h.supervisor.restartProjectPreviews(projectId)).toBe(false);
    const saved = h.instances.managedPreviewRetries(projectId);
    expect(saved).toHaveLength(1);
    const createdBeforeRetry = h.world.created.length;

    await h.clock.advance(RECYCLE_RETRY_MS);
    await h.clock.until(h.supervisor.idle(), { maxMs: 60_000 });
    expect(h.world.created).toHaveLength(createdBeforeRetry);
    expect(h.instances.managedPreviewRetries(projectId)).toHaveLength(1);

    ready.value = true;
    url.value = nextUrl;
    await h.clock.advance(RECYCLE_RETRY_MS);
    await h.clock.until(h.supervisor.idle(), { maxMs: 60_000 });

    expect(h.instances.managedPreviewRetries(projectId)).toHaveLength(0);
    expect(h.supervisor.status().instances.filter((instance) => instance.kind === "preview"))
      .toMatchObject([{ status: "ready", managedVersion: 2 }]);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toBe(nextUrl);
  });

  test("closing the supervisor resolves while a managed retry is provisioning", async () => {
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
    h.world.serveScript.push("exit:1");
    expect(await h.clock.until(h.supervisor.restartProjectPreviews(projectId))).toBe(false);

    // Fire the retry and close while its provisioning/health gate is still in flight.
    await h.clock.advance(RECYCLE_RETRY_MS);
    // The retry has served its replacement and waits on a health poll: one live instance, not yet ready.
    expect(h.supervisor.status().instances).toMatchObject([{ status: "provisioning", managedVersion: 2 }]);
    await h.clock.until(h.supervisor.close(), { maxMs: 120_000 });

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
