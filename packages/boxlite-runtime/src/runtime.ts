import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import {
  SandboxError,
  assertSupportedSpec,
  assertValidSandboxSpec,
  type CopyInRequest,
  type CopyOutRequest,
  type ExecOptions,
  type ExecResult,
  type ExposePortRequest,
  type PrivateEndpoint,
  type SandboxCapabilities,
  type SandboxCreateSpec,
  type SandboxId,
  type SandboxInfo,
  type SandboxListFilter,
  type SandboxRuntime,
  type SandboxState,
  type SandboxStats,
  type ServeRequest,
  type SpecIssue,
} from "@manyforge/sandbox";
import { allocatedBytes } from "./disk";
import { mapBoxliteError, sanitizeDiagnostic } from "./errors";
import { acquireRuntimeLock, type RuntimeLock } from "./lock";
import { KeyedMutex } from "./mutex";
import {
  DEFAULT_PROC_ROOT,
  delay,
  inspectProcessIdentity,
  inspectProcessPid,
  processTree,
  readSnapshot,
  terminateProcesses,
  treeUsage,
  waitForExit,
  type ProcessIdentity,
} from "./procfs";
import {
  discoverBoxliteCgroupDirs,
  reapOrphanProcesses,
  reconcileState,
  type OwnerLiveness,
  type ReconcileReport,
  type SandboxAuditEvent,
} from "./reconcile";
import {
  DENY_ALL_EGRESS_ALLOWLIST,
  discoverHostAddresses,
  ipv4Complement,
  isForbiddenPrivateAddress,
  privateAddressAllowNet,
  publicInternetAllowlist,
} from "./network";
import {
  loadBoxliteSdk,
  type BoxliteBox,
  type BoxliteBoxInfo,
  type BoxliteBoxOptions,
  type BoxliteExecStream,
  type BoxliteExecution,
  type BoxlitePortSpec,
  type BoxliteRuntime,
  type BoxliteSdk,
} from "./sdk";
import {
  SandboxStateStore,
  StartupCleanupStore,
  type SandboxRecord,
  type StartupCleanupObligations,
} from "./state";
import { ArtifactDeliveryError, writeDeterministicTar, type TarFileInput, type TarLimits } from "./tar";
import {
  destinationName,
  invalidRequest,
  isSafeAbsolutePath,
  publishStagedFile,
  reserveStagingFile,
  stageHostFile,
} from "./transfer";

/** Operator policy for one adapter instance. Nothing here is defaulted: the caller owns the budget. */
export type BoxliteRuntimeLimits = {
  /** Live sandboxes (created, running or stopped) at once. */
  readonly maxSandboxes: number;
  /** Sum of `memoryMiB` over live sandboxes. */
  readonly maxTotalMemoryMiB: number;
  /** Per-sandbox ceilings; a spec above them is rejected as `invalid_spec`. */
  readonly maxCpuCount: number;
  readonly maxMemoryMiB: number;
  readonly maxDiskMiB: number;
  readonly maxLifetimeSeconds: number;
  /** Ceiling for `exec` output and for `copyIn`/`copyOut` requests. */
  readonly maxExecOutputBytes: number;
  readonly maxTransferBytes: number;
};

export type BoxliteRuntimeOptions = {
  /** BoxLite home. Exactly one runtime may use it; the adapter enforces that with a lock. */
  readonly homeDir: string;
  /** ManyForge's own durable state (records, lock, staging). Must not be inside `homeDir`. */
  readonly stateDir: string;
  /** Native deployments may enable the jailer. In Docker it cannot start and must be `false`. */
  readonly jailerEnabled: boolean;
  readonly limits: BoxliteRuntimeLimits;
  /**
   * Digest-pinned image used for sandboxes whose source is an artifact: the artifact itself is delivered by
   * `copyIn` with `expectedSha256`. Without it artifact sources are rejected.
   */
  readonly artifactBaseImage?: string;
  /**
   * Host IPv4 addresses the process cannot discover itself (inside Docker: the public address of the host).
   * Added to the discovered interface addresses when computing the public-internet allowlist.
   */
  readonly extraExcludedAddresses?: readonly string[];
  /** Decides at startup whether an owner's sandboxes are still wanted; unwanted ones are destroyed. */
  readonly isOwnerLive?: OwnerLiveness;
  readonly onAudit?: (event: SandboxAuditEvent) => void;
  /** Sanitized SDK diagnostics for operators. Never shown to tenants. */
  readonly onDiagnostic?: (diagnostic: string, boxliteCode: string | undefined) => void;
  /**
   * Live output of every process started by `serve`, as the SDK delivers it. Chunk boundaries are arbitrary:
   * a chunk may hold part of a line, several lines, and (if the SDK splits there) part of a multi-byte
   * character, so a consumer that wants lines must buffer. `text` is tenant-controlled and must be treated as
   * untrusted (it can contain secrets and terminal control sequences). Called synchronously from the drain
   * loop, so it must be fast and must not block; a returned promise is not awaited. The adapter keeps its own
   * 64 KiB ring (`serveLogs`) regardless of this hook. A hook that throws (or rejects) never affects the
   * adapter: the failure goes to `onDiagnostic`, at most once per hook and serve per process.
   */
  readonly onServeOutput?: (sandboxId: SandboxId, port: number, stream: "stdout" | "stderr", text: string) => void | Promise<void>;
  /**
   * Called once when a process started by `serve` has ended, however it ended: it crashed (also while `serve`
   * was still waiting for the port, in which case `serve` fails with `workload_exited` too), was stopped with
   * its sandbox (exit code 137, 128 + SIGKILL) or the SDK could not report a status (`null`, the VM went away).
   * It fires after the process's remaining output has been delivered to `onServeOutput`, waiting at most
   * 2 seconds for the streams to close. Same isolation and non-blocking rules as `onServeOutput`.
   */
  readonly onServeExit?: (sandboxId: SandboxId, port: number, exitCode: number | null) => void | Promise<void>;
  /**
   * Main process of every box; it must stay alive and exist in the image. Defaults to `["sleep", "infinity"]`.
   * Sandboxed work always runs through `exec`/`serve`, never through the image's own entrypoint.
   */
  readonly keepAliveCommand?: readonly [string, ...string[]];
  /** Bound for one BoxLite `create` (image pull and VM preparation). Defaults to 120 000. */
  readonly createTimeoutMs?: number;
  readonly sdk?: BoxliteSdk;
  readonly procRoot?: string;
  readonly cgroupDirs?: readonly string[];
  readonly socketDirs?: readonly string[];
};

export type DeliverArtifactOptions = {
  /** Bounds on the file list (see `TarLimits`); the caller owns the budget. */
  readonly limits: TarLimits;
  /** Absolute guest directory to unpack into (created if missing). Defaults to `/app`. */
  readonly targetDir?: string;
  /**
   * Absolute guest directory that holds the tarball while it is unpacked. Defaults to `/var/tmp`: BoxLite's
   * file transfer cannot reach `/tmp` (a tmpfs mount in the guest; KVM-verified, `copyIn` fails with
   * `unsupported`), while `/var/tmp`, `/root`, `/workspace` and `/opt` were all accepted.
   */
  readonly guestStagingDir?: string;
  /** Bound for each guest command (`mkdir`, `tar`). Defaults to 60 000. */
  readonly extractTimeoutMs?: number;
  readonly signal?: AbortSignal;
};

export type DeliveredArtifact = {
  readonly files: number;
  /** Implied directories written to the tar. */
  readonly directories: number;
  readonly tarBytes: number;
  readonly tarSha256: string;
  readonly targetDir: string;
  /** False when the tarball could not be removed from the guest (reported through `onDiagnostic`). */
  readonly guestTarballRemoved: boolean;
};

