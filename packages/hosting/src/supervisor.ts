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
import { SandboxError, type PrivateEndpoint, type SandboxCreateSpec, type SandboxId } from "@manyforge/sandbox";
import {
  RolloutConflictError,
  hashPreviewId,
  type ArtifactRuntimeRecord,
  type ArtifactRuntimeStore,
  type EgressPolicy,
  type InstanceRecord,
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
import { instanceMemoryFor, type HostingConfig } from "./config";
import type { HealthProbe } from "./health";
import { LogRing, OutputBudget, PERSISTED_LOG_BYTES, PersistentLogs, Redactor, RetiredRings, compileRedaction, type CompiledRedaction, type LogLine } from "./logs";
import type { ManagedEnv, ManagedEnvSource } from "./managed-env";
import type {
  DeliverFile,
  EgressChangedBy,
  HostingEvent,
  HostingRuntime,
  InstanceStatusView,
  LogSnapshot,
  LogTarget,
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
/**
 * Retries of a rejected guest destroy (`pendingDestroys`): the delay before attempt n is `DESTROY_RETRY_DELAYS_MS[n]` (the last one repeats), at
 * most `DESTROY_RETRY_MAX_ATTEMPTS` attempts. After that the guest stays held (its slot is never released on a guess) and a restart's reconciliation
 * destroys it.
 */
export const DESTROY_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];
export const DESTROY_RETRY_MAX_ATTEMPTS = 20;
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
  readonly projectRuntime: Pick<ProjectRuntimeStore, "egress" | "setEgress">;
  readonly config: HostingConfig;
  readonly clock: Clock;
  readonly probe: HealthProbe;
  readonly host: HostProbe;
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

type Live = {
  readonly id: string;
  readonly projectId: string;
  readonly kind: "production" | "preview";
  /** SHA-256 of the preview id (what the database stores), for previews. */
  readonly previewHash: string | undefined;
  /** Immutable previews.id; prevents a reused slug from sharing an instance. */
  readonly previewGenerationId: number | undefined;
  /** The preview id, known only when this process saw it (not after a restart); used for the health request's `Host`. */
  readonly previewId: string | undefined;
  readonly digest: string;
  readonly envRevision: number;
  readonly desc: ArtifactRuntimeRecord;
  /** Guest memory of this instance's VM, MiB: the release's declared value or the operator's default, fixed for the instance. */
  readonly memoryMiB: number;
  /** When the adapter halts the VM. A VM created fresh (crash loop, in-place replacement) gets a fresh one. */
  expiresAt: number;
  createdAt: number;
  values: Readonly<Record<string, string>>;
  /** Private addresses the VM's network may reach (the database gate). */
  privateAddresses: readonly string[];
  redactors: { readonly stdout: Redactor; readonly stderr: Redactor };
  readonly ring: LogRing;
  /** The output rate budget: a workload that prints as fast as it can has the excess dropped (and counted). */
  readonly output: OutputBudget;
  lastDropReportAt: number;
  /** The first characters the current process printed, to tell a program that never ran from one that failed. */
  outputHead: string;
  sandboxId: SandboxId | undefined;
  /** The egress policy the current VM was (or is being) created with; `undefined` until there is one. */
  egress: EgressPolicy | undefined;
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

const idLike = (prefix: string, hex: string) => `${prefix}_${hex}`;

export type Supervisor = ReturnType<typeof createSupervisor>;

export function createSupervisor(deps: SupervisorDeps) {
  const { runtime, clock, config } = deps;
  const lives = new Map<string, Live>();
  const bySandbox = new Map<SandboxId, Live>();
  /** project id -> the production instance that serves it, and the candidate marked pending during a rollout. */
  const routes = new Map<string, { readonly instanceId: string; readonly digest: string }>();
  const pendingRoutes = new Map<string, string>();
  /** Projects whose deletion began in this process (`retireProject`): nothing new is started for them, ever. */
  const retiredProjects = new Set<string>();
  /**
   * Guests whose destroy was rejected: the instance is already out of `lives` (nothing routes to it, nothing manages it) but its VM may
   * still run, so it keeps holding its capacity slot until a retry confirms it gone. Keyed by sandbox id.
   */
  const pendingDestroys = new Map<
    SandboxId,
    { readonly sandboxId: SandboxId; readonly projectId: string; readonly instanceId: string; readonly memoryMiB: number; readonly egress: EgressPolicy | undefined; attempts: number; cancel: (() => void) | undefined; readonly onGone: Array<() => void>; inFlight?: Promise<boolean> | undefined }
  >();
  /**
   * Destroys that have not answered yet, with the policy their VM was created with: meanwhile no instance claims the guest and it may
   * still run. Not counted as capacity (a rejected one moves to `pendingDestroys`, which is).
   */
  const destroying = new Map<SandboxId, { readonly projectId: string; readonly egress: EgressPolicy | undefined; readonly done: Promise<void> }>();
  /** preview id hash -> latest instance id (live or not), for routing and status. */
  const previewInstances = new Map<string, string>();
  const provisioning = new Mutex();
  const projectLocks = new Map<string, Mutex>();
  const retired = new RetiredRings(() => clock.now());
  const persisted = new PersistentLogs(config.logDir, () => clock.now());
  const backgroundTasks = new Set<Promise<unknown>>();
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

  const lockFor = (projectId: string): Mutex => {
    let lock = projectLocks.get(projectId);
    if (lock === undefined) {
      lock = new Mutex();
      projectLocks.set(projectId, lock);
    }
    return lock;
  };

  // ---------------------------------------------------------------------------------------------- admission

  /** Running instances plus guests whose destruction is not confirmed yet: both occupy a slot. */
  const slotsInUse = () => lives.size + pendingDestroys.size;
  /** Guest memory held by running instances and by guests whose destruction is not confirmed: each at its own size. */
  const memoryInUse = () => {
    let total = 0;
    for (const live of lives.values()) total += live.memoryMiB;
    for (const pending of pendingDestroys.values()) total += pending.memoryMiB;
    return total;
  };
  /** The guest memory an instance of this release gets (declared, else the operator's default, clamped to the operator's bounds). */
  const memoryOf = (desc: ArtifactRuntimeRecord): number => instanceMemoryFor(config, desc.memoryMiB);

  /**
   * All-or-nothing admission of ONE instance of `memoryMiB`, decided from bookkeeping and the host before anything (record, VM, disk)
   * exists for it; a refusal is the first thing that does not fit, in this order: the instance count (only when the operator set a cap),
   * the guest-memory total (running guests at their own sizes plus this one), then the host floors (`MemAvailable` after the VM, the
   * cgroup's headroom, disk). `replacing` is an instance whose VM is about to be replaced by another: it does not count twice.
   * `pausing` are previews assumed paused (an eviction plan): their slots, guest memory and host memory are given back.
   */
  function admissionRefusal(memoryMiB: number, replacing?: Live, pausing: readonly Live[] = []): AdmissionRefusal | undefined {
    const replaced = replacing !== undefined && lives.has(replacing.id) && !pausing.includes(replacing) ? [replacing] : [];
    const gone = [...pausing, ...replaced];
    const othersCount = slotsInUse() - gone.length;
    const othersMemory = memoryInUse() - gone.reduce((sum, live) => sum + live.memoryMiB, 0);
    if (config.maxInstances !== undefined && othersCount >= config.maxInstances) return "instances";
    if (othersMemory + memoryMiB > config.maxMemoryMiB) return "memory";
    // What the host gets back: a paused preview's guest and VMM; a replaced instance only while its VM still exists.
    const freedByHost = [...pausing, ...replaced.filter((live) => live.sandboxId !== undefined)];
    const freedMiB = freedByHost.reduce((sum, live) => sum + live.memoryMiB + config.vmmOverheadMiB, 0);
    return checkFloors(deps.host, config, memoryMiB, freedMiB);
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

  /** The previews that are running, routed-to longest ago first; a production instance is never a candidate. */
  function previewsLeastRecentlyUsedFirst(): Live[] {
    return [...lives.values()].filter((live) => live.kind === "preview" && !isClosed(live)).sort((a, b) => a.lastUsed - b.lastUsed);
  }

  /**
   * Makes room for one more instance of `memoryMiB`, all or nothing. Without `evict`, a runtime that cannot hold it is a refusal.
   * With it (a production rollout needs its candidate to run beside the old instance), previews are paused least-recently-used
   * first, but only after a plan shows that pausing some of them leaves room BY MEMORY (and the instance cap, when set): the plan
   * takes the fewest previews, in that order, whose slots, guest memory and host memory make the instance fit. If even every preview
   * would not be enough (a total that is too small, the disk floor which a paused VM does not free, a host short of memory), nothing
   * is paused and the original refusal comes back: a preview is never lost for nothing and nothing is started.
   */
  async function admit(evict: boolean, memoryMiB: number): Promise<AdmissionRefusal | undefined> {
    const refusal = admissionRefusal(memoryMiB);
    if (refusal === undefined) return undefined;
    if (!evict) return refusal;
    const plan: Live[] = [];
    let fixed = false;
    for (const candidate of previewsLeastRecentlyUsedFirst()) {
      plan.push(candidate);
      if (admissionRefusal(memoryMiB, undefined, plan) === undefined) {
        fixed = true;
        break;
      }
    }
    if (!fixed) return refusal;
    for (const victim of plan) {
      await retire(victim, { status: "destroyed", event: "evicted", note: "paused to make room for a production rollout" });
      // The real host decides: if the first pauses already made room, the rest keep running.
      if (admissionRefusal(memoryMiB) === undefined) return undefined;
    }
    return admissionRefusal(memoryMiB);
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
    // The managed secrets can change without the stored revision changing (a database dropped and created again), so only an instance without
    // managed values shares a compiled matcher.
    const key = `${projectId}/${kind}/${revision}`;
    const cached = managed === undefined ? redactionCache.get(key) : undefined;
    if (cached !== undefined) return cached;
    const compiled = compileRedaction([
      ...Object.entries(values).map(([name, value]) => ({ name, value })),
      ...Object.entries(managed?.values ?? {}).map(([name, value]) => ({ name, value })),
      ...Object.entries(managed?.extraSecrets ?? {}).map(([name, value]) => ({ name, value })),
    ]);
    if (managed === undefined) {
      redactionCache.set(key, compiled);
      while (redactionCache.size > 64) redactionCache.delete(redactionCache.keys().next().value as string);
    }
    return compiled;
  }

  function newLive(args: {
    readonly id: string;
    readonly record: InstanceRecord;
    readonly previewHash: string | undefined;
    readonly previewGenerationId?: number | undefined;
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
      previewId: args.previewId,
      digest: args.record.digest,
      envRevision: args.record.envRevision,
      desc: args.desc,
      memoryMiB: instanceMemoryFor(config, args.desc.memoryMiB),
      expiresAt: args.record.expiresAt,
      createdAt: args.record.createdAt,
      // Managed variables come last: an agent-set value of the same name never wins (the API refuses it anyway).
      values: Object.freeze({ ...args.values, ...(args.managed?.values ?? {}) }),
      privateAddresses: Object.freeze([...(args.managed?.privateAddresses ?? [])]),
      redactors: { stdout: new Redactor(redact), stderr: new Redactor(redact) },
      ring: new LogRing(),
      output: new OutputBudget(() => clock.now()),
      lastDropReportAt: 0,
      outputHead: "",
      sandboxId: undefined,
      egress: undefined,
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
        ...(live.desc.kind === "binary" && entry.path === live.desc.entry ? { executable: true } : {}),
        // The store's `open` verifies (size, and for object storage the hash) before the bytes are served.
        open: async () => (await (await deps.artifacts.open(artifact, entry)).body()).stream() as ReadableStream<Uint8Array>,
      })),
    };
  }

  const egressPolicy = (projectId: string): EgressPolicy => (deps.projectRuntime.egress(projectId) === "public_internet" ? "public_internet" : "none");
  /** Whether a VM of this instance exists (or is being created) with a policy that is not the project's any more. */
  const otherEgress = (vm: { readonly projectId: string; readonly egress: EgressPolicy | undefined }): boolean =>
    vm.egress !== undefined && vm.egress !== egressPolicy(vm.projectId);

  /** The egress policy, plus (only) the database gate's address when the project has a ready app database for this scope. */
  function networkFor(live: Live): SandboxCreateSpec["network"] {
    const mode = egressPolicy(live.projectId);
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
        memoryMiB: live.memoryMiB,
        diskMiB: config.instanceDiskMiB,
        maxLifetimeSeconds: remaining,
      },
      network: networkFor(live),
      volumes: [],
      ports: [live.desc.port],
    };
  }

  /**
   * Destroys the instance's VM. `true` when it is confirmed gone (or there never was one); `false` when the destroy was rejected: the
   * guest is then held in `pendingDestroys` (it keeps its capacity slot) and retried with a bounded backoff until it is confirmed gone.
   */
  async function destroySandbox(live: Live, onGone?: () => void): Promise<boolean> {
    const id = live.sandboxId;
    if (id === undefined) return true;
    live.stopping = "intentional";
    const egress = live.egress;
    live.sandboxId = undefined;
    live.egress = undefined;
    live.endpoint = undefined;
    bySandbox.delete(id);
    let settled!: () => void;
    destroying.set(id, { projectId: live.projectId, egress, done: new Promise<void>((resolve) => (settled = resolve)) });
    try {
      await runtime.destroy(id);
      return true;
    } catch (error) {
      if (error instanceof SandboxError && error.code === "not_found") return true; // already gone is gone
      emit({ event: "destroy_failed", instanceId: live.id, projectId: live.projectId });
      holdUntilDestroyed(live, id, egress, onGone);
      return false;
    } finally {
      destroying.delete(id);
      settled();
    }
  }

  function holdUntilDestroyed(live: Live, sandboxId: SandboxId, egress: EgressPolicy | undefined, onGone: (() => void) | undefined): void {
    const entry = { sandboxId, projectId: live.projectId, instanceId: live.id, memoryMiB: live.memoryMiB, egress, attempts: 0, cancel: undefined as (() => void) | undefined, onGone: onGone === undefined ? [] : [onGone] };
    pendingDestroys.set(sandboxId, entry);
    emit({ event: "cleanup_pending", instanceId: live.id, projectId: live.projectId });
    scheduleDestroyRetry(entry);
  }

  function scheduleDestroyRetry(entry: NonNullable<ReturnType<typeof pendingDestroys.get>>): void {
    if (closed) return;
    const delay = DESTROY_RETRY_DELAYS_MS[Math.min(entry.attempts, DESTROY_RETRY_DELAYS_MS.length - 1)] as number;
    entry.cancel = clock.timer(delay, () => {
      entry.cancel = undefined;
      background(retryDestroy(entry));
    });
  }

  /** One more attempt. Confirmed gone releases the slot and finishes what the instance's retirement left open; a rejection backs off, up to a bound. */
  async function retryDestroy(entry: NonNullable<ReturnType<typeof pendingDestroys.get>>): Promise<boolean> {
    if (pendingDestroys.get(entry.sandboxId) !== entry) return true;
    // One attempt at a time per entry: a caller arriving during an attempt shares its outcome.
    if (entry.inFlight !== undefined) return entry.inFlight;
    entry.cancel?.();
    entry.cancel = undefined;
    entry.inFlight = attemptDestroy(entry).finally(() => {
      entry.inFlight = undefined;
    });
    return entry.inFlight;
  }

  async function attemptDestroy(entry: NonNullable<ReturnType<typeof pendingDestroys.get>>): Promise<boolean> {
    let gone = false;
    try {
      await runtime.destroy(entry.sandboxId);
      gone = true;
    } catch (error) {
      gone = error instanceof SandboxError && error.code === "not_found";
    }
    if (pendingDestroys.get(entry.sandboxId) !== entry) return true;
    if (gone) {
      pendingDestroys.delete(entry.sandboxId);
      for (const done of entry.onGone) done();
      emit({ event: "cleanup_confirmed", instanceId: entry.instanceId, projectId: entry.projectId });
      return true;
    }
    entry.attempts += 1;
    emit({ event: "destroy_failed", instanceId: entry.instanceId, projectId: entry.projectId });
    if (entry.attempts >= DESTROY_RETRY_MAX_ATTEMPTS) {
      // Still held: the VM may be running, so its slot is not released. A restart's reconciliation destroys it.
      emit({ event: "cleanup_abandoned", instanceId: entry.instanceId, projectId: entry.projectId });
    } else {
      scheduleDestroyRetry(entry);
    }
    return false;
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

  /** A `binary` entry is the program itself; the other kinds are Bun programs. No shell and no tenant arguments either way. */
  function argvFor(desc: ArtifactRuntimeRecord): readonly [string, ...string[]] {
    const entry = `${GUEST_APP_DIR}/${desc.entry}`;
    return desc.kind === "binary" ? [entry] : ["bun", "--no-install", entry];
  }

  /**
   * A `binary` the guest could not execute at all, for example one whose ELF interpreter is missing (a musl build). The
   * adapter reports it as an exit, not as an error of its own: 126 or 127, with nothing printed by the program. BoxLite
   * 0.16.4's source writes one line about the path itself (`executable '/app/x' not found in $PATH`), which is not the
   * program's output either. A missing shared library also exits 127, but the loader says which one.
   */
  function neverRan(live: Live, exitCode: number): boolean {
    if (live.desc.kind !== "binary" || (exitCode !== 126 && exitCode !== 127)) return false;
    return live.outputHead === "" || live.outputHead.startsWith(`executable '${GUEST_APP_DIR}/${live.desc.entry}' `);
  }

  /** Starts the workload process in the guest and waits for it to pass the gate. */
  async function serveAndGate(live: Live): Promise<"ready" | { failed: "workload_exited" | "serve_timeout" | "serve_failed" | "health_gate_failed"; exitCode?: number }> {
    const id = live.sandboxId as SandboxId;
    live.exitedDuringGate = false;
    live.outputHead = "";
    live.phase = "serving";
    try {
      live.endpoint = await runtime.serve(id, {
        argv: argvFor(live.desc),
        port: live.desc.port,
        readyTimeoutMs: live.desc.health.timeoutSeconds * 1000,
        cwd: GUEST_APP_DIR,
        env: envFor(live),
      });
    } catch (error) {
      live.phase = "idle";
      if (error instanceof SandboxError && error.detail.code === "workload_exited") {
        const { exitCode } = error.detail;
        if (neverRan(live, exitCode)) system(live, `exit code ${exitCode} and no output from the program: if it did not run, build it statically or against glibc`);
        return { failed: "workload_exited", exitCode };
      }
      if (error instanceof SandboxError && error.detail.code === "timeout") return { failed: "serve_timeout" };
      // Anything else is the runtime's own failure: nothing is known about the program.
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

  function markReady(live: Live): void {
    live.phase = "ready";
    live.state = "ready";
    live.readySince = clock.now();
    live.livenessFailures = 0;
    deps.instances.setStatus(live.id, "ready", { event: "ready" });
    system(live, "ready: the health check passed");
    emit({ event: "ready", instanceId: live.id, projectId: live.projectId });
    scheduleLiveness(live);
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
      const refusal = admissionRefusal(live.memoryMiB, live);
      if (refusal !== undefined) {
        system(live, `no room for a fresh VM (${refusal})`);
        await fail(live, "crashloop");
        return;
      }
      const outcome = await provisionLive(live, "high");
      if (outcome !== "ready" && !isClosed(live)) await fail(live, "crashloop");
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
    // Same-VM restarts are recovery work: they go ahead of queued provisioning.
    await provisioning.run(async () => {
      if (live.state !== "restarting" || closed) return;
      if (live.sandboxId === undefined) return;
      live.stopping = undefined;
      const outcome = await serveAndGate(live);
      if (isClosed(live)) return;
      if (outcome === "ready") {
        markReady(live);
        return;
      }
      // Count the failed attempt like an exit, outside the provisioning lock.
      const code = typeof outcome === "object" && outcome.exitCode !== undefined ? outcome.exitCode : null;
      background(onExit(live, code));
    }, "high");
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
    if (live.outputHead.length < 600) live.outputHead += text.slice(0, 600 - live.outputHead.length);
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

  /** Creates the VM (if there is none), delivers the artifact, serves and gates. One provision at a time. */
  async function provisionLive(live: Live, lane: Lane = "normal"): Promise<"ready" | "health_gate_failed" | "provision_failed"> {
    return provisioning.run(async () => {
      if (isClosed(live) || closed) return "provision_failed";
      try {
        if (live.sandboxId === undefined) {
          const spec = specFor(live);
          // Recorded before the first await: a policy change made while the VM is being created must see what it is created with.
          live.egress = spec.network.mode === "public_internet" ? "public_internet" : "none";
          const info = await runtime.create(spec);
          live.sandboxId = info.id;
          bySandbox.set(info.id, live);
          if (isClosed(live) || closed) {
            await destroySandbox(live);
            return "provision_failed";
          }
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
        const outcome = await serveAndGate(live);
        if (isClosed(live)) return "provision_failed";
        if (outcome === "ready") {
          markReady(live);
          return "ready";
        }
        system(live, `failed to become healthy (${outcome.failed})`);
        return outcome.failed === "health_gate_failed" || outcome.failed === "serve_timeout" ? "health_gate_failed" : "provision_failed";
      } catch (error) {
        if (!isClosed(live)) {
          system(live, "provisioning failed");
          emit({ event: "provision_failed", instanceId: live.id, projectId: live.projectId, detail: error instanceof Error ? error.name : "error" });
        }
        return "provision_failed";
      }
    }, lane);
  }

  /**
   * Ends an instance for good: its VM is destroyed, its ring retained, its status final. Resolves `true` when the VM is confirmed gone and
   * `false` when its destroy was rejected: the instance is out of service all the same, the guest keeps its slot and is retried in the
   * background, and a "destroyed" status is only written once it is confirmed.
   */
  async function retire(
    live: Live,
    how: { readonly status: "destroyed" | "failed" | "lost"; readonly event: "destroyed" | "evicted" | "expired" | "failed" | "draining"; readonly reason?: string; readonly note?: string },
  ): Promise<boolean> {
    if (isClosed(live)) return true;
    live.state = "closed";
    clearTimers(live);
    lives.delete(live.id);
    if (live.previewHash !== undefined && live.previewGenerationId !== undefined) {
      const key = previewKey(live.previewHash, live.previewGenerationId);
      if (previewInstances.get(key) === live.id) previewInstances.delete(key);
    }
    if (live.drained !== undefined) live.drained();
    flushRing(live);
    if (how.note !== undefined) system(live, how.note);
    retired.retire(
      live.previewHash === undefined || live.previewGenerationId === undefined
        ? `production:${live.projectId}`
        : `preview:${previewKey(live.previewHash, live.previewGenerationId)}`,
      live.ring,
    );
    const finish = (): void => {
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
    // A failed instance is recorded as failed at once (that is true whatever the VM does); a "destroyed" one only when the VM is confirmed gone.
    const gone = await destroySandbox(live, how.status === "failed" ? undefined : finish);
    if (gone || how.status === "failed") finish();
    return gone;
  }

  async function fail(live: Live, reason: string): Promise<void> {
    system(live, `failed: ${reason}`);
    await persistLogs(live);
    await retire(live, { status: "failed", event: "failed", reason });
  }

  // ---------------------------------------------------------------------------------------------- environment

  function envCheck(projectId: string, scope: "preview" | "production", desc: ArtifactRuntimeRecord): { revision: number; missing: readonly string[] } {
    const view = deps.env.view(projectId)[scope];
    // Managed names (DATABASE_URL of a ready app database) count as present: the app is complete without the agent ever setting them.
    const present = new Set([...view.names, ...Object.keys(deps.managed?.forScope(projectId, scope)?.values ?? {})]);
    return { revision: view.revision, missing: desc.env.required.filter((name) => !present.has(name)) };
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

  async function startPreview(args: PreviewStart): Promise<PreviewStartOutcome> {
    assertOpen();
    if (retiredProjects.has(args.projectId)) return { ok: false, reason: "unknown" };
    const hash = args.previewHash;
    const key = previewKey(hash, args.previewGenerationId);
    const isCurrentGeneration = () => {
      const current = deps.previews.resolveByHash(hash);
      return current !== undefined && current.generationId === args.previewGenerationId &&
        current.projectId === args.projectId && current.digest === args.digest && current.expiresAt === args.expiresAt;
    };
    if (!isCurrentGeneration()) return { ok: false, reason: "unknown" };
    const existing = previewInstances.get(key);
    if (existing !== undefined && lives.has(existing)) return { ok: true, state: "already", instanceId: existing };
    const deadline = Math.min(args.expiresAt, clock.now() + PREVIEW_MAX_LIFETIME_MS, args.instanceDeadline ?? Number.POSITIVE_INFINITY);
    if (deadline <= clock.now()) return { ok: false, reason: "unknown" };
    // Only starts that would use a VM count: a static preview or a refused one is cheap.
    const limited = previewStartLimit(args.projectId);
    if (limited !== undefined) return { ok: false, reason: "rate_limited", retryAfterSeconds: limited };
    const desc = await descriptorOf(args.projectId, args.digest);
    if (!isCurrentGeneration()) return { ok: false, reason: "unknown" };
    if (desc === "artifact_not_found") return { ok: false, reason: "artifact_not_found" };
    if (desc === undefined) return { ok: true, state: "static", instanceId: undefined };
    if (!aliasKnown(desc)) return { ok: false, reason: "unknown_runtime" };
    const { revision, missing } = envCheck(args.projectId, "preview", desc);
    if (missing.length > 0) return { ok: false, reason: "env_incomplete", missing };
    // A preview never evicts another. Checked synchronously (no await between the decision and the instance taking its slot below).
    const refusal = admissionRefusal(memoryOf(desc));
    if (refusal !== undefined) return { ok: false, reason: "runtime_capacity", refusal };
    if (!isCurrentGeneration()) return { ok: false, reason: "unknown" };
    // Re-check: `admit` may have awaited, and a concurrent call may have started this preview meanwhile.
    const raced = previewInstances.get(key);
    if (raced !== undefined && lives.has(raced)) return { ok: true, state: "already", instanceId: raced };
    // The deadline was fixed before the first asynchronous boundary; never extend it after admission.
    noteDynamicPreviewStart(args.projectId); // counted once it is certain a VM will be started
    const values = deps.env.values(args.projectId, "preview", revision === 0 ? undefined : revision);
    const managed = deps.managed?.forScope(args.projectId, "preview");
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
    const live = newLive({ id, record, previewHash: hash, previewGenerationId: args.previewGenerationId, previewId: args.previewId, desc, values, managed });
    system(live, "preview instance created");
    setTimer(live, deadline - createdAt, () => background(expirePreview(live)));
    background(
      provisionLive(live).then(async (outcome) => {
        if (outcome !== "ready" && !isClosed(live)) await fail(live, outcome);
      }),
    );
    return { ok: true, state: "starting", instanceId: id };
  }

  async function expirePreview(live: Live): Promise<void> {
    await retire(live, { status: "destroyed", event: "expired", note: "the preview's lifetime ended; the preview is paused" });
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
    if (route === undefined) return { reason: reconciling ? "starting" : "unavailable" };
    const live = lives.get(route.instanceId);
    if (live !== undefined) return { live };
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

  /** Resolves `true` when the old instance's VM is confirmed gone, `false` when its destroy was rejected (see `retire`). */
  async function drainAndDestroy(old: Live): Promise<boolean> {
    if (isClosed(old)) return true;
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
    return retire(old, { status: "destroyed", event: "destroyed" });
  }

  type RolloutRequest = {
    readonly kind: RolloutKind;
    readonly projectId: string;
    readonly digest: string;
    readonly expectedCurrentDigest: string | null;
    /** Publish without a preview (kind "publish" only); everything else in the rollout is unchanged. */
    readonly direct?: boolean;
  };

  async function rollout(request: RolloutRequest): Promise<RolloutOutcome> {
    if (closed) return { ok: false, reason: "closed" };
    const { projectId, digest, kind } = request;
    if (retiredProjects.has(projectId)) return { ok: false, reason: "release", error: { code: "project_not_found", projectId } };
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
    if (desc !== undefined) {
      if (!aliasKnown(desc)) return { ok: false, reason: "unknown_runtime" };
      const view = deps.env.view(projectId).production;
      const oldLive = liveProduction(projectId);
      // recycle keeps the environment the instance runs with; the others take the newest revision
      envRevision = kind === "recycle" && oldLive !== undefined ? oldLive.envRevision : view.revision;
      const present = envRevision === view.revision ? new Set(view.names) : undefined;
      const names = new Set([...(present ?? Object.keys(deps.env.values(projectId, "production", envRevision))), ...Object.keys(deps.managed?.forScope(projectId, "production")?.values ?? {})]);
      const missing = desc.env.required.filter((name) => !names.has(name));
      if (missing.length > 0) return { ok: false, reason: "env_incomplete", missing };
    }
    const old = liveProduction(projectId);
    if (desc !== undefined) {
      const refusal = await admit(true, memoryOf(desc));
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
    const abandon = async (reason: "health_gate_failed" | "provision_failed" | "database_reset_failed" | "closed"): Promise<RolloutOutcome> => {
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
        emitRolloutFinished(reason === "closed" ? "abandoned" : "failed");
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
      // The project's first release: its database holds whatever its previews wrote, so previews are stopped and the database is emptied before any
      // production instance starts. Only a `publish` with no release behind it gets here; a later publish, a rollback, an environment change, a
      // recycle and crash recovery never do. The pointer move below is the only way to go live, so a retry after a failure or a crash before it finds
      // no release and wipes again, and one after it finds the release and never wipes.
      if (kind === "publish" && current === null) {
        await retireProjectPreviews(projectId);
        if (deps.managed?.resetForGoLive !== undefined && !(await deps.managed.resetForGoLive(projectId))) return abandon("database_reset_failed");
        if (closed) return abandon("closed");
      }
      if (desc !== undefined) {
        const id = newId("rin");
        candidateRecord = deps.instances.create({
          id,
          projectId,
          kind: "production",
          digest,
          envRevision,
          expiresAt: clock.now() + PRODUCTION_LIFETIME_MS,
        });
        candidate = newLive({ id, record: candidateRecord, previewHash: undefined, previewId: undefined, desc, values: envRevision === 0 ? {} : deps.env.values(projectId, "production", envRevision), managed: deps.managed?.forScope(projectId, "production") });
        deps.rollouts.attachCandidate(rolloutId, id);
        system(candidate, `candidate for ${kind}`);
        const outcome = await provisionLive(candidate);
        if (closed) return abandon("closed");
        if (outcome !== "ready") return abandon(outcome);
      }

      // 3. Route pending, 4. one transaction moves the pointer, 5. promote synchronously.
      if (candidate !== undefined) pendingRoutes.set(projectId, candidate.id);
      deps.rollouts.markCandidateReady(rolloutId);
      moved = deps.rollouts.switch(
        rolloutId,
        digestChanges
          ? (tx) =>
              kind === "rollback"
                ? deps.releases.rollbackIn(tx, { projectId, toDigest: digest, expectedCurrentDigest: request.expectedCurrentDigest })
                : deps.releases.publishIn(tx, { projectId, digest, expectedCurrentDigest: request.expectedCurrentDigest, direct: request.direct === true })
          : undefined,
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

    // 6. Drain and destroy the old instance. The pointer has moved, so nothing after this can fail the rollout. A destroy the runtime rejected
    // is not a failure of the release: the guest keeps its slot and is retried in the background (`cleanupPending`).
    let cleanupPending = false;
    try {
      if (old !== undefined && old !== candidate) cleanupPending = !(await drainAndDestroy(old));
      deps.rollouts.event(rolloutId, "drained");
    } finally {
      try {
        deps.rollouts.complete(rolloutId);
        emitRolloutFinished("completed");
      } catch {
        emit({ event: "rollout_write_failed", projectId });
      }
    }
    return { ok: true, changed: moved.changed, release: deps.releases.current(projectId), rolloutId, ...(cleanupPending ? { cleanupPending: true as const } : {}) };
  }

  /** Stops every preview instance of the project (the previews stay, paused; `restartPreview` brings one back). */
  async function retireProjectPreviews(projectId: string): Promise<void> {
    for (const live of [...lives.values()]) {
      if (live.kind !== "preview" || live.projectId !== projectId || isClosed(live)) continue;
      await retire(live, { status: "destroyed", event: "destroyed", note: "the project went live: its previews are paused" });
    }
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
        rolloutExclusive(live.projectId, () => rollout({ kind: "recycle", projectId: live.projectId, digest: live.digest, expectedCurrentDigest: live.digest })).then((outcome) => {
          // A recycle that could not run (capacity, a gate that failed) is retried before the instance's own 7-day lifetime ends.
          if (!outcome.ok && !isClosed(live)) setTimer(live, RECYCLE_RETRY_MS, attempt);
        }),
      );
    };
    setTimer(live, delay, attempt);
    // The rolling recycle needs a free slot. When none frees up (every slot is a production), the VM is replaced in
    // place shortly before the adapter would halt it: a short 503 instead of a dead production.
    setTimer(live, Math.max(0, live.expiresAt - IN_PLACE_RECYCLE_LEAD_MS - clock.now()), () => background(replaceInPlace(live)));
  }

  /** Drain, destroy and recreate this instance's VM with a fresh lifetime; the route answers 503 `restarting` meanwhile. */
  async function replaceInPlace(live: Live): Promise<boolean> {
    return rolloutExclusive(live.projectId, async () => {
      if (isClosed(live) || closed || live.state !== "ready" || routes.get(live.projectId)?.instanceId !== live.id) return false;
      // The floors are checked while the old VM still serves: a refusal leaves it running and is tried again soon.
      const refusal = admissionRefusal(live.memoryMiB, live);
      if (refusal !== undefined) {
        system(live, `cannot replace the VM yet (${refusal})`);
        setTimer(live, 60_000, () => background(replaceInPlace(live)));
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
      const outcome = await provisionLive(live, "high");
      if (outcome === "ready") {
        scheduleRecycle(live);
        return true;
      }
      if (!isClosed(live)) await fail(live, "recycle_failed");
      return false;
    });
  }

  /** One rollout per project at a time (the database also enforces it with a partial unique index). */
  function rolloutExclusive<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    return lockFor(projectId).run(work);
  }

  /** Calls from outside (publish, rollback, env apply) per project, running or queued. */
  const outstandingCalls = new Map<string, number>();
  /**
   * `rolloutExclusive` for the public calls: a project has at most one running and one queued call, so one caller
   * cannot pile up an unbounded queue behind a slow candidate; the next is refused at once.
   */
  /**
   * Idempotent publish: asking for the digest that is already live (whatever `expectedCurrentDigest` says, like the release
   * store) answers success at once, `changed: false` and no rollout, without queueing behind the project's other rollouts (so it is never
   * `rollout_in_progress`). A first publish cannot get here (a live digest means a release exists, so there is no first-publish wipe).
   * It is the committed pointer that is reported: a rollout that is running right now is not waited for and may still move it.
   * A dynamic release whose instance is not healthy is NOT already live: that call goes on to repair it (a `recycle` rollout).
   * Everything is read again after the one `await`, so what is returned was true at the moment it is returned.
   */
  async function alreadyLive(projectId: string, digest: string): Promise<RolloutOutcome | undefined> {
    if (closed || retiredProjects.has(projectId) || deps.releases.current(projectId)?.digest !== digest) return undefined;
    const desc = await descriptorOf(projectId, digest);
    if (desc === "artifact_not_found" || closed || retiredProjects.has(projectId)) return undefined;
    const current = deps.releases.current(projectId);
    if (current?.digest !== digest) return undefined;
    if (desc !== undefined && !supervisorHealthy(projectId)) return undefined;
    return { ok: true, changed: false, release: current, rolloutId: undefined };
  }

  function supervisorHealthy(projectId: string): boolean {
    const route = routes.get(projectId);
    const live = route === undefined ? undefined : lives.get(route.instanceId);
    return live !== undefined && live.state === "ready";
  }

  async function rolloutCall(projectId: string, work: () => Promise<RolloutOutcome>): Promise<RolloutOutcome> {
    const outstanding = outstandingCalls.get(projectId) ?? 0;
    if (outstanding >= MAX_QUEUED_ROLLOUT_CALLS) return { ok: false, reason: "rollout_in_progress" };
    outstandingCalls.set(projectId, outstanding + 1);
    try {
      return await rolloutExclusive(projectId, work);
    } finally {
      const left = (outstandingCalls.get(projectId) ?? 1) - 1;
      if (left <= 0) outstandingCalls.delete(projectId);
      else outstandingCalls.set(projectId, left);
    }
  }

  // ---------------------------------------------------------------------------------------------- reconciliation

  async function reconcile(options: { readonly managedCredentialsReady?: Promise<unknown> } = {}): Promise<ReconcileReport> {
    assertOpen();
    reconciling = true;
    const lost = deps.instances.markUnfinishedLost();
    const { completed, interrupted } = deps.rollouts.reconcileAfterCrash();
    for (const finished of completed) emit({ event: "rollout_finished", projectId: finished.projectId, rolloutId: finished.id, outcome: "completed" });
    for (const finished of interrupted) emit({ event: "rollout_finished", projectId: finished.projectId, rolloutId: finished.id, outcome: "failed" });
    let leftover = 0;
    for (const sandbox of await runtime.list({ purpose: "runtime" }).catch(() => [])) {
      leftover += 1;
      await runtime.destroy(sandbox.id).catch(() => undefined);
    }
    const report = {
      instancesLost: lost.length,
      rolloutsCompleted: completed.length,
      rolloutsInterrupted: interrupted.length,
      leftoverSandboxesDestroyed: leftover,
      productionRecreated: [] as string[],
      productionFailed: [] as string[],
      previewsRecreated: [] as string[],
      previewsPaused: [] as string[],
    };
    const credentialDependentRecovery: Array<() => Promise<void>> = [];
    const credentialDependentPreviewRecovery: Array<() => Promise<void>> = [];
    try {
      // Production first, one project at a time: the projects whose current release is a dynamic artifact.
      for (const projectId of deps.releases.projectsWithRelease()) {
        const current = deps.releases.current(projectId);
        if (current === undefined) continue;
        const desc = await descriptorOf(projectId, current.digest);
        if (desc === undefined || desc === "artifact_not_found" || !aliasKnown(desc)) continue;
        const last = deps.rollouts.lastCompleted(projectId);
        const envRevision = last !== undefined && last.targetDigest === current.digest ? last.envRevision : deps.env.view(projectId).production.revision;
        if (desc.env.required.includes("DATABASE_URL") && deps.managed?.forScope(projectId, "production") !== undefined) {
          credentialDependentRecovery.push(async () => {
            await options.managedCredentialsReady?.catch(() => undefined);
            const live = await recreateProduction(projectId, current.digest, desc, envRevision);
            (live === "ready" ? report.productionRecreated : report.productionFailed).push(projectId);
          });
          continue;
        }
        const live = await recreateProduction(projectId, current.digest, desc, envRevision);
        (live === "ready" ? report.productionRecreated : report.productionFailed).push(projectId);
      }
      // Credential-dependent production has the same priority as ordinary production. Do not spend scarce
      // capacity recreating previews while a production release is waiting for its managed database.
      for (const recover of credentialDependentRecovery) await recover();
      // Then the previews that were ready, newest first, as many as fit.
      for (const record of deps.instances.lostPreviews()) {
        const hash = record.previewIdHash as string;
        const generationId = record.previewGenerationId;
        if (generationId === null) {
          report.previewsPaused.push(record.id);
          continue;
        }
        const resolved = deps.previews.resolveByHash(hash);
        if (resolved === undefined || resolved.generationId !== generationId || resolved.projectId !== record.projectId || resolved.digest !== record.digest) {
          report.previewsPaused.push(record.id);
          continue;
        }
        if (record.expiresAt <= clock.now()) {
          report.previewsPaused.push(hash);
          continue;
        }
        const desc = await descriptorOf(record.projectId, record.digest);
        if (desc !== undefined && desc !== "artifact_not_found" && desc.env.required.includes("DATABASE_URL") &&
          deps.managed?.forScope(record.projectId, "preview") !== undefined) {
          credentialDependentPreviewRecovery.push(async () => {
            await options.managedCredentialsReady?.catch(() => undefined);
            const outcome = await startPreview({
              previewHash: hash,
              previewGenerationId: generationId,
              previewId: undefined,
              projectId: record.projectId,
              digest: record.digest,
              expiresAt: resolved.expiresAt,
              instanceDeadline: record.expiresAt,
            });
            (outcome.ok && outcome.state === "starting" ? report.previewsRecreated : report.previewsPaused).push(hash);
          });
          continue;
        }
        const outcome = await startPreview({
          previewHash: hash,
          previewGenerationId: generationId,
          previewId: undefined,
          projectId: record.projectId,
          digest: record.digest,
          expiresAt: resolved.expiresAt,
          instanceDeadline: record.expiresAt,
        });
        (outcome.ok && outcome.state === "starting" ? report.previewsRecreated : report.previewsPaused).push(hash);
      }
      for (const recover of credentialDependentPreviewRecovery) await recover();
    } finally {
      reconciling = false;
      reconciled = true;
    }
    await idle();
    return report;
  }

  async function recreateProduction(projectId: string, digest: string, desc: ArtifactRuntimeRecord, envRevision: number): Promise<"ready" | "failed"> {
    if (admissionRefusal(memoryOf(desc)) !== undefined) return "failed";
    const id = newId("rin");
    const record = deps.instances.create({ id, projectId, kind: "production", digest, envRevision, expiresAt: clock.now() + PRODUCTION_LIFETIME_MS });
    let values: Record<string, string> = {};
    try {
      values = envRevision === 0 ? {} : deps.env.values(projectId, "production", envRevision);
    } catch {
      deps.instances.setStatus(id, "failed", { reason: "env_unreadable", event: "failed", detail: "env_unreadable" });
      return "failed";
    }
    const live = newLive({ id, record, previewHash: undefined, previewId: undefined, desc, values, managed: deps.managed?.forScope(projectId, "production") });
    routes.set(projectId, { instanceId: id, digest });
    const outcome = await provisionLive(live);
    if (outcome !== "ready") {
      if (!isClosed(live)) await fail(live, outcome);
      return "failed";
    }
    scheduleRecycle(live);
    return "ready";
  }

  // ---------------------------------------------------------------------------------------------- public API

  async function idle(): Promise<void> {
    while (backgroundTasks.size > 0) await Promise.allSettled([...backgroundTasks]);
  }

  /** The projects with a guest that may still run with another egress policy than theirs: destroy rejected, or not answered yet. */
  function egressCleanupProjects(): string[] {
    const guests = [...destroying.values(), ...pendingDestroys.values()];
    return [...new Set(guests.filter(otherEgress).map((guest) => guest.projectId))].sort();
  }

  const noProduction = (): RolloutOutcome => ({ ok: false, reason: "no_production" });

  return {
    /** Starts a dynamic preview's instance in the background (`starting`); static previews need nothing. */
    async previewCreated(args: PreviewRuntimeArgs): Promise<PreviewStartOutcome> {
      const resolved = deps.previews.resolve(args.previewId);
      if (resolved === undefined || (args.previewGenerationId !== undefined && resolved.generationId !== args.previewGenerationId) ||
        resolved.projectId !== args.projectId || resolved.digest !== args.digest || resolved.expiresAt !== args.expiresAt) {
        if (await descriptorOf(args.projectId, args.digest) === "artifact_not_found") return { ok: false, reason: "artifact_not_found" };
        return { ok: false, reason: "unknown" };
      }
      return startPreview({ previewHash: hashPreviewId(args.previewId), previewGenerationId: resolved.generationId, previewId: args.previewId, projectId: args.projectId, digest: args.digest, expiresAt: args.expiresAt });
    },

    /** Destroys the preview's instance (also used when a preview is deleted). */
    async previewDeleted(previewId: string, generationId?: number): Promise<void> {
      const resolved = deps.previews.resolve(previewId);
      const generation = generationId ?? resolved?.generationId;
      if (generation === undefined) return;
      const id = previewInstances.get(previewKey(hashPreviewId(previewId), generation));
      const live = id === undefined ? undefined : lives.get(id);
      if (live !== undefined) await retire(live, { status: "destroyed", event: "destroyed", note: "the preview was deleted" });
    },

    /**
     * Brings back a paused or failed preview with a fresh instance. A running one is left alone, except when its VM was created with an
     * egress policy the project no longer has: it is then replaced, unless the new instance would be refused anyway.
     */
    async restartPreview(previewId: string): Promise<PreviewStartOutcome> {
      const resolved = deps.previews.resolve(previewId);
      if (resolved === undefined) return { ok: false, reason: "unknown" };
      const key = previewKey(hashPreviewId(previewId), resolved.generationId);
      const outdated = (): Live | undefined => {
        const id = previewInstances.get(key);
        const live = id === undefined ? undefined : lives.get(id);
        return live !== undefined && otherEgress(live) ? live : undefined;
      };
      if (outdated() !== undefined) {
        // Refuse what can be refused while the running instance is still there, so it is not lost for nothing.
        const limited = previewStartLimit(resolved.projectId);
        if (limited !== undefined) return { ok: false, reason: "rate_limited", retryAfterSeconds: limited };
        const desc = await descriptorOf(resolved.projectId, resolved.digest);
        if (desc === "artifact_not_found") return { ok: false, reason: "artifact_not_found" };
        // No await from here to the retirement: the capacity decided on is the one the replacement finds.
        const old = outdated();
        if (old !== undefined && desc !== undefined) {
          if (!aliasKnown(desc)) return { ok: false, reason: "unknown_runtime" };
          const { missing } = envCheck(resolved.projectId, "preview", desc);
          if (missing.length > 0) return { ok: false, reason: "env_incomplete", missing };
          const refusal = admissionRefusal(memoryOf(desc), old);
          if (refusal !== undefined) return { ok: false, reason: "runtime_capacity", refusal };
          await retire(old, { status: "destroyed", event: "destroyed", note: "replaced: the project's egress policy changed" });
        }
      }
      return startPreview({ previewHash: hashPreviewId(previewId), previewGenerationId: resolved.generationId, previewId, projectId: resolved.projectId, digest: resolved.digest, expiresAt: resolved.expiresAt });
    },

    /** Publishes `digest`: starts a candidate, health-gates it, moves the pointer, swaps routes, drains the old one. */
    async publish(args: { readonly projectId: string; readonly digest: string; readonly expectedCurrentDigest: string | null; readonly direct?: boolean }): Promise<RolloutOutcome> {
      const already = await alreadyLive(args.projectId, args.digest);
      if (already !== undefined) return already;
      return rolloutCall(args.projectId, async () => {
        const current = deps.releases.current(args.projectId);
        if (current?.digest === args.digest && this.productionHealthy(args.projectId)) {
          return { ok: true, changed: false, release: current, rolloutId: undefined } as RolloutOutcome;
        }
        const kind: RolloutKind = current?.digest === args.digest ? "recycle" : "publish";
        return rollout({ kind, projectId: args.projectId, digest: args.digest, expectedCurrentDigest: args.expectedCurrentDigest, direct: args.direct === true });
      });
    },

    rollback(args: { readonly projectId: string; readonly toDigest: string; readonly expectedCurrentDigest: string | null }): Promise<RolloutOutcome> {
      return rolloutCall(args.projectId, async () => {
        const current = deps.releases.current(args.projectId);
        if (current?.digest === args.toDigest && this.productionHealthy(args.projectId)) {
          return { ok: true, changed: false, release: current, rolloutId: undefined } as RolloutOutcome;
        }
        const kind: RolloutKind = current?.digest === args.toDigest ? "recycle" : "rollback";
        return rollout({ kind, projectId: args.projectId, digest: args.toDigest, expectedCurrentDigest: args.expectedCurrentDigest });
      });
    },

    /** Rolls production to the newest environment revision (no-op when it already runs it). */
    applyEnv(args: { readonly projectId: string }): Promise<RolloutOutcome> {
      return rolloutCall(args.projectId, async () => {
        const current = deps.releases.current(args.projectId);
        if (current === undefined) return noProduction();
        const desc = await descriptorOf(args.projectId, current.digest);
        if (desc === undefined || desc === "artifact_not_found") return noProduction();
        const live = liveProduction(args.projectId);
        const latest = deps.env.view(args.projectId).production.revision;
        if (live !== undefined && live.state === "ready" && live.envRevision === latest) {
          return { ok: true, changed: false, release: current, rolloutId: undefined };
        }
        return rollout({ kind: "env_change", projectId: args.projectId, digest: current.digest, expectedCurrentDigest: current.digest });
      });
    },

    /**
     * Stores the project's egress policy (the only writer). It changes no running VM: `applyEgress` does that for production, and
     * `restartPreview` for a preview. `false` when it already was that value.
     */
    setEgress(args: { readonly projectId: string; readonly egress: EgressPolicy; readonly by: EgressChangedBy }): boolean {
      if (deps.projectRuntime.egress(args.projectId) === args.egress) return false;
      deps.projectRuntime.setEgress(args.projectId, args.egress);
      emit({ event: "egress_changed", projectId: args.projectId, detail: args.egress, by: args.by });
      return true;
    },

    /**
     * Replaces the live production instance when its VM has another egress policy than the project's, by a `recycle` rollout of the
     * same digest (health-gated, the environment it runs with). No-op otherwise: nothing published, a static release, nothing live, or
     * the policy already applied. Waits for the project's running rollout first, so a candidate that started with the old policy is
     * replaced as well. Then waits for any destroy in flight of a guest with another policy, and retries the ones the runtime had
     * rejected, so a clean answer does not hide a VM that may still run.
     */
    applyEgress(args: { readonly projectId: string }): Promise<RolloutOutcome> {
      return rolloutCall(args.projectId, async () => {
        await Promise.all([...destroying.values()].filter((guest) => guest.projectId === args.projectId && otherEgress(guest)).map((guest) => guest.done));
        for (const entry of [...pendingDestroys.values()]) {
          if (entry.projectId === args.projectId && otherEgress(entry)) await retryDestroy(entry);
        }
        const current = deps.releases.current(args.projectId);
        const live = liveProduction(args.projectId);
        if (current === undefined || live === undefined || !otherEgress(live)) return { ok: true, changed: false, release: current, rolloutId: undefined };
        return rollout({ kind: "recycle", projectId: args.projectId, digest: current.digest, expectedCurrentDigest: current.digest });
      });
    },

    /** Whether a guest not confirmed destroyed yet may still run with another egress policy than the project's. */
    egressCleanupPending(projectId: string): boolean {
      return egressCleanupProjects().includes(projectId);
    },

    egressCleanupPendingProjects: egressCleanupProjects,

    /**
     * A project deletion: from now on nothing new is started for the project (rollouts answer `project_not_found`, previews `unknown`);
     * waits for the project's running rollout to end (it holds the project lock) and then destroys every instance of the project,
     * production and previews, and drops its routes, so nothing serves it. Repeating it is a no-op. It does not touch the stores.
     */
    async retireProject(projectId: string): Promise<boolean> {
      retiredProjects.add(projectId);
      let allGone = true;
      await rolloutExclusive(projectId, async () => {
        for (const live of [...lives.values()]) {
          if (live.projectId !== projectId || isClosed(live)) continue;
          if (!(await retire(live, { status: "destroyed", event: "destroyed", note: "the project was deleted" }))) allGone = false;
        }
        routes.delete(projectId);
        pendingRoutes.delete(projectId);
        // Guests whose destroy was rejected earlier (a repeated call, or a rollout's old guest): try them now rather than wait for the timer.
        for (const entry of [...pendingDestroys.values()]) {
          if (entry.projectId === projectId && !(await retryDestroy(entry))) allGone = false;
        }
      });
      return allGone;
    },

    productionHealthy(projectId: string): boolean {
      return supervisorHealthy(projectId);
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
      const liveInstanceId = target.kind === "preview"
        ? preview === undefined ? undefined : previewInstances.get(previewKey(hashPreviewId(target.previewId), preview.generationId))
        : route?.instanceId;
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
        recentExits: live.exits.filter((at) => at > now - CRASHLOOP_WINDOW_MS).length,
        expiresAt: live.expiresAt,
        lastUsedAt: live.lastUsed,
        memoryMiB: live.memoryMiB,
        ...(live.egress !== undefined ? { egress: live.egress } : {}),
      }));
      const unfinished: Array<{ id: string; projectId: string; kind: string; status: string }> = [];
      for (const projectId of new Set([...lives.values()].map((live) => live.projectId))) {
        const open = deps.rollouts.unfinishedFor(projectId);
        if (open !== undefined) unfinished.push({ id: open.id, projectId, kind: open.kind, status: open.status });
      }
      return {
        instances,
        capacity: { used: slotsInUse(), max: config.maxInstances ?? null, memoryMiB: memoryInUse(), maxMemoryMiB: config.maxMemoryMiB },
        unfinishedRollouts: unfinished,
        reconciled,
      };
    },

    /** Startup reconciliation (see the module comment, invariant (c)). Open the adapter with `isOwnerLive = () => false`. */
    reconcile,

    /** Resolves when no background provisioning, restart or expiry work is outstanding (tests and shutdown). */
    idle,

    /** Stops timers and refuses new work. VMs are not touched: they end with the adapter, and the next start reconciles. */
    async close(): Promise<void> {
      closed = true;
      for (const live of lives.values()) clearTimers(live);
      for (const entry of pendingDestroys.values()) entry.cancel?.();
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
