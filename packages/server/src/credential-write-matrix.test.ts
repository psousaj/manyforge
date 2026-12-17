import { afterEach, describe, expect, test } from "bun:test";
import {
  AppDatabaseQuotaWatcher,
  DEFAULT_DATABASE_QUOTA_BYTES,
} from "@manyforge/app-database";
import type { AppDatabaseScope } from "@manyforge/storage";
import {
  api,
  call,
  createProject,
  fakeAppDatabaseAdmin,
  MGMT,
  setup,
  uploadInit,
  type Env,
} from "./test-support";
import { encodeArtifactUpload } from "./upload-format";

type Entry = "rotate route" | "create_database ensure" | "startup reconcile" | "quota resume";
type GuestState = "live guest" | "pre-maintenance pending destroy" | "destroy rejected";
const entries: Entry[] = ["rotate route", "create_database ensure", "startup reconcile", "quota resume"];
const guestStates: GuestState[] = ["live guest", "pre-maintenance pending destroy", "destroy rejected"];
const scopes: AppDatabaseScope[] = ["production", "preview"];

const runtimeDescriptor = {
  schema: 1,
  kind: "elysia",
  runtime: "bun-1.4.5",
  entry: "server/entry.mjs",
  health: { path: "/healthz", timeoutSeconds: 5 },
  env: { required: ["DATABASE_URL"], optional: [] },
};

let openEnvs: Env[] = [];
afterEach(async () => {
  for (const env of openEnvs) await env.cleanup();
  openEnvs = [];
});

const databaseApi = (env: Env, projectId: string, token: string, method: string, body?: unknown, suffix = "") =>
  api(env.server, `/v1/projects/${projectId}/database${suffix}`, token, method, body);

async function uploadDynamic(env: Env, projectId: string, token: string, marker = "base"): Promise<string> {
  const encoded = encodeArtifactUpload({
    "index.html": `<!doctype html><title>credential-write matrix ${marker}</title>`,
    "server/entry.mjs": "export default {}",
    ".manyforge/runtime.json": JSON.stringify(runtimeDescriptor),
  });
  const response = await call(env.server, MGMT, `/v1/projects/${projectId}/artifacts`, uploadInit(encoded, token));
  expect([200, 201]).toContain(response.status);
  return encoded.digest;
}

async function startGuest(
  env: Env & { hosting: NonNullable<Env["hosting"]> },
  projectId: string,
  token: string,
  scope: AppDatabaseScope,
  ttlSeconds = 3600,
  marker = "base",
): Promise<{ digest: string; previewId: string }> {
  const digest = await uploadDynamic(env, projectId, token, marker);
  const preview = await env.hosting.settle(api(env.server, `/v1/projects/${projectId}/previews`, token, "POST", {
    digest,
    ttlSeconds,
  }));
  if (preview.status !== 201) throw new Error(`preview request failed: ${preview.status} ${preview.text}`);
  const previewId = preview.json.previewId as string;
  if (scope === "production") {
    const published = await env.hosting.settle(api(env.server, `/v1/projects/${projectId}/publish`, token, "POST", {
      digest,
      expectedCurrentDigest: null,
    }));
    expect(published.status).toBe(200);
    expect((await env.hosting.settle(api(
      env.server,
      `/v1/projects/${projectId}/previews/${previewId}`,
      token,
      "DELETE",
    ))).status).toBe(204);
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    if ([...env.hosting.world.sandboxes.values()].some((sandbox) => sandbox.spec.owner.projectId === projectId)) break;
    await env.hosting.clock.advance(250);
  }
  expect(env.hosting.world.sandboxes.size).toBeGreaterThan(0);
  return { digest, previewId };
}

