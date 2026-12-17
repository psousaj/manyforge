import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { ProjectAppDatabaseStore, type AppDatabaseScope } from "@manyforge/storage";
import type { ManagedEnvSource } from "@manyforge/hosting";
import { createAppDatabaseCrypto, type AppDatabaseProvisioner } from "@manyforge/app-database";
import { bindAppDatabaseCredentialMaintenance, startAppDatabase } from "../server";
import type { ServerConfig } from "../config";
import { api, call, createProject, setup, uploadInit, type Env, MGMT, PREVIEW_BASE, SITE_BASE } from "../test-support";
import { encodeArtifactUpload } from "../upload-format";

const ADMIN_URL = process.env.MANYFORGE_TEST_PG_ADMIN_URL;
const TENANT_ADDRESS = process.env.MANYFORGE_TEST_PG_TENANT_ADDRESS;
if (ADMIN_URL === undefined || TENANT_ADDRESS === undefined) {
  throw new Error("MANYFORGE_TEST_PG_ADMIN_URL and MANYFORGE_TEST_PG_TENANT_ADDRESS are required; use `bun run test:pg server`");
}

const [tenantHost, tenantPortText] = TENANT_ADDRESS.split(":");
const tenantPort = Number(tenantPortText);
if (tenantHost === undefined || !Number.isInteger(tenantPort)) throw new Error("invalid test PostgreSQL tenant address");

const descriptor = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: ["DATABASE_URL"], optional: [] },
};

let env: Env | undefined;
let runtime: ReturnType<typeof startAppDatabase> | undefined;
let appCrypto: ReturnType<typeof createAppDatabaseCrypto> | undefined;
const served: Array<{ readonly projectId: string; readonly scope: AppDatabaseScope; readonly url: string; readonly sandboxId: string }> = [];
const writes: Array<{ readonly projectId: string; readonly scope: AppDatabaseScope; readonly alive: boolean }> = [];
let readinessOverride: "ready" | "pending" | "unavailable" | undefined;
const databaseUrlScopes: ManagedEnvSource = {
  readiness: () => readinessOverride ?? managed?.readiness?.() ?? "ready",
  hasIntent: (projectId, scope) => managed?.hasIntent?.(projectId, scope) ?? false,
  forScope: (projectId, scope) => managed?.forScope(projectId, scope),
};
let managed: ManagedEnvSource | undefined;
const appStore = () => new ProjectAppDatabaseStore(env!.storage.db);
type CredentialFixture = { projectId: string; token: string; initialUrl: string; digest: string };
type ServedGuest = (typeof served)[number];
type ServedWaiter = {
  readonly matches: (guest: ServedGuest) => boolean;
  readonly resolve: (guest: ServedGuest) => void;
};
type DiagnosticPhase =
  | "production-rotate"
  | "preview-quota-resume"
  | "production-startup-reconcile"
  | "production-rejected-destroy"
  | "production-scope-retry";
const servedWaiters = new Set<ServedWaiter>();
const SERVED_EVENT_TIMEOUT_MS = 20_000;
const PHASE_DEADLINE_MS = 120_000;
const POSTGRES_CONNECT_TIMEOUT_MS = 15_000;

async function withPhaseDeadline<T>(phase: DiagnosticPhase, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`credential wiring phase deadline exceeded: ${phase}`)), PHASE_DEADLINE_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function findServed(projectId: string, scope: AppDatabaseScope, start: number): ServedGuest | undefined {
  return served.slice(start).find((guest) => guest.projectId === projectId && guest.scope === scope);
}

async function waitForServed(projectId: string, scope: AppDatabaseScope, start: number): Promise<ServedGuest> {
  const existing = findServed(projectId, scope, start);
  if (existing !== undefined) return existing;

  return new Promise<ServedGuest>((resolve, reject) => {
    const waiter: ServedWaiter = {
      matches: (guest) => guest.projectId === projectId && guest.scope === scope &&
        served.indexOf(guest) >= start,
      resolve: (guest) => {
        clearTimeout(timeout);
        servedWaiters.delete(waiter);
        resolve(guest);
      },
    };
    const timeout = setTimeout(() => {
      servedWaiters.delete(waiter);
      reject(new Error(
        `timed out waiting for serve event: project=${projectId} scope=${scope} ` +
          `servedCount=${served.length - start} instanceCount=${env!.hosting!.supervisor.status().instances.length}`,
      ));
    }, SERVED_EVENT_TIMEOUT_MS);
    servedWaiters.add(waiter);

    // Close the race between the initial lookup and waiter registration.
    const raced = findServed(projectId, scope, start);
    if (raced !== undefined) waiter.resolve(raced);
  });
}

