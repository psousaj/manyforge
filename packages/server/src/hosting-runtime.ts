/**
 * Builds the hosting runtime of `artifact-hosting` mode (ADR 0012, issue #14 block 7): the BoxLite sandbox adapter and
 * the supervisor over this process's own stores. Loaded only in that mode (`startServer` imports it dynamically), so
 * static mode never touches BoxLite: no native addon is loaded, no directory is created, no lock is taken.
 *
 * Fail closed: any failure here (preflight, the runtime lock, the SDK, KVM) is thrown to `startServer`, which has not
 * bound a listener yet. A process that cannot run tenant code never serves, and never serves a dynamic artifact as files.
 * The adapter's lock plus BoxLite's own lock on the home make a second process on the same data volume (a rolling update
 * that starts the new container before stopping the old one) refuse to start.
 */
import { BoxliteSandboxRuntime } from "@manyforge/boxlite-runtime";
import type { AnyArtifactStore } from "@manyforge/artifacts";
import { previewHostname, projectSiteLabel, type HostLayout } from "@manyforge/gateway";
import {
  createHostProbe,
  createRuntimeHooks,
  createSupervisor,
  httpHealthProbe,
  systemClock,
  startupCleanupGate,
  type ManagedEnvSource,
  type ManagedReadinessOutcome,
  type ReconcileReport,
  type Supervisor,
} from "@manyforge/hosting";
import { isSandboxError } from "@manyforge/sandbox";
import type { SecretBox } from "@manyforge/secrets";
import {
  ArtifactRuntimeStore,
  PreviewStore,
  ProjectEnvStore,
  ProjectRuntimeStore,
  PreviewIntentStore,
  ReleaseStore,
  RolloutStore,
  RuntimeInstanceStore,
  type Storage,
} from "@manyforge/storage";
import type { RuntimeConfig, ServerConfig } from "./config";
import type { HostingBackend } from "./hosting-api";
import { PreflightError, prepareProcessDirectories } from "./runtime-preflight";

export type HostingRuntime = {
  readonly backend: HostingBackend;
  readonly supervisor: Supervisor;
  /** Recreates what SQLite says should run. Resolves with the report; never rejects (a failure is logged and reported). */
  reconcile(managedCredentialsReady?: Promise<ManagedReadinessOutcome>): Promise<ReconcileReport | undefined>;
  /** Stops the supervisor's timers, waits for a reconcile in flight, then closes the adapter (VMs end with it). */
  close(): Promise<void>;
};

export type HostingRuntimeInput = {
  readonly config: Pick<ServerConfig, "dataRoot" | "hostLayout" | "previewBaseDomain" | "siteBaseDomain">;
  readonly runtime: RuntimeConfig;
  readonly storage: Storage;
  readonly artifacts: Pick<AnyArtifactStore, "lookup" | "open">;
  readonly envBox: SecretBox;
  /** The app database's `DATABASE_URL` (ADR 0014); absent means no managed variable. */
  readonly managed?: ManagedEnvSource;
  /** Retries per-scope managed startup failures after each pump confirms startup cleanup. */
  readonly afterCleanupPump?: () => Promise<void>;
  readonly log?: (line: string) => void;
};

/** The adapter's limits are the operator's budget; the instance size is fixed by the supervisor. */
export function adapterLimits(runtime: RuntimeConfig) {
  const { hosting } = runtime;
  return {
    maxSandboxes: hosting.maxInstances,
    maxTotalMemoryMiB: hosting.maxMemoryMiB,
    maxCpuCount: hosting.instanceCpuCount,
    maxMemoryMiB: hosting.instanceMemoryMiB,
    maxDiskMiB: hosting.instanceDiskMiB,
    maxLifetimeSeconds: 7 * 24 * 3600,
    maxExecOutputBytes: 1024 * 1024,
    maxTransferBytes: 192 * 1024 * 1024,
  };
}

const LOCK_HELD =
  "the runtime lock is held by another process: BoxLite's home (and the sandbox state) belongs to one manyforge at a time " +
  "(a second container on the same data volume, for example during a rolling update?); stop the other one first";

type SupervisorLogEvent = {
  readonly event: string;
  readonly instanceId?: string;
  readonly projectId?: string;
  readonly rolloutId?: string;
  readonly outcome?: string;
};

const SAFE_LOG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_INSTANCE_ID = /^rin_[A-Za-z0-9_-]{1,36}$/;
const SAFE_ROLLOUT_ID = /^rol_[A-Za-z0-9_-]{1,36}$/;

/** Formats only fixed event codes, validated identifiers and the database-backed instance kind. */
export function supervisorEventLogLine(
  event: SupervisorLogEvent,
  instanceKind?: "production" | "preview",
): string | undefined {
  if (event.event === "ready") {
    if (
      event.instanceId === undefined ||
      !SAFE_INSTANCE_ID.test(event.instanceId) ||
      event.projectId === undefined ||
      !SAFE_LOG_ID.test(event.projectId) ||
      (instanceKind !== "production" && instanceKind !== "preview")
    ) {
      return undefined;
    }
    return `manyforge-runtime: instance ready ${event.instanceId} project=${event.projectId} kind=${instanceKind}`;
  }

  if (event.event === "rollout_finished") {
    if (
      event.rolloutId === undefined ||
      !SAFE_ROLLOUT_ID.test(event.rolloutId) ||
      event.projectId === undefined ||
      !SAFE_LOG_ID.test(event.projectId) ||
      (event.outcome !== "completed" && event.outcome !== "failed" && event.outcome !== "abandoned")
    ) {
      return undefined;
    }
    return `manyforge-runtime: rollout ${event.rolloutId} project=${event.projectId} ${event.outcome}`;
  }

  if ((event.event.endsWith("_failed") || event.event === "failed") && /^[a-z][a-z0-9_]{0,63}$/.test(event.event)) {
    const project = event.projectId !== undefined && SAFE_LOG_ID.test(event.projectId) ? ` project=${event.projectId}` : "";
    return `manyforge-runtime: ${event.event}${project}`;
  }
  return undefined;
}

