/** Base class of every error the SDK throws. `code` is a stable, machine-readable string. */
export class ManyForgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ManyForgeError";
    this.code = code;
  }
}

/**
 * The server answered with a non-2xx status. `code` is the API error code (`stale_current`,
 * `artifact_not_found`, `unauthorized`, ...; see docs/api.md). The message is the server's fixed
 * message; it never contains the bearer token.
 */
export class ManyForgeApiError extends ManyForgeError {
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;
  /** Seconds from `Retry-After`, when the server sent one (429). */
  readonly retryAfterSeconds: number | undefined;
  constructor(
    status: number,
    code: string,
    message: string,
    options: { details?: Record<string, unknown> | undefined; retryAfterSeconds?: number | undefined } = {},
  ) {
    super(code, message);
    this.name = "ManyForgeApiError";
    this.status = status;
    this.details = options.details;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export type ClientErrorCode =
  /** Bad `baseUrl`/`token` passed to `createClient`. */
  | "invalid_config"
  /** A method argument is malformed (project id, digest, ttl, ...). */
  | "invalid_argument"
  /** The request could not be completed (DNS, refused, reset, timeout, aborted). */
  | "network_error"
  /** The server's reply was not the documented shape. */
  | "invalid_response"
  /** The artifact directory is missing, unreadable or not a directory (a symlink root is refused). */
  | "invalid_directory"
  /** A symbolic link was found inside the artifact directory. */
  | "symlink_refused"
  /** A file that is not regular (FIFO, socket, device) was found. */
  | "special_file_refused"
  /** A file name is not representable as a canonical artifact path. */
  | "invalid_path"
  | "too_many_entries"
  | "file_too_large"
  | "artifact_too_large"
  /** The directory holds no files. */
  | "empty_artifact"
  /** The manifest failed the shared validator (`reason` carries its code). */
  | "invalid_manifest"
  /** A file or directory changed, was replaced, or could not be read while the artifact was being scanned or sent; nothing was published. */
  | "file_changed"
  /** The caller's `AbortSignal` fired during the local scan. */
  | "aborted";

/** A failure detected on the agent's machine, before or while sending; the server never saw it succeed. */
export class ManyForgeClientError extends ManyForgeError {
  declare readonly code: ClientErrorCode;
  /** Underlying reason code, for example the artifact manifest validator's code. */
  readonly reason: string | undefined;
  constructor(code: ClientErrorCode, message: string, reason?: string) {
    super(code, message);
    this.name = "ManyForgeClientError";
    this.reason = reason;
  }
}
