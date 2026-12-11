# Threat model

Assume agent-generated source, uploaded archives, dependencies and tenant HTTP requests are untrusted. Agents are authenticated but potentially compromised. Host administrators are trusted; tenant workloads are not.

## Boundaries and controls

- Hardware-isolated microVMs for builds and dynamic workloads. No host execution fallback, Docker socket, host credentials, arbitrary device access or uncontrolled mounts.
- Enforce per-tenant CPU, memory, disk, time, concurrency and output limits; terminate runaway workloads; clean orphan resources.
- Build/runtime egress policies must block management interfaces, host metadata, private tenant networks and unauthorized destinations (including DNS rebinding/IPv6 paths); permit explicitly required dependency access.
- Validate archive extraction against traversal, symlink/hardlink escapes, special files and decompression bombs. Validate artifact paths and static serving boundaries.
- Scope API tokens to projects/actions, redact logs, separate tenant secrets, audit mutations and prevent IDOR. Preview access policy and expiration explicit. Use separate preview/production origins and avoid shared authentication cookies across tenant sites.
- Caddy admin and runtime interfaces private; verify domain ownership and prevent takeover on deletion/reassignment. TLS certificate automation must not permit arbitrary issuance.
- Durable job reconciliation, atomic release selection, tested restore, deletion guards and failure-safe cleanup.

## Validation

Negative tests for cross-tenant filesystem/network access, malicious archives, quota exhaustion, authorization bypass, leaked credentials, crash recovery and stale domains. Public exposure blocked until essential controls pass. A microVM is not a complete security boundary by itself; document runtime vulnerabilities and patch policy.
