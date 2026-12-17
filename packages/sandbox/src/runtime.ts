/**
 * Internal typed SandboxRuntime contract (docs/runtime-interface.md).
 *
 * This is a contract only. Declaring a field here does not enforce it: each
 * adapter must enforce (or reject via `unsupported_capability`) every bound,
 * network intent and volume scope, and must never fall back to host execution.
 * Start, stop and destroy are idempotent, and creating a sandbox for an owner and purpose that already has an
 * identical live sandbox returns that sandbox (a different spec for it fails with `conflict`). Untrusted values are passed as structured
 * data (argv arrays), never interpolated into a shell string.
 */

import type { SandboxCapability } from "./errors";

/** Stable runtime identifier assigned by the adapter. */
export type SandboxId = string;

/** Build and dynamic adapters share this interface but have distinct security policies. */
export type SandboxPurpose = "build" | "runtime";

/** Immutable selector: an OCI image pinned by digest, or a stored artifact pinned by sha256. */
export type SandboxSource =
  | { readonly kind: "image"; readonly reference: string }
  | { readonly kind: "artifact"; readonly artifactId: string; readonly sha256: string };

/** Explicit bounds; there are no defaults. All values are positive integers. */
export type SandboxResources = {
  readonly cpuCount: number;
  readonly memoryMiB: number;
  readonly diskMiB: number;
  readonly maxLifetimeSeconds: number;
};

export type NetworkDestination = {
  readonly host: string;
  readonly port: number;
};

/**
 * Intent only; the adapter decides how (and whether) to enforce it.
 * - `none`: no egress.
 * - `allowlist`: only the listed host:port destinations. Needs per-destination and per-port enforcement.
 * - `public_internet`: egress to public internet addresses only; never private, loopback, link-local,
 *   shared (CGNAT), metadata, multicast or host addresses. No port or hostname granularity.
 *
 * `none` and `public_internet` accept `privateAddresses`: an operator-only exception that opens egress to
 * exactly those RFC 1918 IPv4 addresses (each a single-host `/32`, at most `MAX_PRIVATE_ADDRESSES`), on top
 * of the mode. It is address-level only: every port of such an address is reachable from the sandbox, so the
 * operator must put a service on it that is safe to expose on any port (a port-filtering gate). Never
 * derived from tenant input. An adapter that cannot enforce it must report `network_private_address` as
 * unsupported rather than ignore it.
 */
export type NetworkIntent =
  | { readonly mode: "none"; readonly privateAddresses?: readonly string[] }
  | { readonly mode: "allowlist"; readonly destinations: readonly NetworkDestination[] }
  | { readonly mode: "public_internet"; readonly privateAddresses?: readonly string[] };

export type SandboxVolumeMount = {
  readonly projectId: string;
  readonly volumeId: string;
  readonly mountPath: string;
  readonly readOnly: boolean;
};

/** Links an instance to durable desired state so it can be reconciled after a crash. */
export type SandboxOwner = {
  readonly projectId: string;
  readonly deploymentId: string;
};

export type SandboxCreateSpec = {
  readonly purpose: SandboxPurpose;
  readonly owner: SandboxOwner;
  readonly source: SandboxSource;
  readonly resources: SandboxResources;
  readonly network: NetworkIntent;
  readonly volumes: readonly SandboxVolumeMount[];
  /**
   * Guest TCP ports the management side may reach through `exposePort`/`serve`. They are fixed at
   * creation because the runtime publishes them when the instance is created. Omitted means none.
   */
  readonly ports?: readonly number[];
};

export type SandboxCapabilities = Readonly<Record<SandboxCapability, boolean>>;

export type SandboxState = "created" | "running" | "stopped";

/** Private, management-side endpoint; never a public address. */
export type PrivateEndpoint = {
  readonly host: string;
  readonly port: number;
};

export type SandboxInfo = {
  readonly id: SandboxId;
  readonly state: SandboxState;
  readonly spec: SandboxCreateSpec;
  readonly endpoints: readonly PrivateEndpoint[];
};

export type SandboxListFilter = {
  readonly purpose?: SandboxPurpose;
  readonly owner?: SandboxOwner;
};

/** `timeoutMs` and `maxOutputBytes` are mandatory: execution and output are always bounded. */
export type ExecOptions = {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
};

export type ExecResult = {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly outputTruncated: boolean;
};

export type CopyInRequest = {
  readonly hostPath: string;
  readonly sandboxPath: string;
  readonly maxBytes: number;
  /** When set, the adapter refuses the copy unless the bytes it stages hash to this lowercase sha256 hex. */
  readonly expectedSha256?: string;
};

export type CopyOutRequest = {
  readonly sandboxPath: string;
  readonly hostPath: string;
  readonly maxBytes: number;
};

export type ExposePortRequest = {
  readonly port: number;
};

/**
 * Start a long-lived process listening on a declared guest port and return its private endpoint once it
 * accepts connections. `readyTimeoutMs` is mandatory; the process lives until the sandbox stops.
 */
export type ServeRequest = {
  readonly argv: readonly [string, ...string[]];
  readonly port: number;
  readonly readyTimeoutMs: number;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
};

export type SandboxStats = {
  readonly sampledAt: string;
  readonly cpuTimeNanos: number;
  readonly memoryUsedBytes: number;
  readonly diskUsedBytes: number;
};

/** Failures are reported by throwing `SandboxError`. */
export interface SandboxRuntime {
  capabilities(): Promise<SandboxCapabilities>;
  create(spec: SandboxCreateSpec): Promise<SandboxInfo>;
  start(id: SandboxId): Promise<SandboxInfo>;
  stop(id: SandboxId): Promise<SandboxInfo>;
  destroy(id: SandboxId): Promise<void>;
  exec(id: SandboxId, argv: readonly [string, ...string[]], options: ExecOptions): Promise<ExecResult>;
  copyIn(id: SandboxId, request: CopyInRequest): Promise<void>;
  copyOut(id: SandboxId, request: CopyOutRequest): Promise<void>;
  exposePort(id: SandboxId, request: ExposePortRequest): Promise<PrivateEndpoint>;
  serve(id: SandboxId, request: ServeRequest): Promise<PrivateEndpoint>;
  inspect(id: SandboxId): Promise<SandboxInfo>;
  list(filter?: SandboxListFilter): Promise<readonly SandboxInfo[]>;
  stats(id: SandboxId): Promise<SandboxStats>;
  /** Re-checks durable adapter startup cleanup obligations without adopting unowned workloads. */
  recheckStartupCleanup?(): Promise<boolean>;
  /** @deprecated Use `recheckStartupCleanup`. */
  reverifyStartupSurvivors?(): Promise<boolean>;
}
