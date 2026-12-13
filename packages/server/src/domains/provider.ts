/**
 * What the platform needs of whatever terminates TLS for a customer's host name (issue #15, ADR 0013): Cloudflare for SaaS
 * (a custom hostname on the operator's zone) or ManyForge's own Caddy (on-demand certificates). A provider never decides
 * who owns a name: the TXT proof does, before the provider is ever called.
 */
import type { DomainProviderName } from "@manyforge/storage";

/** A hostname as the provider reports it. Both fields are the provider's own lowercase status codes, never free text. */
export type ProviderHostname = {
  readonly id: string;
  readonly status: string;
  readonly sslStatus: string;
};

/** The hostname is routable once the provider says both its routing and its certificate are active. */
export function isProviderActive(hostname: Pick<ProviderHostname, "status" | "sslStatus">): boolean {
  return hostname.status === "active" && hostname.sslStatus === "active";
}

export type DomainProvider = {
  readonly name: DomainProviderName;
  /**
   * Idempotent: a hostname that already exists at the provider is adopted, so a crash between this call and the database
   * write (or a retry) never creates a second one nor fails.
   */
  create(hostname: string): Promise<ProviderHostname>;
  /** `undefined` when the provider no longer has it. */
  get(id: string): Promise<ProviderHostname | undefined>;
  /** Asks the provider to re-validate now (a no-change update); returns the fresh state. `undefined` when it is gone. */
  refresh(id: string): Promise<ProviderHostname | undefined>;
  /** Succeeds when the hostname is gone, including when it already was. */
  delete(id: string): Promise<void>;
  /** Every hostname the provider holds, for the startup orphan report. Never used to delete anything. */
  list(): Promise<readonly { readonly id: string; readonly hostname: string }[]>;
};

export type ProviderErrorKind = "http" | "timeout" | "network" | "invalid_response" | "paused";

/**
 * A failed provider call. Carries the HTTP status and the provider's numeric error codes and nothing else: never the
 * request, the response body, a header or the credential, so it can be logged and shown to an operator as it is.
 */
export class ProviderError extends Error {
  override readonly name = "ProviderError";
  readonly kind: ProviderErrorKind;
  readonly status: number | undefined;
  readonly codes: readonly number[];
  /** Milliseconds the caller should wait before another call (a 429 with `Retry-After`, or a paused provider). */
  readonly retryAfterMs: number | undefined;
  constructor(kind: ProviderErrorKind, options: { status?: number; codes?: readonly number[]; retryAfterMs?: number } = {}) {
    const codes = [...(options.codes ?? [])].slice(0, 5);
    super(
      kind === "http"
        ? `domain provider answered HTTP ${options.status ?? 0}${codes.length > 0 ? ` (error codes ${codes.join(", ")})` : ""}`
        : kind === "timeout"
          ? "domain provider did not answer in time"
          : kind === "paused"
            ? "domain provider calls are paused (rate limited)"
            : kind === "invalid_response"
              ? "domain provider sent an unexpected response"
              : "domain provider could not be reached",
    );
    this.kind = kind;
    this.status = options.status;
    this.codes = Object.freeze(codes);
    this.retryAfterMs = options.retryAfterMs;
  }
}
