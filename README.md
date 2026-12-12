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
- `packages/gateway`: a Bun `fetch(Request) => Response` handler that serves one stored artifact per `{previewId}.preview.<base domain>` from its verified manifest only, behind a signed token and host-only cookie, plus a public production handler that serves a project's live release (resolved per request from the `ReleaseStore` production pointer) at `prj-<uuid>.<site base domain>`. Neither has a listener, TLS or Caddy configuration of its own; `packages/server` mounts them. `packages/storage` also holds the append-only release history and production pointer behind `publish`/`rollback`, which never rebuild an artifact.

- `packages/server`: the Elysia management REST API for the static artifact-only mode ([API](docs/api.md)) and the single process entry point, which routes management, preview and production-site traffic by Host over one `Bun.serve`. Bearer tokens are stored hashed and scoped to a project or to admin.

Job execution by a runner, MCP, source builds, public preview and production exposure, deletion and garbage collection, the dashboard, runtime isolation, TLS and Caddy integration are not implemented. Customer exposure remains unapproved (ADR 0007), and no runtime or environment acceptance is provided by this foundation.

Pending, not configured or provisioned: the operator approved a PostgreSQL platform server used only to provision per-project tenant databases (control-plane state stays in SQLite + Drizzle), plus Better Auth login per project, to be ordered after deploy and preview work. An ADR will record that decision before implementation. The preview target approved for later work is `{deployment-id}.preview.<domain>`, a per-deployment wildcard on an origin separate from management; see [Deployment lifecycle](docs/deployment-lifecycle.md).

## Local development

Bun 1.4.5 is pinned as the package manager. From the repository root:

```sh
bun install
bun run typecheck
bun run test
```

The root package defines only the `typecheck` and `test` scripts; `test` runs the domain, storage, sandbox, artifacts, gateway and server package suites.

### Running (static artifact-only mode)

The server needs no Docker or KVM. Every setting is required except the bind address, which defaults to `127.0.0.1` (details in [REST API](docs/api.md#process-and-routing)):

```sh
mkdir -m 700 /var/lib/manyforge   # existing, owned by you, mode 0700
export MANYFORGE_MODE=static-artifact-only
export MANYFORGE_DATA_ROOT=/var/lib/manyforge
export MANYFORGE_MANAGEMENT_HOST=manage.example.net
export MANYFORGE_PREVIEW_BASE_DOMAIN=previews.example.org   # a dedicated domain, separate from management and sites
export MANYFORGE_SITE_BASE_DOMAIN=sites.example.net
export MANYFORGE_PREVIEW_SECRET=$(openssl rand -hex 32)
export MANYFORGE_LISTEN_PORT=8080
bun run packages/server/src/main.ts
```

On the first start it prints one admin token to stdout; save it, it is not stored. Use it with `POST /v1/projects` to create a project and its token. `MANYFORGE_MODE=disabled` keeps serving and rollback but refuses new artifacts, previews and publishes. TLS is external: put a reverse proxy in front for `https://` and wildcard hosts. The socket is plain HTTP and binds to loopback unless you set `MANYFORGE_LISTEN_ADDRESS`; do not expose it to customers before the owner approves exposure.

- [Architecture](docs/architecture.md)
- [Deployment lifecycle](docs/deployment-lifecycle.md)
- [Runtime contract](docs/runtime-interface.md)
- [Requirements](docs/requirements.md)
- [Threat model](docs/threat-model.md)
- [Roadmap](ROADMAP.md)
- [Agent instructions](AGENTS.md)
