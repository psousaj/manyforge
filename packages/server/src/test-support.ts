import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  S3BlobBackend,
  openArtifactStore,
  openObjectArtifactStore,
  type AnyArtifactStore,
  type ArtifactLimits,
  type ArtifactStore,
  type ObjectArtifactStore,
} from "@manyforge/artifacts";
import { startFakeS3, type FakeS3 } from "@manyforge/artifacts/test-support";
import { projectSiteLabel, type HostLayout } from "@manyforge/gateway";
import { createAuthCrypto, type ProvisionError, type ProvisionResult } from "@manyforge/auth-service";
import {
  DEFAULT_DATABASE_QUOTA_BYTES,
  createAppDatabaseCrypto,
  deriveAppDatabaseNames,
  type AppDatabaseCrypto,
  type AppDatabaseProvisionError,
  type AppDatabaseProvisionResult,
} from "@manyforge/app-database";
import { createSupervisor, hostingConfig, type HostingConfig, type HostingEvent, type Supervisor } from "@manyforge/hosting";
import { FakeClock, FakeWorld } from "@manyforge/hosting/test-support";
import { createSecretBox, type SecretBox } from "@manyforge/secrets";
import {
  ArtifactRuntimeStore,
  DeploymentStore,
  ENV_HKDF_INFO,
  PreviewStore,
  ProjectAppDatabaseStore,
  ProjectAuthStore,
  ProjectEnvStore,
  ProjectRuntimeStore,
  ReleaseStore,
  RolloutStore,
  RuntimeInstanceStore,
  openStorage,
  type AppDatabaseScope,
  type Storage,
} from "@manyforge/storage";
import type { HostingBackend } from "./hosting-api";
import type { AppDatabaseAdmin, AuthAdmin } from "./app";
import type { McpConfig, ServerMode } from "./config";
import { prepareStagingRoot } from "./mcp-uploads";
import { FakeDomainProvider, FakeTxtVerifier } from "./domains/testing";
import type { DashboardFiles } from "./dashboard-static";
import { createServer, type CreateServerOptions, type Server, type TuningOptions } from "./server";
import { ARTIFACT_UPLOAD_CONTENT_TYPE } from "./upload-format";

export { DEFAULT_AUTH_PROVISION_TIMEOUT_MS } from "./app";

export const MGMT = "manage.forge.example";
export const PREVIEW_BASE = "forge-previews.example";
export const SITE_BASE = "forge-sites.example";
/** The flat layout's one shared base domain and its management host (one label under it). */
export const FLAT_BASE = "forge-flat.example";
export const FLAT_MGMT = `forge.${FLAT_BASE}`;
export const SECRET = new Uint8Array(32).fill(9);
export const NOW = 1_800_000_000_000;

/** The operator password the OAuth tests use. */
export const OPERATOR_PASSWORD = "correct horse battery staple";
let operatorHash: Promise<string> | undefined;
/**
 * An argon2id hash of `OPERATOR_PASSWORD` at the lowest accepted cost (m=19456, t=2), computed once.
 * Real deployments get theirs from `hash-password`.
 */
export function operatorPasswordHash(): Promise<string> {
  operatorHash ??= Bun.password.hash(OPERATOR_PASSWORD, { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 });
  return operatorHash;
}
export async function testMcpConfig(allowedOrigins: readonly string[] = [], allowStaticTokens = false): Promise<McpConfig> {
  const config = { allowedOrigins, allowStaticTokens } as { allowedOrigins: readonly string[]; allowStaticTokens: boolean };
  Object.defineProperty(config, "operatorPasswordHash", { value: await operatorPasswordHash(), enumerable: false });
  return config as McpConfig;
}

export const enc = new TextEncoder();

/** A fresh `mf-env-v1` box over a random master key: what `MANYFORGE_SECRETS_KEY` becomes in a real start. */
export function testEnvBox(): SecretBox {
  return createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO });
}

/**
 * The management API's view of ManyForge Auth with a real store (SQLite) and real encryption but a
 * provisioner that does not touch PostgreSQL. It mirrors the real one where the API depends on it:
 * calls for a project are single-flight; quick checks (disabled, already ready) come first; the
 * intent row is created only after an async window (the real one awaits its preflight there,
 * `holdProvisioning` opens it on demand); the row is re-read after the window and a disabled row is
 * refused; a failure after the row exists is recorded as `failed` with its fixed reason, while a
 * preflight-style failure leaves no row; a `failed` row goes back to `provisioning` before it is
 * driven again. Tests only; the real provisioner is exercised by `bun run test:pg`.
 */
