# Requirements

## Functional

FR-01 Projects and typed deployments (static, SSR, API).
FR-02 Source/prebuilt artifact upload with checksum, size and format validation; Git optional.
FR-03 Isolated reproducible build with bounded CPU/RAM/disk/time and captured logs.
FR-04 Unique preview URL on wildcard platform domain; previews can expire or be explicitly deleted.
FR-05 Publish approved release without rebuilding; stable production URL; rollback to retained release.
FR-06 Custom domain ownership verification, unique assignment, TLS and removal.
FR-07 REST/MCP expose project/deploy/status/log/publish/rollback/delete/domain operations with scoped authorization.
FR-08 Durable asynchronous jobs, cancellation, idempotency and crash reconciliation.
FR-09 Dynamic workloads use hardware isolation; readiness-gated routing and resource quotas.
FR-10 Native Linux and OCI distribution; doctor, upgrade, consistent backup/restore.
FR-11 Operator dashboard (Vue + Vite, ADR 0001) consumes same authorized API; no privileged bypass.
FR-12 Optional database/storage provisioning and scale-to-zero only after core validation.

## Nonfunctional

No tenant code on host; no per-static-site VM; deny cross-tenant data access; private management endpoints; auditable mutations; bounded resource use; deterministic deployment behavior; recoverable failures; documented backup consistency and restore tests. Measure cold starts, RAM, CPU, throughput and build duration; do not promise unmeasured capacities.

## Scope

Astro SSG/SSR, Elysia and HTTP servers compiled to a Linux x86-64 program (`bun build --compile`, Go, Rust; [ADR 0012 amendment](adr/0012-dynamic-artifact-hosting-mode.md#amendment-2026-12-30-compiled-linux-binaries)), uploaded already built; TypeScript control plane. Bun + native BoxLite SDK + compiled executable selected; M0 acceptance tests required. Caddy, SQLite/Drizzle and filesystem (artifact blobs optionally in S3-compatible object storage, [ADR 0011](adr/0011-artifact-blobs-in-s3-compatible-object-storage.md)). Single node. No Next/Nest, Coolify/Dokploy, Kubernetes or general-purpose BaaS in first release.
