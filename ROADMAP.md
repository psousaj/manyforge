# Roadmap

Milestone identifiers below are planning groups, not release promises. Native GitHub milestones can be created separately when supported.

| Group | Outcome | Gate |
|---|---|---|
| M0 | Technical validation | Selected Bun + native BoxLite SDK + compiled executable, KVM, Docker packaging, Astro SSR proof |
| M1 | Core foundation | Typed configuration, SQLite migrations, state machine, runtime boundary |
| M2 | Static hosting | Artifact ingestion, isolated build, preview, publish, rollback, deletion |
| M3 | Agent interface | Authenticated REST, MCP, SDK, jobs, logs |
| M4 | Dynamic hosting | Astro SSR and Elysia in isolated microVMs; compiled Linux x86-64 HTTP servers (#29, post-v1) |
| M5 | Domains | Ownership verification, routing, TLS, reconciliation |
| M6 | Distribution | Linux/systemd and OCI, doctor, backup/restore, migration |
| M7 | Optimization | Quotas, garbage collection, scale-to-zero |
| M8 | Optional backend services | Database and object storage provisioning only when justified |

M0 precedes production runtime implementation. Threat model and security invariants apply throughout; quotas, authorization and essential cleanup are mandatory before public exposure, not deferred to M7. Validate a single-node static vertical slice first. No distributed scheduler or Kubernetes in MVP. Project Auth and Data (ADR 0008) are pulled forward from #20 by owner decision; other backend services stay demand-driven.

## Execution queue and dependency map

GitHub `blocked_by` links add no constraints to this map; the issue bodies are the source of the recorded constraints. The sections below separate those constraints from the engineering order inferred from them. They guide the queue; they do not replace issue acceptance criteria or close any issue.

### Recorded constraints

- #1–#4 (M0) declare no issue dependencies. They form one validation gate: passing some does not close the gate, and every M0 acceptance criterion remains required.
- #1 starts the queue by owner direction. It establishes the pinned SDK and compiled-executable probe baseline.
- #2–#4 have no formal issue-level dependencies on #1 or each other. They rely on the same usable-KVM environment; #3 and #4 reuse practical probe abstractions and pinned versions, not #1's results.
- #5–#20 declare M0 plus the relevant preceding milestone work in their bodies. The exact issue-level edges below are inferred engineering order, not native GitHub dependencies.
- M0 results and issue evidence remain owned by the M0 issues; no experiment result is assumed here.

### Inferred engineering order

| Issue | Milestone | Inferred prerequisite | Reason |
|---|---|---|---|
| #1 | M0 | Start of queue | Pinned SDK/compiled-executable probe baseline |
| #2 | M0 | No formal issue dependency; usable KVM | Docker/KVM readiness |
| #3 | M0 | No formal issue dependency; usable KVM and shared probe abstractions/versions | Networking and resource-isolation readiness |
| #4 | M0 | No formal issue dependency; usable KVM and shared probe abstractions/versions | Representative Astro/Elysia workload readiness |
| #5 | M1 | #1–#4 accepted | Bootstrap the Bun TypeScript monorepo and CI, only after the full M0 gate |
| #6 | M1 | #5 | SQLite/Drizzle metadata and state machine |
| #7 | M1 | #5 | Typed BoxLite runtime adapter |
| #8 | M2 | #6, #7 | Secure artifact ingestion and isolated Astro SSG pipeline |
| #9 | M2 | #8 | Caddy static hosting and preview routing; preview serving does not require publish |
| #10 | M2 | #8, #9 | Publish, rollback and deletion while protecting the live release |
| #11 | M3 | #5–#10 | Authenticated REST API and durable asynchronous jobs |
| #12 | M3 | #11 | MCP tools and TypeScript SDK on the #11 API and shared services |
| #13 | M3 | #11 | Optional dashboard consuming the #11 API; it does not require #12 |
| #14 | M4 | #7, #8–#11 | Dynamic hosting on the typed runtime adapter and the deployment lifecycle |
| #15 | M5 | #9, #10; #14 for dynamic upstreams | Domain ownership and TLS on the gateway lifecycle; dynamic sites also need #14. Code, API, MCP and docs landed ([ADR 0013](docs/adr/0013-custom-domains.md)); **open**: the real Cloudflare for SaaS setup and an end-to-end run with a real domain |
| #16 | M6 | M0 findings; #14 | Native Linux and OCI distribution of the validated runtime |
| #17 | M6 | #6, #10, #16 | Backup/restore and migration over durable state and both distribution modes |
| #18 | M7 | M0 #3 baselines; #10 retention | Advanced quotas and garbage collection extending baseline limits; runtime quota work follows #14 |
| #19 | M7 | #14 | On-demand activation and scale-to-zero on the dynamic lifecycle; coordinate with #18 for quotas and health gates |
| #20 | M8 | Auth/Data: after #11–#12 (ADR 0008); object storage: measured demand only | ManyForge Auth then Data are committed per ADR 0008; object storage stays an evaluation |

For M4–M8 these edges are guidance, not a freeze: discovery and design may run earlier, but implementation that mutates shared state or depends on unvalidated runtime behavior waits for its prerequisite. Baseline resource limits, authorization and cleanup remain mandatory before any public exposure regardless of #18's advanced quota work. M8/#20 is an evaluation trigger, not a committed release.

### Release gates

| Release | Required issues | Not gating |
|---|---|---|
| v0.1.0 | #1–#4, #5–#11, minimal MCP/SDK surface from #12 | #13 dashboard; full #12 feature set |
| v0.2.0 | #14 only beyond the v0.1.0 gate | Full #12 feature set; #15 domains/TLS |
| v0.3.0 | #15, #16, #17 and independently validated AGENTS.md production controls | #18 advanced quotas/GC |
| v0.4.0 | #18, #19 | #20 optional services |
| v0.5.0 (demand-dependent) | #20 evaluation only when measured demand warrants it | A committed release; M8 is not a guaranteed deliverable |

Gates through v0.4.0 are cumulative: each release also requires all earlier gates. Passing #15–#17 is necessary but not sufficient for v0.3.0: isolation, authorization, quotas, artifact safety, routing and cleanup, rollback, durable recovery, backup/restore and monitoring must also be evidenced, as required by AGENTS.md.

## Release targets and commercial priority

Planning estimates from active kickoff, assuming AI-assisted development and 3–4 hours/day of human supervision. Not guaranteed deadlines; acceptance evidence overrides the calendar.

| Release | Target | Deliverable |
|---|---|---|
| v0.1.0 | Days 7–12 | Static vertical slice: isolated builds, previews, publish/rollback/delete, minimal authenticated REST/MCP |
| v0.2.0 | Days 12–20 | Astro SSR and Elysia dynamic hosting |
| v0.3.0 | Days 25–40 | First-customer production candidate: domains/TLS, safety, native/OCI distribution, backup/restore |
| v0.4.0 | Days 35–50 | On-demand activation and advanced resource optimization |
| v0.5.0 | Days 45–60 | Optional backend services, demand-driven |

First functional demo target: approximately one week. First safely hosted paying customer target: approximately one month, contingent on passing the production gates. M3 minimal REST/MCP is pulled forward into the static vertical slice; dashboard polish can follow. M0 remains mandatory. Main schedule risks are compiled native SDK packaging, Docker/KVM and network isolation; scale-to-zero is explicitly deferred. See AGENTS.md for execution rules and release gates.

### Narrowed static artifact-only MVP (ADR 0007)

The owner has approved an optional first deliverable that does not need KVM: accept pre-compiled Astro static artifacts only, validate and serve previews, publish the exact immutable digest, and roll back. Source builds, Astro SSR, Elysia and host execution are excluded in this mode. This is a narrowed first deliverable. It is not #8, not M0 success, and not the full v0.1.0 gate. Customer exposure is not approved. M0 remains mandatory before BoxLite, runtime, source builds or dynamic hosting. Details and validation are in [ADR 0007](docs/adr/0007-static-artifact-only-mode.md).
