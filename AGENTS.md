# AGENTS.md — ManyForge

## Mission and delivery priority

ManyForge is an agent-first, self-hosted hosting engine for Astro and Elysia applications and compiled Linux x86-64 HTTP servers. The immediate business objective is to enable automated website sales through a working end-to-end flow:

Agent -> upload Astro source/artifact -> isolated build (source only) -> preview URL -> customer approval -> publish exact release -> rollback or delete.

Prioritize a usable vertical slice over building a general-purpose PaaS. Static sites must require no dedicated running microVM. Git is optional. The management API and MCP are first-class interfaces; the dashboard is secondary to the initial agent workflow.

## Delivery targets

Estimates assume AI-assisted development and approximately 3–4 hours/day of human supervision. These are planning targets, not guarantees or permission to bypass acceptance gates. Days are elapsed from active project kickoff, not from each release.

- v0.1.0 (days 7–12): functional static MVP, isolated source builds, artifact upload, previews, publish, rollback/delete and minimal authenticated REST/MCP. First demonstration target: approximately one week.
- v0.2.0 (days 12–20): Astro SSR and Elysia dynamic hosting, health-gated routing, environment/secrets and logs.
- v0.3.0 (days 25–40): first-customer production candidate, domain ownership verification, TLS, essential isolation/security, operational recovery, native/OCI installation and tested backup/restore. Target first safely hosted customer within approximately one month, subject to acceptance evidence.
- v0.4.0 (days 35–50): on-demand activation, scale-to-zero, advanced quotas and resource optimization.
- v0.5.0 (days 45–60): optional object storage provisioning, only when justified by actual demand. Project auth and database (ManyForge Auth and Data) were pulled forward by the owner; see docs/adr/0008-project-auth-and-data-baas.md.

See ROADMAP.md and GitHub issues for work breakdown. Do not wait for the full platform to deliver the static vertical slice. Do not claim production readiness from a version number or schedule alone.

## Mandatory architecture

- TypeScript, Bun, Elysia, Bun Workspaces; native ManyForge executable via bun build --compile.
- Native BoxLite SDK for hardware-isolated builds and dynamic workloads; Caddy for static hosting, reverse proxy and TLS; SQLite + Drizzle for control-plane state; filesystem artifact store; Vue + Vite operator dashboard served by ManyForge (ADR 0001).
- Application scope: Astro SSG, Astro SSR, Elysia, and HTTP servers uploaded as a compiled Linux x86-64 program (`bun build --compile`, Go, Rust; ADR 0012 amendment). No Next.js or NestJS.
- Single-node, agent-first, artifact-first, immutable deployments. Publishing must not rebuild an approved artifact.
- Native Linux and Docker OCI distribution. Docker packages ManyForge; it is not the tenant execution runtime. No Docker socket, blanket privileged mode, Kubernetes, Coolify or Dokploy.
- No alternative Node/CLI/REST runtime adapters unless reproducible blockers justify a superseding ADR. Node may be used as a diagnostic baseline only. Caddy, BoxLite shim and native assets may be distributed alongside the compiled executable.
- Scale-to-zero and general-purpose backend services are deferred, except the project Auth and Data BaaS accepted in ADR 0008; mandatory safety controls are not.

## Development workflow

1. Read this file, ROADMAP.md, relevant GitHub issue, docs/requirements.md, docs/architecture.md, docs/threat-model.md and relevant ADRs. Inspect current implementation and tests before proposing changes.
2. Work on one dependency-ready issue at a time. Understand the issue scope and acceptance criteria before implementation. Use the development approach appropriate to the task; SDD and separate specification documents are not required. Resolve ambiguities from repository evidence; ask the owner only for material decisions that cannot safely be inferred.
3. M0 (#1–#4) is a mandatory technical validation gate before production runtime implementation. Use pinned versions and disposable Linux KVM environments. Prove Bun native SDK lifecycle, compiled clean-host execution, required native assets, Docker KVM least privilege, networking, resource isolation and representative Astro/Elysia workloads. A desk-research finding is not a successful experiment.
4. Implement the smallest complete vertical slice meeting the issue criteria. Keep TypeScript strict, interfaces typed, error handling explicit, migrations reproducible and commits scoped. Avoid speculative abstractions, unrelated refactors, duplicate frameworks and production stubs. Test doubles are acceptable only in tests.
5. Run relevant unit, integration and real-environment acceptance tests. Test negative paths, cancellation, cleanup, restart and reconciliation where applicable. Record exact commands, versions, observed results, limitations and unresolved failures. Never fabricate benchmark or test outcomes.
6. Update relevant docs, ADRs and issue evidence. Close issues only when acceptance criteria actually pass; otherwise report the blocker and leave open. Do not silently weaken requirements to meet a date.
7. Proceed to the next dependency-ready issue when authorized to execute the backlog. Do not require repeated approval for routine implementation within the agreed scope; stop for destructive, security-sensitive or materially out-of-scope changes.

## Security and operational gates

Treat tenant source, archives, dependencies, artifacts and requests as untrusted. Never execute tenant code on the host or expose host secrets, runtime administration or Caddy admin API. Do not mutate unrelated infrastructure. Use least privilege and dedicated identities, controlled base images, bounded CPU/RAM/disk/time/concurrency/output, restricted network egress and private management endpoints. Validate extraction against traversal, links, special files and decompression bombs. Enforce per-project authorization, tenant isolation, auditability, secret redaction and protected production deletion.

Before any public preview or customer deployment, validate applicable authentication, isolation, quotas, artifact safety, routing and cleanup. Before production customer onboarding, additionally verify domain ownership/TLS where applicable, durable recovery, rollback, backup/restore and operational monitoring. No customer data or credentials in commits, logs or test fixtures. If KVM or a mandatory capability is unavailable, report a blocker; never substitute host execution or label a mocked run as hardware validation.

## Definition of done and reporting

An issue is done only when its scoped behavior works, acceptance tests pass, security invariants hold, documentation matches implementation and evidence is recorded. Report completed issue(s), commits/PRs, tests and results, remaining risks, next dependency-ready issue and any material schedule impact. Keep estimates current as evidence emerges. Prefer reducing optional scope to compromising security or correctness.