export type FakeAuth = AuthAdmin & {
  readonly store: ProjectAuthStore;
  readonly provisionCalls: string[];
  readonly retired: string[];
  /**
   * When set, a run that gets past the quick checks and the hold fails with it. Reasons the real
   * provisioner reports before it has a row (`postgres_unreachable`, `admin_role_unsafe`,
   * `postgres_unsupported`) write nothing; any other reason creates the row and records `failed`.
   */
  failWith: ProvisionError | undefined;
  /**
   * Opens the async window before the intent row is created: runs wait there until `release()`.
   * `entered` resolves when the first run reaches it.
   */
  holdProvisioning(): { readonly release: () => void; readonly entered: Promise<void> };
  /** Called synchronously right before a run answers `auth_disabled`; lets a test interleave a re-enable. */
  onDisabledResult: (() => void) | undefined;
  /** Projects `provisioner.destroy` was called for. */
  readonly destroyCalls: string[];
  /** When set, `destroy` fails with it (nothing is changed). */
  destroyFailWith: ProvisionError | undefined;
};

export const FAKE_AUTH_KEY = new Uint8Array(32).fill(7);

export function fakeAuthAdmin(storage: Storage, options: { provisionTimeoutMs?: number } = {}): FakeAuth {
  const store = new ProjectAuthStore(storage.db);
  const crypto = createAuthCrypto({ masterKey: FAKE_AUTH_KEY });
  const inflight = new Map<string, Promise<ProvisionResult>>();
  let hold: { readonly released: Promise<void>; readonly enter: () => void } | undefined;

  const fail = (error: ProvisionError): ProvisionResult => ({ ok: false, error });
  const disabled = (): ProvisionResult => {
    fake.onDisabledResult?.();
    return fail({ code: "auth_disabled" });
  };

  async function run(projectId: string): Promise<ProvisionResult> {
    const current = store.get(projectId);
    if (current !== undefined && !current.enabled) return disabled();
    if (current?.state === "ready") return { ok: true, projectId, schemaVersion: 1, alreadyReady: true };

    if (hold !== undefined) {
      hold.enter();
      await hold.released;
    }
    const failure = fake.failWith;
    if (failure !== undefined && (failure.code === "admin_role_unsafe" || failure.code === "postgres_unsupported")) {
      return fail(failure);
    }
    if (failure?.code === "provisioning_failed" && failure.reason === "postgres_unreachable") return fail(failure);

    const hex = projectId.slice(4).replaceAll("-", "");
    const intent = store.ensureIntent(projectId, () => ({
      dbName: `mfa_${hex}`,
      ownerRole: `mfa_${hex}_own`,
      runtimeRole: `mfa_${hex}_rt`,
      rolePasswordEnc: crypto.seal("role-password", { projectId, column: "project_auth.role_password_enc" }),
      secretEnc: crypto.seal("project-secret", { projectId, column: "project_auth.secret_enc" }),
      keyVersion: crypto.keyVersion,
    }));
    if (!intent.ok) return fail({ code: "project_not_found" });
    // Fresh read after the window, like the real one under its lock.
    const fresh = store.get(projectId);
    if (fresh === undefined) return fail({ code: "project_not_found" });
    if (!fresh.enabled) return disabled();
    if (fresh.state === "ready") return { ok: true, projectId, schemaVersion: 1, alreadyReady: true };
    if (fresh.state === "failed") store.markProvisioning(projectId);
    if (failure?.code === "provisioning_failed") {
      if (failure.reason !== "lock_timeout") store.markFailed(projectId, failure.reason);
      return fail(failure);
    }
    if (failure !== undefined) return fail(failure);
    store.markReady(projectId, 1);
    return { ok: true, projectId, schemaVersion: 1, alreadyReady: false };
  }

  const fake: FakeAuth = {
    store,
    crypto,
    provisionCalls: [],
    retired: [],
    failWith: undefined,
    onDisabledResult: undefined,
    destroyCalls: [],
    destroyFailWith: undefined,
    ...(options.provisionTimeoutMs !== undefined ? { provisionTimeoutMs: options.provisionTimeoutMs } : {}),
    retire: async (projectId) => void fake.retired.push(projectId),
    holdProvisioning() {
      let release!: () => void;
      let enter!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const entered = new Promise<void>((resolve) => (enter = resolve));
      const mine = { released, enter };
      hold = mine;
      return {
        entered,
        release: () => {
          if (hold === mine) hold = undefined;
          release();
        },
      };
    },
    provisioner: {
      ensureProvisioned(projectId) {
        fake.provisionCalls.push(projectId);
        const running = inflight.get(projectId);
        if (running !== undefined) return running; // single-flight, like the real one
        const started = run(projectId).finally(() => inflight.delete(projectId));
        inflight.set(projectId, started);
        return started;
      },
      /** Records the call; there is no PostgreSQL to drop (the real provisioner's `destroy` is covered by the pg tests). */
      async destroy(projectId) {
        fake.destroyCalls.push(projectId);
        if (fake.destroyFailWith !== undefined) return { ok: false, error: fake.destroyFailWith };
        return { ok: true, projectId, existed: store.get(projectId) !== undefined };
      },
    },
  };
  return fake;
}

