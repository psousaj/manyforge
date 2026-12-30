import type { PrivateEndpoint, SandboxId, SandboxRuntime } from "@manyforge/sandbox";
import type { CurrentRelease, ReleaseChangeError } from "@manyforge/storage";
import type { AdmissionRefusal } from "./admission";
import type { LogLine } from "./logs";

/** One file of a verified artifact, as the adapter's `deliverArtifact` takes it. */
export type DeliverFile = {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  /** True only for the entry of a `binary` app: the guest runs it directly. */
  readonly executable?: boolean;
  open(): AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | Promise<AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>>;
};

/**
 * What the supervisor needs of the sandbox adapter: the `SandboxRuntime` contract plus `deliverArtifact` (the BoxLite
 * adapter's method, structurally compatible). Tenant code runs only behind this; there is no host fallback.
 */
export type HostingRuntime = Pick<SandboxRuntime, "create" | "start" | "stop" | "destroy" | "serve" | "list"> & {
  deliverArtifact(
    id: SandboxId,
    files: readonly DeliverFile[],
    options: {
      readonly limits: { readonly maxEntries: number; readonly maxTotalBytes: number; readonly maxPathBytes: number };
      readonly targetDir?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<unknown>;
};

export type ServeOutputHandler = (sandboxId: SandboxId, port: number, stream: "stdout" | "stderr", text: string) => void;
export type ServeExitHandler = (sandboxId: SandboxId, port: number, exitCode: number | null) => void;

/**
 * The adapter takes its serve hooks when it is opened, before the supervisor exists. Create this first, pass
 * `onServeOutput`/`onServeExit` to the adapter, and hand the same object to `createSupervisor`, which attaches
 * itself. Output that arrives before then is dropped.
 */
export type RuntimeHooks = {
  readonly onServeOutput: ServeOutputHandler;
  readonly onServeExit: ServeExitHandler;
  attach(handlers: { readonly output: ServeOutputHandler; readonly exit: ServeExitHandler }): void;
};

export function createRuntimeHooks(): RuntimeHooks {
  let handlers: { readonly output: ServeOutputHandler; readonly exit: ServeExitHandler } | undefined;
  return {
    onServeOutput: (id, port, stream, text) => handlers?.output(id, port, stream, text),
    onServeExit: (id, port, code) => handlers?.exit(id, port, code),
    attach: (next) => {
      handlers = next;
    },
  };
}

/** Why a request cannot be routed to an instance. The gateway turns these into `503` (or `404` for `unknown`). */
export type RouteUnavailable =
  /** The digest is a static artifact: serve it from the artifact store. */
  | "not_dynamic"
  /** No such preview or project, or the preview expired or was deleted. */
  | "unknown"
  | "starting"
  | "restarting"
  | "failed"
  /** A preview whose instance ended (lifetime, eviction): `restartPreview` brings it back. */
  | "paused"
  /** Production with no instance yet (nothing published, or the supervisor is still reconciling). */
  | "unavailable";

export type RouteResult =
  | {
      readonly ok: true;
      readonly endpoint: PrivateEndpoint;
      /** The digest the instance runs: the gateway must serve exactly this release even if the pointer moves meanwhile. */
      readonly liveDigest: string;
      readonly instanceId: string;
      /** Call once when the proxied request is done; a drain waits for outstanding leases (at most 30 s). */
      release(): void;
    }
  | { readonly ok: false; readonly reason: RouteUnavailable };

export type RouteTarget =
  | { readonly kind: "site"; readonly projectId: string }
  | { readonly kind: "preview"; readonly previewId: string; readonly previewGenerationId?: number };

export type LogTarget =
  | { readonly kind: "production"; readonly projectId: string }
  | { readonly kind: "preview"; readonly previewId: string };

export type LogSnapshot = {
  readonly lines: readonly LogLine[];
  /** `live` ring, `retained` (a destroyed instance's, kept for an hour), `persisted` (a crashed instance's file) or `none`. */
  readonly source: "live" | "retained" | "persisted" | "none";
  readonly instanceId: string | undefined;
};

export type PreviewRuntimeArgs = {
  readonly previewId: string;
  /** Immutable previews.id generation returned by creation; protects delayed starts from slug reuse. */
  readonly previewGenerationId?: number;
  readonly projectId: string;
  readonly digest: string;
  /** Epoch milliseconds when the preview itself expires. */
  readonly expiresAt: number;
};

export type PreviewStartOutcome =
  | { readonly ok: true; readonly state: "starting" | "already" | "static"; readonly instanceId: string | undefined }
  | { readonly ok: false; readonly reason: "runtime_capacity"; readonly refusal: AdmissionRefusal }
  | { readonly ok: false; readonly reason: "env_incomplete"; readonly missing: readonly string[] }
  /** Too many preview starts for this project in the window; try again after `retryAfterSeconds`. */
  | { readonly ok: false; readonly reason: "rate_limited"; readonly retryAfterSeconds: number }
  | { readonly ok: false; readonly reason: "unknown_runtime" | "artifact_not_found" | "unknown" };

export type RolloutFailure =
  | { readonly ok: false; readonly reason: "release"; readonly error: ReleaseChangeError }
  | { readonly ok: false; readonly reason: "env_incomplete"; readonly missing: readonly string[] }
  | { readonly ok: false; readonly reason: "runtime_capacity"; readonly refusal: AdmissionRefusal; readonly rolloutId?: string }
  | {
      readonly ok: false;
      readonly reason: "unknown_runtime" | "artifact_not_found" | "rollout_in_progress" | "closed" | "no_production";
    }
  /** The project's first release needs its database emptied (docs/app-databases.md) and that failed: nothing went live; publishing again retries it. */
  | { readonly ok: false; readonly reason: "database_reset_failed"; readonly rolloutId: string }
  | {
      readonly ok: false;
      /** The candidate never became healthy: the old release and its instance are untouched. */
      readonly reason: "health_gate_failed" | "provision_failed";
      readonly rolloutId: string;
    };

export type RolloutOutcome =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly release: CurrentRelease | undefined;
      readonly rolloutId: string | undefined;
      /** The release is committed and routed, but the previous instance's VM could not be destroyed yet; it is retried in the background and holds its capacity slot until it is gone. */
      readonly cleanupPending?: true;
    }
  | RolloutFailure;

export type InstanceStatusView = {
  readonly id: string;
  readonly projectId: string;
  readonly kind: "production" | "preview";
  readonly digest: string;
  readonly status: string;
  readonly envRevision: number;
  /** Exits seen in the last 15 minutes. */
  readonly recentExits: number;
  readonly expiresAt: number;
  readonly lastUsedAt: number;
  /** This instance's own guest memory, MiB: what admission charges for it (its release's declared value or the operator's default). */
  readonly memoryMiB: number;
  /** The egress policy its VM was created with, which a later change of the project's policy does not alter. Absent while it has no VM. */
  readonly egress?: "none" | "public_internet";
};

export type SupervisorStatus = {
  readonly instances: readonly InstanceStatusView[];
  readonly capacity: {
    readonly used: number;
    /** The operator's instance cap, or `null` when none is set (memory is then the only bound). */
    readonly max: number | null;
    readonly memoryMiB: number;
    readonly maxMemoryMiB: number;
  };
  readonly unfinishedRollouts: readonly { readonly id: string; readonly projectId: string; readonly kind: string; readonly status: string }[];
  readonly reconciled: boolean;
};

export type ReconcileReport = {
  readonly instancesLost: number;
  readonly rolloutsCompleted: number;
  readonly rolloutsInterrupted: number;
  readonly leftoverSandboxesDestroyed: number;
  readonly productionRecreated: readonly string[];
  readonly productionFailed: readonly string[];
  readonly previewsRecreated: readonly string[];
  readonly previewsPaused: readonly string[];
};

export type RolloutTerminalOutcome = "completed" | "failed" | "abandoned";
/** Which kind of credential changed an egress policy: never the credential itself. */
export type EgressChangedBy = "operator_session" | "admin_token" | "mcp_grant";
export type HostingEvent = {
  readonly event: string;
  readonly instanceId?: string;
  readonly projectId?: string;
  readonly detail?: string | number;
  readonly rolloutId?: string;
  readonly outcome?: RolloutTerminalOutcome;
  /** `egress_changed` only. */
  readonly by?: EgressChangedBy;
};