type Cell = {
  readonly entry: Entry;
  readonly guest: GuestState;
  readonly scope: AppDatabaseScope;
  readonly env: Env & { hosting: NonNullable<Env["hosting"]> };
  readonly projectId: string;
  readonly token: string;
  readonly digest: string;
  readonly writes: Array<{ scope: AppDatabaseScope; version: number; targetGuestAlive: boolean }>;
  readonly serveEnvs: Array<{
    url: string;
    currentVersion: number;
    sandboxId: string;
    projectId: string;
    scope: AppDatabaseScope;
  }>;
  readonly writeServeOffsets: number[];
  readonly targetGuestAlive: () => boolean;
  readonly holdNextServe: (scope: AppDatabaseScope) => { readonly entered: Promise<void>; release(): void };
  readonly triggerEntry: () => Promise<unknown>;
  readonly releaseDestroy: () => void;
  readonly rejectDestroy: () => void;
  readonly destroyEntered: Promise<void>;
  readonly waitForConfirmedDestroy: () => Promise<void>;
  readonly pendingPromotion: Promise<unknown> | undefined;
  readonly productionDrainPending: boolean;
  readonly close: () => Promise<void>;
};

/**
 * Each cell uses the real supervisor, management handler and durable test stores. PostgreSQL's verifier boundary is the
 * existing fake provisioner's onVerifierWrite seam; quota resume uses the real watcher and HTTP route with a bounded PG
 * query fake. Production pending-destroy cells publish a replacement and hold the previous production instance's drain.
 */
