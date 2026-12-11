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

Planning and technical validation. No production implementation yet.

- [Architecture](docs/architecture.md)
- [Requirements](docs/requirements.md)
- [Threat model](docs/threat-model.md)
- [Roadmap](ROADMAP.md)
- [Agent instructions](AGENTS.md)