beforeAll(async () => {
  const secretKey = randomBytes(32);
  const config = {
    auth: { databaseUrl: ADMIN_URL },
    appDatabase: { address: tenantHost, port: 5432 },
    secretsKey: { masterKey: secretKey },
    runtime: { hosting: { minFreeDiskBytes: 0 } },
  } as unknown as ServerConfig;
  appCrypto = createAppDatabaseCrypto({ masterKey: secretKey });
  env = await setup({
    mode: "artifact-hosting",
    hosting: {
      config: { maxInstances: 8, maxMemoryMiB: 2048 },
      managed: databaseUrlScopes,
      afterCleanupPump: async () => {
        if (runtime !== undefined && env?.hosting !== undefined) {
          await runtime.retryStartupReconciliation(
            env.hosting.supervisor.withCredentialMaintenance.bind(env.hosting.supervisor),
          );
        }
      },
    },
    appDatabaseAdminRuntime: (storage) => {
      runtime = startAppDatabase(config, config.auth!, config.appDatabase!, config.secretsKey!, storage, {
        gatePort: tenantPort,
        databaseAllocationReady: () => true,
        diskCapacity: () => ({ freeBytes: Number.MAX_SAFE_INTEGER, floorBytes: 0 }),
        onVerifierWrite: async (projectId, scope) => {
          const current = served.filter((guest) => guest.projectId === projectId && guest.scope === scope).some((guest) =>
            env?.hosting?.world.sandboxes.has(guest.sandboxId as never),
          );
          writes.push({ projectId, scope, alive: current });
        },
      });
      return runtime.admin;
    },
  });
  const appDatabaseRuntime = runtime;
  if (appDatabaseRuntime === undefined) throw new Error("production app-database runtime was not constructed");
  appDatabaseRuntime.setCapacityWatch({ state: () => "ok", waitForReady: async () => "ready" } as never);
  await appDatabaseRuntime.reconcileBeforeHosting(env.hosting!.supervisor.withCredentialMaintenance.bind(env.hosting!.supervisor));
  managed = appDatabaseRuntime.managed;
  env.hosting!.world.beforeServe = async (id, request) => {
    const url = request.env?.DATABASE_URL;
    if (url === undefined) throw new Error("production DATABASE_URL missing from served guest");
    const parsed = new URL(url);
    const scope: AppDatabaseScope = parsed.pathname.endsWith("_pv") ? "preview" : "production";
    const sandbox = env!.hosting!.world.sandboxes.get(id as never);
    if (sandbox === undefined) throw new Error("served guest is absent from fake BoxLite runtime");
    const guest = { projectId: sandbox.spec.owner.projectId!, scope, url, sandboxId: id };
    served.push(guest);
    for (const waiter of [...servedWaiters]) if (waiter.matches(guest)) waiter.resolve(guest);
  };
  bindAppDatabaseCredentialMaintenance(appDatabaseRuntime, env.hosting!.supervisor);
  appDatabaseRuntime.startQuotaWatcher();
});

afterAll(async () => {
  await runtime?.close();
  await env?.cleanup();
});

async function createGuest(scope: AppDatabaseScope): Promise<CredentialFixture> {
  const project = await createProject({ server: env!.server, adminToken: env!.adminToken });
  const provision = await api(env!.server, `/v1/projects/${project.id}/database`, project.token, "POST");
  if (provision.status !== 200) throw new Error(`initial app-database provisioning failed: project=${project.id} status=${provision.status}`);
  writes.length = 0;
  const upload = encodeArtifactUpload({
    "index.html": "<!doctype html><title>credential wiring</title>",
    "server/entry.mjs": "export default {}",
    ".manyforge/runtime.json": JSON.stringify(descriptor),
  });
  const uploaded = await call(env!.server, MGMT, `/v1/projects/${project.id}/artifacts`, uploadInit(upload, project.token));
  expect([200, 201]).toContain(uploaded.status);
  const preview = await env!.hosting!.settle(api(env!.server, `/v1/projects/${project.id}/previews`, project.token, "POST", {
    digest: upload.digest,
    ttlSeconds: 3600,
  }));
  if (preview.status !== 201) throw new Error(`preview create failed: project=${project.id} scope=${scope} status=${preview.status}`);
  if (scope === "production") {
    const publish = await env!.hosting!.settle(api(env!.server, `/v1/projects/${project.id}/publish`, project.token, "POST", {
      digest: upload.digest,
      expectedCurrentDigest: null,
    }));
    expect(publish.status).toBe(200);
  }
  await env!.hosting!.settle(env!.hosting!.supervisor.converge(project.id, { scope }));
  if (scope === "production") await env!.hosting!.settle(env!.hosting!.supervisor.converge(project.id, { scope: "preview" }));
  const guest = await waitForServed(project.id, scope, 0);
  return { projectId: project.id, token: project.token, initialUrl: guest.url, digest: upload.digest };
}

