import type { OAuthClientView } from "@manyforge/mcp-tools";
import type { OAuthStore } from "@manyforge/storage";

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

/** The operator's view of every OAuth client with its live grants. Never carries a secret hash, token or code. */
export function listClientViews(store: Pick<OAuthStore, "listClients" | "listActiveGrants">): OAuthClientView[] {
  const grants = store.listActiveGrants();
  return store.listClients().map((client) => ({
    clientId: client.clientId,
    clientName: client.clientName,
    authMethod: client.authMethod,
    redirectUris: client.redirectUris,
    createdAt: iso(client.createdAt),
    approvedAt: isoOrNull(client.approvedAt),
    lastUsedAt: isoOrNull(client.lastUsedAt),
    revokedAt: isoOrNull(client.revokedAt),
    grants: grants
      .filter((grant) => grant.clientId === client.clientId)
      .map((grant) => ({ id: grant.id, scope: grant.scope, resource: grant.resource, createdAt: iso(grant.createdAt), expiresAt: iso(grant.expiresAt) })),
  }));
}
