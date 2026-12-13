# Threat model

Assume agent-generated source, uploaded archives, dependencies and tenant HTTP requests are untrusted. Agents are authenticated but potentially compromised. Host administrators are trusted; tenant workloads are not.

## Boundaries and controls

- Hardware-isolated microVMs for builds and dynamic workloads. No host execution fallback, Docker socket, host credentials, arbitrary device access or uncontrolled mounts.
- Enforce per-tenant CPU, memory, disk, time, concurrency and output limits; terminate runaway workloads; clean orphan resources.
- Build/runtime egress policies must block management interfaces, host metadata, private tenant networks and unauthorized destinations (including DNS rebinding/IPv6 paths); permit explicitly required dependency access.
- Validate archive extraction against traversal, symlink/hardlink escapes, special files and decompression bombs. Validate artifact paths and static serving boundaries.
- Scope API tokens to projects/actions, redact logs, separate tenant secrets, audit mutations and prevent IDOR. Preview access policy and expiration explicit. Use separate preview/production origins and avoid shared authentication cookies across tenant sites.
- ManyForge Auth ([ADR 0008](adr/0008-project-auth-and-data-baas.md), [docs/auth.md](auth.md)) is the one place tenant HTTP reaches platform code. `/api/auth/*` is reserved by the gateway before artifact lookup; the project comes only from the validated host (or the preview cookie), the request is rebuilt (allowlisted headers, bounded body, a client address only the gateway sets), only `__Secure-mf_auth.*` cookies leave, and each project has its own database, credentials, cookie scope, origin allowlist and rate limits. Open risk until exposure is approved: sign-up reveals whether an email exists and there is no email verification or password reset (owner decision, v1); rate limits are only as good as the configured trusted proxies. Provider OAuth client secrets arrive through the management API (and so pass through the agent's context and the model provider, which the operator must accept before exposure); the API takes them write-only, seals them with a provider-specific AAD before they reach SQLite, never logs or returns them, and each project's token can configure only its own auth.
- Caddy admin and runtime interfaces private; verify domain ownership and prevent takeover on deletion/reassignment. TLS certificate automation must not permit arbitrary issuance: Caddy issues on demand only after a loopback-only `ask` approves the name (management host, existing projects, live previews), the Caddy admin API is off and the upstream listener is loopback-only ([TLS and Caddy](tls.md)). Open: issued names are public in CT logs (preview ids are not credentials), CA rate limits can throttle many previews, and domain ownership verification for custom domains is not implemented.
- Durable job reconciliation, atomic release selection, tested restore, deletion guards and failure-safe cleanup.

## Validation

Negative tests for cross-tenant filesystem/network access, malicious archives, quota exhaustion, authorization bypass, leaked credentials, crash recovery and stale domains. Public exposure blocked until essential controls pass. A microVM is not a complete security boundary by itself; document runtime vulnerabilities and patch policy.