async function writePendingRotation(projectId: string, scope: AppDatabaseScope): Promise<void> {
  const store = appStore();
  const password = randomBytes(24).toString("base64url");
  const crypto = appCrypto!;
  const changed = env!.storage.sqlite.query(
    `UPDATE project_app_databases
        SET state = 'provisioning', failure_reason = NULL, password_enc = ?, key_version = ?,
            secret_version = secret_version + 1
      WHERE project_id = ? AND scope = ? AND state = 'ready' AND quota_suspended = 0 AND deleted_at IS NULL`,
  ).run(crypto.seal(password, { projectId, scope }), crypto.keyVersion, projectId, scope);
  if (changed.changes !== 1 || store.get(projectId, scope)?.state !== "provisioning") {
    throw new Error(`could not stage ${scope} credential rotation`);
  }
}

async function stageSuspendedRotationWithoutNotification(projectId: string, scope: AppDatabaseScope): Promise<void> {
  const password = randomBytes(24).toString("base64url");
  const sealed = appCrypto!.seal(password, { projectId, scope });
  const changed = env!.storage.sqlite.query(
    `UPDATE project_app_databases
        SET state = 'suspended', failure_reason = NULL, password_enc = ?, key_version = ?,
            secret_version = secret_version + 1, quota_suspended = 1, suspended_state = 'provisioning',
            suspended_failure_reason = NULL
      WHERE project_id = ? AND scope = ? AND deleted_at IS NULL`,
  ).run(sealed, appCrypto!.keyVersion, projectId, scope);
  if (changed.changes !== 1) throw new Error(`could not stage suspended ${scope} rotation intent`);
}

async function assertCredentialReplacement(
  projectId: string,
  scope: AppDatabaseScope,
  originalUrl: string,
  afterServeStart: number,
): Promise<void> {
  const writesForScope = writes.filter((write) => write.projectId === projectId && write.scope === scope);
  expect(writesForScope).toHaveLength(1);
  expect(writesForScope[0]!.alive).toBe(false);
  const replacement = served.slice(afterServeStart).find((guest) => guest.projectId === projectId && guest.scope === scope);
  expect(replacement).toBeDefined();
  const current = new Client({ connectionString: replacement!.url, connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MS });
  try {
    await current.connect();
  } catch {
    throw new Error(`replacement credential rejected: project=${projectId} scope=${scope} sandboxId=${replacement!.sandboxId}`);
  }
  expect((await current.query<{ ok: number }>("SELECT 1 AS ok")).rows[0]?.ok).toBe(1);
  await current.end();
  const old = new Client({ connectionString: originalUrl, connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MS });
  const oldFailure = await old.connect().then(() => undefined, (error: unknown) => error as { code?: string });
  await old.end().catch(() => {});
  expect(oldFailure).toBeDefined();
  expect(oldFailure?.code === "28P01" || oldFailure?.code === "28000").toBe(true);
}

function holdDestroy(projectId: string, scope: AppDatabaseScope): {
  entered: Promise<void>;
  release: () => void;
  sandboxId: string;
} {
  const target = served.findLast((guest) =>
    guest.projectId === projectId && guest.scope === scope && env!.hosting!.world.sandboxes.has(guest.sandboxId as never),
  );
  if (target === undefined) throw new Error(`no active ${scope} guest to hold`);
  let signal!: () => void;
  let unblock!: () => void;
  const entered = new Promise<void>((resolve) => (signal = resolve));
  const blocked = new Promise<void>((resolve) => (unblock = resolve));
  let consumed = false;
  env!.hosting!.world.beforeDestroy = async (id) => {
    const guest = served.find((candidate) => candidate.sandboxId === id);
    if (!consumed && id === target.sandboxId && guest?.projectId === projectId && guest.scope === scope) {
      consumed = true;
      signal();
      await blocked;
    }
  };
  return { entered, release: unblock, sandboxId: target.sandboxId };
}