/** The password the fake app-database provisioner seals, so a canary test can assert it never leaves a response. */
export const FAKE_APP_DATABASE_PASSWORD = "CANARY_PASSWORD_3f9a1b2c8d4e5f60718293a4b5c6d7e8";
/** The gate address the fake provisions with (an RFC 1918 literal). */
export const FAKE_APP_DATABASE_GATE = { address: "10.250.47.2", port: 5432 } as const;
export const FAKE_APP_DATABASE_KEY = new Uint8Array(32).fill(11);

/**
 * The management API's view of the per-project app databases with a real store and real encryption but no PostgreSQL.
 * It provisions the database with `ensureProvisioned` (single-flight, idempotent, `suspended` refused), records `failed` with a
 * fixed reason, and can drop it. The gate and the password never touch PostgreSQL. Tests only.
 */
export type FakeAppDatabase = AppDatabaseAdmin & {
  readonly store: ProjectAppDatabaseStore;
  readonly crypto: AppDatabaseCrypto;
  readonly provisionCalls: string[];
  failWith: AppDatabaseProvisionError | undefined;
  /** Opens an async window before the intent rows are written; `entered` resolves when the first run reaches it. */
  holdProvisioning(): { readonly release: () => void; readonly entered: Promise<void> };
};

export function fakeAppDatabaseAdmin(storage: Storage, options: { provisionTimeoutMs?: number } = {}): FakeAppDatabase {
  const store = new ProjectAppDatabaseStore(storage.db);
  const crypto = createAppDatabaseCrypto({ masterKey: FAKE_APP_DATABASE_KEY });
  let hold: { readonly released: Promise<void>; readonly enter: () => void } | undefined;

  function provision(projectId: string, scope: AppDatabaseScope): Promise<AppDatabaseProvisionResult> {
    return (async (): Promise<AppDatabaseProvisionResult> => {
      const current = store.get(projectId, scope);
      if (current !== undefined && current.deletedAt === null) {
        if (current.state === "ready") return { ok: true, projectId, scope, alreadyReady: true };
        if (current.state === "suspended") return { ok: false, error: { code: "suspended" } };
      }
      if (hold !== undefined) {
        hold.enter();
        await hold.released;
      }
      const names = deriveAppDatabaseNames(projectId, scope);
      const intent = store.ensureIntent(projectId, scope, () => ({
        dbName: names.database,
        roleName: names.role,
        passwordEnc: crypto.seal(FAKE_APP_DATABASE_PASSWORD, { projectId, scope }),
        keyVersion: crypto.keyVersion,
        quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES,
      }));
      if (!intent.ok) return { ok: false, error: { code: "project_not_found" } };
      const fresh = store.get(projectId, scope);
      if (fresh === undefined || fresh.deletedAt !== null) return { ok: false, error: { code: "project_not_found" } };
      if (fresh.state === "ready") return { ok: true, projectId, scope, alreadyReady: true };
      if (fresh.state === "suspended") return { ok: false, error: { code: "suspended" } };
      const failure = fake.failWith;
      if (failure !== undefined) {
        if (failure.code === "provisioning_failed") store.markFailed(projectId, scope, failure.reason);
        return { ok: false, error: failure };
      }
      store.markReady(projectId, scope);
      return { ok: true, projectId, scope, alreadyReady: false };
    })();
  }

  const fake: FakeAppDatabase = {
    store,
    crypto,
    provisionCalls: [],
    failWith: undefined,
    ...(options.provisionTimeoutMs !== undefined ? { provisionTimeoutMs: options.provisionTimeoutMs } : {}),
    envName: "DATABASE_URL",
    capacityState: () => "ok",
    setQuota: async (projectId, scope, quotaBytes) => store.setQuota(projectId, scope, quotaBytes),
    applyQuota: async (projectId, scope) => store.get(projectId, scope),
    holdProvisioning() {
      let release!: () => void;
      let enter!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const entered = new Promise<void>((resolve) => (enter = resolve));
      const mine = { released, enter };
      hold = mine;
      return {
        entered,
        release: () => {
          if (hold === mine) hold = undefined;
          release();
        },
      };
    },
    provisioner: {
      get gate() {
        return FAKE_APP_DATABASE_GATE;
      },
      get defaultQuotaBytes() {
        return DEFAULT_DATABASE_QUOTA_BYTES;
      },
      async ensureProvisioned(projectId, scope) {
        fake.provisionCalls.push(projectId);
        return provision(projectId, scope);
      },
      reserve(projectId) {
        const names = deriveAppDatabaseNames(projectId, "production");
        return store.ensureIntent(projectId, "production", () => ({
          dbName: names.database,
          roleName: names.role,
          passwordEnc: crypto.seal(FAKE_APP_DATABASE_PASSWORD, { projectId, scope: "production" }),
          keyVersion: crypto.keyVersion,
          quotaBytes: DEFAULT_DATABASE_QUOTA_BYTES,
        })).ok;
      },
      async drop(projectId) {
        const current = store.get(projectId, "production");
        if (current === undefined || current.deletedAt !== null) return { ok: false, error: { code: "project_not_found" } } as AppDatabaseProvisionResult;
        store.remove(projectId, "production");
        return { ok: true, projectId, scope: "production", alreadyReady: false } as AppDatabaseProvisionResult;
      },
    },
  };
  return fake;
}