const CAPABILITIES: SandboxCapabilities = {
  exec: true,
  copy_in: true,
  copy_out: true,
  expose_port: true,
  stats: true,
  // Volumes need a scoped mount design (data-service, ADR 0008). Allowlists of host:port destinations
  // cannot be enforced as declared: BoxLite filters by address only and hostname rules are bypassable.
  volumes: false,
  network_none: true,
  network_allowlist: false,
  network_public_internet: true,
  // Operator-chosen RFC 1918 /32 destinations, added to `allowNet` (address-level only, every port).
  network_private_address: true,
  serve: true,
};

const DEFAULT_KEEP_ALIVE: readonly [string, ...string[]] = ["sleep", "infinity"];
const MIN_MEMORY_MIB = 128;
const MAX_CPU = 255;
const MIB_PER_GIB = 1024;
const MAX_ARGV = 256;
const MAX_ARG_LENGTH = 32 * 1024;
const MAX_ENV = 128;
const MAX_TIMER_MS = 2_147_483_000;
const STOP_VERIFY_MS = 5_000;
const LOG_RING_BYTES = 64 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOOPBACK = "127.0.0.1" as const;
/** How long `onServeExit` waits for a finished process's streams to close before firing anyway. */
const EXIT_DRAIN_GRACE_MS = 2000;
const DEFAULT_ARTIFACT_DIR = "/app";
const DEFAULT_GUEST_STAGING_DIR = "/var/tmp";
const DEFAULT_EXTRACT_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 15_000;
const MAX_DELIVERY_OUTPUT_BYTES = 16 * 1024;

type ServeEntry = {
  readonly key: string;
  readonly execution: BoxliteExecution;
  readonly stdout: Ring;
  readonly stderr: Ring;
  exitCode: number | undefined;
  endpoint: PrivateEndpoint | undefined;
  /** Hook failures already reported for this process; a broken hook is reported once, not once per chunk. */
  readonly reportedHookFailures: Set<string>;
};

class Ring {
  private chunks: Buffer[] = [];
  private size = 0;

  push(text: string): void {
    const chunk = Buffer.from(text);
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > LOG_RING_BYTES && this.chunks.length > 1) {
      this.size -= (this.chunks.shift() as Buffer).length;
    }
  }

  toString(): string {
    return Buffer.concat(this.chunks).subarray(-LOG_RING_BYTES).toString("utf8");
  }
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Signal exits are reported negative by the SDK; callers get the shell convention 128 + signal. */
function normalizeExitCode(exitCode: number): number {
  return exitCode < 0 ? 128 + -exitCode : exitCode;
}

function stateOf(info: BoxliteBoxInfo): SandboxState {
  if (info.state.running) return "running";
  return info.state.status === "configured" ? "created" : "stopped";
}

/** True when a TCP connection is accepted and not closed straight away (an unbound guest port is reset). */
function probeTcp(host: string, port: number, settleMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = (result: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(false), settleMs + 1000);
    socket.on("connect", () => {
      const hold = setTimeout(() => finish(true), settleMs);
      socket.on("close", () => {
        clearTimeout(hold);
        finish(false);
      });
    });
    socket.on("error", () => finish(false));
  });
}

/**
 * `SandboxRuntime` over BoxLite hardware-isolated microVMs. See docs/runtime-interface.md ("BoxLite adapter")
 * for the policy this class enforces and its known limits. It never executes tenant code on the host and has
 * no fallback runtime: when a VM cannot be created the operation fails with a typed `SandboxError`.
 */
export class BoxliteSandboxRuntime implements SandboxRuntime {
  /** What startup reconciliation did; for the control plane's audit trail. */
  readonly reconciliation: ReconcileReport;

  private readonly records: Map<string, SandboxRecord>;
  private readonly mutex = new KeyedMutex();
  private readonly inflightCreates = new Map<string, Promise<SandboxInfo>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly servers = new Map<string, Map<number, ServeEntry>>();
  /**
   * A box's VM lives only as long as the JS handle that started it (and a handle is invalidated by `stop()`,
   * so a restart fetches a new one): BoxLite's shim watches a pipe owned by that
   * handle and shuts the guest down when it closes (`Parent death detected`, observed when a freshly fetched
   * handle was garbage collected a few seconds after `start`). Handles are therefore kept for the whole life of
   * the sandbox and never re-fetched per operation.
   */
  private readonly handles = new Map<string, BoxliteBox>();
  private closed = false;

  private constructor(
    private readonly options: BoxliteRuntimeOptions,
    private readonly sdk: BoxliteSdk,
    private readonly runtime: BoxliteRuntime,
    private readonly store: SandboxStateStore,
    private readonly startupCleanupStore: StartupCleanupStore,
    private readonly lock: RuntimeLock,
    private readonly publicAllowlist: readonly string[],
    /** Every address of this host or container (discovered plus configured): never a private destination. */
    private readonly hostAddresses: readonly string[],
    records: Map<string, SandboxRecord>,
    reconciliation: ReconcileReport,
    private startupCleanupObligations: StartupCleanupObligations,
  ) {
    this.records = records;
    this.reconciliation = reconciliation;
  }

  /**
   * Takes the single-runtime lock for the BoxLite home, reaps orphan VM processes, opens the SDK and
   * reconciles boxes against ManyForge's records. Fails with `conflict` when another controller holds the
   * home and with `unavailable_runtime` when the runtime cannot be opened (no host fallback exists).
   */
  static async open(options: BoxliteRuntimeOptions): Promise<BoxliteSandboxRuntime> {
    validateOptions(options);
    const sdk = options.sdk ?? (await loadBoxliteSdk().catch((error: unknown) => {
      throw mapBoxliteError(error, { errorCode: () => undefined }, options.onDiagnostic);
    }));
    const procRoot = options.procRoot ?? DEFAULT_PROC_ROOT;
    mkdirSync(options.homeDir, { recursive: true, mode: 0o700 });
    const lock = acquireRuntimeLock(options.stateDir, { procRoot });
    let runtime: BoxliteRuntime | undefined;
    try {
      const audit = options.onAudit ?? (() => undefined);
      const reaped = await reapOrphanProcesses({ homeDir: options.homeDir, procRoot, audit });
      runtime = sdk.createRuntime({ homeDir: options.homeDir });
      const store = new SandboxStateStore(options.stateDir);
      const startupCleanupStore = new StartupCleanupStore(options.stateDir);
      const persistedObligations = startupCleanupStore.load();
      const uid = process.getuid?.() ?? 0;
      const reconciled = await reconcileState({
        runtime,
        store,
        cgroupDirs: options.cgroupDirs ?? discoverBoxliteCgroupDirs({ procRoot }),
        socketDirs: options.socketDirs ?? [`/tmp/bl-${uid}`],
        isOwnerLive: options.isOwnerLive,
        procRoot,
        audit,
      });
      const cleanupObligations = mergeCleanupObligations(
        persistedObligations,
        reconciled.report.cleanupObligations,
        {
          sdkBoxIds: [],
          processes: reaped.survivorIdentities,
          uninspectableProcesses: reaped.uninspectableProcesses,
          attributedOwners: [],
          unknown: reaped.unknown,
        },
      );
      startupCleanupStore.save(cleanupObligations);
      const hostAddresses = [...discoverHostAddresses(), ...(options.extraExcludedAddresses ?? [])];
      const publicAllowlist = publicInternetAllowlist(hostAddresses);
      return new BoxliteSandboxRuntime(options, sdk, runtime, store, startupCleanupStore, lock, publicAllowlist, hostAddresses, reconciled.records, {
        reapedProcesses: reaped.reaped,
        survivingProcesses: [...new Set([
          ...reaped.survivors,
          ...cleanupObligations.processes.map(({ pid }) => pid),
          ...(cleanupObligations.uninspectableProcesses ?? []).map(({ pid }) => pid),
        ])],
        ...reconciled.report,
        failures: [...new Set([...reconciled.report.failures, ...cleanupObligations.sdkBoxIds])],
        cleanupObligations,
      }, cleanupObligations);
    } catch (error) {
      await releaseRuntime(runtime, 3);
      lock.release();
      throw mapBoxliteError(error, sdk, options.onDiagnostic);
    }
  }