async function setupCell(entry: Entry, guest: GuestState, scope: AppDatabaseScope): Promise<Cell> {
  const versions: Record<AppDatabaseScope, number> = { production: 1, preview: 1 };
  const writes: Cell["writes"] = [];
  const serveEnvs: Cell["serveEnvs"] = [];
  let nextServeBarrier:
    | { readonly scope: AppDatabaseScope; readonly entered: () => void; readonly released: Promise<void> }
    | undefined;
  let fake!: ReturnType<typeof fakeAppDatabaseAdmin>;
  const env = await setup({
    mode: "artifact-hosting",
    appDatabaseAdmin: (storage) => {
      fake = fakeAppDatabaseAdmin(storage);
      fake.onVerifierWrite = (projectId, writtenScope) => {
        versions[writtenScope] = (versions[writtenScope] ?? 0) + 1;
        writes.push({
          scope: writtenScope,
          version: versions[writtenScope] ?? 0,
          targetGuestAlive: serveEnvs.some((served) =>
            served.projectId === projectId && served.scope === writtenScope &&
            (envRef?.hosting?.world.sandboxes.has(served.sandboxId as never) ?? false),
          ),
        });
      };
      return fake;
    },
    hosting: {
      config: {
        maxInstances: 3,
        ...(entry === "rotate route" && guest === "pre-maintenance pending destroy" && scope === "production"
          ? { maxMemoryMiB: 1024 }
          : {}),
      },
      managed: {
        readiness: () => "ready",
        hasIntent: () => true,
        forScope: (_projectId, managedScope) => ({
          values: {
            DATABASE_URL:
              `postgres://tenant@10.250.47.2/app?scope=${managedScope}&credentialVersion=${versions[managedScope]}`,
          },
          version: versions[managedScope] ?? 0,
          extraSecrets: {},
          privateAddresses: ["10.250.47.2"],
        }),
      },
    },
  });
  // The callback above runs only after the hosting fixture exists; this avoids a circular constructor dependency.
  let envRef: Env | undefined = env;
  openEnvs.push(env);
  if (env.hosting === undefined || env.appDatabase === undefined) throw new Error("matrix fixture did not enable hosting and app databases");
  const project = await createProject(env);
  const initial = await databaseApi(env, project.id, project.token, "POST");
  expect(initial.status).toBe(200);
  writes.length = 0;

  env.hosting.world.beforeServe = async (id, request) => {
    const url = request.env?.DATABASE_URL;
    if (url === undefined) throw new Error("managed database URL missing from a served guest");
    const parsed = new URL(url);
    const servedScope = parsed.searchParams.get("scope") as AppDatabaseScope;
    const sandbox = env.hosting!.world.sandboxes.get(id as never);
    if (sandbox === undefined) throw new Error("served sandbox is missing from the fake world");
    serveEnvs.push({
      url,
      currentVersion: versions[servedScope] ?? 0,
      sandboxId: id,
      projectId: sandbox.spec.owner.projectId,
      scope: servedScope,
    });
    if (nextServeBarrier?.scope === servedScope) {
      const barrier = nextServeBarrier;
      nextServeBarrier = undefined;
      barrier.entered();
      await barrier.released;
    }
  };
  const target = await startGuest(
    env as Env & { hosting: NonNullable<Env["hosting"]> },
    project.id,
    project.token,
    scope,
    3600,
  );
  const targetGuestAlive = (): boolean => {
    return serveEnvs.some((served) =>
      served.projectId === project.id && served.scope === scope && env.hosting!.world.sandboxes.has(served.sandboxId as never),
    );
  };
  const writeServeOffsets: number[] = [];
  const oldWriteSpy = fake.onVerifierWrite;
  fake.onVerifierWrite = (projectId, writtenScope) => {
    oldWriteSpy?.(projectId, writtenScope);
    // Record after the fake verifier callback has made the new credential version observable.
    if (writtenScope === scope) writeServeOffsets.push(serveEnvs.length);
  };

  if (entry === "create_database ensure" || entry === "startup reconcile" || entry === "quota resume") {
    fake.store.beginRotation(project.id, scope, {
      passwordEnc: fake.crypto.seal("matrix-next-password", { projectId: project.id, scope }),
      keyVersion: fake.crypto.keyVersion,
    });
  }
  if (entry === "quota resume") fake.store.suspend(project.id, scope);

  let destroyEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => (destroyEntered = resolve));
  const blocked = new Promise<void>((resolve) => (release = resolve));
  let barrierArmed = false;
  let barrierConsumed = false;
  env.hosting.world.beforeDestroy = async (id) => {
    if (barrierArmed && !barrierConsumed && id === barrierSandboxId) {
      barrierConsumed = true;
      destroyEntered();
      await blocked;
    }
  };
  let barrierSandboxId: string | undefined;
  let pendingPromotion: Promise<unknown> | undefined;
  let productionDrainPending = false;

  if (guest === "live guest") {
    barrierSandboxId = [...env.hosting.world.sandboxes.values()]
      .find((sandbox) => sandbox.spec.owner.projectId === project.id)?.id;
    barrierArmed = true;
  } else if (guest === "pre-maintenance pending destroy" && scope === "preview") {
    const previewSandbox = [...env.hosting.world.sandboxes.values()].find((sandbox) => sandbox.spec.owner.projectId === project.id);
    barrierSandboxId = previewSandbox?.id;
    barrierArmed = true;
    const expiry = env.hosting.clock.advance(3_600_500);
    await entered;
    void expiry;
  } else if (guest === "pre-maintenance pending destroy" && scope === "production") {
    const next = await startGuest(
      env as Env & { hosting: NonNullable<Env["hosting"]> },
      project.id,
      project.token,
      "preview",
      3600,
      "next-release",
    );
    const oldProduction = env.hosting.supervisor.status().instances.find(
      (instance) => instance.projectId === project.id && instance.kind === "production" && instance.status === "ready",
    );
    if (oldProduction === undefined) throw new Error("old production instance is missing before promotion");
    const oldSandbox = [...env.hosting.world.sandboxes.values()].find(
      (sandbox) => sandbox.spec.owner.deploymentId === oldProduction.id,
    );
    if (oldSandbox === undefined) throw new Error("old production sandbox is missing before promotion");
    barrierSandboxId = oldSandbox.id;
    barrierArmed = true;
    pendingPromotion = env.hosting.settle(api(env.server, `/v1/projects/${project.id}/publish`, project.token, "POST", {
      digest: next.digest,
      expectedCurrentDigest: target.digest,
    }));
    await entered;
    // Promotion is synchronous before drainAndDestroy invokes the adapter. Reaching this ID-filtered barrier means the
    // prior production sandbox is now in the post-promotion draining phase and still exists pending adapter confirmation.
    productionDrainPending = env.hosting.world.sandboxes.has(oldSandbox.id);
  }

  let quotaWatcher: AppDatabaseQuotaWatcher | undefined;
  if (entry === "quota resume") {
    let login = false;
    const row = fake.store.get(project.id, scope)!;
    quotaWatcher = new AppDatabaseQuotaWatcher({
      store: fake.store,
      pool: {
        query: async (sql: string) => {
          if (sql.includes("shobj_description")) {
            return { rows: [{ marker: `manyforge-appdb:v1:${row.projectId}:${row.scope}:${row.roleName}`, owner: row.roleName }] };
          }
          if (sql.includes("pg_database_size")) return { rows: [{ size_bytes: "1" }] };
          if (sql.includes("ALTER ROLE") && sql.includes("NOLOGIN")) login = false;
          else if (sql.includes("ALTER ROLE") && sql.includes("LOGIN")) login = true;
          if (sql.includes("rolcanlogin")) return { rows: [{ rolcanlogin: login }] };
          if (sql.includes("count(*)::text")) return { rows: [{ count: "0" }] };
          return { rows: [] };
        },
      } as never,
      onResumeProvisioning: async (id, resumedScope) => {
        const result = await fake.provisioner.ensureProvisioned(id, resumedScope);
        if (result.ok) login = true;
        return result.ok;
      },
      withCredentialMaintenance: (id, resumedScope, operation) =>
        env.hosting!.supervisor.withCredentialMaintenance(id, resumedScope, operation),
    });
    fake.applyQuotaWithOutcome = (id, resumedScope) => quotaWatcher!.applyQuotaWithOutcome(id, resumedScope);
    Object.assign(fake, { quotaApplyUsesMaintenance: true });
    // Keep the watcher alive for the cell and close it from the trigger wrapper.
  }

  const triggerEntry = async (): Promise<unknown> => {
    try {
      if (entry === "rotate route") {
        return await env.hosting!.settle(databaseApi(env, project.id, project.token, "POST", { scope }, "/rotate"));
      }
      if (entry === "create_database ensure") {
        return await env.hosting!.settle(databaseApi(env, project.id, project.token, "POST"));
      }
      if (entry === "startup reconcile") {
        return await fake.reconcile((id, reconcileScope, operation) =>
          env.hosting!.supervisor.withCredentialMaintenance(id, reconcileScope, operation));
      }
      return await env.hosting!.settle(databaseApi(env, project.id, env.adminToken, "POST", {
        scope,
        quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES * 2,
      }, "/quota"));
    } catch (error) {
      return error;
    }
  };
  const holdNextServe = (serveScope: AppDatabaseScope) => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    nextServeBarrier = { scope: serveScope, entered: enter, released };
    return { entered, release };
  };

  const releaseDestroy = (): void => {
    barrierArmed = false;
    release();
  };
  const rejectDestroy = (): void => {
    env.hosting!.world.failDestroy = true;
    releaseDestroy();
  };
  const waitForConfirmedDestroy = async (): Promise<void> => {
    env.hosting!.world.failDestroy = false;
    releaseDestroy();
    env.hosting!.supervisor.kick(project.id);
    await env.hosting!.clock.advance(500);
    await env.hosting!.settle(env.hosting!.supervisor.converge(project.id, { scope }));
  };

  void target;
  return {
    entry,
    guest,
    scope,
    env: env as Env & { hosting: NonNullable<Env["hosting"]> },
    projectId: project.id,
    token: project.token,
    digest: target.digest,
    writes,
    serveEnvs,
    writeServeOffsets,
    targetGuestAlive,
    holdNextServe,
    triggerEntry,
    releaseDestroy,
    rejectDestroy,
    destroyEntered: entered,
    waitForConfirmedDestroy,
    pendingPromotion,
    productionDrainPending,
    close: async () => { await quotaWatcher?.close(); },
  };
}