/**
 * The hosting supervisor over a fake sandbox runtime and a manual clock (tests only): the real supervisor, stores and
 * gateway proxy, but no microVM. Drive it with `settle(promise)`, which advances the fake clock until the promise ends.
 */
export type FakeHosting = {
  readonly backend: HostingBackend;
  readonly supervisor: Supervisor;
  readonly world: FakeWorld;
  readonly clock: FakeClock;
  /** The supervisor's operator events, in order. */
  readonly events: HostingEvent[];
  settle<T>(promise: Promise<T>): Promise<T>;
  /**
   * Changes how long the next publish, rollback and env apply requests wait before answering 202 (real milliseconds).
   * A test of the 202 path sets a short wait only after its own setup, whose requests must not race it.
   */
  setRolloutWaitMs(ms: number): void;
};
export type FakeHostingOptions = {
  readonly config?: Partial<HostingConfig>;
  /** How long publish, rollback and env apply wait before answering 202 (real milliseconds). Default 5000. */
  readonly rolloutWaitMs?: number;
};

export function fakeHosting(parts: {
  readonly storage: Storage;
  readonly artifacts: AnyArtifactStore;
  readonly envBox: SecretBox;
  readonly workDir: string;
  readonly clock: () => number;
  readonly options?: FakeHostingOptions;
}): FakeHosting {
  const { storage, workDir } = parts;
  const fake = new FakeClock();
  const world = new FakeWorld();
  world.now = () => fake.now();
  const rollouts = new RolloutStore(storage.db, { clock: () => fake.now() });
  const projectRuntime = new ProjectRuntimeStore(storage.db, { clock: () => fake.now() });
  // Tests keep the old 2-instance cap unless a test says otherwise; the product default is no cap.
  const config = hostingConfig({ logDir: join(workDir, "runtime", "logs"), maxInstances: 2, ...parts.options?.config });
  const events: HostingEvent[] = [];
  const supervisor = createSupervisor({
    onEvent: (event) => events.push(event),
    runtime: world.runtime,
    hooks: world.hooks,
    artifacts: parts.artifacts,
    runtimes: new ArtifactRuntimeStore(storage.db, { clock: parts.clock }),
    instances: new RuntimeInstanceStore(storage.db, { clock: () => fake.now() }),
    rollouts,
    releases: new ReleaseStore(storage.db, { clock: parts.clock }),
    previews: new PreviewStore(storage.db, { clock: parts.clock }),
    env: new ProjectEnvStore(storage.db, parts.envBox, { clock: parts.clock }),
    projectRuntime,
    config,
    clock: fake,
    probe: world.probe,
    host: world.host,
    hosts: { site: (id: string) => `${id}.sites.test`, preview: (id: string) => `${id}.previews.test` },
  });
  let rolloutWaitMs = parts.options?.rolloutWaitMs ?? 5_000;
  return {
    supervisor,
    world,
    clock: fake,
    events,
    settle: (promise) => fake.until(promise, { maxMs: 10 * 60 * 1000 }),
    setRolloutWaitMs: (ms) => {
      rolloutWaitMs = ms;
    },
    backend: {
      supervisor,
      rollouts,
      projectRuntime,
      host: world.host,
      descriptorLimits: { minMemoryMiB: config.instanceMinMemoryMiB, maxMemoryMiB: config.instanceMaxMemoryMiB },
      get rolloutWaitMs() {
        return rolloutWaitMs;
      },
    },
  };
}

