# ADR 0005 — Control-plane runtime
Status: Accepted (2026-12-10). Implementation validation pending.

Decision: Bun + native BoxLite SDK + executable compiled with `bun build --compile`. Use Elysia and TypeScript; do not implement parallel Node, CLI or REST runtime adapters. Package Caddy, BoxLite shim and native assets alongside the executable where required; a single physical file is not a requirement.

Rationale: Bun supports Node-API and native addon embedding; upstream BoxLite issue #434 provides third-party evidence of Bun execution, not proof of compiled packaging. The project owner selected this target after desk research.

Gate: issue #1 must verify pinned versions, lifecycle, native addon loading, clean-host compiled execution without installed Bun/Node, helper assets, recovery and cleanup. Issue #2 validates Docker/KVM independently. No tests have been run by ManyForge yet. Revisit this decision only if reproducible blockers warrant a superseding ADR. Node/tsup, CLI and private REST remain contingency options, not planned implementations.