/** Opens the adapter. A held lock is a PreflightError; everything else is thrown as the adapter reported it. */
export async function openAdapter(
  input: Pick<HostingRuntimeInput, "runtime" | "log">,
  hooks: ReturnType<typeof createRuntimeHooks>,
): Promise<BoxliteSandboxRuntime> {
  const { runtime } = input;
  try {
    return await BoxliteSandboxRuntime.open({
      homeDir: runtime.boxliteHome,
      stateDir: runtime.sandboxStateDir,
      jailerEnabled: false,
      limits: adapterLimits(runtime),
      extraExcludedAddresses: runtime.excludeAddresses,
      isOwnerLive: () => false, // a restarted process adopts nothing: unfinished VMs are destroyed and recreated from SQLite
      onServeOutput: hooks.onServeOutput,
      onServeExit: hooks.onServeExit,
      onDiagnostic: (text, code) => (input.log ?? console.error)(`manyforge-runtime: ${code ?? "diagnostic"}: ${text.slice(0, 200)}`),
    });
  } catch (error) {
    if (isSandboxError(error) && error.code === "conflict") throw new PreflightError([LOCK_HELD]);
    if (isSandboxError(error) && error.code === "unavailable_runtime") {
      throw new PreflightError(["the BoxLite runtime could not be opened (is /dev/kvm usable and the data volume writable and exec-able?)"]);
    }
    throw error;
  }
}

export async function startHostingRuntime(input: HostingRuntimeInput): Promise<HostingRuntime> {
  const { config, runtime, storage } = input;
  const log = input.log ?? ((line: string) => console.error(line));
  // `startServer` ran the preflight before anything was opened.
  prepareProcessDirectories(config.dataRoot);

  const hooks = createRuntimeHooks();
  const adapter = await openAdapter(input, hooks);
  const cleanupObligations = adapter.reconciliation.cleanupObligations;
  const instances = new RuntimeInstanceStore(storage.db);
  const startupCleanup = startupCleanupGate(cleanupObligations, (deploymentId) => instances.get(deploymentId));
  const layout: HostLayout = config.hostLayout ?? "nested";
  const rollouts = new RolloutStore(storage.db);
  const projectRuntime = new ProjectRuntimeStore(storage.db);
  // The disk floor is measured on the filesystem that holds the BoxLite home (where VM disks and images live).
  const host = createHostProbe({ dataDir: runtime.boxliteHome });
  let supervisor: Supervisor;
  try {
    supervisor = createSupervisor({
      runtime: adapter,
      hooks,
      artifacts: input.artifacts,
      runtimes: new ArtifactRuntimeStore(storage.db),
      instances,
      rollouts,
      releases: new ReleaseStore(storage.db),
      previews: new PreviewStore(storage.db),
      previewIntents: new PreviewIntentStore(storage.db),
      env: new ProjectEnvStore(storage.db, input.envBox),
      ...(input.managed !== undefined ? { managed: input.managed } : {}),
      ...(input.afterCleanupPump !== undefined ? { afterCleanupPump: input.afterCleanupPump } : {}),
      ...(startupCleanup.unknown ? { startupCleanupUnknown: true } : {}),
      ...(startupCleanup.blockedScopes.length > 0
        ? { startupCleanupBlockedScopes: startupCleanup.blockedScopes }
        : {}),
      projectRuntime,
      config: runtime.hosting,
      clock: systemClock,
      probe: httpHealthProbe,
      host,
      // The public host names the health probe presents (an app that checks its `Host` sees a legitimate one).
      hosts: {
        site: (projectId) => `${projectSiteLabel(projectId) ?? projectId}.${config.siteBaseDomain}`,
        preview: (previewId) => previewHostname(previewId, config.previewBaseDomain, layout),
      },
      onEvent: (event) => {
        let instanceKind: "production" | "preview" | undefined;
        if (event.event === "ready" && event.instanceId !== undefined) {
          try {
            instanceKind = instances.get(event.instanceId)?.kind;
          } catch {
            // A diagnostic read must not interfere with runtime readiness.
          }
        }
        const line = supervisorEventLogLine(event, instanceKind);
        if (line !== undefined) log(line);
      },
    });
  } catch (error) {
    await adapter.close().catch(() => undefined);
    throw error;
  }

  let reconciling: Promise<ReconcileReport | undefined> | undefined;
  return {
    supervisor,
    backend: {
      supervisor,
      rollouts,
      projectRuntime,
      host,
      maxRequestBytes: runtime.maxRequestBytes,
    },
    reconcile(managedCredentialsReady) {
      reconciling ??= supervisor.reconcile({ ...(managedCredentialsReady !== undefined ? { managedCredentialsReady } : {}) }).then(
        (report) => {
          log(
            `manyforge-runtime: reconciled: ${report.productionRecreated.length} production and ${report.previewsRecreated.length} preview instances recreated, ` +
              `${report.productionFailed.length} production failed, ${report.previewsPaused.length} previews paused, ${report.leftoverSandboxesDestroyed} leftover sandboxes destroyed`,
          );
          return report;
        },
        () => {
          log("manyforge-runtime: reconcile failed; production answers 503 until a publish or a restart");
          return undefined;
        },
      );
      return reconciling;
    },
    async close() {
      await supervisor.close().catch(() => undefined);
      await reconciling?.catch(() => undefined);
      await adapter.close().catch(() => undefined);
    },
  };
}
