# Architecture

## Boundaries

Agents -> authenticated REST/MCP -> TypeScript control plane -> job scheduler -> artifact store / sandbox runtime / gateway adapter. Public traffic -> Caddy (TLS, reverse proxy; implemented for the static flow, see [TLS and Caddy](tls.md)) -> the ManyForge loopback listener, whose gateways serve static releases; direct file serving by Caddy and private dynamic endpoints are later. SQLite + Drizzle owns desired state and job metadata. Caddy admin API and runtime management are private. Dashboard: Vue + Vite SPA served by ManyForge at `/dashboard` (ADR 0001). API: Elysia. Bun + native BoxLite SDK + compiled executable is the accepted target. Integration, isolation and distribution remain unvalidated; alternatives require a new ADR. Cloudflare is optional.

## Workloads

- Astro SSG: prebuilt artifact upload or source built in disposable microVM; validated output copied to immutable release directory; VM destroyed. No dedicated runtime; today the ManyForge gateways serve the release behind Caddy, direct serving by Caddy is deferred.
- Astro SSR and Elysia: build isolated, package immutable runtime artifact, boot microVM, healthcheck, register private upstream. Runtime compatibility including Astro adapter must be validated.
- Compiled binaries (ADR 0012 amendment): the uploaded Linux x86-64 program is run as it is in a glibc guest; ManyForge does not build it.
- A project may contain multiple services later; start with explicit workload type per deployment.

## Runtime boundary

Typed adapter: create/start/stop/destroy, exec with argv, copyIn/copyOut, exposePort, stats, inspect/list. Explicit capabilities and typed failures; no silent fallback to host execution. Separate build and runtime identities, bounded resources, private networks, reconciliation after crashes. Use native SDK bindings; validate lifecycle and compiled packaging in M0.

## State and storage

Projects, deployments, artifacts, domains, jobs, secrets references and runtime instances have stable IDs. SQLite stores metadata; the filesystem stores immutable artifacts (default) and persistent volumes under configured data root. Artifact blobs and manifests can instead live in S3-compatible object storage (opt-in, [ADR 0011](adr/0011-artifact-blobs-in-s3-compatible-object-storage.md)): the disk then holds only commit staging and a bounded, hash-verified blob cache. Durable intent, idempotency keys, per-project mutation locks and reconciliation bridge nontransactional gateway/runtime operations. Secrets are not embedded in artifacts. Filesystem paths are derived from validated IDs, never user-controlled path fragments. Use atomic pointer updates for static production releases, retain previous release for rollback.

## Packaging

Native Linux service and OCI distribution with the same API/state semantics. Docker is distribution only, not tenant runtime. Validate /dev/kvm, permissions, networking, process reaping, graceful shutdown and persistent paths; do not assume a device mapping is sufficient. Prefer least privilege, no Docker socket and no blanket privileged mode. Caddy/runtime can be separate supervised processes where needed. Single-node initially.

## Future

On-demand activation between Caddy and dynamic workloads, request coalescing, health gates and idle eviction. Always-on remains available. No scale-to-zero claim until cold start, in-flight requests and failure behavior are measured.
