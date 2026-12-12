/**
 * Internal typed SandboxRuntime contract (docs/runtime-interface.md).
 *
 * This is a contract only. Declaring a field here does not enforce it: each
 * adapter must enforce (or reject via `unsupported_capability`) every bound,
 * network intent and volume scope, and must never fall back to host execution.
 * Stop and destroy are idempotent. Untrusted values are passed as structured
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

/** Intent only; the adapter decides how (and whether) to enforce it. */
export type NetworkIntent =
  | { readonly mode: "none" }
  | { readonly mode: "allowlist"; readonly destinations: readonly NetworkDestination[] };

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
};

export type CopyOutRequest = {
  readonly sandboxPath: string;
  readonly hostPath: string;
  readonly maxBytes: number;
};

export type ExposePortRequest = {
  readonly port: number;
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
  inspect(id: SandboxId): Promise<SandboxInfo>;
  list(filter?: SandboxListFilter): Promise<readonly SandboxInfo[]>;
  stats(id: SandboxId): Promise<SandboxStats>;
}