export type EnvOf<A extends AnyArtifactStore> = {
  /** Present when `setup` was given `hosting`. */
  readonly hosting?: FakeHosting;
  readonly server: Server;
  /** Present when `setup` was given `authAdmin`. */
  readonly auth?: FakeAuth;
  /** Present when `setup` was given `appDatabaseAdmin`. */
  readonly appDatabase?: FakeAppDatabase;
  readonly storage: Storage;
  readonly artifacts: A;
  readonly workDir: string;
  readonly storeRoot: string;
  /** `<workDir>/mcp-staging`, where remote uploads are staged. */
  readonly stagingRoot: string;
  /** Present when `setup` was given `domains`: the fakes behind the custom-domain feature. */
  readonly domains?: { readonly provider: FakeDomainProvider; readonly verifier: FakeTxtVerifier };
  readonly internalErrors: unknown[];
  readonly clock: { now: number };
  readonly adminToken: string;
  cleanup(): Promise<void>;
};
export type Env = EnvOf<ArtifactStore>;

type SetupTuning = TuningOptions & {
    readonly authAdmin?: (storage: Storage) => FakeAuth;
    /** Turns the per-project app database routes on, over the fake provisioner (ADR 0014). */
    readonly appDatabaseAdmin?: (storage: Storage) => FakeAppDatabase;
    /** The gateways' `/api/auth` handler (ManyForge Auth's runtime side); without it those paths are 404. */
    readonly auth?: CreateServerOptions["auth"];
    readonly mode?: ServerMode;
    /** Turns per-project environment values on (the box a real start builds from `MANYFORGE_SECRETS_KEY`). */
    readonly envBox?: SecretBox;
    /** `flat`: one shared base domain (`FLAT_BASE`), management at `FLAT_MGMT`. Default: nested. */
    readonly layout?: HostLayout;
    /** Turns the remote MCP authorization server on. */
    readonly mcp?: McpConfig;
    readonly oauthTuning?: NonNullable<CreateServerOptions["oauthTuning"]>;
    /** Lifetime, live-session cap and attempt limits of the operator dashboard sessions. */
    readonly dashboardTuning?: NonNullable<CreateServerOptions["dashboardTuning"]>;
    /** The dashboard's static files. Default: none (`null`), so a test never depends on a local dashboard build. */
    readonly dashboardFiles?: DashboardFiles | null;
    /** Called between the steps of a project deletion; a throw simulates a crash there. */
    readonly projectDeletionAfterStep?: CreateServerOptions["projectDeletionAfterStep"];
    readonly projectDeletionTimeoutMs?: number;
    readonly trustedProxies?: readonly string[];
    readonly observePeer?: (address: string) => void;
    readonly uploadTuning?: NonNullable<CreateServerOptions["uploadTuning"]>;
    /** Runs dynamic artifacts on the real supervisor over a fake sandbox runtime (turns `envBox` on too). */
    readonly hosting?: FakeHostingOptions;
    /** Host labels no project may take as its site slug (`MANYFORGE_SITE_RESERVED_LABELS`). */
    readonly siteReservedLabels?: readonly string[];
    /** Turns custom domains on, over a fake provider and a fake TXT lookup (see `env.domains`). */
    readonly domains?: { readonly provider?: FakeDomainProvider; readonly cnameTarget?: string; readonly zoneName?: string; readonly maxPerProject?: number; readonly maxTotal?: number };
};

