# ManyForge

**Build. Isolate. Deploy.**

Agent-first, self-hosted application hosting engine for Astro and Elysia applications, with artifact-first deployments and microVM isolation.

## Goals

- Upload source or prebuilt artifacts through REST/MCP; Git is optional.
- Create shareable previews, publish approved immutable releases without rebuilding, roll back and delete deployments.
- Serve Astro SSG directly through Caddy; run Astro SSR and Elysia workloads in isolated microVMs.
- Support custom domains, wildcard preview DNS, automatic HTTPS and portable backups.
- Support native Linux and Docker distribution; Docker is packaging, not the tenant runtime.

## Architecture

TypeScript control plane, Elysia API, Astro dashboard, SQLite/Drizzle metadata, Caddy gateway, BoxLite native SDK, Bun runtime and compiled executable are the selected architecture; integration and packaging remain subject to M0 acceptance tests. No Next.js, NestJS, Coolify, Dokploy or Kubernetes dependency.

## Project status

Technical validation continues and the M0 gate remains open. The first foundation packages are implemented:

- `packages/domain`: immutable deployment-preparation state machine for source and artifact input kinds, with explicit failure and cancellation outcomes.
- `packages/storage`: local SQLite metadata through Bun SQLite and Drizzle, checksummed migrations, append-only transition audit rows, revision-guarded writes and a durable preparation-job queue with FIFO claims, time-bounded lease tokens, renewal, cancellation and expired-lease recovery.
- `packages/sandbox`: typed `SandboxRuntime` contract, typed errors and structural create-spec validation; it has no adapter, so it provides no isolation or enforcement.
- `packages/artifacts`: bounded static artifact manifests, deterministic release digests, and streamed file integrity checks; it does not store or serve files yet.

Job execution by a runner, artifact upload, preview routing, publish/rollback/delete, the REST/MCP API, dashboard, runtime isolation and gateway integration are not implemented. No API, runtime or environment acceptance is provided by this foundation.

## Local development

Bun 1.4.5 is pinned as the package manager. From the repository root:

```sh
bun install
bun run typecheck
bun run test
```

The root package defines only the `typecheck` and `test` scripts; `test` runs the domain, storage, sandbox and artifacts package suites.

- [Architecture](docs/architecture.md)
- [Deployment lifecycle](docs/deployment-lifecycle.md)
- [Runtime contract](docs/runtime-interface.md)
- [Requirements](docs/requirements.md)
- [Threat model](docs/threat-model.md)
- [Roadmap](ROADMAP.md)
- [Agent instructions](AGENTS.md)
