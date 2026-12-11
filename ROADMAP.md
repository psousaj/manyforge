# Roadmap

Milestone identifiers below are planning groups, not release promises. Native GitHub milestones can be created separately when supported.

| Group | Outcome | Gate |
|---|---|---|
| M0 | Technical validation | Bun/Node, BoxLite, KVM, Docker packaging, Astro SSR proof |
| M1 | Core foundation | Typed configuration, SQLite migrations, state machine, runtime boundary |
| M2 | Static hosting | Artifact ingestion, isolated build, preview, publish, rollback, deletion |
| M3 | Agent interface | Authenticated REST, MCP, SDK, jobs, logs |
| M4 | Dynamic hosting | Astro SSR and Elysia in isolated microVMs |
| M5 | Domains | Ownership verification, routing, TLS, reconciliation |
| M6 | Distribution | Linux/systemd and OCI, doctor, backup/restore, migration |
| M7 | Optimization | Quotas, garbage collection, scale-to-zero |
| M8 | Optional backend services | Database and object storage provisioning only when justified |

M0 precedes production runtime implementation. Threat model and security invariants apply throughout; quotas, authorization and essential cleanup are mandatory before public exposure, not deferred to M7. Validate a single-node static vertical slice first. No distributed scheduler, Kubernetes or general-purpose BaaS in MVP.