  async capabilities(): Promise<SandboxCapabilities> {
    return CAPABILITIES;
  }

  async recheckStartupCleanup(): Promise<boolean> {
    this.assertOpen();
    const current = this.startupCleanupStore.load();
    const sdkBoxIds = new Set(current.sdkBoxIds);
    const processes = new Map(current.processes.map((identity) => [`${identity.pid}:${identity.startTicks}`, identity]));
    const uninspectableProcesses = new Map((current.uninspectableProcesses ?? []).map((obligation) => [
      `${obligation.pid}:${obligation.sdkBoxId ?? ""}`,
      obligation,
    ]));
    const attributedOwners = new Map((current.attributedOwners ?? []).map((owner) => [
      `${owner.projectId}:${owner.deploymentId}:${owner.purpose}`,
      owner,
    ]));
    let unknown = current.unknown;
    let listed: BoxliteBoxInfo[] | undefined;
    try {
      listed = await this.runtime.listInfo();
    } catch {
      listed = undefined;
    }

    for (const id of sdkBoxIds) {
      if (listed === undefined) continue;
      let present = listed.find((box) => box.id === id);
      if (present === undefined) {
        try {
          present = (await this.runtime.getInfo(id)) ?? undefined;
        } catch {
          continue;
        }
        if (present === undefined) {
          sdkBoxIds.delete(id);
          continue;
        }
      }
      try {
        await this.runtime.remove(id, true);
      } catch {
        // Verify below; some SDK failures are reported after the box was actually removed.
      }
      try {
        const after = await this.runtime.getInfo(id);
        if (after === null) sdkBoxIds.delete(id);
      } catch {
        // Uncertainty is retained as a durable cleanup obligation.
      }
    }
    const procRoot = this.options.procRoot ?? DEFAULT_PROC_ROOT;
    for (const [key, identity] of processes) {
      if (inspectProcessIdentity(identity, procRoot) === "gone") processes.delete(key);
    }
    for (const [key, obligation] of uninspectableProcesses) {
      if (inspectProcessPid(obligation.pid, procRoot) === "gone") uninspectableProcesses.delete(key);
    }
    for (const [recordId, record] of this.records) {
      if (record.lifecycle !== "destroying") continue;
      const observedRemain = (record.observedProcesses ?? [])
        .some((identity) => inspectProcessIdentity(identity, procRoot) !== "gone");
      if (observedRemain) continue;
      if (record.uninspectableProcess !== undefined &&
        inspectProcessPid(record.uninspectableProcess.pid, procRoot) !== "gone") {
        uninspectableProcesses.set(
          `${record.uninspectableProcess.pid}:${record.uninspectableProcess.sdkBoxId ?? ""}`,
          record.uninspectableProcess,
        );
        continue;
      }
      if (record.uninspectableProcess !== undefined) {
        uninspectableProcesses.delete(`${record.uninspectableProcess.pid}:${record.uninspectableProcess.sdkBoxId ?? ""}`);
        delete record.uninspectableProcess;
      }
      try {
        if (await this.runtime.getInfo(record.boxId ?? record.id) === null) {
          this.store.remove(recordId);
          this.records.delete(recordId);
        }
      } catch {
        // Keep uncertainty durable: a failed lookup cannot release the final capacity reservation.
        sdkBoxIds.add(record.boxId ?? record.id);
      }
    }
    this.startupCleanupObligations = {
      sdkBoxIds: [...sdkBoxIds],
      processes: [...processes.values()],
      uninspectableProcesses: [...uninspectableProcesses.values()],
      attributedOwners: sdkBoxIds.size === 0 && processes.size === 0 && uninspectableProcesses.size === 0 && !unknown
        ? []
        : [...attributedOwners.values()],
      unknown,
    };
    this.startupCleanupStore.save(this.startupCleanupObligations);
    return !unknown && sdkBoxIds.size === 0 && processes.size === 0 && uninspectableProcesses.size === 0;
  }

  /** @deprecated Use `recheckStartupCleanup`; retained for callers compiled against the prior adapter API. */
  async reverifyStartupSurvivors(): Promise<boolean> {
    return this.recheckStartupCleanup();
  }

  async create(spec: SandboxCreateSpec): Promise<SandboxInfo> {
    this.assertOpen();
    assertValidSandboxSpec(spec);
    assertSupportedSpec(spec, CAPABILITIES);
    this.assertPrivateAddresses(spec);
    this.assertWithinLimits(spec);
    const image = this.imageFor(spec);

    const key = stableStringify(spec);
    // Serialised: the lookup, the capacity check and the reservation must be atomic.
    const reservation = await this.mutex.run("__create__", async () => {
      for (const record of this.records.values()) {
        if (
          record.lifecycle === "active" &&
          record.spec.purpose === spec.purpose &&
          record.spec.owner.projectId === spec.owner.projectId &&
          record.spec.owner.deploymentId === spec.owner.deploymentId
        ) {
          if (stableStringify(record.spec) !== key) throw new SandboxError({ code: "conflict" });
          return { existing: record.id } as const;
        }
      }
      this.assertCapacity(spec);
      const id = `sbx_${randomBytes(16).toString("hex")}`;
      const now = Date.now();
      const record: SandboxRecord = {
        version: 1,
        id,
        boxId: undefined,
        spec,
        state: "created",
        lifecycle: "active",
        createdAt: now,
        deadlineAt: now + spec.resources.maxLifetimeSeconds * 1000,
      };
      this.store.save(record);
      this.records.set(id, record);
      const pending = this.mutex.run(id, () => this.provision(record, image));
      this.inflightCreates.set(id, pending);
      void pending.then(
        () => this.inflightCreates.delete(id),
        () => this.inflightCreates.delete(id),
      );
      return { created: id, pending } as const;
    });
    if ("existing" in reservation) {
      const inflight = this.inflightCreates.get(reservation.existing);
      return inflight ?? this.inspect(reservation.existing);
    }
    return reservation.pending;
  }

  async start(id: SandboxId): Promise<SandboxInfo> {
    this.assertOpen();
    return this.mutex.run(id, async () => {
      const record = this.requireRecord(id);
      if (Date.now() >= record.deadlineAt) throw new SandboxError({ code: "timeout" });
      const box = await this.requireBox(record);
      const before = await this.infoOf(box);
      if (!before.state.running) {
        try {
          await box.start();
        } catch (error) {
          throw this.map(error);
        }
      }
      record.state = "running";
      this.store.save(record);
      this.armLifetime(record);
      return this.toInfo(record, await this.infoOf(box));
    });
  }

  async stop(id: SandboxId): Promise<SandboxInfo> {
    this.assertOpen();
    return this.mutex.run(id, async () => {
      const record = this.requireRecord(id);
      const box = await this.requireBox(record);
      await this.haltBox(record, box);
      return this.toInfo(record, await this.infoByName(record.id));
    });
  }

  async destroy(id: SandboxId): Promise<void> {
    this.assertOpen();
    await this.mutex.run(id, async () => {
      const record = this.records.get(id);
      if (!record) return;
      await this.destroyRecord(record);
    });
  }

