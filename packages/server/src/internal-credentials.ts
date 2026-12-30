import { randomBytes } from "node:crypto";
import type { TokenScope } from "@manyforge/storage";

export type InternalCredentialKind = "mcp_grant" | "admin_token";

/**
 * Short-lived credentials the remote MCP endpoint hands to its own in-process REST client.
 *
 * `/mcp` authenticates an OAuth access token, then needs the management API to act with exactly that
 * grant's scope. It mints an `mfi_` secret bound to the scope, lets the SDK client present it to the
 * in-process `app.handle`, and disposes of it when the request ends. The secret exists only in this
 * map: it is never stored, never returned by a tool, and 256 random bits, so it cannot be guessed;
 * a request that arrives from outside carrying one is refused before it reaches the API.
 */
export class InternalCredentials {
  readonly #live = new Map<string, { readonly scope: TokenScope; readonly kind: InternalCredentialKind }>();

  /** `dispose` is idempotent; call it in a `finally`. `kind` is what the caller of `/mcp` presented, for the operator's log. */
  mint(scope: TokenScope, kind: InternalCredentialKind = "mcp_grant"): { readonly secret: string; readonly dispose: () => void } {
    const secret = `mfi_${randomBytes(32).toString("base64url")}`;
    this.#live.set(secret, { scope, kind });
    return { secret, dispose: () => void this.#live.delete(secret) };
  }

  resolve(secret: string): TokenScope | undefined {
    return this.#entry(secret)?.scope;
  }

  kindOf(secret: string): InternalCredentialKind | undefined {
    return this.#entry(secret)?.kind;
  }

  #entry(secret: string) {
    return typeof secret === "string" && secret.startsWith("mfi_") ? this.#live.get(secret) : undefined;
  }

  /** How many credentials are live (tests assert it returns to zero). */
  get size(): number {
    return this.#live.size;
  }
}
