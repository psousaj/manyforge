/**
 * The hosting supervisor (ADR 0012, issue #14 block 4): runs dynamic artifacts in microVMs, gates them on HTTP
 * health, restarts them, rolls production forward without moving the release pointer until a candidate is healthy,
 * and rebuilds everything from SQLite after a controller restart.
 *
 * Reading guide for the invariants it keeps:
 *
 * (a) **The release pointer never moves to a dynamic digest that has not passed the health gate.** The pointer is
 *     written only by `RolloutStore.switch`, in one immediate transaction with the rollout's `switched` status, and
 *     `switch` is reachable only from a rollout in `candidate_ready`, which is set only after the candidate's gate
 *     passed. A failed gate, a refused move (`stale_current`), a crash or a restart before `switch` leaves the pointer
 *     and the serving instance exactly as they were.
 * (b) **Routing and the pointer change together.** `switch` and the route promotion run in the same synchronous
 *     block (no `await` between them), so a request is routed either to the old instance or to the new one, never
 *     to nothing.
 * (c) **Instances are never resumed.** After a restart every unfinished instance is `lost` and recreated from the
 *     database; a VM that outlived the controller is destroyed.
 * (d) **Tenant code runs only in the sandbox adapter.** Nothing here executes tenant files or env values on the host.
 * (e) **Desired state, not callbacks, drives recovery.** A single-flight dirty-project pump reconciles production
 *     before previews. Synchronous kicks during a pass remain dirty for another pass; credential waits keep their
 *     durable preview intent, while expiry, deletion, capacity refusal and non-credential failures do not.
 * (f) **Project actors serialize upward transitions.** Per-project actor locks precede the global provisioning lock;
 *     database/provisioner work and pump waits are never performed while holding a project actor.
 *
 * Time comes from an injected `Clock`, the sandbox from an injected `HostingRuntime`, health from an injected probe;
 * production wires real ones, the unit tests fakes.
 */
import { randomBytes } from "node:crypto";
import {
  RUNTIME_CATALOG,
  ensureArtifactRuntime,
  type AnyArtifactStore,
} from "@manyforge/artifacts";
import { SandboxError, type PrivateEndpoint, type SandboxCreateSpec, type SandboxId, type SandboxInfo } from "@manyforge/sandbox";
import {
  RolloutConflictError,
  hashPreviewId,
  type ArtifactRuntimeRecord,
  type ArtifactRuntimeStore,
  type InstanceRecord,
  type PreviewIntentStore,
  type PreviewStore,
  type ProjectEnvStore,
  type ProjectRuntimeStore,
  type ReleaseStore,
  type RolloutKind,
  type RolloutStore,
  type RuntimeInstanceStore,
} from "@manyforge/storage";
import { checkFloors, type AdmissionRefusal, type HostProbe } from "./admission";
import { Mutex, type Clock, type Lane } from "./clock";
import type { HostingConfig } from "./config";
import type { HealthProbe } from "./health";
import { LogRing, OutputBudget, PERSISTED_LOG_BYTES, PersistentLogs, Redactor, RetiredRings, compileRedaction, type CompiledRedaction, type LogLine } from "./logs";
import type { ManagedEnv, ManagedEnvSource } from "./managed-env";
import type {
  DeliverFile,
  HostingEvent,
  HostingRuntime,
  InstanceStatusView,
  LogSnapshot,
  LogTarget,
  ManagedReadinessOutcome,
  PreviewRuntimeArgs,
  PreviewStartOutcome,
  ReconcileReport,
  RolloutOutcome,
  RolloutTerminalOutcome,
  RouteResult,
  RouteTarget,
  RouteUnavailable,
  RuntimeHooks,
  SupervisorStatus,
} from "./types";

/** Seconds to wait before each consecutive re-serve in the same VM (the last repeats). */
export const RESTART_BACKOFF_SECONDS = [1, 2, 4, 8, 16, 32, 60] as const;
export const HEALTH_POLL_MS = 500;
export const HEALTH_REQUEST_TIMEOUT_MS = 3_000;
export const HEALTH_CONSECUTIVE_OK = 2;
export const LIVENESS_INTERVAL_MS = 15_000;
export const LIVENESS_FAILURES_TO_RESTART = 3;
export const BACKOFF_RESET_AFTER_MS = 10 * 60 * 1000;
export const CRASHLOOP_EXITS = 5;
export const CRASHLOOP_WINDOW_MS = 15 * 60 * 1000;
export const PREVIEW_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const PRODUCTION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const PRODUCTION_RECYCLE_AFTER_MS = PRODUCTION_LIFETIME_MS - 60 * 60 * 1000; // 6 days 23 hours
export const RECYCLE_RETRY_MS = 15 * 60 * 1000;
/** A project may start this many previews per window (restarting a stopped one counts); more is `rate_limited`. */
export const PREVIEW_STARTS_PER_WINDOW = 10;
export const PREVIEW_START_WINDOW_MS = 10 * 60 * 1000;
/** Per project: one running and one queued publish, rollback or env apply; anything more is `rollout_in_progress`. */
export const MAX_QUEUED_ROLLOUT_CALLS = 2;
/** A production VM that no rolling recycle could replace is replaced in place this long before the adapter halts it. */
export const IN_PLACE_RECYCLE_LEAD_MS = 10 * 60 * 1000;
export const DRAIN_TIMEOUT_MS = 30_000;
const GUEST_APP_DIR = "/app";
const PLATFORM_DIRECTORY = ".manyforge/";
/** The store's persisted-format ceiling: delivery is never stricter than what a stored artifact can hold (upload admission, 5,000 entries, is the gate). */
const DELIVER_MAX_ENTRIES = 10_000;
const DELIVER_MAX_PATH_BYTES = 512;
const LOOPBACK_HOST_HEADER_FALLBACK = "localhost";

export type SupervisorDeps = {
  readonly runtime: HostingRuntime;
  readonly hooks: RuntimeHooks;
  readonly artifacts: Pick<AnyArtifactStore, "lookup" | "open">;
  readonly runtimes: Pick<ArtifactRuntimeStore, "get" | "record">;
  readonly instances: RuntimeInstanceStore;
  readonly rollouts: RolloutStore;
  readonly releases: ReleaseStore;
  readonly previews: Pick<PreviewStore, "resolve" | "resolveByHash">;
  readonly env: Pick<ProjectEnvStore, "view" | "values">;
  /** Platform-managed variables (the app database's `DATABASE_URL`) injected in memory; absent means none. */
  readonly managed?: ManagedEnvSource;
  /** Durable preview up-intent store. Every supervisor must be able to recover accepted preview work. */
  readonly previewIntents: Pick<PreviewIntentStore, "acceptPreviewIntent" | "previewIntents" | "dropPreviewIntent" | "replaceIntentDeadlineOnExplicitRestart">;
  readonly projectRuntime: Pick<ProjectRuntimeStore, "egress">;
  readonly config: HostingConfig;
  readonly clock: Clock;
  readonly probe: HealthProbe;
  readonly host: HostProbe;
  /** Startup adapter reconciliation found survivors or an unconfirmed cleanup; credential writes must fail closed. */
  readonly startupCleanupUnknown?: boolean;
  readonly startupCleanupBlockedScopes?: readonly string[];
  /** Retries only failed startup credential intents after this pump has re-verified cleanup. */
  readonly afterCleanupPump?: () => Promise<void>;
  /** Public host names, used as the `Host` header of health requests. */
  readonly hosts?: {
    readonly site: (projectId: string) => string;
    readonly preview: (previewId: string) => string;
  };
  /** Defaults to `<prefix>_<20 hex>`. */
  readonly newId?: (prefix: "rin" | "rol") => string;
  /** Operator diagnostics: fixed codes and ids only, never tenant text or env values. */
  readonly onEvent?: (event: HostingEvent) => void;
};

/** Reads `state` through a call so the compiler does not narrow it across awaits (it changes while we wait). */
const isClosed = (live: { readonly state: string }): boolean => live.state === "closed";
const previewKey = (hash: string, generationId: number): string => `${hash}:${generationId}`;

type Phase = "idle" | "serving" | "gate" | "ready";
type Stopping = "intentional" | undefined;
type CreateWaiter = {
  finalize: (() => void) | undefined;
};

type Live = {
  readonly id: string;
  readonly projectId: string;
  readonly kind: "production" | "preview";
  /** SHA-256 of the preview id (what the database stores), for previews. */
  readonly previewHash: string | undefined;
  /** Immutable previews.id; prevents a reused slug from sharing an instance. */
  readonly previewGenerationId: number | undefined;
  /** Revision of the durable preview intent this guest is allowed to retire. */
  readonly previewIntentUpdatedAt: number | undefined;
  /** The preview id, known only when this process saw it (not after a restart); used for the health request's `Host`. */
  readonly previewId: string | undefined;
  readonly digest: string;
  readonly envRevision: number;
  readonly desc: ArtifactRuntimeRecord;
  /** When the adapter halts the VM. A VM created fresh (crash loop, in-place replacement) gets a fresh one. */
  expiresAt: number;
  createdAt: number;
  values: Readonly<Record<string, string>>;
  /** The managed environment the instance was created with (its version tells a stale one after a rotation). */
  managedVersion: number;
  managedSnapshot: ManagedEnv | undefined;
  /** Private addresses the VM's network may reach (the database gate). */
  privateAddresses: readonly string[];
  redactors: { readonly stdout: Redactor; readonly stderr: Redactor };
  readonly ring: LogRing;
  /** The output rate budget: a workload that prints as fast as it can has the excess dropped (and counted). */
  readonly output: OutputBudget;
  lastDropReportAt: number;
  sandboxId: SandboxId | undefined;
  createWaiter: CreateWaiter | undefined;
  endpoint: PrivateEndpoint | undefined;
  state: "provisioning" | "ready" | "restarting" | "draining" | "closed";
  phase: Phase;
  stopping: Stopping;
  exitedDuringGate: boolean;
  exits: number[];
  backoffIndex: number;
  readySince: number | undefined;
  freshVmUsed: boolean;
  livenessFailures: number;
  inflight: number;
  lastUsed: number;
  timers: Set<() => void>;
  drained: (() => void) | undefined;
};

class Closed extends Error {}

const PROJECT_CONTEXT = Symbol("ProjectCtx");
type ProjectCtx = { readonly projectId: string; readonly [PROJECT_CONTEXT]: true };
type CredentialGate =
  | { readonly kind: "not_required" }
  | { readonly kind: "ready"; readonly snapshot: ManagedEnv | undefined }
  | { readonly kind: "waiting"; readonly why: "platform_pending" | "platform_unavailable" | "not_ready" | "unreadable" }
  | { readonly kind: "cancelled" };

const idLike = (prefix: string, hex: string) => `${prefix}_${hex}`;

export type Supervisor = ReturnType<typeof createSupervisor>;