async function settleReplacement(projectId: string, scope: AppDatabaseScope, start: number): Promise<void> {
  await env!.hosting!.settle(env!.hosting!.supervisor.converge(projectId, { scope }));
  await waitForServed(projectId, scope, start);
}

async function rotateRouteCell(fixture: CredentialFixture): Promise<void> {
  const { projectId, token, initialUrl } = fixture;
  const start = served.length;
  const barrier = holdDestroy(projectId, "production");
  const operation = env!.hosting!.settle(api(env!.server, `/v1/projects/${projectId}/database/rotate`, token, "POST", { scope: "production" }));
  await barrier.entered;
  expect(writes.filter((write) => write.projectId === projectId)).toHaveLength(0);
  barrier.release();
  const result = await operation;
  if (result.status !== 200) throw new Error(`rotate failed: project=${projectId} scope=production status=${result.status}`);
  await settleReplacement(projectId, "production", start);
  await assertCredentialReplacement(projectId, "production", initialUrl, start);
  writes.length = 0;
}

async function quotaResumeCell(fixture: CredentialFixture, initialUrl: string): Promise<void> {
  const { projectId, token } = fixture;
  const barrier = holdDestroy(projectId, "preview");
  readinessOverride = "pending";
  await stageSuspendedRotationWithoutNotification(projectId, "preview");
  const row = appStore().get(projectId, "preview")!;
  await (runtime!.admin.provisioner as AppDatabaseProvisioner).withScopeLock(projectId, "preview", async (client) => {
    await client.query(`ALTER ROLE "${row.roleName.replaceAll('"', '""')}" NOLOGIN`);
  });
  const start = served.length;
  const operation = env!.hosting!.settle(api(env!.server, `/v1/projects/${projectId}/database/quota`, env!.adminToken, "POST", {
    scope: "preview",
    quotaBytes: 2 * 1024 * 1024 * 1024,
  }));
  const quotaBarrier = await Promise.race([
    barrier.entered.then(() => "destroy-entered" as const),
    operation.then((result) => ({ result })),
  ]);
  if (quotaBarrier !== "destroy-entered") {
    throw new Error(
      `quota route skipped expected destruction: project=${projectId} scope=preview status=${quotaBarrier.result.status} ` +
        `writeCount=${writes.filter((write) => write.projectId === projectId).length}`,
    );
  }
  expect(writes.filter((write) => write.projectId === projectId)).toHaveLength(0);
  barrier.release();
  const result = await operation;
  expect([200, 202]).toContain(result.status);
  readinessOverride = undefined;
  await settleReplacement(projectId, "preview", start);
  await assertCredentialReplacement(projectId, "preview", initialUrl, start);
  writes.length = 0;
}

async function startupReconcileCell(fixture: CredentialFixture, initialUrl: string): Promise<void> {
  const { projectId } = fixture;
  const barrier = holdDestroy(projectId, "production");
  await writePendingRotation(projectId, "production");
  const start = served.length;
  const maintenance = env!.hosting!.supervisor.withCredentialMaintenance.bind(env!.hosting!.supervisor);
  const operation = (runtime!.admin.provisioner as AppDatabaseProvisioner).reconcile(maintenance);
  await barrier.entered;
  expect(writes.filter((write) => write.projectId === projectId)).toHaveLength(0);
  barrier.release();
  const report = await operation;
  if (report.failed.length !== 0) {
    throw new Error(`startup credential reconciliation failed: project=${projectId} scopeCount=${report.failed.length}`);
  }
  await settleReplacement(projectId, "production", start);
  await assertCredentialReplacement(projectId, "production", initialUrl, start);
  writes.length = 0;
}

