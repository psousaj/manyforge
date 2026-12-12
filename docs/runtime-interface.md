# Runtime contract

`packages/sandbox` (`@manyforge/sandbox`) implements the internal typed contract: types, typed errors and pure structural validation. It contains no adapter: no BoxLite, shell, Docker, fake or fallback implementation exists. It therefore provides no isolation or enforcement, and runtime adapters remain proposed and gated on M0 acceptance. This is neither issue #7 nor M1 acceptance.

The `SandboxRuntime` interface exposes `capabilities()`, `create(spec)`, `start(id)`, `stop(id)`, `destroy(id)`, `exec(id, argv, options)`, `copyIn`/`copyOut`, `exposePort`, `inspect`/`list` and `stats`. Create accepts an immutable image/artifact reference, a resource budget, network policy, scoped volume mounts and lifecycle policy. Return stable runtime IDs and private endpoints. `exec` takes an argv array with mandatory `timeoutMs` and `maxOutputBytes`; `copyIn`/`copyOut` require `maxBytes`; `exposePort` returns a private endpoint. Stop and destroy are idempotent. Values are passed as structured data, never interpolated into a shell string. Build and dynamic adapters share the interface but have distinct security policies. Reconcile actual instances against durable desired state after crash; orphan handling is bounded and audited.

## Create spec

- `purpose`: `build` or `runtime`.
- `owner`: `projectId` and `deploymentId`, linking the instance to durable desired state for reconciliation.
- `source`: an OCI image reference pinned by `@sha256:` digest, or an artifact ID plus its `sha256`.
- `resources`: `cpuCount`, `memoryMiB`, `diskMiB` and `maxLifetimeSeconds`, all positive integers with no defaults.
- `network`: intent only, `none` or `allowlist` with host and port destinations.
- `volumes`: project-scoped mounts with `volumeId`, a safe unique absolute `mountPath` and an explicit `readOnly` boolean.

## Failures and capabilities

`SandboxError` has exhaustive codes: `unsupported_capability`, `invalid_spec`, `capacity_exhausted`, `timeout`, `unavailable_runtime`, `conflict` and `not_found`. Messages are built from typed fields only and never echo tenant-controlled values. Declared capabilities are `exec`, `copy_in`, `copy_out`, `expose_port`, `stats`, `volumes`, `network_none` and `network_allowlist`. `assertSupportedSpec` fails with `unsupported_capability` when an adapter does not report a capability the spec needs, instead of silently weakening the spec.

## Validation is not enforcement

`validateSandboxSpec` and `assertValidSandboxSpec` check structural invariants only: digest and identifier form, positive integer bounds, allowlist shape, volume project scope, and safe unique absolute mount paths. They enforce nothing at runtime: resource bounds, network intent and volume scope are declarations that an adapter must enforce or reject, and the contract promises no isolation. The contract sets no policy (no default or maximum resources, approved images or destinations, privilege decisions) and does not choose host paths for `copyIn`/`copyOut`; callers derive them from validated IDs. Reconciliation, orphan handling and audit remain the control plane's responsibility, using `list` and `owner`. An adapter must never fall back to host execution.

## M0 validation

M0 validates the native BoxLite SDK on Bun and the compiled executable, OCI compatibility, KVM access, network isolation, persistence, cleanup and resource overhead. Node may serve as a diagnostic baseline, not a second implementation. Do not claim support before experiments; reopen the architecture decision only on documented blockers.
