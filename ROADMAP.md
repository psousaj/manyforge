# Roadmap

Milestone identifiers below are planning groups, not release promises. Native GitHub milestones can be created separately when supported.

| Group | Outcome | Gate |
|---|---|---|
| M0 | Technical validation | Selected Bun + native BoxLite SDK + compiled executable, KVM, Docker packaging, Astro SSR proof |
| M1 | Core foundation | Typed configuration, SQLite migrations, state machine, runtime boundary |
| M2 | Static hosting | Artifact ingestion, isolated build, preview, publish, rollback, deletion |
| M3 | Agent interface | Authenticated REST, MCP, SDK, jobs, logs |
| M4 | Dynamic hosting | Astro SSR and Elysia in isolated microVMs |
| M5 | Domains | Ownership verification, routing, TLS, reconciliation |
| M6 | Distribution | Linux/systemd and OCI, doctor, backup/restore, migration |
| M7 | Optimization | Quotas, garbage collection, scale-to-zero |
| M8 | Optional backend services | Database and object storage provisioning only when justified |

M0 precedes production runtime implementation. Threat model and security invariants apply throughout; quotas, authorization and essential cleanup are mandatory before public exposure, not deferred to M7. Validate a single-node static vertical slice first. No distributed scheduler, Kubernetes or general-purpose BaaS in MVP.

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