async function createEnsureCell(fixture: CredentialFixture): Promise<void> {
  const { projectId, token } = fixture;
  const immediatelyPrevious = served.findLast((guest) =>
    guest.projectId === projectId && guest.scope === "production" && env!.hosting!.world.sandboxes.has(guest.sandboxId as never),
  );
  if (immediatelyPrevious === undefined) throw new Error(`no active production guest before rejected-destroy cell: project=${projectId}`);
  env!.hosting!.world.failDestroy = true;
  await writePendingRotation(projectId, "production");
  const failed = await env!.hosting!.settle(api(env!.server, `/v1/projects/${projectId}/database`, token, "POST"));
  expect(failed.status).toBe(500);
  expect(writes.filter((write) => write.projectId === projectId)).toHaveLength(0);
  expect(env!.hosting!.supervisor.routeFor({ kind: "site", projectId }).ok).toBe(false);

  env!.hosting!.world.failDestroy = false;
  env!.hosting!.supervisor.kick(projectId);
  const start = served.length;
  const retried = await env!.hosting!.settle(api(env!.server, `/v1/projects/${projectId}/database`, token, "POST"));
  expect(retried.status).toBe(200);
  await settleReplacement(projectId, "production", start);
  await assertCredentialReplacement(projectId, "production", immediatelyPrevious.url, start);
}

test("production credential-write wiring covers rotate, quota resume, startup reconcile and rejected destroy", async () => {
  const fixture = await createGuest("production");
  await withPhaseDeadline("production-rotate", rotateRouteCell(fixture));
  const currentProduction = served.findLast((guest) =>
    guest.projectId === fixture.projectId && guest.scope === "production" && env!.hosting!.world.sandboxes.has(guest.sandboxId as never),
  );
  if (currentProduction === undefined) throw new Error("rotate did not serve a replacement production guest");
  await withPhaseDeadline("production-startup-reconcile", startupReconcileCell(fixture, currentProduction.url));
  const currentPreview = served.findLast((guest) =>
    guest.projectId === fixture.projectId && guest.scope === "preview" && env!.hosting!.world.sandboxes.has(guest.sandboxId as never),
  );
  if (currentPreview === undefined) throw new Error("production fixture did not keep its preview guest live");
  await withPhaseDeadline("preview-quota-resume", quotaResumeCell(fixture, currentPreview.url));
  await withPhaseDeadline("production-rejected-destroy", createEnsureCell(fixture));
});

test("failed startup database reconciliation retries only that scope on a later cleanup pump", async () => {
  const phase = (async () => {
    const fixture = await createGuest("production");
    const previewBefore = served.findLast((guest) => guest.projectId === fixture.projectId && guest.scope === "preview");
    const productionBefore = served.findLast((guest) => guest.projectId === fixture.projectId && guest.scope === "production");
    if (previewBefore === undefined || productionBefore === undefined) throw new Error("both startup scopes must be live");
    await writePendingRotation(fixture.projectId, "production");
    await writePendingRotation(fixture.projectId, "preview");
    writes.length = 0;
    const previewStart = served.length;
    const productionStart = served.length;
    let productionAttempted = false;
    const supervisor = env!.hosting!.supervisor;
    const withMaintenance = async <T>(
      projectId: string,
      scope: AppDatabaseScope,
      operation: () => Promise<T>,
    ): Promise<T> => {
      if (scope === "production" && !productionAttempted) {
        productionAttempted = true;
        throw new Error("production startup cleanup is pending");
      }
      return supervisor.withCredentialMaintenance(projectId, scope, operation);
    };
    const first = await runtime!.reconcileBeforeHosting(withMaintenance);
    expect(first).toBe("ready");
    expect(writes.filter((write) => write.projectId === fixture.projectId && write.scope === "production")).toHaveLength(0);
    expect(writes.filter((write) => write.projectId === fixture.projectId && write.scope === "preview")).toMatchObject([{ alive: false }]);

    // Direct startup reconciliation does not depend on a managed-store notification here: the raw SQL staging above
    // intentionally bypasses that test seam. A later pump must retry only the failed production scope.
    supervisor.kick(fixture.projectId);
    await settleReplacement(fixture.projectId, "preview", previewStart);
    await assertCredentialReplacement(fixture.projectId, "preview", previewBefore.url, previewStart);

    await settleReplacement(fixture.projectId, "production", productionStart);
    await assertCredentialReplacement(fixture.projectId, "production", productionBefore.url, productionStart);
    expect(writes.filter((write) => write.projectId === fixture.projectId && write.scope === "production")).toMatchObject([{ alive: false }]);
  })();
  await withPhaseDeadline("production-scope-retry", phase);
});