export const CNAME_TARGET = `sites.${SITE_BASE}`;

export const setup = (tuning: SetupTuning = {}): Promise<Env> =>
  buildEnv(tuning, (storeRoot, limits) => openArtifactStore({ root: storeRoot, limits }));

export const S3_TEST_CREDENTIALS = { accessKeyId: "AKIATESTKEYID123456", secretAccessKey: "s3cr3t-s3cr3t-s3cr3t-value" } as const;

/**
 * The same server over the object-storage artifact store, talking to an in-process fake S3 (tests only;
 * see `@manyforge/artifacts/test-support`). `fake` is exposed for tampering and fault injection.
 */
export async function setupObjectStore(
  tuning: SetupTuning & { readonly cacheBytes?: number; readonly readTimeoutMs?: (size: number) => number } = {},
): Promise<EnvOf<ObjectArtifactStore> & { readonly fake: FakeS3; readonly integrity: Array<{ key: string; reason: string }> }> {
  const fake = startFakeS3({ bucket: "artifacts", ...S3_TEST_CREDENTIALS });
  const integrity: Array<{ key: string; reason: string }> = [];
  const { cacheBytes, readTimeoutMs, ...rest } = tuning;
  const env = await buildEnv(rest, (storeRoot, limits) =>
    openObjectArtifactStore({
      root: storeRoot,
      limits,
      backend: new S3BlobBackend({
        endpoint: fake.endpoint,
        bucket: fake.bucket,
        region: "auto",
        ...S3_TEST_CREDENTIALS,
        retries: 0,
      }),
      ...(cacheBytes !== undefined ? { cacheBytes } : {}),
      ...(readTimeoutMs !== undefined ? { readTimeoutMs } : {}),
      onIntegrityFailure: (failure) => integrity.push(failure),
    }),
  );
  return {
    ...env,
    fake,
    integrity,
    cleanup: async () => {
      await env.cleanup();
      await fake.stop();
    },
  };
}