describe.each(entries)("credential writes through %s", (entry) => {
  describe.each(guestStates)("with %s", (guest) => {
    test.each(scopes)("%s scope", async (scope) => {
      const cell = await setupCell(entry, guest, scope);
      const { env, projectId, writes, serveEnvs, triggerEntry } = cell;

      if (guest === "destroy rejected") env.hosting.world.failDestroy = true;
      const operation = triggerEntry();

      if (guest === "live guest") {
        // The actual destroy callback is held before adapter confirmation; the verifier boundary must remain untouched.
        await cell.destroyEntered;
        expect(writes).toHaveLength(0);
      } else if (guest === "pre-maintenance pending destroy") {
        // Preview expiry begins before maintenance; production promotion drains the previous same-project production instance.
        expect(writes).toHaveLength(0);
        if (scope === "production") expect(cell.productionDrainPending).toBe(true);
        if (scope === "preview") expect(cell.targetGuestAlive()).toBe(true);
        if (scope === "production") {
          // The rollout owns the project actor while the old production guest is draining.
          cell.releaseDestroy();
          await cell.pendingPromotion;
          await operation;
        }
      } else {
        cell.rejectDestroy();
        await operation;
        expect(writes).toHaveLength(0);
        const servesWhileBlocked = serveEnvs.length;
        env.hosting.supervisor.kick(projectId);
        await env.hosting.clock.advance(500);
        expect(serveEnvs.length).toBe(servesWhileBlocked);
        await cell.waitForConfirmedDestroy();
        await triggerEntry();
      }

      if (guest !== "destroy rejected") {
        cell.releaseDestroy();
        await operation;
      }
      await env.hosting.clock.advance(1_000);
      await env.hosting.settle(env.hosting.supervisor.converge(projectId, { scope }));
      await env.hosting.settle(env.hosting.supervisor.idle());

      expect(writes.filter((write) => write.scope === scope)).toHaveLength(1);
      expect(writes.filter((write) => write.scope !== scope)).toHaveLength(0);
      const newVersion = writes.find((write) => write.scope === scope)?.version;
      if (newVersion === undefined) throw new Error("verifier write version missing");
      expect(writes.find((write) => write.scope === scope)?.targetGuestAlive).toBe(false);
      if (entry === "rotate route" && guest === "pre-maintenance pending destroy" && scope === "production") {
        // A later preview serve may retain the preview credential generation; it must not be mistaken for
        // a stale production guest by this production-scoped write assertion.
        const barrier = cell.holdNextServe("preview");
        const preview = await api(env.server, `/v1/projects/${projectId}/previews`, cell.token, "POST", {
          digest: cell.digest,
          ttlSeconds: 3600,
        });
        expect(preview.status).toBe(201);
        await barrier.entered;
        barrier.release();
        await env.hosting.settle(env.hosting.supervisor.converge(projectId, { scope: "preview" }));
        expect(serveEnvs.slice(cell.writeServeOffsets.at(-1) ?? serveEnvs.length).some((served) =>
          served.projectId === projectId &&
          served.scope === "preview" &&
          Number(new URL(served.url).searchParams.get("credentialVersion")) === 2,
        )).toBe(true);
      }
      const afterWrite = serveEnvs.slice(cell.writeServeOffsets.at(-1) ?? serveEnvs.length);
      const matchingDispatches = afterWrite.filter((served) =>
        served.projectId === projectId && served.scope === scope,
      );
      const previewExpired = scope === "preview" && guest === "pre-maintenance pending destroy";
      if (previewExpired) expect(matchingDispatches).toHaveLength(0);
      else expect(matchingDispatches.length).toBeGreaterThan(0);
      for (const served of afterWrite) {
        if (served.projectId !== projectId || served.scope !== scope) continue;
        const parsed = new URL(served.url);
        expect(Number(parsed.searchParams.get("credentialVersion"))).toBe(served.currentVersion);
        expect(Number(parsed.searchParams.get("credentialVersion"))).toBe(newVersion);
      }
      await cell.close();
    });
  });
});
