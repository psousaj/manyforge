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
- `packages/storage`: local SQLite metadata through Bun SQLite and Drizzle, checksummed migrations, append-only transition audit rows, hashed-id preview records with explicit bounded expiry, revision-guarded writes and a durable preparation-job queue with FIFO claims, time-bounded lease tokens, renewal, cancellation and expired-lease recovery.
- `packages/sandbox`: typed `SandboxRuntime` contract, typed errors and structural create-spec validation; it has no adapter, so it provides no isolation or enforcement.
- `packages/artifacts`: bounded static artifact manifests, deterministic release digests, streamed file integrity checks, and a private filesystem artifact store. The store validates each file against the manifest as it is streamed into private staging and publishes the complete artifact to the store with one atomic rename. It is an operator-owned local directory, not a served or deployed release.
- `packages/gateway`: a Bun `fetch(Request) => Response` handler that serves one stored artifact per `{previewId}.preview.<base domain>` from its verified manifest only, behind a signed token and host-only cookie, plus a public production handler that serves a project's live release (resolved per request from the `ReleaseStore` production pointer) at `prj-<uuid>.<site base domain>`. Neither has a listener, TLS or Caddy configuration, and neither is exposed to anyone. `packages/storage` also holds the append-only release history and production pointer behind `publish`/`rollback`, which never rebuild an artifact.

Job execution by a runner, REST/MCP upload endpoints, public preview and production exposure, API access to publish/rollback, deletion, the dashboard, runtime isolation and gateway integration are not implemented. No API, runtime or environment acceptance is provided by this foundation.

Pending, not configured or provisioned: the operator approved a PostgreSQL platform server used only to provision per-project tenant databases (control-plane state stays in SQLite + Drizzle), plus Better Auth login per project, to be ordered after deploy and preview work. An ADR will record that decision before implementation. The preview target approved for later work is `{deployment-id}.preview.<domain>`, a per-deployment wildcard on an origin separate from management; see [Deployment lifecycle](docs/deployment-lifecycle.md).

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
