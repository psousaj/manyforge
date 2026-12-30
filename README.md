# ManyForge

**Build. Isolate. Deploy.**

Agent-first, self-hosted application hosting engine for Astro and Elysia applications and compiled Linux x86-64 HTTP servers, with artifact-first deployments and microVM isolation.

## Goals

- Upload source or prebuilt artifacts through REST/MCP; Git is optional.
- Create shareable previews, publish approved immutable releases without rebuilding, roll back and delete deployments.
- Serve Astro SSG directly through Caddy; run Astro SSR and Elysia workloads in isolated microVMs.
- Support custom domains, wildcard preview DNS, automatic HTTPS and portable backups.
- Support native Linux and Docker distribution; Docker is packaging, not the tenant runtime.

## Architecture

TypeScript control plane, Elysia API, Vue + Vite operator dashboard (served by ManyForge at `/dashboard/` on the management host; see [ADR 0001](docs/adr/0001-agent-first.md) and [Docker deployment](docs/deploy-docker.md#the-operator-dashboard)), SQLite/Drizzle metadata, Caddy gateway, BoxLite native SDK, Bun runtime and compiled executable are the selected architecture; integration and packaging remain subject to M0 acceptance tests. No Next.js, NestJS, Coolify, Dokploy or Kubernetes dependency.

## Project status

Technical validation continues and the M0 gate remains open. The first foundation packages are implemented:

- `packages/domain`: immutable deployment-preparation state machine for source and artifact input kinds, with explicit failure and cancellation outcomes.
- `packages/storage`: local SQLite metadata through Bun SQLite and Drizzle, checksummed migrations, append-only transition audit rows, hashed-id preview records with explicit bounded expiry, revision-guarded writes and a durable preparation-job queue with FIFO claims, time-bounded lease tokens, renewal, cancellation and expired-lease recovery.
- `packages/sandbox`: typed `SandboxRuntime` contract, typed errors and structural create-spec validation; it enforces nothing by itself.
- `packages/boxlite-runtime`: the BoxLite adapter for that contract (hardware-isolated microVMs, default-deny egress, startup reconciliation); see [Runtime contract](docs/runtime-interface.md). Its KVM suite is opt-in: `bun run test:boxlite`.
- `packages/hosting`: the hosting supervisor for dynamic artifacts (instances in microVMs, health-gated rollouts, restarts, reconciliation, redacted logs; [docs/hosting.md](docs/hosting.md)). Not yet wired into the server.
- `packages/secrets`: AES-256-GCM sealing shared by ManyForge Auth and per-project environment values.
- `packages/artifacts`: bounded static artifact manifests, deterministic release digests, streamed file integrity checks, and a private filesystem artifact store (or, opt-in, an S3-compatible object store with a verified local cache, ADR 0011). The store validates each file against the manifest as it is streamed into private staging and publishes the complete artifact to the store with one atomic rename. It is an operator-owned local directory, not a served or deployed release. It also defines the runtime descriptor (`.manyforge/runtime.json`) and the built-in runtime catalog of dynamic artifacts, validated while an upload streams ([ADR 0012](docs/adr/0012-dynamic-artifact-hosting-mode.md); nothing executes them yet).
- `packages/gateway`: a Bun `fetch(Request) => Response` handler that serves one stored artifact per `{previewId}.preview.<base domain>` from its verified manifest only, behind a signed token and host-only cookie, plus a public production handler that serves a project's live release (resolved per request from the `ReleaseStore` production pointer) at `prj-<uuid>.<site base domain>`. Neither has a listener, TLS or Caddy configuration of its own; `packages/server` mounts them. `packages/storage` also holds the append-only release history and production pointer behind `publish`/`rollback`, which never rebuild an artifact.

- `packages/server`: the Elysia management REST API for the static artifact-only mode ([API](docs/api.md)) and the single process entry point, which routes management, preview and production-site traffic by Host over one `Bun.serve`. Bearer tokens are stored hashed and scoped to a project or to admin.

- `packages/sdk`: the agent-side TypeScript client (`createClient`) for the REST API, including streaming upload of a local compiled `dist/` (regular files only, bounded, symlinks refused) and typed errors carrying the API error code.
- `packages/mcp`: a stdio MCP server on top of the SDK (`create_project`, `upload_artifact`, `deploy_preview`, `get_releases`, `publish`, `rollback`, `delete_preview`). It runs on the agent's machine and only calls the REST API. See [MCP and SDK](docs/mcp.md). The server also exposes a remote MCP endpoint (`/mcp`) with its own OAuth authorization server and public online docs (`/docs`): see [ADR 0010](docs/adr/0010-remote-mcp-and-oauth-authorization-server.md).

Job execution by a runner, source builds, public preview and production exposure, deletion and garbage collection and runtime isolation are not implemented. The operator dashboard is implemented and ships inside the compiled executable and the Docker image. TLS in front of the listener through Caddy (generated configuration, on-demand certificates approved by a loopback `ask`) is implemented and was exercised against the real Caddy v2.11.9 on loopback with its internal CA only (`bun run test:caddy`; the command, versions and result are recorded in [TLS and Caddy](docs/tls.md#recorded-run)); no real CA, DNS or public deployment has been exercised. Customer exposure remains unapproved (ADR 0007), and no runtime or environment acceptance is provided by this foundation.

Pending, not configured or provisioned: the operator approved a PostgreSQL platform server used only to provision per-project tenant databases (control-plane state stays in SQLite + Drizzle), plus Better Auth login per project, to be ordered after deploy and preview work. An ADR will record that decision before implementation. The preview target approved for later work is `{deployment-id}.preview.<domain>`, a per-deployment wildcard on an origin separate from management; see [Deployment lifecycle](docs/deployment-lifecycle.md).

## Local development

Bun 1.4.5 is pinned as the package manager. From the repository root:

```sh
bun install
bun run typecheck
bun run test
```

The root package defines only the `typecheck` and `test` scripts; `test` runs the domain, storage, sandbox, artifacts, gateway, server, sdk and mcp package suites.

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

If your only certificate is a single-level wildcard (for example Cloudflare Universal SSL), use the opt-in flat host layout instead of the two base domains: `MANYFORGE_HOST_LAYOUT=flat` and one `MANYFORGE_BASE_DOMAIN`, so sites are `prj-<uuid>.<base>`, previews `pv-<hex>.<base>` and management one label under it. See [REST API](docs/api.md#flat-host-layout) and the [Cloudflare Tunnel + Nginx Proxy Manager recipe](docs/deploy-docker.md#flat-host-layout-cloudflare-tunnel--nginx-proxy-manager); read the cookie-scope consequences in the [threat model](docs/threat-model.md) first.

On the first start it prints one admin token to stdout; save it, it is not stored. Use it with `POST /v1/projects` to create a project and its token. `MANYFORGE_MODE=disabled` keeps serving and rollback but refuses new artifacts, previews and publishes. TLS is external: put Caddy in front, using the Caddyfile that `bun run --cwd packages/server caddyfile` generates from the same environment ([TLS and Caddy](docs/tls.md), including what a real server still needs). The socket is plain HTTP and binds to loopback unless you set `MANYFORGE_LISTEN_ADDRESS` (it must stay loopback when TLS is configured); do not expose it to customers before the owner approves exposure.

### Using it from an agent (MCP)

The MCP server runs where the agent runs and needs only the management URL and a token (details, tool list and the upload confinement, which defaults to the directory the server is started in, in [MCP and SDK](docs/mcp.md)). opencode (`opencode.json`):

```json
{
  "mcp": {
    "manyforge": {
      "type": "local",
      "command": ["bun", "run", "/abs/path/to/manyforge/packages/mcp/src/main.ts"],
      "environment": { "MANYFORGE_URL": "https://manage.example.net", "MANYFORGE_TOKEN": "{env:MANYFORGE_TOKEN}" }
    }
  }
}
```

Claude Code (`.mcp.json`): `{"mcpServers": {"manyforge": {"command": "bun", "args": ["run", "/abs/path/to/manyforge/packages/mcp/src/main.ts"], "env": {"MANYFORGE_URL": "https://manage.example.net", "MANYFORGE_TOKEN": "${MANYFORGE_TOKEN}"}}}}`.

- [MCP and SDK](docs/mcp.md)
- [REST API](docs/api.md)
- [Architecture](docs/architecture.md)
- [Deployment lifecycle](docs/deployment-lifecycle.md)
- [Runtime contract](docs/runtime-interface.md)
- [Requirements](docs/requirements.md)
- [Threat model](docs/threat-model.md)
- [Roadmap](ROADMAP.md)
- [Agent instructions](AGENTS.md)
