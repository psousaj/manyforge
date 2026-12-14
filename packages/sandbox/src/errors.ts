/**
 * Typed failures of the SandboxRuntime contract (docs/runtime-interface.md).
 * Messages are derived only from typed fields so tenant-controlled values
 * (argv, environment, paths, stdout) never leak into error text.
 */

export const SANDBOX_CAPABILITIES = [
  "exec",
  "copy_in",
  "copy_out",
  "expose_port",
  "stats",
  "volumes",
  "network_none",
  "network_allowlist",
  "network_public_internet",
  "network_private_address",
  "serve",
] as const;

export type SandboxCapability = (typeof SANDBOX_CAPABILITIES)[number];

export type SpecIssueReason =
  | "invalid_source"
  | "invalid_digest"
  | "invalid_identifier"
  | "invalid_purpose"
  | "invalid_resource"
  | "invalid_network"
  | "invalid_destination"
  | "invalid_mount_path"
  | "duplicate_mount_path"
  | "invalid_volume";

/** Why a request on an existing sandbox was refused. Never carries the offending value. */
export type RequestIssueReason =
  | "invalid_path"
  | "not_regular_file"
  | "digest_mismatch"
  | "size_limit"
  | "not_declared"
  | "already_exists"
  | "invalid_argument";

export type SpecIssue = {
  readonly field: string;
  readonly reason: SpecIssueReason;
};

export type SandboxErrorDetail =
  | { readonly code: "unsupported_capability"; readonly capability: SandboxCapability }
  | { readonly code: "invalid_spec"; readonly issues: readonly SpecIssue[] }
  | { readonly code: "invalid_request"; readonly field: string; readonly reason: RequestIssueReason }
  | { readonly code: "capacity_exhausted" }
  | { readonly code: "timeout" }
  | { readonly code: "cancelled" }
  | { readonly code: "workload_exited"; readonly exitCode: number }
  | { readonly code: "unavailable_runtime" }
  | { readonly code: "conflict" }
  | { readonly code: "not_found" };

export type SandboxErrorCode = SandboxErrorDetail["code"];

function assertNever(value: never): never {
  throw new Error(`unhandled sandbox error: ${JSON.stringify(value)}`);
}

export function formatSandboxError(detail: SandboxErrorDetail): string {
  switch (detail.code) {
    case "unsupported_capability":
      return `unsupported capability: ${detail.capability}`;
    case "invalid_spec":
      return `invalid sandbox spec: ${detail.issues
        .map((issue) => `${issue.field} (${issue.reason})`)
        .join(", ")}`;
    case "invalid_request":
      return `invalid sandbox request: ${detail.field} (${detail.reason})`;
    case "capacity_exhausted":
      return "sandbox capacity exhausted";
    case "timeout":
      return "sandbox operation timed out";
    case "cancelled":
      return "sandbox operation cancelled";
    case "workload_exited":
      return `sandbox workload exited with code ${detail.exitCode}`;
    case "unavailable_runtime":
      return "sandbox runtime unavailable";
    case "conflict":
      return "sandbox state conflict";
    case "not_found":
      return "sandbox not found";
    default:
      return assertNever(detail);
  }
}

export class SandboxError extends Error {
  readonly detail: SandboxErrorDetail;

  constructor(detail: SandboxErrorDetail, options?: { readonly cause?: unknown }) {
    super(formatSandboxError(detail), options);
    this.name = "SandboxError";
    this.detail = detail;
  }

  get code(): SandboxErrorCode {
    return this.detail.code;
  }
}

export function isSandboxError(value: unknown): value is SandboxError {
  return value instanceof SandboxError;
}