async function buildEnv<A extends AnyArtifactStore>(
  tuning: SetupTuning,
  makeStore: (storeRoot: string, limits: ArtifactLimits) => Promise<A>,
): Promise<EnvOf<A>> {
  const { authAdmin: makeAuth, appDatabaseAdmin: makeAppDatabase, mode = "static-artifact-only", layout = "nested", hosting: hostingOptions, domains: domainsOptions, auth: authRoutes, siteReservedLabels, ...serverTuning } = tuning;
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-server-")));
  await chmod(workDir, 0o700);
  const storeRoot = join(workDir, "store");
  await mkdir(storeRoot, { mode: 0o700 });
  const limits: ArtifactLimits = tuning.limits ?? {
    maxEntries: 50,
    maxTotalBytes: 100_000,
    maxFileBytes: 50_000,
    maxPathBytes: 200,
  };
  const artifacts = await makeStore(storeRoot, limits);
  const storage = openStorage(":memory:");
  const clock = { now: NOW };
  const internalErrors: unknown[] = [];
  const auth = makeAuth?.(storage);
  const appDatabase = makeAppDatabase?.(storage);
  const envBox = serverTuning.envBox ?? (hostingOptions !== undefined ? testEnvBox() : undefined);
  const hosting =
    hostingOptions === undefined || envBox === undefined
      ? undefined
      : fakeHosting({ storage, artifacts, envBox, workDir, clock: () => clock.now, options: hostingOptions });
  const stagingRoot = join(workDir, "mcp-staging");
  if (serverTuning.mcp !== undefined) await prepareStagingRoot(stagingRoot);
  const domainFakes =
    domainsOptions === undefined ? undefined : { provider: domainsOptions.provider ?? new FakeDomainProvider(), verifier: new FakeTxtVerifier() };
  const server = createServer({
    config:
      layout === "flat"
        ? {
            mode,
            hostLayout: "flat",
            managementHost: FLAT_MGMT,
            previewBaseDomain: FLAT_BASE,
            siteBaseDomain: FLAT_BASE,
            previewSecret: SECRET,
            ...(siteReservedLabels !== undefined ? { siteReservedLabels } : {}),
          }
        : {
            mode,
            managementHost: MGMT,
            previewBaseDomain: PREVIEW_BASE,
            siteBaseDomain: SITE_BASE,
            previewSecret: SECRET,
            ...(siteReservedLabels !== undefined ? { siteReservedLabels } : {}),
          },
    storage,
    artifacts,
    clock: () => clock.now,
    onInternalError: (error) => internalErrors.push(error),
    observePeer: () => undefined, // the default is a line on stderr
    ...(serverTuning.mcp !== undefined ? { mcpStagingRoot: stagingRoot } : {}),
    ...(auth !== undefined ? { authAdmin: auth } : {}),
    ...(appDatabase !== undefined ? { appDatabaseAdmin: appDatabase } : {}),
    // Like the real composition root: only the filesystem store removes a project's artifacts.
    ...("removeProject" in artifacts && typeof artifacts.removeProject === "function"
      ? { removeArtifacts: (projectId: string) => (artifacts as unknown as ArtifactStore).removeProject(projectId) }
      : {}),
    ...(authRoutes !== undefined ? { auth: authRoutes } : {}),
    dashboardFiles: null,
    ...serverTuning,
    ...(envBox !== undefined ? { envBox } : {}),
    ...(hosting !== undefined ? { hosting: hosting.backend } : {}),
    ...(domainFakes !== undefined && domainsOptions !== undefined
      ? {
          domains: {
            provider: domainFakes.provider,
            verifier: domainFakes.verifier,
            cnameTarget: domainsOptions.cnameTarget ?? CNAME_TARGET,
            ...(domainsOptions.zoneName !== undefined ? { zoneName: domainsOptions.zoneName } : {}),
            ...(domainsOptions.maxPerProject !== undefined ? { maxPerProject: domainsOptions.maxPerProject } : {}),
            ...(domainsOptions.maxTotal !== undefined ? { maxTotal: domainsOptions.maxTotal } : {}),
            onProviderError: () => undefined,
          },
        }
      : {}),
    limits,
  });
  const adminToken = server.tokens.createAdminTokenIfNone() as string;
  return {
    server,
    ...(hosting !== undefined ? { hosting } : {}),
    ...(auth !== undefined ? { auth } : {}),
    ...(appDatabase !== undefined ? { appDatabase } : {}),
    storage,
    artifacts,
    workDir,
    storeRoot,
    stagingRoot,
    ...(domainFakes !== undefined ? { domains: domainFakes } : {}),
    internalErrors,
    clock,
    adminToken,
    cleanup: async () => {
      if (hosting !== undefined) await hosting.settle(hosting.supervisor.close());
      storage.close();
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

export type Reply = { status: number; headers: Headers; text: string; json: any };

export async function call(
  server: Server,
  host: string,
  path: string,
  init: RequestInit & { token?: string; duplex?: "half" } = {},
): Promise<Reply> {
  const { token, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
  const response = await server.fetch(new Request(`http://${host}${path}`, { ...rest, headers }));
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: response.status, headers: response.headers, text, json: parsed };
}

export const api = (server: Server, path: string, token: string | undefined, method = "GET", body?: unknown) =>
  call(server, MGMT, path, {
    method,
    ...(token !== undefined ? { token } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });

export function uploadInit(upload: { body: Uint8Array; contentLength: number }, token?: string): RequestInit & { token?: string } {
  return {
    method: "POST",
    body: upload.body,
    headers: { "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(upload.contentLength) },
    ...(token !== undefined ? { token } : {}),
  };
}

/** The LEGACY site host, `prj-<uuid>.<site base>` (it keeps working next to the slug and the short id). */
export const siteHost = (projectId: string) => `${projectSiteLabel(projectId)}.${SITE_BASE}`;

/** The project's canonical site host as the server reports it: its slug, else its short id, under `base` (default the nested site base). */
export function canonicalSiteHost(env: Pick<Env, "storage">, projectId: string, base: string = SITE_BASE): string {
  const hosts = new DeploymentStore(env.storage.db).siteHosts(projectId);
  if (hosts === undefined) throw new Error("unknown project");
  return `${hosts.slug ?? hosts.shortId}.${base}`;
}

export async function createProject(env: Pick<Env, "server" | "adminToken">): Promise<{ id: string; token: string }> {
  const created = await api(env.server, "/v1/projects", env.adminToken, "POST");
  if (created.status !== 201) throw new Error(`create project failed: ${created.text}`);
  return { id: created.json.id, token: created.json.token };
}
