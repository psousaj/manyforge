import { SandboxError, type SandboxErrorDetail } from "@manyforge/sandbox";
import type { BoxliteSdk } from "./sdk";

/**
 * Operator-only diagnostic attached as `cause`. BoxLite error text is not forwarded verbatim: its
 * "Cause:" heuristics are known to be wrong (M0 F4: a missing `libcap.so.2` is reported as an AppArmor
 * problem) and its text can echo tenant-controlled values. Only the machine code and a sanitized,
 * bounded excerpt are kept, and neither is ever part of `SandboxError.message`.
 */
export class BoxliteFailure extends Error {
  readonly boxliteCode: string | undefined;

  constructor(boxliteCode: string | undefined, diagnostic: string) {
    super(diagnostic);
    this.name = "BoxliteFailure";
    this.boxliteCode = boxliteCode;
  }
}

const MAX_DIAGNOSTIC_LENGTH = 512;

/** Drops BoxLite's misleading `Cause:` lines, control characters and excess length. */
export function sanitizeDiagnostic(message: string): string {
  return message
    .split(/\r?\n/)
    .map((line) => line.replace(/\bcause:.*$/i, ""))
    // eslint-disable-next-line no-control-regex
    .map((line) => line.replace(/[\u0000-\u001f\u007f]/g, " ").trim())
    .filter((line) => line.length > 0)
    .join(" | ")
    .slice(0, MAX_DIAGNOSTIC_LENGTH);
}

function detailFor(code: string | undefined, message: string): SandboxErrorDetail {
  switch (code) {
    case "not_found":
      return { code: "not_found" };
    case "already_exists":
    case "invalid_state":
    case "stopped":
    case "session_reaped":
      return { code: "conflict" };
    case "resource_exhausted":
      return { code: "capacity_exhausted" };
    default:
      break;
  }
  // BoxLite reports its own home lock as a generic internal error; the text is the only signal.
  if (/another boxliteruntime is already using/i.test(message)) return { code: "conflict" };
  if (/timed out|timeout/i.test(message)) return { code: "timeout" };
  return { code: "unavailable_runtime" };
}

/**
 * Maps anything thrown by the SDK to a typed `SandboxError`. Existing `SandboxError`s pass through. The
 * boolean `diagnose` callback receives the sanitized diagnostic for operator logging.
 */
export function mapBoxliteError(
  error: unknown,
  sdk: Pick<BoxliteSdk, "errorCode">,
  diagnose?: (diagnostic: string, boxliteCode: string | undefined) => void,
): SandboxError {
  if (error instanceof SandboxError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const nodeCode = (error as { code?: unknown } | null)?.code;
  let code: string | undefined;
  try {
    code = sdk.errorCode(error);
  } catch {
    code = undefined;
  }
  const detail: SandboxErrorDetail =
    nodeCode === "ENOSPC" || nodeCode === "EDQUOT"
      ? { code: "capacity_exhausted" }
      : detailFor(code, message);
  const diagnostic = sanitizeDiagnostic(message);
  diagnose?.(diagnostic, code);
  return new SandboxError(detail, { cause: new BoxliteFailure(code, diagnostic) });
}