  async exec(
    id: SandboxId,
    argv: readonly [string, ...string[]],
    options: ExecOptions,
  ): Promise<ExecResult> {
    this.assertOpen();
    validateExecRequest(argv, options, this.options.limits.maxExecOutputBytes);
    const record = this.requireRecord(id);
    const box = await this.requireRunningBox(record);
    const signal = options.signal;
    if (signal?.aborted) throw new SandboxError({ code: "cancelled" });

    let execution: BoxliteExecution;
    try {
      execution = await box.exec(
        argv[0],
        argv.slice(1),
        options.env ? Object.entries(options.env) : null,
        false,
        null,
        // Backstop only: the adapter's own timer kills the process at `timeoutMs`.
        Math.ceil(options.timeoutMs / 1000) + 5,
        options.cwd ?? null,
      );
    } catch (error) {
      throw this.map(error);
    }

    const sink = new OutputSink(options.maxOutputBytes);
    let outcome: "timeout" | "cancelled" | undefined;
    const interrupt = (reason: "timeout" | "cancelled"): void => {
      outcome ??= reason;
      void execution.kill().catch(() => undefined);
    };
    const timer = setTimeout(() => interrupt("timeout"), options.timeoutMs);
    const onAbort = (): void => interrupt("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    // An abort that landed while the process was being started raised its event before the listener existed.
    if (signal?.aborted) onAbort();
    let hardStop: ReturnType<typeof setTimeout> | undefined;
    try {
      const finished = (async () => {
        const [stdout, stderr] = await Promise.all([execution.stdout(), execution.stderr()]);
        const [, , result] = await Promise.all([
          drain(stdout, (text) => sink.pushStdout(text)),
          drain(stderr, (text) => sink.pushStderr(text)),
          execution.wait(),
        ]);
        return result;
      })();
      // A killed process must finish promptly; if the SDK stalls, give up with the same typed outcome.
      const guard = new Promise<never>((_, reject) => {
        hardStop = setTimeout(() => reject(new SandboxError({ code: "timeout" })), options.timeoutMs + 10_000);
      });
      const result = await Promise.race([finished, guard]);
      if (outcome) throw new SandboxError({ code: outcome });
      return {
        exitCode: normalizeExitCode(result.exitCode),
        stdout: sink.stdout(),
        stderr: sink.stderr(),
        outputTruncated: sink.truncated,
      };
    } catch (error) {
      if (outcome && !(error instanceof SandboxError)) throw new SandboxError({ code: outcome });
      throw this.map(error);
    } finally {
      clearTimeout(timer);
      if (hardStop) clearTimeout(hardStop);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async copyIn(id: SandboxId, request: CopyInRequest): Promise<void> {
    this.assertOpen();
    this.validateCopy(request.hostPath, request.sandboxPath, request.maxBytes);
    if (request.expectedSha256 !== undefined && !/^[0-9a-f]{64}$/.test(request.expectedSha256)) {
      throw invalidRequest("expectedSha256", "invalid_argument");
    }
    const record = this.requireRecord(id);
    const box = await this.requireRunningBox(record);
    const staged = await stageHostFile({
      stagingRoot: join(this.options.stateDir, "staging"),
      hostPath: request.hostPath,
      destinationName: destinationName(request.sandboxPath),
      maxBytes: request.maxBytes,
      ...(request.expectedSha256 !== undefined ? { expectedSha256: request.expectedSha256 } : {}),
    });
    try {
      await box.copyIn(staged.path, request.sandboxPath, { recursive: false, overwrite: true });
    } catch (error) {
      throw this.map(error);
    } finally {
      await staged.dispose();
    }
  }

  async copyOut(id: SandboxId, request: CopyOutRequest): Promise<void> {
    this.assertOpen();
    this.validateCopy(request.hostPath, request.sandboxPath, request.maxBytes);
    const record = this.requireRecord(id);
    const box = await this.requireRunningBox(record);
    const staged = await reserveStagingFile(
      join(this.options.stateDir, "staging"),
      destinationName(request.sandboxPath),
    );
    try {
      try {
        await box.copyOut(request.sandboxPath, staged.path, { recursive: false, followSymlinks: false });
      } catch (error) {
        throw this.map(error);
      }
      await publishStagedFile({ stagedPath: staged.path, hostPath: request.hostPath, maxBytes: request.maxBytes });
    } finally {
      await staged.dispose();
    }
  }

  async exposePort(id: SandboxId, request: ExposePortRequest): Promise<PrivateEndpoint> {
    this.assertOpen();
    if (!positiveInt(request.port) || request.port > 65535) throw invalidRequest("port", "invalid_argument");
    const record = this.requireRecord(id);
    if (!(record.spec.ports ?? []).includes(request.port)) throw invalidRequest("port", "not_declared");
    const box = await this.requireRunningBox(record);
    const endpoint = endpointFor(await this.infoOf(box), request.port);
    if (!endpoint) throw new SandboxError({ code: "unavailable_runtime" });
    return endpoint;
  }

  async serve(id: SandboxId, request: ServeRequest): Promise<PrivateEndpoint> {
    this.assertOpen();
    validateServeRequest(request);
    const record = this.requireRecord(id);
    if (!(record.spec.ports ?? []).includes(request.port)) throw invalidRequest("port", "not_declared");
    const box = await this.requireRunningBox(record);
    const endpoint = endpointFor(await this.infoOf(box), request.port);
    if (!endpoint) throw new SandboxError({ code: "unavailable_runtime" });

    const key = stableStringify({ argv: request.argv, cwd: request.cwd ?? null, env: request.env ?? null });
    const forSandbox = this.servers.get(id) ?? new Map<number, ServeEntry>();
    this.servers.set(id, forSandbox);
    const existing = forSandbox.get(request.port);
    if (existing && existing.exitCode === undefined) {
      if (existing.key !== key) throw new SandboxError({ code: "conflict" });
      if (existing.endpoint) return existing.endpoint;
    }
    forSandbox.delete(request.port);

    let execution: BoxliteExecution;
    try {
      execution = await box.exec(
        request.argv[0],
        request.argv.slice(1),
        request.env ? Object.entries(request.env) : null,
        false,
        null,
        null,
        request.cwd ?? null,
      );
    } catch (error) {
      throw this.map(error);
    }
    const entry: ServeEntry = {
      key,
      execution,
      stdout: new Ring(),
      stderr: new Ring(),
      exitCode: undefined,
      endpoint: undefined,
      reportedHookFailures: new Set(),
    };
    forSandbox.set(request.port, entry);
    this.superviseServe(id, request.port, entry);

    const deadline = Date.now() + request.readyTimeoutMs;
    for (;;) {
      if (entry.exitCode !== undefined) {
        forSandbox.delete(request.port);
        throw new SandboxError({ code: "workload_exited", exitCode: entry.exitCode });
      }
      if (await probeTcp(endpoint.host, endpoint.port)) {
        entry.endpoint = endpoint;
        return endpoint;
      }
      if (Date.now() >= deadline) {
        forSandbox.delete(request.port);
        await execution.kill().catch(() => undefined);
        throw new SandboxError({ code: "timeout" });
      }
      await delay(100);
    }
  }

  /** Last 64 KiB of stdout and stderr of the process started by `serve` on a port (operator use). */
  serveLogs(id: SandboxId, port: number): { readonly stdout: string; readonly stderr: string } | undefined {
    const entry = this.servers.get(id)?.get(port);
    return entry ? { stdout: entry.stdout.toString(), stderr: entry.stderr.toString() } : undefined;
  }

  /**
   * Delivers a verified file list into a running sandbox: writes a deterministic tar to private staging
   * (`writeDeterministicTar`, re-checking every file's size and digest against the list), copies it in with
   * `expectedSha256` set to the tar's own digest, unpacks it in the guest with
   * `tar -xf <tar> -C <targetDir> --no-same-owner --no-same-permissions` (bounded by `extractTimeoutMs`)
   * and removes the tarball from the guest. The host staging copy is always removed.
   *
   * Nothing is unpacked on the host and the guest only ever sees a tar this adapter built from validated paths,
   * but extraction is additive: files already present under `targetDir` are overwritten or kept, so use a
   * sandbox (or directory) dedicated to one artifact. Fails with `ArtifactDeliveryError` for anything about
   * the delivery (`cause` holds the underlying `SandboxError`), and with a `SandboxError` when the sandbox
   * itself is unknown or not running.
   */
  async deliverArtifact(
    id: SandboxId,
    files: readonly TarFileInput[],
    options: DeliverArtifactOptions,
  ): Promise<DeliveredArtifact> {
    this.assertOpen();
    const targetDir = options.targetDir ?? DEFAULT_ARTIFACT_DIR;
    const guestStagingDir = options.guestStagingDir ?? DEFAULT_GUEST_STAGING_DIR;
    if (!isSafeAbsolutePath(targetDir) || !isSafeAbsolutePath(guestStagingDir)) throw new ArtifactDeliveryError("invalid_target");
    const extractTimeoutMs = options.extractTimeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;
    if (!positiveInt(extractTimeoutMs)) throw new ArtifactDeliveryError("invalid_input");
    const record = this.requireRecord(id);
    await this.requireRunningBox(record);
    const signal = options.signal;
    const cancelled = (): void => {
      if (signal?.aborted) throw new ArtifactDeliveryError("cancelled");
    };

    const staged = await writeDeterministicTar({
      stagingRoot: join(this.options.stateDir, "staging"),
      files,
      limits: options.limits,
      ...(signal ? { signal } : {}),
    });
    const guestTar = `${guestStagingDir}/manyforge-artifact-${randomBytes(8).toString("hex")}.tar`;
    const outputBytes = Math.min(MAX_DELIVERY_OUTPUT_BYTES, this.options.limits.maxExecOutputBytes);
    let copyAttempted = false;
    let tarballRemoved = false;
    try {
      cancelled();
      copyAttempted = true;
      try {
        await this.copyIn(id, {
          hostPath: staged.path,
          sandboxPath: guestTar,
          maxBytes: staged.bytes,
          expectedSha256: staged.sha256,
        });
      } catch (error) {
        const tooLarge =
          error instanceof SandboxError && error.detail.code === "invalid_request" && error.detail.reason === "size_limit";
        throw new ArtifactDeliveryError(tooLarge ? "too_large" : "copy_failed", { cause: error });
      }
      cancelled();
      const prepare = await this.runDelivery(id, ["mkdir", "-p", targetDir], extractTimeoutMs, outputBytes, signal);
      const extract =
        prepare.exitCode === 0
          ? await this.runDelivery(
              id,
              ["tar", "-xf", guestTar, "-C", targetDir, "--no-same-owner", "--no-same-permissions"],
              extractTimeoutMs,
              outputBytes,
              signal,
            )
          : prepare;
      if (extract.exitCode !== 0) {
        this.reportDiagnostic(
          `artifact extraction exited with ${extract.exitCode}: ${sanitizeDiagnostic(new TextDecoder().decode(extract.stderr))}`,
        );
        throw new ArtifactDeliveryError("extract_failed");
      }
    } finally {
      if (copyAttempted) {
        tarballRemoved = await this.removeGuestTarball(id, guestTar, outputBytes);
      }
      await staged.dispose().catch(() => undefined);
    }
    return {
      files: staged.files,
      directories: staged.directories,
      tarBytes: staged.bytes,
      tarSha256: staged.sha256,
      targetDir,
      guestTarballRemoved: tarballRemoved,
    };
  }

  private async runDelivery(
    id: SandboxId,
    argv: readonly [string, ...string[]],
    timeoutMs: number,
    maxOutputBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<ExecResult> {
    try {
      return await this.exec(id, argv, { timeoutMs, maxOutputBytes, ...(signal ? { signal } : {}) });
    } catch (error) {
      const code = error instanceof SandboxError ? error.code : undefined;
      if (code === "timeout") throw new ArtifactDeliveryError("extract_timeout", { cause: error });
      if (code === "cancelled") throw new ArtifactDeliveryError("cancelled", { cause: error });
      throw new ArtifactDeliveryError("extract_failed", { cause: error });
    }
  }

  /** Best effort: the guest tarball holds only the tenant's own files, so a failed removal is reported, not fatal. */
  private async removeGuestTarball(id: SandboxId, guestTar: string, maxOutputBytes: number): Promise<boolean> {
    try {
      const result = await this.exec(id, ["rm", "-f", guestTar], { timeoutMs: CLEANUP_TIMEOUT_MS, maxOutputBytes });
      if (result.exitCode === 0) return true;
    } catch {
      // reported below
    }
    this.reportDiagnostic("artifact tarball could not be removed from the guest");
    return false;
  }

  async inspect(id: SandboxId): Promise<SandboxInfo> {
    this.assertOpen();
    const record = this.requireRecord(id);
    const info = await this.runtime.getInfo(id).catch((error: unknown) => {
      throw this.map(error);
    });
    if (!info) throw new SandboxError({ code: "not_found" });
    return this.reconcileRecordState(record, info);
  }

  async list(filter?: SandboxListFilter): Promise<readonly SandboxInfo[]> {
    this.assertOpen();
    const boxes = await this.runtime.listInfo().catch((error: unknown) => {
      throw this.map(error);
    });
    const byName = new Map(boxes.map((box) => [box.name ?? "", box]));
    const out: SandboxInfo[] = [];
    for (const record of this.records.values()) {
      if (record.lifecycle !== "active" || record.boxId === undefined) continue;
      if (filter?.purpose && record.spec.purpose !== filter.purpose) continue;
      if (
        filter?.owner &&
        (record.spec.owner.projectId !== filter.owner.projectId ||
          record.spec.owner.deploymentId !== filter.owner.deploymentId)
      ) {
        continue;
      }
      const info = byName.get(record.id);
      if (info) out.push(this.reconcileRecordState(record, info));
    }
    return out;
  }

  async stats(id: SandboxId): Promise<SandboxStats> {
    this.assertOpen();
    const record = this.requireRecord(id);
    const box = await this.requireBox(record);
    const info = await this.infoOf(box);
    const running = info.state.running;
    let memoryUsedBytes = 0;
    let cpuTimeNanos = 0;
    if (running) {
      if (info.state.pid === undefined) throw new SandboxError({ code: "unavailable_runtime" });
      const usage = treeUsage(info.state.pid, this.options.procRoot);
      // A running VM whose process cannot be read is a failed measurement, not zero usage.
      if (!usage) throw new SandboxError({ code: "unavailable_runtime" });
      ({ memoryBytes: memoryUsedBytes, cpuTimeNanos } = usage);
    }
    const disk = allocatedBytes(join(this.options.homeDir, "boxes", info.id));
    if (disk === undefined && running) throw new SandboxError({ code: "unavailable_runtime" });
    return { sampledAt: new Date().toISOString(), cpuTimeNanos, memoryUsedBytes, diskUsedBytes: disk ?? 0 };
  }

  /**
   * Stops every running sandbox, shuts the SDK down and releases the lock. Records stay, so the next
   * `open` finds the sandboxes stopped (VMs never outlive the controller: boxes are not detached).
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    try {
      for (const record of [...this.records.values()]) {
        if (record.lifecycle !== "active" || record.state !== "running") continue;
        await this.mutex.run(record.id, async () => {
          const box = await this.boxHandle(record.id).catch(() => null);
          if (box) await this.haltBox(record, box).catch((error: unknown) => this.map(error));
        });
      }
    } finally {
      await releaseRuntime(this.runtime, 5);
      this.lock.release();
    }
  }

  // ---- internals -------------------------------------------------------------------------------

  private map(error: unknown): SandboxError {
    return mapBoxliteError(error, this.sdk, this.options.onDiagnostic);
  }

  /** Operator diagnostics must never break the adapter, whatever the sink does. */
  private reportDiagnostic(diagnostic: string): void {
    try {
      this.options.onDiagnostic?.(diagnostic, undefined);
    } catch {
      // the operator's own sink failed; there is nowhere left to report it
    }
  }

  /**
   * Drains a served process into its ring and the `onServeOutput` hook, records its exit and then (after the
   * streams closed, or after a short grace if they never do) fires `onServeExit`. Never rejects.
   */
  private superviseServe(id: SandboxId, port: number, entry: ServeEntry): void {
    // The streams must be drained for the guest process to make progress; output is kept in a bounded ring.
    const drained = drainInto(entry.execution, (stream, text) => {
      (stream === "stdout" ? entry.stdout : entry.stderr).push(text);
      this.runHook(entry, "onServeOutput", () => this.options.onServeOutput?.(id, port, stream, text));
    });
    void entry.execution
      .wait()
      .then(
        (result) => normalizeExitCode(result.exitCode),
        () => null,
      )
      .then(async (exitCode) => {
        entry.exitCode = exitCode ?? -1;
        await settleWithin(drained, EXIT_DRAIN_GRACE_MS);
        this.runHook(entry, "onServeExit", () => this.options.onServeExit?.(id, port, exitCode));
      });
  }

  /** Runs an operator hook so that neither a throw nor a rejection can reach the adapter. */
  private runHook(entry: ServeEntry, name: string, call: () => void | Promise<void> | undefined): void {
    const failed = (error: unknown): void => {
      if (entry.reportedHookFailures.has(name)) return;
      entry.reportedHookFailures.add(name);
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : "non-error value thrown";
      this.reportDiagnostic(`${name} hook failed: ${sanitizeDiagnostic(reason)}`);
    };
    try {
      const result = call();
      if (result !== undefined && typeof (result as Promise<void>).then === "function") {
        (result as Promise<void>).then(undefined, failed);
      }
    } catch (error) {
      failed(error);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new SandboxError({ code: "unavailable_runtime" });
  }

  private requireRecord(id: string): SandboxRecord {
    const record = this.records.get(id);
    if (!record || record.lifecycle !== "active") throw new SandboxError({ code: "not_found" });
    return record;
  }

  private async requireBox(record: SandboxRecord): Promise<BoxliteBox> {
    const box = await this.boxHandle(record.id).catch((error: unknown) => {
      throw this.map(error);
    });
    if (!box) throw new SandboxError({ code: "not_found" });
    return box;
  }

  private async boxHandle(id: string): Promise<BoxliteBox | null> {
    const cached = this.handles.get(id);
    if (cached) return cached;
    const box = await this.runtime.get(id);
    if (box) this.handles.set(id, box);
    return box;
  }

  private async requireRunningBox(record: SandboxRecord): Promise<BoxliteBox> {
    const box = await this.requireBox(record);
    const info = await this.infoOf(box);
    if (!info.state.running) {
      this.reconcileRecordState(record, info);
      throw new SandboxError({ code: "conflict" });
    }
    return box;
  }

  private async infoByName(id: string): Promise<BoxliteBoxInfo> {
    let info: BoxliteBoxInfo | null;
    try {
      info = await this.runtime.getInfo(id);
    } catch (error) {
      throw this.map(error);
    }
    if (!info) throw new SandboxError({ code: "not_found" });
    return info;
  }

  private async infoOf(box: BoxliteBox): Promise<BoxliteBoxInfo> {
    try {
      return await box.info();
    } catch (error) {
      throw this.map(error);
    }
  }

  /** Aligns the in-memory/durable state with what BoxLite reports (a VM can die without us stopping it). */
  private reconcileRecordState(record: SandboxRecord, info: BoxliteBoxInfo): SandboxInfo {
    const actual = stateOf(info);
    if (record.state !== actual) {
      record.state = actual;
      this.store.save(record);
      if (actual !== "running") this.clearLifetime(record.id);
    }
    return this.toInfo(record, info);
  }

  private toInfo(record: SandboxRecord, info: BoxliteBoxInfo): SandboxInfo {
    const endpoints: PrivateEndpoint[] = [];
    if (info.state.running) {
      for (const port of record.spec.ports ?? []) {
        const endpoint = endpointFor(info, port);
        if (endpoint) endpoints.push(endpoint);
      }
    }
    return { id: record.id, state: stateOf(info), spec: record.spec, endpoints };
  }

  private imageFor(spec: SandboxCreateSpec): string {
    if (spec.source.kind === "image") return spec.source.reference;
    if (this.options.artifactBaseImage) return this.options.artifactBaseImage;
    throw new SandboxError({
      code: "invalid_spec",
      issues: [{ field: "source", reason: "invalid_source" }],
    });
  }

  private assertWithinLimits(spec: SandboxCreateSpec): void {
    const limits = this.options.limits;
    const issues: SpecIssue[] = [];
    const { cpuCount, memoryMiB, diskMiB, maxLifetimeSeconds } = spec.resources;
    if (cpuCount > Math.min(limits.maxCpuCount, MAX_CPU)) issues.push({ field: "resources.cpuCount", reason: "invalid_resource" });
    if (memoryMiB < MIN_MEMORY_MIB || memoryMiB > limits.maxMemoryMiB) {
      issues.push({ field: "resources.memoryMiB", reason: "invalid_resource" });
    }
    // BoxLite sizes disks in whole GiB; rounding up would silently grant more than declared.
    if (diskMiB % MIB_PER_GIB !== 0 || diskMiB > limits.maxDiskMiB) {
      issues.push({ field: "resources.diskMiB", reason: "invalid_resource" });
    }
    if (maxLifetimeSeconds > limits.maxLifetimeSeconds) {
      issues.push({ field: "resources.maxLifetimeSeconds", reason: "invalid_resource" });
    }
    if (issues.length > 0) throw new SandboxError({ code: "invalid_spec", issues });
  }

  /** A private address must never be one of this host's or container's own addresses, or the guest's virtual network. */
  private assertPrivateAddresses(spec: SandboxCreateSpec): void {
    if (spec.network.mode === "allowlist") return;
    const issues: SpecIssue[] = [];
    (spec.network.privateAddresses ?? []).forEach((address, index) => {
      if (isForbiddenPrivateAddress(address, this.hostAddresses)) {
        issues.push({ field: `network.privateAddresses[${index}]`, reason: "invalid_destination" });
      }
    });
    if (issues.length > 0) throw new SandboxError({ code: "invalid_spec", issues });
  }

  private assertCapacity(spec: SandboxCreateSpec): void {
    const hasCleanupWork = this.startupCleanupObligations.sdkBoxIds.length > 0 ||
      this.startupCleanupObligations.processes.length > 0 ||
      (this.startupCleanupObligations.uninspectableProcesses?.length ?? 0) > 0;
    const hasUnattributedCleanup = hasCleanupWork &&
      (this.startupCleanupObligations.attributedOwners?.length ?? 0) === 0;
    if (
      this.startupCleanupObligations.unknown ||
      hasUnattributedCleanup
    ) {
      throw new SandboxError({ code: "capacity_exhausted" });
    }
    let live = 0;
    let memory = 0;
    for (const record of this.records.values()) {
      live += 1;
      memory += record.spec.resources.memoryMiB;
    }
    if (live + 1 > this.options.limits.maxSandboxes) throw new SandboxError({ code: "capacity_exhausted" });
    if (memory + spec.resources.memoryMiB > this.options.limits.maxTotalMemoryMiB) {
      throw new SandboxError({ code: "capacity_exhausted" });
    }
  }

  private boxOptions(spec: SandboxCreateSpec, image: string): BoxliteBoxOptions {
    const ports = (spec.ports ?? []).map(
      (guestPort): BoxlitePortSpec => ({ guestPort, protocol: "tcp", hostIp: LOOPBACK }),
    );
    const keepAlive = this.options.keepAliveCommand ?? DEFAULT_KEEP_ALIVE;
    // Operator-chosen private destinations (validated: RFC 1918 /32, not a host address). Address-level only.
    const privateAllow =
      spec.network.mode === "allowlist" ? [] : privateAddressAllowNet(spec.network.privateAddresses ?? []);
    let network: BoxliteBoxOptions["network"];
    if (spec.network.mode === "public_internet") {
      // The public complement never contains RFC 1918 space, so the private /32s cannot overlap it.
      network = { outbound: { mode: "enabled", allowNet: [...this.publicAllowlist, ...privateAllow] } };
    } else if (privateAllow.length > 0) {
      // `none` plus private destinations needs a NIC even without published ports, so it cannot use `disabled`.
      network = { outbound: { mode: "enabled", allowNet: privateAllow } };
    } else if (ports.length > 0) {
      // `outbound: disabled` also removes the inbound path (M0), so deny-all is a one-address sink allowlist.
      network = { outbound: { mode: "enabled", allowNet: [...DENY_ALL_EGRESS_ALLOWLIST] } };
    } else {
      network = { outbound: { mode: "disabled" } };
    }
    return {
      image,
      cpus: spec.resources.cpuCount,
      memoryMib: spec.resources.memoryMiB,
      diskSizeGb: spec.resources.diskMiB / MIB_PER_GIB,
      autoRemove: false,
      detach: false,
      security: { jailerEnabled: this.options.jailerEnabled },
      entrypoint: [keepAlive[0]],
      cmd: keepAlive.slice(1),
      network,
      ...(ports.length > 0 ? { ports } : {}),
    };
  }

  private async provision(record: SandboxRecord, image: string): Promise<SandboxInfo> {
    const timeoutMs = this.options.createTimeoutMs ?? 120_000;
    let createSettled = false;
    const creating = this.runtime.create(this.boxOptions(record.spec, image), record.id).then(
      (box) => {
        createSettled = true;
        return box;
      },
      (error: unknown) => {
        createSettled = true;
        throw error;
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SandboxError({ code: "timeout" })), timeoutMs);
    });
    try {
      const box = await Promise.race([creating, limit]);
      record.boxId = box.id;
      this.handles.set(record.id, box);
      this.store.save(record);
      return this.toInfo(record, await this.infoOf(box));
    } catch (error) {
      if (!createSettled) {
        // BoxLite may still allocate after the request deadline. Keep the durable slot until its
        // late result is removed; otherwise another create could exceed the configured capacity.
        record.lifecycle = "destroying";
        this.store.save(record);
        void creating
          .then(
            () => this.mutex.run(record.id, () => this.destroyRecord(record)),
            () => this.mutex.run(record.id, () => this.destroyRecord(record)),
          )
          .catch(() => undefined);
      } else {
        // Whatever happened, do not leave a half-created sandbox behind; a failed cleanup stays
        // `destroying` so startup reconciliation completes it.
        await this.destroyRecord(record).catch(() => undefined);
      }
      throw this.map(error);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private armLifetime(record: SandboxRecord): void {
    this.clearLifetime(record.id);
    const schedule = (): void => {
      const remaining = record.deadlineAt - Date.now();
      const timer = setTimeout(
        () => {
          if (Date.now() < record.deadlineAt) return schedule();
          this.timers.delete(record.id);
          void this.mutex
            .run(record.id, async () => {
              if (record.lifecycle !== "active" || this.closed) return;
              const box = await this.boxHandle(record.id).catch(() => null);
              if (box) await this.haltBox(record, box);
            })
            .catch((error: unknown) => this.map(error));
        },
        Math.min(Math.max(remaining, 0), MAX_TIMER_MS),
      );
      timer.unref?.();
      this.timers.set(record.id, timer);
    };
    schedule();
  }

  private clearLifetime(id: string): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }

  /** Stops the VM and verifies, from /proc, that no process of it survived. */
  private async haltBox(record: SandboxRecord, box: BoxliteBox): Promise<void> {
    this.clearLifetime(record.id);
    await this.killServers(record.id);
    const before = await this.infoOf(box);
    const procRoot = this.options.procRoot ?? DEFAULT_PROC_ROOT;
    const capture = before.state.pid === undefined ? { kind: "confirmed-gone" as const } : processTree(before.state.pid, procRoot);
    if (capture.kind === "uninspectable") throw new SandboxError({ code: "unavailable_runtime" });
    const identities: ProcessIdentity[] = capture.kind === "identities"
      ? capture.identities.map(({ pid, startTicks }) => ({ pid, startTicks }))
      : [];
    if (before.state.running) {
      try {
        await box.stop();
      } catch (error) {
        const after = await this.runtime.getInfo(record.id).catch(() => undefined);
        if (after?.state.running !== false) throw this.map(error);
      }
      // stop() invalidates the handle; the next start fetches a fresh one.
      this.handles.delete(record.id);
    }
    let survivors = await waitForExit(identities, STOP_VERIFY_MS, procRoot);
    if (survivors.length > 0) survivors = await terminateProcesses(survivors, { graceMs: 0, root: procRoot });
    if (survivors.length > 0) throw new SandboxError({ code: "unavailable_runtime" });
    record.state = (await this.infoByName(record.id)).state.status === "configured" ? "created" : "stopped";
    this.store.save(record);
  }

  private async killServers(id: string): Promise<void> {
    const entries = this.servers.get(id);
    if (!entries) return;
    this.servers.delete(id);
    await Promise.all([...entries.values()].map((entry) => entry.execution.kill().catch(() => undefined)));
  }

  private async destroyRecord(record: SandboxRecord): Promise<void> {
    // Persist the intent first: a crash between here and the final delete is completed at startup.
    record.lifecycle = "destroying";
    this.store.save(record);
    this.clearLifetime(record.id);
    await this.killServers(record.id);
    const procRoot = this.options.procRoot ?? DEFAULT_PROC_ROOT;
    const identities = new Map((record.observedProcesses ?? []).map((identity) => [
      `${identity.pid}:${identity.startTicks}`,
      identity,
    ]));
    try {
      const info = await this.runtime.getInfo(record.id);
      const capture = info?.state.pid === undefined ? undefined : processTree(info.state.pid, procRoot);
      if (capture?.kind === "identities") {
        for (const snapshot of capture.identities) {
          const identity = { pid: snapshot.pid, startTicks: snapshot.startTicks };
          identities.set(`${identity.pid}:${identity.startTicks}`, identity);
        }
        if (record.uninspectableProcess !== undefined &&
          capture.identities.some(({ pid }) => pid === record.uninspectableProcess?.pid)) {
          delete record.uninspectableProcess;
        }
      } else if (capture?.kind === "uninspectable" && info?.state.pid !== undefined) {
        record.uninspectableProcess = { pid: info.state.pid, sdkBoxId: info.id };
      } else if (record.uninspectableProcess !== undefined) {
        if (inspectProcessPid(record.uninspectableProcess.pid, procRoot) === "gone") delete record.uninspectableProcess;
      }
      record.observedProcesses = [...identities.values()];
      this.store.save(record);
      if (info?.state.running) {
        const box = await this.boxHandle(record.id);
        await box?.stop().catch(() => undefined);
      }
      if (info) {
        await this.runtime.remove(record.id, true).catch((error: unknown) => {
          if (this.sdk.errorCode(error) !== "not_found") throw error;
        });
      }
    } catch (error) {
      throw this.map(error);
    }
    let survivors = await waitForExit([...identities.values()], STOP_VERIFY_MS, procRoot);
    if (survivors.length > 0) survivors = await terminateProcesses(survivors, { graceMs: 0, root: procRoot });
    if (survivors.length > 0) throw new SandboxError({ code: "unavailable_runtime" });
    if (record.uninspectableProcess !== undefined &&
      inspectProcessPid(record.uninspectableProcess.pid, procRoot) !== "gone") {
      throw new SandboxError({ code: "unavailable_runtime" });
    }
    delete record.uninspectableProcess;
    if ((await this.runtime.getInfo(record.id).catch(() => undefined)) !== null) {
      throw new SandboxError({ code: "unavailable_runtime" });
    }
    this.handles.delete(record.id);
    this.store.remove(record.id);
    this.records.delete(record.id);
  }

  private validateCopy(hostPath: unknown, sandboxPath: unknown, maxBytes: unknown): void {
    if (!isSafeAbsolutePath(hostPath)) throw invalidRequest("hostPath", "invalid_path");
    if (!isSafeAbsolutePath(sandboxPath)) throw invalidRequest("sandboxPath", "invalid_path");
    if (!positiveInt(maxBytes)) throw invalidRequest("maxBytes", "invalid_argument");
    if (maxBytes > this.options.limits.maxTransferBytes) throw invalidRequest("maxBytes", "size_limit");
  }
}

function mergeCleanupObligations(...items: readonly StartupCleanupObligations[]): StartupCleanupObligations {
  const sdkBoxIds = new Set<string>();
  const processes = new Map<string, ProcessIdentity>();
  const uninspectableProcesses = new Map<string, NonNullable<StartupCleanupObligations["uninspectableProcesses"]>[number]>();
  const attributedOwners = new Map<string, NonNullable<StartupCleanupObligations["attributedOwners"]>[number]>();
  let unknown = false;
  for (const item of items) {
    for (const id of item.sdkBoxIds) sdkBoxIds.add(id);
    for (const identity of item.processes) processes.set(`${identity.pid}:${identity.startTicks}`, identity);
    for (const obligation of item.uninspectableProcesses ?? []) {
      uninspectableProcesses.set(`${obligation.pid}:${obligation.sdkBoxId ?? ""}`, obligation);
    }
    for (const owner of item.attributedOwners ?? []) {
      attributedOwners.set(`${owner.projectId}:${owner.deploymentId}:${owner.purpose}`, owner);
    }
    unknown ||= item.unknown;
  }
  return {
    sdkBoxIds: [...sdkBoxIds],
    processes: [...processes.values()],
    uninspectableProcesses: [...uninspectableProcesses.values()],
    attributedOwners: [...attributedOwners.values()],
    unknown,
  };
}

/** Shuts the SDK down and drops the handle so BoxLite's own lock on the home is released. */
async function releaseRuntime(runtime: BoxliteRuntime | undefined, timeoutSecs: number): Promise<void> {
  if (!runtime) return;
  await runtime.shutdown(timeoutSecs).catch(() => undefined);
  try {
    runtime.close();
  } catch {
    // already closed
  }
}

// ---- helpers ---------------------------------------------------------------------------------------

function validateOptions(options: BoxliteRuntimeOptions): void {
  const limits = options.limits;
  const numeric: Array<keyof BoxliteRuntimeLimits> = [
    "maxSandboxes",
    "maxTotalMemoryMiB",
    "maxCpuCount",
    "maxMemoryMiB",
    "maxDiskMiB",
    "maxLifetimeSeconds",
    "maxExecOutputBytes",
    "maxTransferBytes",
  ];
  for (const key of numeric) {
    if (!positiveInt(limits?.[key])) throw new RangeError(`limits.${key} must be a positive integer`);
  }
  if (limits.maxLifetimeSeconds * 1000 > 30 * 24 * 3600 * 1000) {
    throw new RangeError("limits.maxLifetimeSeconds must not exceed 30 days");
  }
  for (const path of [options.homeDir, options.stateDir]) {
    if (typeof path !== "string" || !path.startsWith("/")) throw new RangeError("homeDir and stateDir must be absolute paths");
  }
  if (
    options.stateDir === options.homeDir ||
    options.stateDir.startsWith(`${options.homeDir}/`) ||
    options.homeDir.startsWith(`${options.stateDir}/`)
  ) {
    throw new RangeError("stateDir and homeDir must be separate, non-nested directories");
  }
  if (typeof options.jailerEnabled !== "boolean") throw new RangeError("jailerEnabled must be explicit");
  if (options.keepAliveCommand !== undefined && options.keepAliveCommand.some((part) => typeof part !== "string" || part === "" || part.includes("\0"))) {
    throw new RangeError("keepAliveCommand must be a non-empty argv");
  }
  if (options.artifactBaseImage !== undefined && !/@sha256:[0-9a-f]{64}$/.test(options.artifactBaseImage)) {
    throw new RangeError("artifactBaseImage must be pinned by sha256 digest");
  }
  // Throws RangeError for a malformed address.
  ipv4Complement((options.extraExcludedAddresses ?? []).map((address) => `${address}/32`));
}

function validateArgvAndEnv(
  argv: readonly string[],
  env: Readonly<Record<string, string>> | undefined,
  cwd: string | undefined,
): void {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGV) throw invalidRequest("argv", "invalid_argument");
  for (const arg of argv) {
    if (typeof arg !== "string" || arg.length === 0 || arg.length > MAX_ARG_LENGTH || arg.includes("\0")) {
      throw invalidRequest("argv", "invalid_argument");
    }
  }
  if (env !== undefined) {
    const entries = Object.entries(env);
    if (entries.length > MAX_ENV) throw invalidRequest("env", "invalid_argument");
    for (const [name, value] of entries) {
      if (!ENV_NAME.test(name) || typeof value !== "string" || value.length > MAX_ARG_LENGTH || value.includes("\0")) {
        throw invalidRequest("env", "invalid_argument");
      }
    }
  }
  if (cwd !== undefined && !isSafeAbsolutePath(cwd)) throw invalidRequest("cwd", "invalid_path");
}

function validateExecRequest(
  argv: readonly string[],
  options: ExecOptions,
  maxOutputLimit: number,
): void {
  validateArgvAndEnv(argv, options.env, options.cwd);
  if (!positiveInt(options.timeoutMs)) throw invalidRequest("timeoutMs", "invalid_argument");
  if (!positiveInt(options.maxOutputBytes)) throw invalidRequest("maxOutputBytes", "invalid_argument");
  if (options.maxOutputBytes > maxOutputLimit) throw invalidRequest("maxOutputBytes", "size_limit");
}

function validateServeRequest(request: ServeRequest): void {
  validateArgvAndEnv(request.argv, request.env, request.cwd);
  if (!positiveInt(request.readyTimeoutMs) || request.readyTimeoutMs > 600_000) {
    throw invalidRequest("readyTimeoutMs", "invalid_argument");
  }
}

function endpointFor(info: BoxliteBoxInfo, guestPort: number): PrivateEndpoint | undefined {
  const published = info.network?.publishedPorts ?? [];
  const match = published.find((port) => port.guestPort === guestPort && port.protocol === "tcp");
  // Published ports are only ever bound to loopback; refuse to hand out anything else.
  if (!match || match.hostIp !== LOOPBACK) return undefined;
  return { host: LOOPBACK, port: match.hostPort };
}

async function drain(stream: BoxliteExecStream, push: (text: string) => void): Promise<void> {
  for (;;) {
    const chunk = await stream.next();
    if (chunk === null) return;
    push(chunk);
  }
}

async function drainInto(
  execution: BoxliteExecution,
  onChunk: (stream: "stdout" | "stderr", text: string) => void,
): Promise<void> {
  try {
    const [stdout, stderr] = await Promise.all([execution.stdout(), execution.stderr()]);
    await Promise.all([
      drain(stdout, (text) => onChunk("stdout", text)),
      drain(stderr, (text) => onChunk("stderr", text)),
    ]);
  } catch {
    // the process or the VM went away; the exit code is recorded by wait()
  }
}

/** Resolves when `promise` settles or after `ms`, whichever is first; never rejects and leaves no timer behind. */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([promise.then(() => undefined, () => undefined), limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Shared byte budget across both streams: output beyond it is dropped and flagged, never buffered. */
class OutputSink {
  truncated = false;
  private remaining: number;
  private readonly out: Buffer[] = [];
  private readonly err: Buffer[] = [];

  constructor(limit: number) {
    this.remaining = limit;
  }

  pushStdout(text: string): void {
    this.take(text, this.out);
  }

  pushStderr(text: string): void {
    this.take(text, this.err);
  }

  stdout(): Uint8Array {
    return new Uint8Array(Buffer.concat(this.out));
  }

  stderr(): Uint8Array {
    return new Uint8Array(Buffer.concat(this.err));
  }

  private take(text: string, into: Buffer[]): void {
    const bytes = Buffer.from(text);
    const accepted = Math.min(bytes.length, this.remaining);
    if (accepted < bytes.length) this.truncated = true;
    if (accepted > 0) into.push(bytes.subarray(0, accepted));
    this.remaining -= accepted;
  }
}