export function createSupervisor(deps: SupervisorDeps) {
  const { runtime, clock, config } = deps;
  const lives = new Map<string, Live>();
  const bySandbox = new Map<SandboxId, Live>();
  /** A sandbox remains attributable to its project/scope until the adapter confirms absence. */
  const pendingDestructions = new Map<SandboxId, {
    readonly live: Live;
    promise: Promise<void> | undefined;
    finalize: (() => void) | undefined;
  }>();
  const startupCleanupBlockedProjects = new Set<string>();
  const startupCleanupBlockedScopes = new Set<string>(deps.startupCleanupBlockedScopes ?? []);
  let startupCleanupUnknownBlocked = deps.startupCleanupUnknown === true;
  const startupAdapterBlockedScopes = new Set(deps.startupCleanupBlockedScopes ?? []);
  let startupAdapterReverifyPending = deps.startupCleanupUnknown === true || startupAdapterBlockedScopes.size > 0;
  let startupAdapterInitialCleanupPassDone = false;
  let startupCleanupCaptured = false;
  const startupCleanupTargets = new Map<string, { readonly projectId?: string; readonly scope?: "production" | "preview" }>();
  /** project id -> the production instance that serves it, and the candidate marked pending during a rollout. */
  const routes = new Map<string, { readonly instanceId: string; readonly digest: string }>();
  const pendingRoutes = new Map<string, string>();
  /** Production recovery is visible as starting without publishing a route before its ready fence. */
  const productionStarting = new Map<string, string>();
  /** preview id hash -> latest instance id (live or not), for routing and status. */
  const previewInstances = new Map<string, string>();
  const provisioning = new Mutex();
  const projectActors = new Map<string, Mutex>();
  const credentialMaintenance = new Set<string>();
  const blockedCredentialMaintenance = new Set<string>();
  const retired = new RetiredRings(() => clock.now());
  const persisted = new PersistentLogs(config.logDir, () => clock.now());
  const backgroundTasks = new Set<Promise<unknown>>();
  const dirtyProjects = new Set<string>();
  const projectWakeTimers = new Map<string, { readonly at: number; readonly cancel: () => void }>();
  const parkedProduction = new Map<string, string>();
  let readinessOverride: ManagedReadinessOutcome | "pending" | undefined;
  let pumpScheduled = false;
  let pumpRunning = false;
  let startupCleanupRecoveryRequested = false;
  let completedPumpPasses = 0;
  let pumpTask: Promise<void> | undefined;
  const pumpWaiters = new Set<{ readonly target: number; readonly resolve: () => void }>();
  let closed = false;
  let reconciled = false;
  let reconciling = false;
  const newId =
    deps.newId ?? ((prefix: "rin" | "rol") => idLike(prefix, randomBytes(10).toString("hex")));

  const emit = (event: HostingEvent) => {
    try {
      deps.onEvent?.(event);
    } catch {
      // diagnostics never change behaviour
    }
  };

  function background<T>(promise: Promise<T>): void {
    const tracked = promise.catch((error: unknown) => {
      if (!(error instanceof Closed)) emit({ event: "background_failed", detail: error instanceof Error ? error.name : "error" });
    });
    backgroundTasks.add(tracked);
    void tracked.finally(() => backgroundTasks.delete(tracked));
  }

  const actorFor = (projectId: string): Mutex => {
    let lock = projectActors.get(projectId);
    if (lock === undefined) {
      lock = new Mutex();
      projectActors.set(projectId, lock);
    }
    return lock;
  };

  const projectContext = (projectId: string): ProjectCtx =>
    Object.freeze({ projectId, [PROJECT_CONTEXT]: true as const });

  function withProject<T>(projectId: string, lane: Lane, work: (ctx: ProjectCtx) => Promise<T>): Promise<T> {
    return actorFor(projectId).run(() => work(projectContext(projectId)), lane);
  }

  function assertProject(ctx: ProjectCtx, projectId: string): void {
    if (ctx[PROJECT_CONTEXT] !== true || ctx.projectId !== projectId) throw new Error("invalid project actor context");
  }

  // ---------------------------------------------------------------------------------------------- admission

  const memoryInUse = () => lives.size * config.instanceMemoryMiB;

  /**
   * Pure bookkeeping plus the host floors; a refusal is the first thing that does not fit. `replacing` is an instance
   * whose VM is about to be replaced by another: it does not count against the budget twice.
   */
  function admissionRefusal(replacing?: Live): AdmissionRefusal | undefined {
    const others = lives.size - (replacing !== undefined && lives.has(replacing.id) ? 1 : 0);
    if (others >= config.maxInstances) return "instances";
    if (others * config.instanceMemoryMiB + config.instanceMemoryMiB > config.maxMemoryMiB) return "memory";
    return checkFloors(deps.host, config);
  }

  function dropLivePreviewIntent(live: Live): void {
    if (live.previewGenerationId !== undefined) {
      deps.previewIntents.dropPreviewIntent(live.previewGenerationId, {
        instanceDeadline: live.expiresAt,
        ...(live.previewIntentUpdatedAt === undefined ? {} : { updatedAt: live.previewIntentUpdatedAt }),
      });
    }
  }

  /**
   * A VM that is created again for an instance (crash loop, planned in-place replacement) starts a new lifetime: the
   * adapter's clock restarts with the VM, and the old deadline would give the new one a few seconds. A preview keeps
   * its own expiry; `false` means that has passed and there is nothing to bring back.
   */
  function renewLifetime(live: Live): boolean {
    const now = clock.now();
    if (live.kind === "production") {
      live.expiresAt = now + PRODUCTION_LIFETIME_MS;
      live.createdAt = now;
      return true;
    }
    return live.expiresAt > now;
  }

  /** The preview that was routed to longest ago (any project); a production instance is never a candidate. */
  function lruPreview(): Live | undefined {
    let oldest: Live | undefined;
    for (const live of lives.values()) {
      if (live.kind !== "preview" || isClosed(live)) continue;
      if (oldest === undefined || live.lastUsed < oldest.lastUsed) oldest = live;
    }
    return oldest;
  }

  /**
   * Makes room for one more instance. With `evict`, previews are paused least-recently-used first (a production
   * rollout needs its candidate to run beside the old instance); without it a full runtime is a refusal.
   */
  async function admit(evict: boolean): Promise<AdmissionRefusal | undefined> {
    let evicted = 0;
    for (;;) {
      const refusal = admissionRefusal();
      if (refusal === undefined) return undefined;
      if (!evict) return refusal;
      const victim = lruPreview();
      if (victim === undefined) return refusal;
      // Pausing a preview must be able to fix what was refused, or it is a preview lost for nothing.
      const allowed = evictionsThatFix(refusal);
      if (allowed === 0 || evicted >= allowed) return refusal;
      await retire(victim, { status: "destroyed", event: "evicted", note: "paused to make room for a production rollout" });
      if (victim.previewGenerationId !== undefined) {
        dropLivePreviewIntent(victim);
        pendingPreviewIds.delete(victim.previewGenerationId);
      }
      evicted += 1;
    }
  }

  /**
   * How many previews may be paused to fix `refusal`: unlimited for the budget (an instance slot or guest memory is exactly
   * what a preview holds); for a host floor, as many as it takes if the previews' VMs hold enough memory to satisfy it, and
   * none if even all of them would not; never for the disk, which a paused VM does not free.
   */
  function evictionsThatFix(refusal: AdmissionRefusal): number {
    if (refusal === "instances" || refusal === "memory") return Number.POSITIVE_INFINITY;
    if (refusal === "disk_floor") return 0;
    const previews = [...lives.values()].filter((live) => live.kind === "preview" && !isClosed(live)).length;
    const perVm = config.instanceMemoryMiB + config.vmmOverheadMiB;
    const shortfall =
      refusal === "memory_floor"
        ? config.minAvailableMemoryMiB - deps.host.memAvailableMiB()
        : config.instanceMemoryMiB + config.vmmOverheadMiB - (deps.host.cgroupHeadroomMiB() ?? Number.POSITIVE_INFINITY);
    const needed = Math.ceil(shortfall / perVm);
    return needed <= previews ? Math.max(1, needed) : 0;
  }

  // ---------------------------------------------------------------------------------------------- live instances

  function envFor(live: Pick<Live, "values" | "desc">): Record<string, string> {
    return { ...live.values, PORT: String(live.desc.port), HOST: "0.0.0.0", NODE_ENV: "production" };
  }

  function hostHeader(live: Live): string {
    if (deps.hosts === undefined) return LOOPBACK_HOST_HEADER_FALLBACK;
    if (live.kind === "production") return deps.hosts.site(live.projectId);
    // After a restart a preview is known by its hash only, and the host name cannot be rebuilt from it.
    return live.previewId === undefined ? LOOPBACK_HOST_HEADER_FALLBACK : deps.hosts.preview(live.previewId);
  }

  /** One compiled matcher per (project, scope, environment revision): a revision is immutable, so it is safe to share. */
  const redactionCache = new Map<string, CompiledRedaction>();
  function redactionFor(
    projectId: string,
    kind: "production" | "preview",
    revision: number,
    values: Readonly<Record<string, string>>,
    managed: ManagedEnv | undefined,
  ): CompiledRedaction {
    // A rotation changes the managed secrets without changing the stored revision: the managed version is part of the key.
    const key = `${projectId}/${kind}/${revision}/m${managed?.version ?? 0}`;
    const cached = redactionCache.get(key);
    if (cached !== undefined) return cached;
    const compiled = compileRedaction([
      ...Object.entries(values).map(([name, value]) => ({ name, value })),
      ...Object.entries(managed?.values ?? {}).map(([name, value]) => ({ name, value })),
      ...Object.entries(managed?.extraSecrets ?? {}).map(([name, value]) => ({ name, value })),
    ]);
    redactionCache.set(key, compiled);
    while (redactionCache.size > 64) redactionCache.delete(redactionCache.keys().next().value as string);
    return compiled;
  }

  function credentialGate(projectId: string, scope: "production" | "preview"): CredentialGate {
    if (startupCleanupUnknownBlocked) return { kind: "waiting", why: "platform_pending" };
    if (startupCleanupBlockedProjects.has(projectId)) return { kind: "waiting", why: "platform_pending" };
    if (startupCleanupBlockedScopes.has(`${projectId}/${scope}`)) return { kind: "waiting", why: "platform_pending" };
    if (credentialMaintenance.has(`${projectId}/${scope}`)) return { kind: "waiting", why: "platform_pending" };
    const source = deps.managed;
    if (source === undefined) return { kind: "not_required" };
    let hasIntent = false;
    try {
      hasIntent = source.hasIntent?.(projectId, scope) ?? false;
    } catch {
      hasIntent = true;
    }
    let snapshot: ManagedEnv | undefined;
    try {
      snapshot = source.forScope(projectId, scope);
    } catch {
      return { kind: "waiting", why: "unreadable" };
    }
    if (!hasIntent && snapshot === undefined) return { kind: "not_required" };
    if (snapshot !== undefined) hasIntent = true;
    if (hasIntent) {
      try {
        const readiness = readinessOverride ?? source.readiness?.() ?? "ready";
        if (readiness === "cancelled") return { kind: "cancelled" };
        if (readiness === "pending") return { kind: "waiting", why: "platform_pending" };
        if (readiness === "unavailable") return { kind: "waiting", why: "platform_unavailable" };
      } catch {
        return { kind: "waiting", why: "platform_unavailable" };
      }
    }
    if (snapshot === undefined) return { kind: "waiting", why: "not_ready" };
    if (hasIntent && snapshot.values.DATABASE_URL === undefined) return { kind: "waiting", why: "not_ready" };
    const frozen = Object.freeze({
      values: Object.freeze({ ...snapshot.values }),
      version: snapshot.version,
      extraSecrets: Object.freeze({ ...snapshot.extraSecrets }),
      privateAddresses: Object.freeze([...snapshot.privateAddresses]),
    });
    return { kind: "ready", snapshot: frozen };
  }

  function managedIntentExists(projectId: string, scope: "production" | "preview"): boolean {
    try {
      if (deps.managed?.hasIntent?.(projectId, scope) === true) return true;
      return deps.managed?.forScope(projectId, scope) !== undefined;
    } catch {
      return true;
    }
  }

  function newLive(args: {
    readonly id: string;
    readonly record: InstanceRecord;
    readonly previewHash: string | undefined;
    readonly previewGenerationId?: number | undefined;
    readonly previewIntentUpdatedAt?: number | undefined;
    readonly previewId: string | undefined;
    readonly desc: ArtifactRuntimeRecord;
    readonly values: Record<string, string>;
    readonly managed?: ManagedEnv | undefined;
  }): Live {
    const redact = redactionFor(args.record.projectId, args.record.kind, args.record.envRevision, args.values, args.managed);
    const live: Live = {
      id: args.id,
      projectId: args.record.projectId,
      kind: args.record.kind,
      previewHash: args.previewHash,
      previewGenerationId: args.record.previewGenerationId ?? args.previewGenerationId,
      previewIntentUpdatedAt: args.previewIntentUpdatedAt,
      previewId: args.previewId,
      digest: args.record.digest,
      envRevision: args.record.envRevision,
      desc: args.desc,
      expiresAt: args.record.expiresAt,
      createdAt: args.record.createdAt,
      // Managed variables come last: an agent-set value of the same name never wins (the API refuses it anyway).
      values: Object.freeze({ ...args.values, ...(args.managed?.values ?? {}) }),
      managedVersion: args.managed?.version ?? 0,
      managedSnapshot: args.managed,
      privateAddresses: Object.freeze([...(args.managed?.privateAddresses ?? [])]),
      redactors: { stdout: new Redactor(redact), stderr: new Redactor(redact) },
      ring: new LogRing(),
      output: new OutputBudget(() => clock.now()),
      lastDropReportAt: 0,
      sandboxId: undefined,
      createWaiter: undefined,
      endpoint: undefined,
      state: "provisioning",
      phase: "idle",
      stopping: undefined,
      exitedDuringGate: false,
      exits: [],
      backoffIndex: 0,
      readySince: undefined,
      freshVmUsed: false,
      livenessFailures: 0,
      inflight: 0,
      lastUsed: clock.now(),
      timers: new Set(),
      drained: undefined,
    };
    lives.set(live.id, live);
    if (live.previewHash !== undefined && live.previewGenerationId !== undefined) {
      previewInstances.set(previewKey(live.previewHash, live.previewGenerationId), live.id);
    }
    return live;
  }

  const system = (live: Live, text: string) => live.ring.system(text, clock.now());

  function setTimer(live: Live, ms: number, fn: () => void): void {
    let cancel: (() => void) | undefined;
    const wrapped = () => {
      if (cancel !== undefined) live.timers.delete(cancel);
      if (!isClosed(live)) fn();
    };
    cancel = clock.timer(ms, wrapped);
    live.timers.add(cancel);
  }

  function clearTimers(live: Live): void {
    for (const cancel of live.timers) cancel();
    live.timers.clear();
  }

  function assertOpen(): void {
    if (closed) throw new Closed();
  }

  /** Delivers the artifact's files (never the platform directory) from the store's verified reads. */
  async function filesOf(live: Live): Promise<{ files: DeliverFile[]; totalBytes: number }> {
    const artifact = await deps.artifacts.lookup(live.projectId, live.digest);
    if (artifact === undefined) throw new SandboxError({ code: "not_found" });
    const entries = artifact.manifest.entries.filter((entry) => !entry.path.startsWith(PLATFORM_DIRECTORY));
    return {
      totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
      files: entries.map((entry) => ({
        path: entry.path,
        size: entry.size,
        sha256: entry.sha256,
        // The store's `open` verifies (size, and for object storage the hash) before the bytes are served.
        open: async () => (await (await deps.artifacts.open(artifact, entry)).body()).stream() as ReadableStream<Uint8Array>,
      })),
    };
  }

  /** The egress policy, plus (only) the database gate's address when the project has a ready app database for this scope. */
  function networkFor(live: Live): SandboxCreateSpec["network"] {
    const mode = deps.projectRuntime.egress(live.projectId) === "public_internet" ? "public_internet" : "none";
    return live.privateAddresses.length > 0 ? { mode, privateAddresses: [...live.privateAddresses] } : { mode };
  }

  function specFor(live: Live): SandboxCreateSpec {
    const remaining = Math.max(1, Math.ceil((live.expiresAt - clock.now()) / 1000));
    return {
      purpose: "runtime",
      owner: { projectId: live.projectId, deploymentId: live.id },
      source: { kind: "image", reference: live.desc.imageRef },
      resources: {
        cpuCount: config.instanceCpuCount,
        memoryMiB: config.instanceMemoryMiB,
        diskMiB: config.instanceDiskMiB,
        maxLifetimeSeconds: remaining,
      },
      network: networkFor(live),
      volumes: [],
      ports: [live.desc.port],
    };
  }

  async function destroySandbox(live: Live, onConfirmed?: () => void): Promise<void> {
    const id = live.sandboxId;
    if (id === undefined) {
      const creating = live.createWaiter;
      if (creating !== undefined) {
        if (onConfirmed !== undefined) creating.finalize = onConfirmed;
        return;
      }
      onConfirmed?.();
      return;
    }
    let pending = pendingDestructions.get(id);
    if (pending !== undefined && onConfirmed !== undefined) pending.finalize = onConfirmed;
    if (pending?.promise !== undefined) return pending.promise;
    if (pending === undefined) {
      pending = { live, promise: undefined, finalize: onConfirmed };
      pendingDestructions.set(id, pending);
    }
    live.stopping = "intentional";
    const current = pending;
    let destruction!: Promise<void>;
    destruction = (async () => {
      try {
        await runtime.destroy(id);
        if (pendingDestructions.get(id) === current) pendingDestructions.delete(id);
        if (live.sandboxId === id) live.sandboxId = undefined;
        live.endpoint = undefined;
        bySandbox.delete(id);
        const finalize = current.finalize;
        current.finalize = undefined;
        finalize?.();
      } catch (error) {
        emit({ event: "destroy_failed", instanceId: live.id, projectId: live.projectId });
        throw error;
      } finally {
        if (current.promise === destruction) current.promise = undefined;
      }
    })();
    current.promise = destruction;
    try {
      await destruction;
    } catch (error) {
      throw error;
    }
  }

  async function retryPendingDestructions(projectId?: string, scope?: "production" | "preview"): Promise<boolean> {
    let confirmed = true;
    for (const { live } of [...pendingDestructions.values()]) {
      if (projectId !== undefined && live.projectId !== projectId) continue;
      if (scope !== undefined && live.kind !== scope) continue;
      try {
        await destroySandbox(live);
      } catch {
        confirmed = false;
      }
    }
    return confirmed;
  }

  function releaseConfirmedMaintenanceBlocks(): void {
    for (const key of blockedCredentialMaintenance) {
      const [projectId, scope] = key.split("/");
      const pending = [...pendingDestructions.values()].some(({ live }) =>
        live.projectId === projectId && live.kind === scope,
      );
      if (pending) continue;
      blockedCredentialMaintenance.delete(key);
      credentialMaintenance.delete(key);
      if (projectId !== undefined) dirtyProjects.add(projectId);
    }
  }

  async function cleanupRuntimeLeftovers(projectIds: Iterable<string>): Promise<number | undefined> {
    const projects = new Set(projectIds);
    if (!startupCleanupCaptured) {
      // Until ownership is captured, each project that might have durable workload state is held closed.
      for (const projectId of projects) startupCleanupBlockedProjects.add(projectId);
      let sandboxes;
      try {
        // Capture exactly once, before this controller admits workloads. Retries must never infer that a newly
        // created current-controller guest is a startup leftover from a later active-only list.
        sandboxes = await runtime.list({ purpose: "runtime" });
      } catch {
        startupCleanupUnknownBlocked = true;
        return undefined;
      }
      for (const sandbox of sandboxes) {
        const projectId = sandbox.spec.owner.projectId;
        const deploymentId = sandbox.spec.owner.deploymentId;
        const instance = deploymentId === undefined ? undefined : deps.instances.get(deploymentId);
        const scope = instance?.projectId === projectId
          ? instance.kind === "production" ? "production" : "preview"
          : undefined;
        startupCleanupTargets.set(sandbox.id, {
          ...(projectId !== undefined ? { projectId } : {}),
          ...(scope !== undefined ? { scope } : {}),
        });
        if (projectId !== undefined && scope !== undefined) startupCleanupBlockedScopes.add(`${projectId}/${scope}`);
        else if (projectId !== undefined) startupCleanupBlockedProjects.add(projectId);
        else startupCleanupUnknownBlocked = true;
      }
      startupCleanupCaptured = true;
    }
    let destroyed = 0;
    let failedAny = false;
    for (const [sandboxId, owner] of startupCleanupTargets) {
      try {
        await runtime.destroy(sandboxId as SandboxId);
        destroyed += 1;
        startupCleanupTargets.delete(sandboxId);
      } catch {
        failedAny = true;
        if (owner.projectId === undefined) {
          startupCleanupUnknownBlocked = true;
        }
      }
    }
    startupCleanupBlockedProjects.clear();
    startupCleanupBlockedScopes.clear();
    for (const owner of startupCleanupTargets.values()) {
      if (owner.projectId === undefined) {
        startupCleanupUnknownBlocked = true;
      } else if (owner.scope === undefined) {
        startupCleanupBlockedProjects.add(owner.projectId);
      } else {
        startupCleanupBlockedScopes.add(`${owner.projectId}/${owner.scope}`);
      }
    }
    if (startupAdapterReverifyPending) {
      for (const key of startupAdapterBlockedScopes) startupCleanupBlockedScopes.add(key);
    }
    if (startupAdapterReverifyPending) {
      if (!startupAdapterInitialCleanupPassDone) {
        // The adapter's startup report itself is not sufficient to clear a survivor block. Re-check on a later pump.
        startupAdapterInitialCleanupPassDone = true;
      } else if (startupCleanupTargets.size === 0) {
        try {
          if (await runtime.recheckStartupCleanup?.() === true) {
            startupAdapterReverifyPending = false;
            for (const key of startupAdapterBlockedScopes) startupCleanupBlockedScopes.delete(key);
            startupAdapterBlockedScopes.clear();
          }
        } catch {
          // An uncertain re-verification keeps credential writers blocked.
        }
      }
    }
    if (!failedAny && startupCleanupTargets.size === 0 && !startupAdapterReverifyPending) startupCleanupUnknownBlocked = false;
    return failedAny ? undefined : destroyed;
  }

  // ---------------------------------------------------------------------------------------------- health

  async function healthGate(live: Live): Promise<boolean> {
    const endpoint = live.endpoint;
    if (endpoint === undefined) return false;
    const deadline = clock.now() + live.desc.health.timeoutSeconds * 1000;
    let ok = 0;
    for (;;) {
      if (isClosed(live) || live.exitedDuringGate || closed) return false;
      const status = await deps.probe(endpoint, { path: live.desc.health.path, hostHeader: hostHeader(live), timeoutMs: HEALTH_REQUEST_TIMEOUT_MS });
      if (isClosed(live) || live.exitedDuringGate || closed) return false;
      ok = status !== undefined && status >= 200 && status < 300 ? ok + 1 : 0;
      if (ok >= HEALTH_CONSECUTIVE_OK) return true;
      if (clock.now() >= deadline) return false;
      await clock.sleep(HEALTH_POLL_MS);
    }
  }

  /** Starts the workload process in the guest and waits for it to pass the gate. */
  type CredentialFailure = "credentials_waiting" | "credentials_cancelled" | "credentials_stale";
  type ServeFailure = "workload_exited" | "serve_timeout" | "serve_failed" | "health_gate_failed" | CredentialFailure;
  type ProvisionOutcome = "ready" | "ready_uncommitted" | "health_gate_failed" | "provision_failed" | "runtime_capacity" | CredentialFailure;

  async function serveAndGate(projectId: string, live: Live): Promise<"ready" | { failed: ServeFailure; exitCode?: number }> {
    if (projectId !== live.projectId) throw new Error("project mismatch");
    if (isClosed(live) || closed) return { failed: "credentials_cancelled" };
    const scope = live.kind === "production" ? "production" : "preview";
    const gate = credentialGate(live.projectId, scope);
    if (gate.kind === "cancelled") return { failed: "credentials_cancelled" };
    if (gate.kind === "waiting") return { failed: "credentials_waiting" };
    const snapshot = gate.kind === "ready" ? gate.snapshot : undefined;
    if ((snapshot?.version ?? 0) !== live.managedVersion) return { failed: "credentials_stale" };
    const id = live.sandboxId as SandboxId;
    live.exitedDuringGate = false;
    live.phase = "serving";
    try {
      live.endpoint = await runtime.serve(id, {
        argv: ["bun", "--no-install", `${GUEST_APP_DIR}/${live.desc.entry}`],
        port: live.desc.port,
        readyTimeoutMs: live.desc.health.timeoutSeconds * 1000,
        cwd: GUEST_APP_DIR,
        env: envFor(live),
      });
    } catch (error) {
      live.phase = "idle";
      if (error instanceof SandboxError && error.detail.code === "workload_exited") {
        return { failed: "workload_exited", exitCode: error.detail.exitCode };
      }
      if (error instanceof SandboxError && error.detail.code === "timeout") return { failed: "serve_timeout" };
      return { failed: "serve_failed" };
    }
    live.phase = "gate";
    const passed = await healthGate(live);
    if (!passed) {
      live.phase = "idle";
      return { failed: live.exitedDuringGate ? "workload_exited" : "health_gate_failed" };
    }
    return "ready";
  }

  function commitReady(ctx: ProjectCtx, live: Live): CredentialFailure | undefined {
    assertProject(ctx, live.projectId);
    if (isClosed(live) || closed) return "credentials_cancelled";
    if (live.exitedDuringGate || live.sandboxId === undefined || bySandbox.get(live.sandboxId) !== live) return "credentials_stale";
    const scope = live.kind === "production" ? "production" : "preview";
    const gate = credentialGate(live.projectId, scope);
    if (gate.kind === "cancelled") return "credentials_cancelled";
    if (gate.kind === "waiting") return "credentials_waiting";
    const snapshot = gate.kind === "ready" ? gate.snapshot : undefined;
    if ((snapshot?.version ?? 0) !== live.managedVersion) return "credentials_stale";
    if (live.kind === "preview") {
      const generationId = live.previewGenerationId;
      const hash = live.previewHash;
      if (generationId === undefined || hash === undefined || live.expiresAt <= clock.now()) return "credentials_stale";
      const current = deps.previews.resolveByHash(hash);
      if (current === undefined || current.generationId !== generationId || current.projectId !== live.projectId ||
        current.digest !== live.digest || current.expiresAt <= clock.now()) return "credentials_stale";
      if (deps.previewIntents !== undefined) {
        const intent = deps.previewIntents.previewIntents(live.projectId).find((row) => row.previewGenerationId === generationId);
        if (intent === undefined || intent.previewIdHash !== hash || intent.digest !== live.digest ||
          intent.instanceDeadline !== live.expiresAt || intent.updatedAt !== live.previewIntentUpdatedAt ||
          intent.instanceDeadline <= clock.now()) return "credentials_stale";
      }
    } else {
      const startingId = productionStarting.get(live.projectId);
      if (startingId === live.id) {
        if (deps.releases.current(live.projectId)?.digest !== live.digest) return "credentials_stale";
      } else {
        const pending = deps.rollouts.unfinishedFor(live.projectId);
        if (pending !== undefined ? pending.targetDigest !== live.digest : deps.releases.current(live.projectId)?.digest !== live.digest) {
          return "credentials_stale";
        }
      }
    }
    live.phase = "ready";
    live.state = "ready";
    live.readySince = clock.now();
    live.livenessFailures = 0;
    deps.instances.setStatus(live.id, "ready", { event: "ready" });
    if (live.kind === "production" && productionStarting.get(live.projectId) === live.id) {
      routes.set(live.projectId, { instanceId: live.id, digest: live.digest });
      productionStarting.delete(live.projectId);
    }
    system(live, "ready: the health check passed");
    emit({ event: "ready", instanceId: live.id, projectId: live.projectId });
    scheduleLiveness(live);
    return undefined;
  }

  function candidateSwitchReady(ctx: ProjectCtx, live: Live): boolean {
    assertProject(ctx, live.projectId);
    if (closed || isClosed(live) || live.state !== "ready" || live.exitedDuringGate ||
      live.sandboxId === undefined || bySandbox.get(live.sandboxId) !== live) return false;
    const gate = credentialGate(live.projectId, "production");
    return gate.kind === "not_required"
      ? live.managedVersion === 0
      : gate.kind === "ready" && (gate.snapshot?.version ?? 0) === live.managedVersion;
  }

  function scheduleLiveness(live: Live): void {
    setTimer(live, LIVENESS_INTERVAL_MS, () => background(liveness(live)));
  }

  async function liveness(live: Live): Promise<void> {
    if (live.state !== "ready" || live.endpoint === undefined) return;
    const status = await deps.probe(live.endpoint, { path: live.desc.health.path, hostHeader: hostHeader(live), timeoutMs: HEALTH_REQUEST_TIMEOUT_MS });
    if (live.state !== "ready") return;
    if (status !== undefined && status >= 200 && status < 300) live.livenessFailures = 0;
    else live.livenessFailures += 1;
    if (live.livenessFailures < LIVENESS_FAILURES_TO_RESTART) {
      scheduleLiveness(live);
      return;
    }
    deps.instances.event(live.id, "health_failed", live.livenessFailures);
    system(live, `liveness: ${live.livenessFailures} consecutive failed health checks, restarting`);
    // A hung process cannot be told apart from a healthy one by the adapter, so the VM is restarted.
    const id = live.sandboxId as SandboxId;
    live.stopping = "intentional";
    try {
      await runtime.stop(id);
      await runtime.start(id);
    } catch {
      // The restart path below decides what to do if the VM is unusable.
    }
    live.stopping = undefined;
    await onExit(live, null);
  }

  // ---------------------------------------------------------------------------------------------- exits and restarts

  async function persistLogs(live: Live): Promise<void> {
    flushRing(live);
    try {
      await persisted.write(live.id, live.ring.tailText(PERSISTED_LOG_BYTES));
    } catch {
      emit({ event: "log_persist_failed", instanceId: live.id });
    }
  }

  function flushRing(live: Live): void {
    const at = clock.now();
    for (const stream of ["stdout", "stderr"] as const) {
      live.ring.write(stream, live.redactors[stream].flush(), at);
      live.ring.flush(stream, at);
    }
  }

  /** A workload process ended (or a restart attempt failed): count it, then restart, replace the VM or give up. */
  async function onExit(live: Live, exitCode: number | null): Promise<void> {
    if (isClosed(live) || closed) return;
    const now = clock.now();
    live.phase = "idle";
    live.state = "restarting";
    clearTimers(live);
    const healthyFor = live.readySince === undefined ? 0 : now - live.readySince;
    live.readySince = undefined;
    if (healthyFor >= BACKOFF_RESET_AFTER_MS) live.backoffIndex = 0;
    live.exits = live.exits.filter((at) => at > now - CRASHLOOP_WINDOW_MS);
    live.exits.push(now);
    deps.instances.setStatus(live.id, "restarting", { event: "exited", detail: exitCode ?? "unknown" });
    system(live, `the process exited (${exitCode === null ? "no exit code" : `code ${exitCode}`})`);
    flushRing(live);
    background(persistLogs(live));
    emit({ event: "exited", instanceId: live.id, projectId: live.projectId, detail: exitCode ?? "unknown" });

    if (live.exits.length >= CRASHLOOP_EXITS) {
      deps.instances.event(live.id, "crashloop", live.exits.length);
      system(live, `crash loop: ${live.exits.length} exits in ${CRASHLOOP_WINDOW_MS / 60000} minutes`);
      if (live.freshVmUsed) {
        await fail(live, "crashloop");
        return;
      }
      live.freshVmUsed = true;
      deps.instances.event(live.id, "fresh_vm");
      system(live, "starting a fresh VM");
      live.exits = [];
      live.backoffIndex = 0;
      await destroySandbox(live);
      live.stopping = undefined;
      if (!renewLifetime(live)) {
        await retire(live, { status: "destroyed", event: "expired", note: "the preview's lifetime ended" });
        return;
      }
      // The fresh VM goes through the same admission as any other: the host floors may have dropped since.
      await withProject(live.projectId, "high", async (ctx) => {
        if (isClosed(live) || closed || live.state !== "restarting") return;
        const refusal = admissionRefusal(live);
        if (refusal !== undefined) {
          system(live, `no room for a fresh VM (${refusal})`);
          await fail(live, "crashloop");
          return;
        }
        const outcome = await provisionLive(ctx, live, "high");
        if (outcome !== "ready" && outcome !== "credentials_waiting" && outcome !== "credentials_cancelled" && outcome !== "credentials_stale" && !isClosed(live)) {
          await fail(live, "crashloop");
        }
      });
      return;
    }
    const seconds = RESTART_BACKOFF_SECONDS[Math.min(live.backoffIndex, RESTART_BACKOFF_SECONDS.length - 1)] as number;
    live.backoffIndex += 1;
    deps.instances.event(live.id, "restarting", seconds);
    system(live, `restarting in ${seconds}s`);
    setTimer(live, seconds * 1000, () => background(reserve(live)));
  }

  /** Re-serves the workload in the same VM. */
  async function reserve(live: Live): Promise<void> {
    let kickReplacement = false;
    await withProject(live.projectId, "high", async (ctx) => {
      // Same-VM restarts are recovery work: they go ahead of queued provisioning.
      await provisioning.run(async () => {
        if (live.state !== "restarting" || closed) return;
        if (live.sandboxId === undefined) return;
        live.stopping = undefined;
        const outcome = await serveAndGate(ctx.projectId, live);
        if (isClosed(live)) return;
        if (outcome === "ready") {
          const refusal = commitReady(ctx, live);
          if (refusal === undefined) return;
          holdForCredentials(live, refusal);
          await retire(live, {
            status: "destroyed",
            event: "destroyed",
            note: "same-VM readiness fence refused the restart",
          });
          kickReplacement = true;
          return;
        }
        if (outcome.failed === "credentials_waiting" || outcome.failed === "credentials_cancelled" || outcome.failed === "credentials_stale") {
          holdForCredentials(live, outcome.failed);
          await destroySandbox(live);
          if (outcome.failed === "credentials_waiting" || outcome.failed === "credentials_cancelled") {
            await retire(live, {
              status: "destroyed",
              event: "destroyed",
              note: "waiting for managed credentials without retaining a VM slot",
            });
          }
          kickReplacement = outcome.failed === "credentials_stale";
          return;
        }
        // Count the failed attempt like an exit, outside the provisioning lock.
        const code = typeof outcome === "object" && outcome.exitCode !== undefined ? outcome.exitCode : null;
        background(onExit(live, code));
      }, "high");
    });
    if (kickReplacement) kick(live.projectId);
  }

  function handleServeExit(sandboxId: SandboxId, _port: number, exitCode: number | null): void {
    const live = bySandbox.get(sandboxId);
    if (live === undefined || isClosed(live)) return;
    if (live.stopping === "intentional" || live.state === "draining") return;
    if (live.phase === "serving") return; // `serve` fails by itself with workload_exited
    if (live.phase === "gate") {
      live.exitedDuringGate = true;
      return;
    }
    if (live.phase !== "ready") return;
    background(onExit(live, exitCode));
  }

  function handleServeOutput(sandboxId: SandboxId, _port: number, stream: "stdout" | "stderr", text: string): void {
    const live = bySandbox.get(sandboxId);
    if (live === undefined) return;
    const now = clock.now();
    if (!live.output.admit(Buffer.byteLength(text))) {
      // Dropped, not buffered. The drops are reported at most once a second, as a fixed-form system line.
      if (now - live.lastDropReportAt >= 1000) reportDrops(live, now);
      return;
    }
    if (live.output.pendingDrops) reportDrops(live, now);
    live.ring.write(stream, live.redactors[stream].push(text), now);
  }

  function reportDrops(live: Live, now: number): void {
    const dropped = live.output.takeDropped();
    if (dropped.chunks === 0) return;
    live.lastDropReportAt = now;
    live.ring.system(`output dropped: ${dropped.bytes} bytes in ${dropped.chunks} writes (over the output rate budget)`, now);
  }

  deps.hooks.attach({ output: handleServeOutput, exit: handleServeExit });

  // ---------------------------------------------------------------------------------------------- provisioning

  function installManagedSnapshot(live: Live, managed: ManagedEnv | undefined): void {
    const scope = live.kind === "production" ? "production" : "preview";
    const base = live.envRevision === 0 ? {} : deps.env.values(live.projectId, scope, live.envRevision);
    live.values = Object.freeze({ ...base, ...(managed?.values ?? {}) });
    live.managedVersion = managed?.version ?? 0;
    live.managedSnapshot = managed;
    live.privateAddresses = Object.freeze([...(managed?.privateAddresses ?? [])]);
    const compiled = redactionFor(live.projectId, live.kind, live.envRevision, base, managed);
    live.redactors = { stdout: new Redactor(compiled), stderr: new Redactor(compiled) };
  }

  function holdForCredentials(live: Live, outcome: CredentialFailure): void {
    if (isClosed(live)) return;
    live.phase = "idle";
    live.state = "restarting";
    try {
      deps.instances.setStatus(live.id, "restarting", { event: "restarting", detail: outcome });
    } catch {
      emit({ event: "status_write_failed", instanceId: live.id });
    }
    system(live, "waiting for managed credentials before starting workload");
  }

  /** Creates the VM (if there is none), delivers the artifact, serves and gates. One provision at a time. */
  async function provisionLive(
    ctx: ProjectCtx | undefined,
    live: Live,
    lane: Lane = "normal",
    deferReadyCommit = false,
  ): Promise<ProvisionOutcome> {
    if (ctx !== undefined) assertProject(ctx, live.projectId);
    else if (!deferReadyCommit) throw new Error("non-actor provisioning must defer readiness commit");
    return provisioning.run(async () => {
      if (isClosed(live) || closed) return "provision_failed";
      try {
        if (live.sandboxId === undefined) {
          // F-create: synchronous credential snapshot immediately before the adapter side effect.
          const scope = live.kind === "production" ? "production" : "preview";
          const gate = credentialGate(live.projectId, scope);
          if (gate.kind === "waiting") {
            holdForCredentials(live, "credentials_waiting");
            await retire(live, {
              status: "destroyed",
              event: "destroyed",
              note: "waiting for managed credentials before VM creation",
            });
            return "credentials_waiting";
          }
          if (gate.kind === "cancelled") {
            holdForCredentials(live, "credentials_cancelled");
            await retire(live, {
              status: "destroyed",
              event: "destroyed",
              note: "managed credential startup was cancelled",
            });
            return "credentials_cancelled";
          }
          installManagedSnapshot(live, gate.kind === "ready" ? gate.snapshot : undefined);
          if (isClosed(live) || closed) return "provision_failed";
          const createWaiter: CreateWaiter = {
            finalize: undefined,
          };
          live.createWaiter = createWaiter;
          let info: SandboxInfo;
          try {
            info = await runtime.create(specFor(live));
          } catch (error) {
            if (live.createWaiter === createWaiter) live.createWaiter = undefined;
            if (isClosed(live)) createWaiter.finalize?.();
            throw error;
          }
          live.sandboxId = info.id;
          bySandbox.set(info.id, live);
          if (isClosed(live) || closed) {
            if (live.createWaiter === createWaiter) live.createWaiter = undefined;
            await destroySandbox(live, createWaiter.finalize ?? undefined);
            return "provision_failed";
          }
          if (live.createWaiter === createWaiter) live.createWaiter = undefined;
          live.stopping = undefined;
          await runtime.start(info.id);
          const { files, totalBytes } = await filesOf(live);
          system(live, `delivering ${files.length} files`);
          await runtime.deliverArtifact(info.id, files, {
            limits: { maxEntries: DELIVER_MAX_ENTRIES, maxTotalBytes: Math.max(totalBytes, 1), maxPathBytes: DELIVER_MAX_PATH_BYTES },
            targetDir: GUEST_APP_DIR,
          });
        }
        if (isClosed(live)) return "provision_failed";
        const outcome = await serveAndGate(live.projectId, live);
        if (isClosed(live)) return "provision_failed";
        if (outcome === "ready") {
          if (deferReadyCommit) return "ready_uncommitted";
          if (ctx === undefined) throw new Error("readiness commit requires project actor ownership");
          const refusal = commitReady(ctx, live);
          if (refusal === undefined) return "ready";
          holdForCredentials(live, refusal);
          await destroySandbox(live);
          if (refusal === "credentials_waiting" || refusal === "credentials_cancelled") {
            await retire(live, {
              status: "destroyed",
              event: "destroyed",
              note: "production readiness fence refused the execution",
            });
          }
          return refusal;
        }
        if (outcome.failed === "credentials_waiting" || outcome.failed === "credentials_cancelled" || outcome.failed === "credentials_stale") {
          holdForCredentials(live, outcome.failed);
          await destroySandbox(live);
          if (outcome.failed === "credentials_waiting" || outcome.failed === "credentials_cancelled") {
            await retire(live, {
              status: "destroyed",
              event: "destroyed",
              note: "waiting for managed credentials without retaining a VM slot",
            });
          }
          return outcome.failed;
        }
        const latestGate = credentialGate(live.projectId, live.kind === "production" ? "production" : "preview");
        if (latestGate.kind === "waiting" || latestGate.kind === "cancelled") {
          const waiting = latestGate.kind === "waiting" ? "credentials_waiting" : "credentials_cancelled";
          holdForCredentials(live, waiting);
          await destroySandbox(live);
          await retire(live, { status: "destroyed", event: "destroyed", note: "credential gate changed during a failed boot" });
          return waiting;
        }
        system(live, `failed to become healthy (${outcome.failed})`);
        return outcome.failed === "health_gate_failed" || outcome.failed === "serve_timeout" ? "health_gate_failed" : "provision_failed";
      } catch (error) {
        if (error instanceof SandboxError && error.detail.code === "capacity_exhausted") {
          system(live, "runtime capacity is temporarily unavailable");
          return "runtime_capacity";
        }
        if (!isClosed(live)) {
          const latestGate = credentialGate(live.projectId, live.kind === "production" ? "production" : "preview");
          if (latestGate.kind === "waiting" || latestGate.kind === "cancelled") {
            const waiting = latestGate.kind === "waiting" ? "credentials_waiting" : "credentials_cancelled";
            holdForCredentials(live, waiting);
            await destroySandbox(live);
            await retire(live, { status: "destroyed", event: "destroyed", note: "credential gate changed during a failed boot" });
            return waiting;
          }
          system(live, "provisioning failed");
          emit({ event: "provision_failed", instanceId: live.id, projectId: live.projectId, detail: error instanceof Error ? error.name : "error" });
        }
        return "provision_failed";
      }
    }, lane);
  }

  /** Ends an instance for good: its VM is destroyed, its ring retained, its status final. */
  async function retire(
    live: Live,
    how: { readonly status: "destroyed" | "failed" | "lost"; readonly event: "destroyed" | "evicted" | "expired" | "failed" | "draining"; readonly reason?: string; readonly note?: string },
  ): Promise<void> {
    if (isClosed(live)) return;
    live.state = "closed";
    clearTimers(live);
    if (pendingRoutes.get(live.projectId) === live.id) pendingRoutes.delete(live.projectId);
    if (productionStarting.get(live.projectId) === live.id) productionStarting.delete(live.projectId);
    if (routes.get(live.projectId)?.instanceId === live.id) routes.delete(live.projectId);
    if (live.previewHash !== undefined && live.previewGenerationId !== undefined) {
      const key = previewKey(live.previewHash, live.previewGenerationId);
      if (previewInstances.get(key) === live.id) previewInstances.delete(key);
    }
    if (live.drained !== undefined) live.drained();
    flushRing(live);
    if (how.note !== undefined) system(live, how.note);
      const finalize = (): void => {
        lives.delete(live.id);
        retired.retire(
          live.previewHash === undefined || live.previewGenerationId === undefined
            ? `production:${live.projectId}`
            : `preview:${previewKey(live.previewHash, live.previewGenerationId)}`,
          live.ring,
        );
        try {
          if (how.status === "failed") {
            deps.instances.setStatus(live.id, "failed", { reason: how.reason ?? "failed", event: "failed", detail: how.reason ?? "failed" });
          } else {
            deps.instances.setStatus(live.id, how.status, { event: how.event === "draining" ? "destroyed" : how.event });
            if (how.event === "evicted" || how.event === "expired") deps.instances.event(live.id, "destroyed");
          }
        } catch {
          emit({ event: "status_write_failed", instanceId: live.id });
        }
        emit({ event: how.event, instanceId: live.id, projectId: live.projectId });
      };
      await destroySandbox(live, finalize);
  }

  async function fail(live: Live, reason: string): Promise<void> {
    if (live.kind === "preview" && live.previewGenerationId !== undefined && reason === "crashloop") {
      const gate = credentialGate(live.projectId, "preview");
      if (gate.kind === "ready" && (gate.snapshot?.version ?? 0) > live.managedVersion) {
        // A fresh-VM boot can fail against an older credential snapshot while a rotation is completing.
        // Keep the durable preview intent and let the pump create a new instance from the current version.
        system(live, "replacing failed preview with the newer managed credential generation");
        await retire(live, {
          status: "destroyed",
          event: "destroyed",
          note: "the failed boot used an older managed credential generation",
        });
        kick(live.projectId);
        return;
      }
    }
    if (live.kind === "preview" && live.previewGenerationId !== undefined) {
      dropLivePreviewIntent(live);
      pendingPreviewIds.delete(live.previewGenerationId);
    }
    if (live.kind === "production" &&
      (productionStarting.get(live.projectId) === live.id || routes.get(live.projectId)?.instanceId === live.id)) {
      const gate = credentialGate(live.projectId, "production");
      parkedProduction.set(
        live.projectId,
        parkedKey(live.digest, live.envRevision, gate.kind === "ready" ? gate.snapshot?.version ?? 0 : live.managedVersion),
      );
    }
    system(live, `failed: ${reason}`);
    await persistLogs(live);
    await retire(live, { status: "failed", event: "failed", reason });
  }

  // ---------------------------------------------------------------------------------------------- environment

  function envCheck(projectId: string, scope: "preview" | "production", desc: ArtifactRuntimeRecord): { revision: number; missing: readonly string[] } {
    const view = deps.env.view(projectId)[scope];
    const gate = credentialGate(projectId, scope);
    const managed = gate.kind === "ready" ? gate.snapshot : undefined;
    const present = new Set([...view.names, ...Object.keys(managed?.values ?? {})]);
    const missing = desc.env.required.filter((name) => !present.has(name));
    if ((gate.kind === "waiting" || gate.kind === "cancelled") && !view.names.includes("DATABASE_URL")) {
      return { revision: view.revision, missing: [...new Set([...missing, "DATABASE_URL"])] };
    }
    return { revision: view.revision, missing };
  }

  async function descriptorOf(projectId: string, digest: string): Promise<ArtifactRuntimeRecord | undefined | "artifact_not_found"> {
    if ((await deps.artifacts.lookup(projectId, digest)) === undefined) return "artifact_not_found";
    return ensureArtifactRuntime({ artifacts: deps.artifacts, runtimes: deps.runtimes }, projectId, digest);
  }

  const aliasKnown = (desc: ArtifactRuntimeRecord) => Object.hasOwn(RUNTIME_CATALOG, desc.runtime);

  // ---------------------------------------------------------------------------------------------- previews

  type PreviewStart = {
    readonly previewHash: string;
    readonly previewGenerationId: number;
    readonly previewId: string | undefined;
    readonly projectId: string;
    readonly digest: string;
    readonly expiresAt: number;
    /** Existing instance deadline during crash recovery; explicit restarts may receive a fresh runtime lifetime. */
    readonly instanceDeadline?: number;
    /** Revision captured from the recovery intent; stale recovery must not replace an explicit restart. */
    readonly expectedIntentUpdatedAt?: number;
    readonly explicitRestart?: boolean;
    /** False for platform-driven recreations (a rotation), which must not count against the preview-start budget. */
    readonly budgeted?: boolean;
  };

  /** Start times of recent previews per project (sliding window). Returns the retry time when the limit is reached. */
  const previewStarts = new Map<string, number[]>();
  function previewStartLimit(projectId: string): number | undefined {
    const now = clock.now();
    const recent = (previewStarts.get(projectId) ?? []).filter((at) => at > now - PREVIEW_START_WINDOW_MS);
    if (recent.length >= PREVIEW_STARTS_PER_WINDOW) {
      previewStarts.set(projectId, recent);
      return Math.max(1, Math.ceil(((recent[0] as number) + PREVIEW_START_WINDOW_MS - now) / 1000));
    }
    previewStarts.set(projectId, recent);
    return undefined;
  }
  const noteDynamicPreviewStart = (projectId: string): void => {
    const list = previewStarts.get(projectId) ?? [];
    list.push(clock.now());
    previewStarts.set(projectId, list);
  };

  async function startPreview(args: PreviewStart, trackProvisioning?: Promise<void>[]): Promise<PreviewStartOutcome> {
    return withProject(args.projectId, "normal", (ctx) => startPreviewInProject(ctx, args, trackProvisioning));
  }

  async function startPreviewInProject(ctx: ProjectCtx, args: PreviewStart, trackProvisioning?: Promise<void>[]): Promise<PreviewStartOutcome> {
    assertProject(ctx, args.projectId);
    assertOpen();
    const hash = args.previewHash;
    const key = previewKey(hash, args.previewGenerationId);
    const isCurrentGeneration = () => {
      const current = deps.previews.resolveByHash(hash);
      return current !== undefined && current.generationId === args.previewGenerationId &&
        current.projectId === args.projectId && current.digest === args.digest && current.expiresAt === args.expiresAt;
    };
    if (!isCurrentGeneration()) return { ok: false, reason: "unknown" };
    const existing = previewInstances.get(key);
    const existingLive = existing === undefined ? undefined : lives.get(existing);
    if (existingLive !== undefined && !isClosed(existingLive) && existingLive.sandboxId !== undefined) {
      return { ok: true, state: "already", instanceId: existing };
    }
    if (existingLive !== undefined && !isClosed(existingLive)) {
      await retire(existingLive, { status: "destroyed", event: "destroyed", note: "replacing a sandbox-less preview runtime" });
    }
    const existingIntentDeadline = args.explicitRestart === true
      ? undefined
      : deps.previewIntents.previewIntents(args.projectId).find((intent) => intent.previewGenerationId === args.previewGenerationId)?.instanceDeadline;
    const persistedDeadline = args.instanceDeadline ?? existingIntentDeadline;
    const deadline = persistedDeadline === undefined
      ? Math.min(args.expiresAt, clock.now() + PREVIEW_MAX_LIFETIME_MS)
      : Math.min(args.expiresAt, persistedDeadline);
    if (deadline <= clock.now()) return { ok: false, reason: "unknown" };
    // Only starts that would use a VM count: a static preview or a refused one is cheap. A platform recreation (a rotation) never counts.
    const limited = args.budgeted === false ? undefined : previewStartLimit(args.projectId);
    if (limited !== undefined) return { ok: false, reason: "rate_limited", retryAfterSeconds: limited };
    const desc = await descriptorOf(args.projectId, args.digest);
    if (!isCurrentGeneration()) return { ok: false, reason: "unknown" };
    if (desc === "artifact_not_found") return { ok: false, reason: "artifact_not_found" };
    if (desc === undefined) return { ok: true, state: "static", instanceId: undefined };
    if (!aliasKnown(desc)) return { ok: false, reason: "unknown_runtime" };
    const { missing: requiredMissing } = envCheck(args.projectId, "preview", desc);
    const initialGate = credentialGate(args.projectId, "preview");
    const credentialOnlyWait = requiredMissing.length > 0 &&
      requiredMissing.every((name) => name === "DATABASE_URL") &&
      initialGate.kind === "waiting" && managedIntentExists(args.projectId, "preview");
    if (requiredMissing.length > 0 && !credentialOnlyWait) {
      return { ok: false, reason: "env_incomplete", missing: requiredMissing };
    }
    const existingIntent = deps.previewIntents.previewIntents(args.projectId)
      .find((intent) => intent.previewGenerationId === args.previewGenerationId);
    const accepted = args.expectedIntentUpdatedAt !== undefined
      ? existingIntent !== undefined &&
        existingIntent.updatedAt === args.expectedIntentUpdatedAt &&
        existingIntent.instanceDeadline === deadline
      : args.explicitRestart === true
        ? deps.previewIntents.replaceIntentDeadlineOnExplicitRestart(args.previewGenerationId, deadline)
        : deps.previewIntents.acceptPreviewIntent({
            previewGenerationId: args.previewGenerationId,
            previewIdHash: args.previewHash,
            projectId: args.projectId,
            digest: args.digest,
            instanceDeadline: deadline,
          });
    if (!accepted) return { ok: false, reason: "unknown" };
    const acceptedIntent = deps.previewIntents.previewIntents(args.projectId)
      .find((intent) => intent.previewGenerationId === args.previewGenerationId);
    if (acceptedIntent === undefined ||
      (args.expectedIntentUpdatedAt !== undefined && acceptedIntent.updatedAt !== args.expectedIntentUpdatedAt)) {
      return { ok: false, reason: "unknown" };
    }
    const intentUpdatedAt = acceptedIntent.updatedAt;
    const { revision, missing } = envCheck(args.projectId, "preview", desc);
    if (missing.length > 0 && !credentialOnlyWait) {
      deps.previewIntents.dropPreviewIntent(args.previewGenerationId, { instanceDeadline: deadline, updatedAt: intentUpdatedAt });
      return { ok: false, reason: "env_incomplete", missing };
    }
    const refusal = await admit(false); // a preview never evicts another
    if (refusal !== undefined) {
      deps.previewIntents.dropPreviewIntent(args.previewGenerationId, { instanceDeadline: deadline, updatedAt: intentUpdatedAt });
      return { ok: false, reason: "runtime_capacity", refusal };
    }
    if (!isCurrentGeneration()) return { ok: false, reason: "unknown" };
    // Re-check: `admit` may have awaited, and a concurrent call may have started this preview meanwhile.
    const raced = previewInstances.get(key);
    if (raced !== undefined && lives.has(raced)) return { ok: true, state: "already", instanceId: raced };
    // The deadline was fixed before the first asynchronous boundary; never extend it after admission.
    if (args.budgeted !== false) noteDynamicPreviewStart(args.projectId); // counted once it is certain a VM will be started
    const values = deps.env.values(args.projectId, "preview", revision === 0 ? undefined : revision);
    const gate = credentialGate(args.projectId, "preview");
    if (gate.kind === "waiting" || gate.kind === "cancelled") {
      return { ok: false, reason: "env_incomplete", missing: ["DATABASE_URL"] };
    }
    const managed = gate.kind === "ready" ? gate.snapshot : undefined;
    const missingAfterAdmission = desc.env.required.filter((name) => values[name] === undefined && managed?.values[name] === undefined);
    if (missingAfterAdmission.length > 0) {
      deps.previewIntents.dropPreviewIntent(args.previewGenerationId, { instanceDeadline: deadline, updatedAt: intentUpdatedAt });
      return { ok: false, reason: "env_incomplete", missing: missingAfterAdmission };
    }
    const latestIntent = deps.previewIntents.previewIntents(args.projectId)
      .find((intent) => intent.previewGenerationId === args.previewGenerationId);
    if (latestIntent?.updatedAt !== intentUpdatedAt || latestIntent.instanceDeadline !== deadline) {
      return { ok: false, reason: "unknown" };
    }
    const createdAt = clock.now();
    if (deadline <= createdAt || !isCurrentGeneration()) return { ok: false, reason: "unknown" };
    const id = newId("rin");
    const record = deps.instances.create({
      id,
      projectId: args.projectId,
      kind: "preview",
      digest: args.digest,
      previewIdHash: hash,
      previewGenerationId: args.previewGenerationId,
      envRevision: revision,
      expiresAt: deadline,
    });
    const live = newLive({
      id,
      record,
      previewHash: hash,
      previewGenerationId: args.previewGenerationId,
      previewIntentUpdatedAt: intentUpdatedAt,
      previewId: args.previewId,
      desc,
      values,
      managed,
    });
    system(live, "preview instance created");
    setTimer(live, deadline - createdAt, () => background(expirePreview(live)));
    const provisioningTask = (async () => {
      // Keep the project actor out of the potentially slow guest boot/health wait. Preview readiness is
      // committed in a short actor section below; the global provisioning lane still serializes VM side effects.
      const outcome = await provisionLive(undefined, live, "normal", true);
      const finalized = outcome === "ready_uncommitted"
        ? await withProject(args.projectId, "normal", async (ctx) => provisioning.run(async () => {
            const refusal = commitReady(ctx, live);
            if (refusal === undefined) return "ready";
            holdForCredentials(live, refusal);
            await destroySandbox(live);
            await retire(live, {
              status: "destroyed",
              event: "destroyed",
              note: "preview readiness fence refused the execution",
            });
            return refusal;
          }))
        : outcome;
      if (finalized === "credentials_stale") kick(args.projectId);
      else if (finalized !== "ready" && !isClosed(live)) {
        const latest = credentialGate(args.projectId, "preview");
        if (latest.kind === "ready" && (latest.snapshot?.version ?? 0) !== live.managedVersion) {
          await destroySandbox(live);
          await retire(live, {
            status: "destroyed",
            event: "destroyed",
            note: "preview boot failed against an older credential version; preserving recovery intent",
          });
          kick(args.projectId);
        } else if (finalized !== "credentials_waiting" && finalized !== "credentials_cancelled") {
          await fail(live, finalized);
        }
      }
      if (finalized === "ready") kick(args.projectId);
    })();
    // A caller that must know whether this instance came up (a managed-credential convergence) waits on this
    // task and not on the supervisor-wide `idle`, which would include the caller's own background task.
    trackProvisioning?.push(provisioningTask);
    background(provisioningTask);
    return { ok: true, state: "starting", instanceId: id };
  }

  async function expirePreview(live: Live): Promise<void> {
    await retire(live, { status: "destroyed", event: "expired", note: "the preview's lifetime ended; the preview is paused" });
    dropLivePreviewIntent(live);
  }

  // ---------------------------------------------------------------------------------------------- routing

  function leaseOf(live: Live): RouteResult {
    live.inflight += 1;
    live.lastUsed = clock.now();
    let released = false;
    return {
      ok: true,
      endpoint: live.endpoint as PrivateEndpoint,
      liveDigest: live.digest,
      instanceId: live.id,
      release: () => {
        if (released) return;
        released = true;
        live.inflight -= 1;
        if (live.inflight <= 0 && live.drained !== undefined) live.drained();
      },
    };
  }

  function unavailableOf(live: Live): RouteUnavailable {
    return live.state === "provisioning" ? "starting" : live.state === "restarting" ? "restarting" : "unavailable";
  }

  /** Which instance would serve `target`, or why none can. Pure: no lease, no `lastUsed`. */
  function resolveTarget(target: RouteTarget): { readonly live: Live } | { readonly reason: RouteUnavailable } {
    if (target.kind === "preview") {
      const resolved = deps.previews.resolve(target.previewId);
      if (resolved === undefined) return { reason: "unknown" };
      if (target.previewGenerationId !== undefined && target.previewGenerationId !== resolved.generationId) return { reason: "unknown" };
      if (deps.runtimes.get(resolved.projectId, resolved.digest) === undefined) return { reason: "not_dynamic" };
      const previewHash = hashPreviewId(target.previewId);
      const instanceId = previewInstances.get(previewKey(previewHash, resolved.generationId));
      const live = instanceId === undefined ? undefined : lives.get(instanceId);
      if (live !== undefined && live.projectId === resolved.projectId && live.digest === resolved.digest &&
        live.previewGenerationId === resolved.generationId) return { live };
      const record = deps.instances.forPreview(previewHash).find((candidate) =>
        candidate.previewGenerationId === resolved.generationId && candidate.projectId === resolved.projectId && candidate.digest === resolved.digest,
      );
      if (record?.status === "failed") return { reason: "failed" };
      return { reason: "paused" };
    }
    const current = deps.releases.current(target.projectId);
    if (current === undefined) return { reason: "unknown" };
    if (deps.runtimes.get(target.projectId, current.digest) === undefined) return { reason: "not_dynamic" };
    const route = routes.get(target.projectId);
    if (route !== undefined && route.digest !== current.digest) return { reason: "unavailable" };
    if (route === undefined) {
      const startingId = productionStarting.get(target.projectId);
      if (startingId !== undefined) {
        const starting = lives.get(startingId);
        if (starting !== undefined && starting.digest === current.digest && !isClosed(starting)) return { live: starting };
      }
      const latest = deps.instances.list(target.projectId, { kind: "production", limit: 1 })[0];
      if (latest?.digest === current.digest && latest.status === "failed") return { reason: "failed" };
      return { reason: reconciling ? "starting" : "unavailable" };
    }
    const live = lives.get(route.instanceId);
    if (live !== undefined) {
      if (live.digest !== current.digest || live.digest !== route.digest) return { reason: "unavailable" };
      return { live };
    }
    const record = deps.instances.get(route.instanceId);
    return { reason: record?.status === "failed" ? "failed" : "unavailable" };
  }

  function routeFor(target: RouteTarget): RouteResult {
    const resolved = resolveTarget(target);
    if (!("live" in resolved)) return { ok: false, reason: resolved.reason };
    const live = resolved.live;
    return live.state === "ready" && live.endpoint !== undefined ? leaseOf(live) : { ok: false, reason: unavailableOf(live) };
  }

  /**
   * What `routeFor` would answer, as a state, without taking a lease or refreshing the instance's `lastUsed`. Status
   * routes use it: polling a status must not keep an idle preview from being the least recently used.
   */
  function stateOf(target: RouteTarget): "ready" | RouteUnavailable {
    const resolved = resolveTarget(target);
    if (!("live" in resolved)) return resolved.reason;
    const live = resolved.live;
    return live.state === "ready" && live.endpoint !== undefined ? "ready" : unavailableOf(live);
  }

  // ---------------------------------------------------------------------------------------------- production rollouts

  async function drainAndDestroy(old: Live): Promise<void> {
    if (isClosed(old)) return;
    old.state = "draining";
    try {
      deps.instances.setStatus(old.id, "draining", { event: "draining" });
    } catch {
      emit({ event: "status_write_failed", instanceId: old.id });
    }
    if (old.inflight > 0) {
      await new Promise<void>((resolve) => {
        const timeout = clock.timer(DRAIN_TIMEOUT_MS, resolve);
        old.drained = () => {
          timeout();
          resolve();
        };
      });
    }
    await retire(old, { status: "destroyed", event: "destroyed" });
  }

  type RolloutRequest = {
    readonly kind: RolloutKind;
    readonly projectId: string;
    readonly digest: string;
    readonly expectedCurrentDigest: string | null;
    /** Publish without a preview (kind "publish" only); everything else in the rollout is unchanged. */
    readonly direct?: boolean;
  };

  async function rollout(ctx: ProjectCtx, request: RolloutRequest): Promise<RolloutOutcome> {
    assertProject(ctx, request.projectId);
    if (closed) return { ok: false, reason: "closed" };
    const { projectId, digest, kind } = request;
    const current = deps.releases.current(projectId)?.digest ?? null;
    const digestChanges = kind === "publish" || kind === "rollback" ? current !== digest : false;

    // 1. Admission.
    if (digestChanges) {
      const dry = deps.releases.dryRun(kind === "rollback" ? "rollback" : "publish", { projectId, digest, expectedCurrentDigest: request.expectedCurrentDigest, direct: request.direct === true });
      if (!dry.ok) return { ok: false, reason: "release", error: dry.error };
    }
    const desc = await descriptorOf(projectId, digest);
    if (desc === "artifact_not_found") return { ok: false, reason: "artifact_not_found" };
    let envRevision = 0;
    let managedSnapshot: ManagedEnv | undefined;
    if (desc !== undefined) {
      if (!aliasKnown(desc)) return { ok: false, reason: "unknown_runtime" };
      const view = deps.env.view(projectId).production;
      const oldLive = liveProduction(projectId);
      // recycle keeps the environment the instance runs with; the others take the newest revision
      envRevision = kind === "recycle" && oldLive !== undefined ? oldLive.envRevision : view.revision;
      const present = envRevision === view.revision ? new Set(view.names) : undefined;
      const gate = credentialGate(projectId, "production");
      if (gate.kind === "waiting" || gate.kind === "cancelled") {
        return { ok: false, reason: "env_incomplete", missing: ["DATABASE_URL"] };
      }
      managedSnapshot = gate.kind === "ready" ? gate.snapshot : undefined;
      const names = new Set([...(present ?? Object.keys(deps.env.values(projectId, "production", envRevision))), ...Object.keys(managedSnapshot?.values ?? {})]);
      const missing = desc.env.required.filter((name) => !names.has(name));
      if (missing.length > 0) return { ok: false, reason: "env_incomplete", missing };
    }
    const old = liveProduction(projectId);
    if (desc !== undefined) {
      const refusal = await admit(true);
      if (refusal !== undefined) return { ok: false, reason: "runtime_capacity", refusal };
    }

    // 2. Start the candidate. The release pointer is untouched until its gate passes.
    const rolloutId = newId("rol");
    try {
      deps.rollouts.begin({ id: rolloutId, projectId, kind, fromDigest: current, targetDigest: digest, envRevision });
    } catch (error) {
      if (error instanceof RolloutConflictError) return { ok: false, reason: "rollout_in_progress" };
      throw error;
    }
    let terminalEventEmitted = false;
    const emitRolloutFinished = (outcome: RolloutTerminalOutcome): void => {
      if (terminalEventEmitted) return;
      terminalEventEmitted = true;
      emit({ event: "rollout_finished", projectId, rolloutId, outcome });
    };
    let candidate: Live | undefined;
    let candidateRecord: InstanceRecord | undefined;
    const abandon = async (
      reason: "health_gate_failed" | "provision_failed" | "closed",
      outcome: RolloutTerminalOutcome = reason === "closed" ? "abandoned" : "failed",
    ): Promise<RolloutOutcome> => {
      if (candidate !== undefined) {
        await persistLogs(candidate);
        await retire(candidate, { status: "failed", event: "failed", reason });
      } else if (candidateRecord !== undefined) {
        // The row exists but no instance was built around it (a throw in between): end it so it holds no pin.
        try {
          deps.instances.setStatus(candidateRecord.id, "failed", { reason, event: "failed", detail: reason });
        } catch {
          emit({ event: "status_write_failed", instanceId: candidateRecord.id });
        }
      }
      try {
        deps.rollouts.fail(rolloutId, reason);
        emitRolloutFinished(outcome);
      } catch {
        emit({ event: "rollout_write_failed", projectId });
      }
      pendingRoutes.delete(projectId);
      return reason === "closed" ? { ok: false, reason: "closed" } : { ok: false, reason, rolloutId };
    };
    // Everything from here to the switch can throw (a store, the sealed environment, the adapter): whatever it is, the
    // rollout ends failed, the candidate is destroyed (its slot and its environment pin are released) and the old
    // release and its route are untouched. After the switch the pointer has moved and nothing may fail the rollout.
    let moved: ReturnType<typeof deps.rollouts.switch>;
    try {
      if (desc !== undefined) {
        const createGate = credentialGate(projectId, "production");
        if (createGate.kind === "waiting" || createGate.kind === "cancelled") return await abandon("provision_failed");
        managedSnapshot = createGate.kind === "ready" ? createGate.snapshot : undefined;
        const id = newId("rin");
        candidateRecord = deps.instances.create({
          id,
          projectId,
          kind: "production",
          digest,
          envRevision,
          expiresAt: clock.now() + PRODUCTION_LIFETIME_MS,
        });
        candidate = newLive({ id, record: candidateRecord, previewHash: undefined, previewId: undefined, desc, values: envRevision === 0 ? {} : deps.env.values(projectId, "production", envRevision), managed: managedSnapshot });
        deps.rollouts.attachCandidate(rolloutId, id);
        system(candidate, `candidate for ${kind}`);
        const outcome = await provisionLive(ctx, candidate);
        if (closed) return abandon("closed");
        if (outcome !== "ready") {
          if (outcome === "runtime_capacity") return abandon("provision_failed", "abandoned");
          return abandon(outcome === "health_gate_failed" ? outcome : "provision_failed");
        }
      }

      // 3. Route pending, 4. one transaction moves the pointer, 5. promote synchronously.
      if (candidate !== undefined && !candidateSwitchReady(ctx, candidate)) return abandon("provision_failed");
      if (candidate !== undefined) pendingRoutes.set(projectId, candidate.id);
      deps.rollouts.markCandidateReady(rolloutId);
      moved = deps.rollouts.switch(
        rolloutId,
        (tx) =>
          kind === "rollback" && digestChanges
            ? deps.releases.rollbackIn(tx, { projectId, toDigest: digest, expectedCurrentDigest: request.expectedCurrentDigest })
            : deps.releases.publishIn(tx, {
                projectId,
                digest,
                expectedCurrentDigest: request.expectedCurrentDigest,
                // When the target already is current this is an idempotent read/CAS: the release store
                // still checks the pointer in this transaction, but does not append history.
                direct: request.direct === true || !digestChanges,
              }),
      );
    } catch (error) {
      emit({ event: "rollout_failed_unexpectedly", projectId, detail: error instanceof Error ? error.name : "error" });
      return abandon(closed ? "closed" : "provision_failed");
    }
    if (!moved.switched) {
      pendingRoutes.delete(projectId);
      emitRolloutFinished("failed");
      if (candidate !== undefined) await retire(candidate, { status: "destroyed", event: "destroyed", note: "the release move was refused; the candidate is discarded" });
      return { ok: false, reason: "release", error: moved.error };
    }
    // ---- no `await` between the commit above and the promotion below: the route changes with the pointer.
    if (candidate !== undefined) routes.set(projectId, { instanceId: candidate.id, digest });
    else routes.delete(projectId);
    pendingRoutes.delete(projectId);
    deps.rollouts.event(rolloutId, "promoted");
    if (candidate !== undefined) scheduleRecycle(candidate);

    // 6. Drain and destroy the old instance. The pointer has moved, so nothing after this can fail the rollout.
    let cleanupPending = false;
    try {
      if (old !== undefined && old !== candidate) await drainAndDestroy(old);
      deps.rollouts.event(rolloutId, "drained");
    } catch {
      // The pointer and route already moved atomically. Retire keeps the old guest in the pending-destruction registry,
      // so the pump can retry it; cleanup failure cannot turn an already-committed publish into an API failure.
      cleanupPending = true;
      emit({ event: "cleanup_pending", ...(old !== undefined ? { instanceId: old.id } : {}), projectId });
    } finally {
      try {
        const completed = deps.rollouts.complete(rolloutId);
        if (completed.status === "completed") emitRolloutFinished("completed");
      } catch {
        emit({ event: "rollout_write_failed", projectId });
      }
    }
    return {
      ok: true,
      changed: moved.changed,
      release: deps.releases.current(projectId),
      rolloutId,
      ...(cleanupPending ? { cleanupPending: true as const } : {}),
    };
  }

  function liveProduction(projectId: string): Live | undefined {
    const route = routes.get(projectId);
    const live = route === undefined ? undefined : lives.get(route.instanceId);
    return live !== undefined && !isClosed(live) ? live : undefined;
  }

  function scheduleRecycle(live: Live): void {
    const delay = Math.max(0, live.createdAt + PRODUCTION_RECYCLE_AFTER_MS - clock.now());
    const attempt = (): void => {
      if (isClosed(live) || closed) return;
      background(
        rolloutCall(live.projectId, (ctx) => rollout(ctx, { kind: "recycle", projectId: live.projectId, digest: live.digest, expectedCurrentDigest: live.digest })).then((outcome) => {
          // A recycle that could not run (capacity, a gate that failed) is retried before the instance's own 7-day lifetime ends.
          if (!outcome.ok && !isClosed(live)) setTimer(live, RECYCLE_RETRY_MS, attempt);
        }),
      );
    };
    setTimer(live, delay, attempt);
    // The rolling recycle needs a free slot. When none frees up (every slot is a production), the VM is replaced in
    // place shortly before the adapter would halt it: a short 503 instead of a dead production.
    setTimer(live, Math.max(0, live.expiresAt - IN_PLACE_RECYCLE_LEAD_MS - clock.now()), () => background(replaceInPlace(live, true)));
  }

  /** Drain, destroy and recreate this instance's VM with a fresh lifetime; the route answers 503 `restarting` meanwhile. */
  async function replaceInPlace(live: Live, requireLifetimeLead = false): Promise<boolean> {
    return withProject(live.projectId, "high", (ctx) => replaceInPlaceInProject(ctx, live, requireLifetimeLead));
  }

  async function replaceInPlaceInProject(ctx: ProjectCtx, live: Live, requireLifetimeLead = false): Promise<boolean> {
    assertProject(ctx, live.projectId);
    if (isClosed(live) || closed || live.state !== "ready" || routes.get(live.projectId)?.instanceId !== live.id ||
      (requireLifetimeLead && clock.now() < live.expiresAt - IN_PLACE_RECYCLE_LEAD_MS)) return false;
      // The floors are checked while the old VM still serves: a refusal leaves it running and is tried again soon.
      const refusal = admissionRefusal(live);
      if (refusal !== undefined) {
        system(live, `cannot replace the VM yet (${refusal})`);
        setTimer(live, 60_000, () => background(replaceInPlace(live, requireLifetimeLead)));
        return false;
      }
      deps.instances.event(live.id, "fresh_vm", "in_place"); // detail tells it from a crash loop's fresh VM
      system(live, "the VM's lifetime ends soon and no slot is free for a rolling replacement: replacing it in place (a short 503)");
      live.state = "restarting";
      live.phase = "idle";
      clearTimers(live);
      if (live.inflight > 0) {
        await new Promise<void>((resolve) => {
          const timeout = clock.timer(DRAIN_TIMEOUT_MS, resolve);
          live.drained = () => {
            timeout();
            resolve();
          };
        });
        live.drained = undefined;
      }
      if (isClosed(live) || closed) return false;
      live.stopping = "intentional";
      await destroySandbox(live);
      live.stopping = undefined;
      renewLifetime(live);
      const outcome = await provisionLive(ctx, live, "high");
      if (outcome === "ready") {
        scheduleRecycle(live);
        return true;
      }
      if (outcome === "credentials_waiting" || outcome === "credentials_cancelled" || outcome === "credentials_stale") return false;
      if (!isClosed(live)) await fail(live, "recycle_failed");
      return false;
  }

  /** Calls from outside (publish, rollback, env apply) per project, running or queued. */
  const outstandingCalls = new Map<string, number>();
  /**
   * `withProject` for the public calls: a project has at most one running and one queued call, so one caller
   * cannot pile up an unbounded queue behind a slow candidate; the next is refused at once.
   */
  async function rolloutCall(projectId: string, work: (ctx: ProjectCtx) => Promise<RolloutOutcome>): Promise<RolloutOutcome> {
    const outstanding = outstandingCalls.get(projectId) ?? 0;
    if (outstanding >= MAX_QUEUED_ROLLOUT_CALLS) return { ok: false, reason: "rollout_in_progress" };
    outstandingCalls.set(projectId, outstanding + 1);
    try {
      return await withProject(projectId, "normal", work);
    } finally {
      const left = (outstandingCalls.get(projectId) ?? 1) - 1;
      if (left <= 0) outstandingCalls.delete(projectId);
      else outstandingCalls.set(projectId, left);
    }
  }

  type WorkloadPass = {
    readonly productionConverged: boolean;
    /** A failed attempt is parked until desired state changes; it must not globally starve preview work. */
    readonly productionParked: boolean;
    readonly previewsConverged: boolean;
    readonly productionPlatformPending: boolean;
    readonly productionRecreated: boolean;
    readonly previewRecreated: readonly string[];
    readonly previewsPaused: readonly string[];
  };
  const workloadPasses = new Map<string, WorkloadPass>();
  /** Production readiness is globally prioritized over previews, including projects kicked in later pump batches. */
  const productionWaitingProjects = new Set<string>();
  /** Raw ids exist only for accepted, not-yet-provisioned previews in this process. */
  const pendingPreviewIds = new Map<number, string>();

  function scheduleWake(projectId: string, at: number): void {
    const existing = projectWakeTimers.get(projectId);
    if (existing !== undefined && existing.at <= at) return;
    existing?.cancel();
    const cancel = clock.timer(Math.max(0, at - clock.now()), () => {
      projectWakeTimers.delete(projectId);
      kick(projectId);
    });
    projectWakeTimers.set(projectId, { at, cancel });
  }

  function resolvePumpWaiters(): void {
    for (const waiter of pumpWaiters) {
      if (waiter.target <= completedPumpPasses) {
        pumpWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  function schedulePump(): void {
    if (closed || pumpScheduled || pumpRunning || (dirtyProjects.size === 0 && !startupCleanupRecoveryRequested)) return;
    pumpScheduled = true;
    const task = Promise.resolve().then(async () => {
      pumpScheduled = false;
      if (closed || pumpRunning) return;
      pumpRunning = true;
      try {
        while (!closed && (dirtyProjects.size > 0 || startupCleanupRecoveryRequested)) {
          await retryPendingDestructions();
          releaseConfirmedMaintenanceBlocks();
          if (startupCleanupBlockedProjects.size > 0 || startupCleanupBlockedScopes.size > 0 ||
            startupCleanupTargets.size > 0 || startupCleanupUnknownBlocked || startupCleanupRecoveryRequested) {
            await cleanupRuntimeLeftovers(startupCleanupBlockedProjects);
          }
          startupCleanupRecoveryRequested = false;
          // Known cleanup failures are isolated to their owner project/scope by the maintenance gate. Only unknown
          // ownership is a global safety barrier; do not let one known target starve unrelated startup retries.
          if (!startupCleanupUnknownBlocked) {
            await deps.afterCleanupPump?.().catch((error: unknown) => {
              emit({ event: "background_failed", detail: error instanceof Error ? error.name : "error" });
            });
          }
          const projects = [...dirtyProjects];
          dirtyProjects.clear();
          const production = new Map<string, WorkloadPass>();
          for (const projectId of projects) {
            try {
              const result = await ensureProjectWorkloads(projectId, "production");
              if (deps.releases.current(projectId) !== undefined && !result.productionConverged && !result.productionParked) {
                productionWaitingProjects.add(projectId);
              } else {
                productionWaitingProjects.delete(projectId);
              }
              const previous = workloadPasses.get(projectId);
              production.set(projectId, {
                ...result,
                productionRecreated: result.productionRecreated || previous?.productionRecreated === true,
                previewRecreated: previous?.previewRecreated ?? [],
                previewsPaused: previous?.previewsPaused ?? [],
              });
            } catch (error) {
              emit({ event: "workload_pump_failed", projectId, detail: error instanceof Error ? error.name : "error" });
              if (deps.releases.current(projectId) !== undefined) productionWaitingProjects.add(projectId);
              production.set(projectId, {
                productionConverged: false,
                productionParked: false,
                previewsConverged: false,
                productionPlatformPending: false,
                productionRecreated: false,
                previewRecreated: [],
                previewsPaused: [],
              });
            }
          }
          const deferPreviews = productionWaitingProjects.size > 0 ||
            (readinessOverride === "pending" && [...production.values()].some((result) => result.productionPlatformPending));
          if (deferPreviews) {
            for (const projectId of projects) workloadPasses.set(projectId, production.get(projectId)!);
          } else {
            for (const projectId of projects) {
              try {
                const result = await ensureProjectWorkloads(projectId, "previews");
                const prior = production.get(projectId)!;
                const combined = {
                  ...prior,
                  previewsConverged: result.previewsConverged,
                  previewRecreated: [...new Set([...prior.previewRecreated, ...result.previewRecreated])],
                  previewsPaused: [...new Set([...prior.previewsPaused, ...result.previewsPaused])],
                  productionRecreated: prior.productionRecreated || workloadPasses.get(projectId)?.productionRecreated === true,
                };
                workloadPasses.set(projectId, combined);
              } catch (error) {
                emit({ event: "workload_pump_failed", projectId, detail: error instanceof Error ? error.name : "error" });
              }
            }
          }
          completedPumpPasses += 1;
          resolvePumpWaiters();
        }
      } finally {
        pumpRunning = false;
        if (dirtyProjects.size > 0) schedulePump();
      }
    });
    pumpTask = task;
    background(task);
  }

  /** Synchronous, idempotent enqueue. A kick made during a pass is retained for the next pass. */
  function kick(projectId: string): void {
    if (closed) return;
    dirtyProjects.add(projectId);
    schedulePump();
  }

  function kickAll(projectIds: Iterable<string>): void {
    if (closed) return;
    for (const projectId of projectIds) dirtyProjects.add(projectId);
    schedulePump();
  }

  async function waitForPumpPass(): Promise<void> {
    if (closed) return;
    const target = completedPumpPasses + 1;
    if (!pumpRunning && !pumpScheduled && dirtyProjects.size === 0) return;
    if (completedPumpPasses >= target) return;
    await new Promise<void>((resolve) => pumpWaiters.add({ target, resolve }));
    if (dirtyProjects.size > 0 || pumpRunning || pumpScheduled) await waitForPumpPass();
  }

  /**
   * Serializes a credential-changing PostgreSQL operation with this project's workload lifecycle.
   * The global provisioning lane is held only while existing guests are destroyed, never during `operation`.
   */
  async function withCredentialMaintenance<T>(
    projectId: string,
    scope: "production" | "preview",
    operation: () => Promise<T>,
    shouldMaintain?: () => boolean | Promise<boolean>,
  ): Promise<T> {
    return withProject(projectId, "high", async (ctx) => {
      assertProject(ctx, projectId);
      assertOpen();
      if (shouldMaintain !== undefined && !await shouldMaintain()) return operation();
      const key = `${projectId}/${scope}`;
      credentialMaintenance.add(key);
      let completed = false;
      let destructionConfirmed = false;
      try {
        if (startupCleanupUnknownBlocked || startupCleanupBlockedProjects.has(projectId) ||
          startupCleanupBlockedScopes.has(key)) {
          throw new Error("credential maintenance refused while startup sandbox cleanup is unconfirmed");
        }
        await provisioning.run(async () => {
          const workloads = [...lives.values()].filter((live) =>
            live.projectId === projectId && live.kind === scope && !isClosed(live),
          );
          for (const live of workloads) {
            await retire(live, {
              status: "destroyed",
              event: "destroyed",
              note: "paused for managed credential maintenance",
            });
          }
          if (!await retryPendingDestructions(projectId, scope)) {
            throw new Error("credential maintenance refused because sandbox destruction is unconfirmed");
          }
          if (scope === "production") {
            routes.delete(projectId);
            pendingRoutes.delete(projectId);
            productionStarting.delete(projectId);
          }
        }, "high");
        destructionConfirmed = true;
        const result = await operation();
        completed = true;
        return result;
      } finally {
        if (completed) credentialMaintenance.delete(key);
        else if (!destructionConfirmed && [...pendingDestructions.values()].some(({ live }) =>
          live.projectId === projectId && live.kind === scope,
        )) blockedCredentialMaintenance.add(key);
        else if (startupCleanupUnknownBlocked || startupCleanupBlockedProjects.has(projectId) ||
          startupCleanupBlockedScopes.has(key)) {
          credentialMaintenance.delete(key);
        }
        kick(projectId);
      }
    });
  }

  function parkedKey(digest: string, envRevision: number, credentialVersion: number): string {
    return `${digest}/${envRevision}/${credentialVersion}`;
  }

  async function ensureProjectWorkloads(projectId: string, phase: "production" | "previews"): Promise<WorkloadPass> {
    if (phase === "production") {
      const empty: WorkloadPass = {
        productionConverged: true,
        productionParked: false,
        previewsConverged: true,
        productionPlatformPending: false,
        productionRecreated: false,
        previewRecreated: [],
        previewsPaused: [],
      };
      const current = deps.releases.current(projectId);
      if (current === undefined) return empty;
      const desc = await descriptorOf(projectId, current.digest);
      if (desc === undefined || desc === "artifact_not_found") return empty;
      if (!aliasKnown(desc)) return empty;
      const last = deps.rollouts.lastCompleted(projectId);
      const envRevision = last !== undefined && last.targetDigest === current.digest
        ? last.envRevision
        : deps.env.view(projectId).production.revision;
      const gate = credentialGate(projectId, "production");
      if (gate.kind === "waiting" || gate.kind === "cancelled") {
        if (gate.kind === "waiting") scheduleWake(projectId, clock.now() + 60_000);
        return {
          ...empty,
          productionConverged: false,
          productionPlatformPending: gate.kind === "waiting" && gate.why === "platform_pending",
        };
      }
      const credentialVersion = gate.kind === "ready" ? gate.snapshot?.version ?? 0 : 0;
      const desiredPark = parkedKey(current.digest, envRevision, credentialVersion);
      const live = liveProduction(projectId);
      if (live !== undefined && live.digest === current.digest && live.envRevision === envRevision &&
        live.managedVersion === credentialVersion && live.state === "ready") return empty;
      if (live === undefined && parkedProduction.get(projectId) === desiredPark) {
        return { ...empty, productionConverged: false, productionParked: true };
      }
      if (live === undefined) {
        const result = await recreateProduction(projectId, current.digest, desc, envRevision);
        if (result === "ready") {
          parkedProduction.delete(projectId);
          return { ...empty, productionRecreated: true };
        }
        if (result === "capacity") {
          parkedProduction.delete(projectId);
          scheduleWake(projectId, clock.now() + 60_000);
          return { ...empty, productionConverged: false };
        }
        const latestGate = credentialGate(projectId, "production");
        const parked = latestGate.kind !== "waiting" && latestGate.kind !== "cancelled";
        if (parked) parkedProduction.set(projectId, desiredPark);
        return { ...empty, productionConverged: false, productionParked: parked };
      }
      if (live.state !== "ready") {
        const resumed = await withProject(projectId, "high", async (ctx) => {
          if (live.state === "ready") return true;
          if (live.state !== "restarting") return false;
          const outcome = await provisionLive(ctx, live, "high");
          if (outcome === "ready") {
            scheduleRecycle(live);
            return true;
          }
          if (outcome !== "credentials_waiting" && outcome !== "credentials_cancelled" &&
            outcome !== "credentials_stale" && !isClosed(live)) await fail(live, outcome);
          return false;
        });
        if (resumed) return empty;
        scheduleWake(projectId, clock.now() + 60_000);
        return { ...empty, productionConverged: false };
      }
      const outcome = await withProject(projectId, "normal", (ctx) =>
        rollout(ctx, { kind: "recycle", projectId, digest: current.digest, expectedCurrentDigest: current.digest }),
      );
      if (outcome.ok) {
        parkedProduction.delete(projectId);
        return empty;
      }
      if (outcome.reason === "runtime_capacity" && live.state === "ready" && await replaceInPlace(live)) {
        parkedProduction.delete(projectId);
        return empty;
      }
      const parked = outcome.reason !== "closed";
      if (parked) parkedProduction.set(projectId, desiredPark);
      return { ...empty, productionConverged: false, productionParked: parked };
    }

    const recreated: string[] = [];
    const paused: string[] = [];
    let converged = true;
    const intents = deps.previewIntents.previewIntents(projectId).sort((a, b) => b.createdAt - a.createdAt || b.previewGenerationId - a.previewGenerationId);
    for (const intent of intents) {
      try {
        const liveKey = previewKey(intent.previewIdHash, intent.previewGenerationId);
        const id = previewInstances.get(liveKey);
        const live = id === undefined ? undefined : lives.get(id);
        const current = deps.previews.resolveByHash(intent.previewIdHash);
        if (current === undefined || current.generationId !== intent.previewGenerationId ||
          current.projectId !== projectId || current.digest !== intent.digest ||
          current.expiresAt <= clock.now() || intent.instanceDeadline <= clock.now()) {
          deps.previewIntents.dropPreviewIntent(intent.previewGenerationId, {
            instanceDeadline: intent.instanceDeadline,
            updatedAt: intent.updatedAt,
          });
          pendingPreviewIds.delete(intent.previewGenerationId);
          if (live !== undefined) await retire(live, { status: "destroyed", event: "destroyed", note: "preview runtime intent is no longer current" });
          paused.push(intent.previewIdHash);
          continue;
        }
        const gate = credentialGate(projectId, "preview");
        if (gate.kind === "waiting" || gate.kind === "cancelled") {
          converged = false;
          paused.push(intent.previewIdHash);
          if (gate.kind === "waiting") scheduleWake(projectId, Math.min(clock.now() + 60_000, intent.instanceDeadline));
          continue;
        }
        const version = gate.kind === "ready" ? gate.snapshot?.version ?? 0 : 0;
        if (live !== undefined && !isClosed(live) && live.digest === intent.digest &&
          live.managedVersion === version && live.expiresAt === intent.instanceDeadline &&
          live.previewIntentUpdatedAt === intent.updatedAt) {
          if (live.state !== "ready") converged = false;
          continue;
        }
        if (live !== undefined && !isClosed(live)) {
          await retire(live, { status: "destroyed", event: "destroyed", note: "preview runtime intent requires a replacement" });
        }
        const outcome = await startPreview({
          previewHash: intent.previewIdHash,
          previewGenerationId: intent.previewGenerationId,
          previewId: pendingPreviewIds.get(intent.previewGenerationId),
          projectId,
          digest: intent.digest,
          expiresAt: current.expiresAt,
          instanceDeadline: intent.instanceDeadline,
          expectedIntentUpdatedAt: intent.updatedAt,
          budgeted: false,
        });
        if (outcome.ok && outcome.state !== "static") {
          pendingPreviewIds.delete(intent.previewGenerationId);
          recreated.push(intent.previewIdHash);
        }
        else if (!outcome.ok) {
          const latestGate = credentialGate(projectId, "preview");
          const credentialsPending = latestGate.kind === "waiting" || latestGate.kind === "cancelled";
          if (!(outcome.reason === "env_incomplete" && credentialsPending)) {
            deps.previewIntents.dropPreviewIntent(intent.previewGenerationId, {
              instanceDeadline: intent.instanceDeadline,
              updatedAt: intent.updatedAt,
            });
            pendingPreviewIds.delete(intent.previewGenerationId);
          }
          paused.push(intent.previewIdHash);
          converged = false;
        }
      } catch (error) {
        paused.push(intent.previewIdHash);
        converged = false;
        emit({ event: "preview_recovery_failed", projectId, detail: error instanceof Error ? error.name : "error" });
      }
    }
    return {
      productionConverged: true,
      productionParked: false,
      previewsConverged: converged,
      productionPlatformPending: false,
      productionRecreated: false,
      previewRecreated: recreated,
      previewsPaused: paused,
    };
  }

  function managedProjectIds(): Set<string> {
    const projects = new Set(deps.releases.projectsWithRelease());
    for (const intent of deps.previewIntents.previewIntents()) projects.add(intent.projectId);
    for (const live of lives.values()) if (!isClosed(live)) projects.add(live.projectId);
    return projects;
  }

  const unsubscribeManaged = deps.managed?.subscribe?.(() => {
    if (!closed) kickAll(managedProjectIds());
  });

  let safetyTickCancel: (() => void) | undefined;
  const scheduleSafetyTick = (): void => {
    if (closed) return;
    safetyTickCancel = clock.timer(60_000, () => {
      const projects = managedProjectIds();
      for (const { live } of pendingDestructions.values()) projects.add(live.projectId);
      for (const projectId of projects) {
        const current = deps.releases.current(projectId);
        const live = liveProduction(projectId);
        const gate = credentialGate(projectId, "production");
        const productionMismatch = current !== undefined && live !== undefined &&
          (live.digest !== current.digest || live.managedVersion !== (gate.kind === "ready" ? gate.snapshot?.version ?? 0 : live.managedVersion));
        const hasPendingDestruction = [...pendingDestructions.values()].some(({ live: pending }) =>
          pending.projectId === projectId,
        );
        if (hasPendingDestruction || deps.previewIntents.previewIntents(projectId).length > 0 ||
          managedIntentExists(projectId, "production") || managedIntentExists(projectId, "preview") ||
          productionMismatch || (live !== undefined && live.state !== "ready")) kick(projectId);
      }
      scheduleSafetyTick();
    });
  };
  scheduleSafetyTick();

  // ---------------------------------------------------------------------------------------------- reconciliation

  async function reconcile(options: { readonly managedCredentialsReady?: Promise<unknown> } = {}): Promise<ReconcileReport> {
    assertOpen();
    if (reconciled) {
      return {
        instancesLost: 0,
        rolloutsCompleted: 0,
        rolloutsInterrupted: 0,
        leftoverSandboxesDestroyed: 0,
        productionRecreated: [],
        productionFailed: [],
        previewsRecreated: [],
        previewsPaused: [],
      };
    }
    reconciling = true;
    const lost = deps.instances.markUnfinishedLost();
    const { completed, interrupted } = deps.rollouts.reconcileAfterCrash();
    for (const rollout of completed) emit({ event: "rollout_finished", projectId: rollout.projectId, rolloutId: rollout.id, outcome: "completed" });
    for (const rollout of interrupted) emit({ event: "rollout_finished", projectId: rollout.projectId, rolloutId: rollout.id, outcome: "failed" });
    const projectIds = new Set(deps.releases.projectsWithRelease());
    for (const intent of deps.previewIntents.previewIntents()) projectIds.add(intent.projectId);
    for (const row of lost) projectIds.add(row.projectId);
    const leftover = await cleanupRuntimeLeftovers(projectIds);
    if (leftover === undefined) {
      reconciling = false;
      kickAll(projectIds);
      throw new Error("runtime leftovers could not be confirmed absent");
    }
    const report: ReconcileReport = {
      instancesLost: lost.length,
      rolloutsCompleted: completed.length,
      rolloutsInterrupted: interrupted.length,
      leftoverSandboxesDestroyed: leftover,
      productionRecreated: [],
      productionFailed: [],
      previewsRecreated: [],
      previewsPaused: [],
    };
    try {
      if (options.managedCredentialsReady !== undefined) readinessOverride = "pending";
      kickAll(projectIds);
      if (projectIds.size > 0) await waitForPumpPass();
      if (options.managedCredentialsReady !== undefined) {
        const readiness = await options.managedCredentialsReady.then((value): ManagedReadinessOutcome =>
          value === "ready" || value === "cancelled" || value === "unavailable" ? value : "unavailable",
        ).catch(() => "unavailable" as const);
        readinessOverride = readiness;
        kickAll(projectIds);
        if (projectIds.size > 0) await waitForPumpPass();
      }
      await idle();
      for (const projectId of projectIds) {
        const result = workloadPasses.get(projectId);
        if (result?.productionRecreated) (report.productionRecreated as string[]).push(projectId);
        else if (result !== undefined && !result.productionConverged && deps.releases.current(projectId) !== undefined) {
          (report.productionFailed as string[]).push(projectId);
        }
        if (result !== undefined) {
          (report.previewsRecreated as string[]).push(...result.previewRecreated);
          (report.previewsPaused as string[]).push(...result.previewsPaused);
        }
      }
      return report;
    } finally {
      reconciling = false;
      reconciled = true;
      readinessOverride = undefined;
    }
  }

  async function recreateProduction(projectId: string, digest: string, desc: ArtifactRuntimeRecord, envRevision: number): Promise<"ready" | "failed" | "capacity"> {
    return withProject(projectId, "normal", (ctx) => recreateProductionInProject(ctx, projectId, digest, desc, envRevision));
  }

  async function recreateProductionInProject(
    ctx: ProjectCtx,
    projectId: string,
    digest: string,
    desc: ArtifactRuntimeRecord,
    envRevision: number,
  ): Promise<"ready" | "failed" | "capacity"> {
    assertProject(ctx, projectId);
    if (deps.releases.current(projectId)?.digest !== digest) return "failed";
    if ((await admit(false)) !== undefined) return "capacity";
    const id = newId("rin");
    const record = deps.instances.create({ id, projectId, kind: "production", digest, envRevision, expiresAt: clock.now() + PRODUCTION_LIFETIME_MS });
    let values: Record<string, string> = {};
    try {
      values = envRevision === 0 ? {} : deps.env.values(projectId, "production", envRevision);
    } catch {
      deps.instances.setStatus(id, "failed", { reason: "env_unreadable", event: "failed", detail: "env_unreadable" });
      return "failed";
    }
    const gate = credentialGate(projectId, "production");
    const managed = gate.kind === "ready" ? gate.snapshot : undefined;
    const live = newLive({ id, record, previewHash: undefined, previewId: undefined, desc, values, managed });
    productionStarting.set(projectId, id);
    const outcome = await provisionLive(ctx, live);
    if (outcome !== "ready") {
      if (outcome === "runtime_capacity") {
        productionStarting.delete(projectId);
        await fail(live, outcome);
        return "capacity";
      }
      if (outcome !== "credentials_waiting" && outcome !== "credentials_cancelled" && outcome !== "credentials_stale" && !isClosed(live)) {
        productionStarting.delete(projectId);
        await fail(live, outcome);
      }
      return "failed";
    }
    scheduleRecycle(live);
    return "ready";
  }

  // ---------------------------------------------------------------------------------------------- public API

  async function idle(): Promise<void> {
    while (backgroundTasks.size > 0) await Promise.allSettled([...backgroundTasks]);
  }

  async function converge(projectId: string, options: { readonly scope?: "production" | "preview" } = {}): Promise<{ converged: boolean }> {
    try {
      kick(projectId);
      await waitForPumpPass();
      if (closed) return { converged: false };
      const scopes = options.scope === undefined ? ["production", "preview"] as const : [options.scope];
      let converged = true;
      for (const scope of scopes) {
        if (scope === "production") {
          const current = deps.releases.current(projectId);
          if (current === undefined) continue;
          const desc = await descriptorOf(projectId, current.digest);
          if (desc === undefined || desc === "artifact_not_found") continue;
          if (!aliasKnown(desc)) continue;
          const last = deps.rollouts.lastCompleted(projectId);
          const envRevision = last !== undefined && last.targetDigest === current.digest
            ? last.envRevision
            : deps.env.view(projectId).production.revision;
          const gate = credentialGate(projectId, "production");
          const version = gate.kind === "ready" ? gate.snapshot?.version ?? 0 : 0;
          const live = liveProduction(projectId);
          if (gate.kind === "waiting" || gate.kind === "cancelled" || live === undefined || live.state !== "ready" ||
            live.digest !== current.digest || live.envRevision !== envRevision || live.managedVersion !== version) converged = false;
        } else {
          for (const intent of deps.previewIntents.previewIntents(projectId)) {
            const instanceId = previewInstances.get(previewKey(intent.previewIdHash, intent.previewGenerationId));
            const live = instanceId === undefined ? undefined : lives.get(instanceId);
            const gate = credentialGate(projectId, "preview");
            const version = gate.kind === "ready" ? gate.snapshot?.version ?? 0 : 0;
            if (gate.kind === "waiting" || gate.kind === "cancelled" || live === undefined || isClosed(live) ||
              live.state !== "ready" || live.digest !== intent.digest || live.managedVersion !== version ||
              intent.instanceDeadline <= clock.now()) converged = false;
          }
        }
      }
      return { converged };
    } catch {
      return { converged: false };
    }
  }

  const noProduction = (): RolloutOutcome => ({ ok: false, reason: "no_production" });

  async function acceptPreviewRequest(args: PreviewRuntimeArgs, explicitRestart: boolean): Promise<PreviewStartOutcome> {
    const resolved = deps.previews.resolve(args.previewId);
    if (resolved === undefined || (args.previewGenerationId !== undefined && resolved.generationId !== args.previewGenerationId) ||
      resolved.projectId !== args.projectId || resolved.digest !== args.digest || resolved.expiresAt !== args.expiresAt) {
      if (await descriptorOf(args.projectId, args.digest) === "artifact_not_found") return { ok: false, reason: "artifact_not_found" };
      return { ok: false, reason: "unknown" };
    }
    const key = previewKey(hashPreviewId(args.previewId), resolved.generationId);
    const currentInstance = previewInstances.get(key);
    if (currentInstance !== undefined) {
      const live = lives.get(currentInstance);
      if (live !== undefined && !isClosed(live) && live.state === "ready") {
        return { ok: true, state: "already", instanceId: currentInstance };
      }
    }
    const desc = await descriptorOf(args.projectId, args.digest);
    if (desc === "artifact_not_found") return { ok: false, reason: "artifact_not_found" };
    if (desc === undefined) return { ok: true, state: "static", instanceId: undefined };
    if (!aliasKnown(desc)) return { ok: false, reason: "unknown_runtime" };
    const { missing } = envCheck(args.projectId, "preview", desc);
    const gate = credentialGate(args.projectId, "preview");
    const credentialOnlyWait = missing.length > 0 && missing.every((name) => name === "DATABASE_URL") &&
      gate.kind === "waiting" && managedIntentExists(args.projectId, "preview");
    if (missing.length > 0 && !credentialOnlyWait) return { ok: false, reason: "env_incomplete", missing };
    const retryAfterSeconds = previewStartLimit(args.projectId);
    if (retryAfterSeconds !== undefined) return { ok: false, reason: "rate_limited", retryAfterSeconds };
    const priorIntent = deps.previewIntents.previewIntents(args.projectId)
      .find((intent) => intent.previewGenerationId === resolved.generationId);
    const persisted = explicitRestart ? undefined : priorIntent?.instanceDeadline;
    const deadline = explicitRestart
      ? Math.min(args.expiresAt, clock.now() + PREVIEW_MAX_LIFETIME_MS)
      : Math.min(args.expiresAt, persisted ?? clock.now() + PREVIEW_MAX_LIFETIME_MS);
    if (deadline <= clock.now()) return { ok: false, reason: "unknown" };
    const accepted = explicitRestart
      ? deps.previewIntents.replaceIntentDeadlineOnExplicitRestart(resolved.generationId, deadline)
      : deps.previewIntents.acceptPreviewIntent({
          previewGenerationId: resolved.generationId,
          previewIdHash: hashPreviewId(args.previewId),
          projectId: args.projectId,
          digest: args.digest,
          instanceDeadline: deadline,
        });
    if (!accepted) return { ok: false, reason: "unknown" };
    const acceptedIntent = deps.previewIntents.previewIntents(args.projectId)
      .find((intent) => intent.previewGenerationId === resolved.generationId);
    if (acceptedIntent === undefined) return { ok: false, reason: "unknown" };
    pendingPreviewIds.set(resolved.generationId, args.previewId);
    const refusal = await admit(false);
    if (refusal !== undefined) {
      deps.previewIntents.dropPreviewIntent(resolved.generationId, {
        instanceDeadline: deadline,
        updatedAt: acceptedIntent.updatedAt,
      });
      return { ok: false, reason: "runtime_capacity", refusal };
    }
    const stillCurrent = deps.previews.resolveByHash(hashPreviewId(args.previewId));
    if (stillCurrent === undefined || stillCurrent.generationId !== resolved.generationId ||
      stillCurrent.projectId !== args.projectId || stillCurrent.digest !== args.digest || stillCurrent.expiresAt <= clock.now()) {
      deps.previewIntents.dropPreviewIntent(resolved.generationId, {
        instanceDeadline: deadline,
        updatedAt: acceptedIntent.updatedAt,
      });
      return { ok: false, reason: "unknown" };
    }
    const latestIntent = deps.previewIntents.previewIntents(args.projectId)
      .find((intent) => intent.previewGenerationId === resolved.generationId);
    if (latestIntent?.updatedAt !== acceptedIntent.updatedAt || latestIntent.instanceDeadline !== deadline) {
      return { ok: false, reason: "unknown" };
    }
    noteDynamicPreviewStart(args.projectId);
    kick(args.projectId);
    return { ok: true, state: "starting", instanceId: currentInstance };
  }

  return {
    /** Starts a dynamic preview's instance in the background (`starting`); static previews need nothing. */
    previewCreated(args: PreviewRuntimeArgs): Promise<PreviewStartOutcome> {
      return acceptPreviewRequest(args, false);
    },

    /** Destroys the preview's instance (also used when a preview is deleted). */
    async previewDeleted(previewId: string, generationId?: number): Promise<void> {
      const resolved = deps.previews.resolve(previewId);
      const generation = generationId ?? resolved?.generationId;
      if (generation === undefined) return;
      pendingPreviewIds.delete(generation);
      const id = previewInstances.get(previewKey(hashPreviewId(previewId), generation));
      const live = id === undefined ? undefined : lives.get(id);
      if (live !== undefined) await retire(live, { status: "destroyed", event: "destroyed", note: "the preview was deleted" });
      deps.previewIntents.dropPreviewIntent(generation);
    },

    /** Brings back a paused or failed preview with a fresh instance. */
    async restartPreview(previewId: string): Promise<PreviewStartOutcome> {
      const resolved = deps.previews.resolve(previewId);
      if (resolved === undefined) return { ok: false, reason: "unknown" };
      return acceptPreviewRequest({
        previewId,
        previewGenerationId: resolved.generationId,
        projectId: resolved.projectId,
        digest: resolved.digest,
        expiresAt: resolved.expiresAt,
      }, true);
    },

    /** Publishes `digest`: starts a candidate, health-gates it, moves the pointer, swaps routes, drains the old one. */
    publish(args: { readonly projectId: string; readonly digest: string; readonly expectedCurrentDigest: string | null; readonly direct?: boolean }): Promise<RolloutOutcome> {
      return rolloutCall(args.projectId, async (ctx) => {
        const current = deps.releases.current(args.projectId);
        if (current?.digest === args.digest && this.productionHealthy(args.projectId)) {
          return { ok: true, changed: false, release: current, rolloutId: undefined } as RolloutOutcome;
        }
        const kind: RolloutKind = current?.digest === args.digest ? "recycle" : "publish";
        return rollout(ctx, { kind, projectId: args.projectId, digest: args.digest, expectedCurrentDigest: args.expectedCurrentDigest, direct: args.direct === true });
      });
    },

    rollback(args: { readonly projectId: string; readonly toDigest: string; readonly expectedCurrentDigest: string | null }): Promise<RolloutOutcome> {
      return rolloutCall(args.projectId, async (ctx) => {
        const current = deps.releases.current(args.projectId);
        if (current?.digest === args.toDigest && this.productionHealthy(args.projectId)) {
          return { ok: true, changed: false, release: current, rolloutId: undefined } as RolloutOutcome;
        }
        const kind: RolloutKind = current?.digest === args.toDigest ? "recycle" : "rollback";
        return rollout(ctx, { kind, projectId: args.projectId, digest: args.toDigest, expectedCurrentDigest: args.expectedCurrentDigest });
      });
    },

    /** Rolls production to the newest environment revision (no-op when it already runs it). */
    applyEnv(args: { readonly projectId: string }): Promise<RolloutOutcome> {
      return rolloutCall(args.projectId, async (ctx) => {
        const current = deps.releases.current(args.projectId);
        if (current === undefined) return noProduction();
        const desc = await descriptorOf(args.projectId, current.digest);
        if (desc === undefined || desc === "artifact_not_found") return noProduction();
        const live = liveProduction(args.projectId);
        const latest = deps.env.view(args.projectId).production.revision;
        if (live !== undefined && live.state === "ready" && live.envRevision === latest) {
          return { ok: true, changed: false, release: current, rolloutId: undefined };
        }
        return rollout(ctx, { kind: "env_change", projectId: args.projectId, digest: current.digest, expectedCurrentDigest: current.digest });
      });
    },

    /**
     * Rebuilds the project's dynamic production instance with the current managed environment (a rotated database
     * password) without moving the release pointer: a `recycle` rollout, which builds the candidate with
     * `deps.managed?.forScope(...)` as it reads it now. A project without a dynamic production release is a no-op.
     */
    recycleProduction(args: { readonly projectId: string }): Promise<RolloutOutcome> {
      return (async () => {
        parkedProduction.delete(args.projectId);
        const outcome = await rolloutCall(args.projectId, async (ctx) => {
        const current = deps.releases.current(args.projectId);
        if (current === undefined) return noProduction();
        const desc = await descriptorOf(args.projectId, current.digest);
        if (desc === undefined || desc === "artifact_not_found" || !aliasKnown(desc)) return noProduction();
        return rollout(ctx, { kind: "recycle", projectId: args.projectId, digest: current.digest, expectedCurrentDigest: current.digest });
        });
        if (outcome.ok || outcome.reason === "no_production") return outcome;
        const live = liveProduction(args.projectId);
        if (outcome.reason === "runtime_capacity" && live !== undefined && live.state === "ready" && await replaceInPlace(live)) {
          return { ok: true, changed: true, release: deps.releases.current(args.projectId), rolloutId: undefined };
        }
        kick(args.projectId);
        return outcome;
      })();
    },

    /** Re-drives desired workloads from durable state and reports whether the requested scope has converged. */
    converge,

    /** Changes a managed credential only after every guest using that scope has been destroyed. */
    withCredentialMaintenance,

    /** Enqueues work without waiting for any project actor or runtime operation. */
    kick,

    /** Explicit operator-triggered re-verification of startup survivors. */
    recheckStartupCleanup(): void {
      if (closed) return;
      startupCleanupRecoveryRequested = true;
      schedulePump();
    },

    productionHealthy(projectId: string): boolean {
      const route = routes.get(projectId);
      const live = route === undefined ? undefined : lives.get(route.instanceId);
      return live !== undefined && live.state === "ready";
    },

    routeFor,
    stateOf,

    /** The newest `tail` lines (redacted) of an instance, optionally from `since` (epoch ms). */
    async logs(target: LogTarget, options: { readonly tail?: number; readonly since?: number } = {}): Promise<LogSnapshot> {
      const preview = target.kind === "preview" ? deps.previews.resolve(target.previewId) : undefined;
      const key = target.kind === "preview"
        ? `preview:${preview === undefined ? "unknown" : previewKey(hashPreviewId(target.previewId), preview.generationId)}`
        : `production:${target.projectId}`;
      const route = target.kind === "production" ? routes.get(target.projectId) : undefined;
      const productionStartingId = target.kind === "production" ? productionStarting.get(target.projectId) : undefined;
      const liveInstanceId = target.kind === "preview"
        ? preview === undefined ? undefined : previewInstances.get(previewKey(hashPreviewId(target.previewId), preview.generationId))
        : route?.instanceId ?? productionStartingId;
      const live = liveInstanceId === undefined ? undefined : lives.get(liveInstanceId);
      if (live !== undefined) return { lines: live.ring.lines(options), source: "live", instanceId: live.id };
      const instanceId = target.kind === "preview" && preview !== undefined
        ? deps.instances.forPreview(hashPreviewId(target.previewId)).find((record) =>
            record.projectId === preview.projectId &&
            record.previewGenerationId === preview.generationId &&
            record.digest === preview.digest,
          )?.id
        : liveInstanceId;
      const kept = retired.find(key);
      if (kept !== undefined) return { lines: kept.ring.lines(options), source: "retained", instanceId };
      if (instanceId !== undefined) {
        const text = await persisted.read(instanceId);
        if (text !== undefined) return { lines: parsePersisted(text, options), source: "persisted", instanceId };
      }
      return { lines: [], source: "none", instanceId };
    },

    status(): SupervisorStatus {
      const now = clock.now();
      const instances: InstanceStatusView[] = [...lives.values()].map((live) => ({
        id: live.id,
        projectId: live.projectId,
        kind: live.kind,
        digest: live.digest,
        status: live.state,
        envRevision: live.envRevision,
        managedVersion: live.managedVersion,
        recentExits: live.exits.filter((at) => at > now - CRASHLOOP_WINDOW_MS).length,
        expiresAt: live.expiresAt,
        lastUsedAt: live.lastUsed,
      }));
      const unfinished: Array<{ id: string; projectId: string; kind: string; status: string }> = [];
      for (const projectId of new Set([...lives.values()].map((live) => live.projectId))) {
        const open = deps.rollouts.unfinishedFor(projectId);
        if (open !== undefined) unfinished.push({ id: open.id, projectId, kind: open.kind, status: open.status });
      }
      return {
        instances,
        capacity: { used: lives.size, max: config.maxInstances, memoryMiB: memoryInUse(), maxMemoryMiB: config.maxMemoryMiB },
        unfinishedRollouts: unfinished,
        reconciled,
        startupCleanup: {
          blocked: startupCleanupUnknownBlocked || startupCleanupBlockedProjects.size > 0 ||
            startupCleanupBlockedScopes.size > 0 || startupCleanupTargets.size > 0,
        },
      };
    },

    /** Startup reconciliation (see the module comment, invariant (c)). Open the adapter with `isOwnerLive = () => false`. */
    reconcile,

    /** Resolves when no background provisioning, restart or expiry work is outstanding (tests and shutdown). */
    idle,

    /** Stops timers and refuses new work. VMs are not touched: they end with the adapter, and the next start reconciles. */
    async close(): Promise<void> {
      closed = true;
      dirtyProjects.clear();
      for (const waiter of pumpWaiters) waiter.resolve();
      pumpWaiters.clear();
      unsubscribeManaged?.();
      safetyTickCancel?.();
      for (const wake of projectWakeTimers.values()) wake.cancel();
      projectWakeTimers.clear();
      for (const live of lives.values()) clearTimers(live);
      await Promise.allSettled([...backgroundTasks]);
    },
  };
}

function parsePersisted(text: string, options: { readonly tail?: number; readonly since?: number }): LogLine[] {
  const lines: LogLine[] = [];
  for (const row of text.split("\n")) {
    const match = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (stdout|stderr|system) (.*)$/.exec(row);
    if (match === null) continue;
    const at = Date.parse(match[1] as string);
    if (options.since !== undefined && at < options.since) continue;
    lines.push({ at, stream: match[2] as LogLine["stream"], text: match[3] as string });
  }
  return options.tail === undefined ? lines : lines.slice(-Math.max(0, options.tail));
}
