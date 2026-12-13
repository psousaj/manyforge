import type { DomainProvider, ProviderHostname } from "./provider";

/**
 * ManyForge's own Caddy terminates TLS (on-demand certificates, approved by the `ask` endpoint for `verifying` and `active`
 * rows). There is nothing to create or poll at a third party: a domain whose proof succeeded is active.
 */
export class CaddyProvider implements DomainProvider {
  readonly name = "caddy" as const;
  async create(hostname: string): Promise<ProviderHostname> {
    return { id: `caddy:${hostname}`, status: "active", sslStatus: "active" };
  }
  async get(id: string): Promise<ProviderHostname | undefined> {
    return { id, status: "active", sslStatus: "active" };
  }
  async refresh(id: string): Promise<ProviderHostname | undefined> {
    return { id, status: "active", sslStatus: "active" };
  }
  async delete(): Promise<void> {}
  async list(): Promise<readonly { readonly id: string; readonly hostname: string }[]> {
    return [];
  }
}
