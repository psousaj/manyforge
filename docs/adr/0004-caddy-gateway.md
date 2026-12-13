# ADR 0004 — Caddy gateway
Status: Accepted.
Use Caddy for static hosting, reverse proxy and TLS rather than implementing HTTP server. Private admin API; reconcile managed routes; verify domain ownership. Tradeoff: external process and config consistency.

## Coordinator note: narrowing for the first TLS slice (issue #9)

Caddy still owns TLS and proxying. **Direct file serving by Caddy is deferred**: Caddy is the TLS-terminating reverse proxy in front of the existing ManyForge listener, and the Bun gateways keep serving artifacts, preview tokens, cookies and host routing, so Caddy never reads the artifact store and the preview and production access rules stay in one place. Certificates are issued on demand, only after ManyForge's loopback-only `ask` endpoint approves the name (the management host, existing projects' site hosts, live previews' hosts), so arbitrary-host issuance is impossible. The Caddy admin API is off. ManyForge generates the Caddy configuration from its own settings. Reversible: serving files from Caddy later would add a `file_server` route without changing the TLS or `ask` design. Details, limits and the operator checklist: [TLS and Caddy](../tls.md). Not yet done from this ADR: managed-route reconciliation, custom-domain ownership verification (issue #15) and dynamic upstreams.
