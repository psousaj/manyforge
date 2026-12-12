# Deployment lifecycle

`packages/domain` implements the deployment-preparation state machine and `packages/storage` persists its state in local SQLite. The foundation ends at preparation; job execution, preview serving, publish, rollback and deletion are not implemented. This page records the implemented foundation; the remaining lifecycle is planned in [Requirements](requirements.md) and [Roadmap](../ROADMAP.md).

## Preparation state machine

Source deployments follow:

```text
received -> validating -> queued -> building -> ready -> preview_available
```

Artifact deployments follow:

```text
received -> validating -> queued -> ready -> preview_available
```

| Event                | From         | To                  | Applies to       |
| -------------------- | ------------ | ------------------- | ---------------- |
| `validation_started` | `received`   | `validating`        | source, artifact |
| `validation_passed`  | `validating` | `queued`            | source, artifact |
| `build_started`      | `queued`     | `building`          | source only      |
| `build_succeeded`    | `building`   | `ready`             | source only      |
| `artifact_accepted`  | `queued`     | `ready`             | artifact only    |
| `preview_available`  | `ready`      | `preview_available` | source, artifact |

`failed` and `cancelled` are terminal and reachable only from `received`, `validating`, `queued` or `building`; `ready` and `preview_available` cannot fail or be cancelled. No events are accepted after `preview_available`. Invalid, out-of-order, build-mismatched and terminal events return typed errors without changing state, and every accepted transition appends an immutable `from`, `to`, `event` and `at` entry.

`preview_available` is the final preparation state. It does not create or route a preview.

## Persisted metadata

`openStorage(path)` opens or creates a local SQLite database (`:memory:` or a caller-owned path), enables foreign-key enforcement and applies pending migrations. File databases use WAL and `synchronous = FULL`. Migrations run on open; there is no separate migration CLI, remote database or service endpoint.

Migrations are explicit ordered SQL with SHA-256 checksums recorded in `schema_migrations`. A modified applied migration, an applied migration unknown to the build, or an applied history that is not a prefix of the known order is rejected, and a failing migration rolls back completely.

- `projects`: `id`, `created_at`.
- `deployments`: `id`, `project_id` (foreign key to `projects`, restricted delete), `idempotency_key`, `kind` (`source` or `artifact`), `status`, `during`, `failure_reason`, `revision`, `created_at`, `updated_at`; unique `(project_id, idempotency_key)`.
- `deployment_transitions`: `deployment_id`, `seq` (1-based), `from_status`, `to_status`, `event`, `at`; primary key `(deployment_id, seq)`; triggers reject `INSERT OR REPLACE`, `UPDATE` and `DELETE`.
- `schema_migrations`: `id`, `checksum`.

`during` is set only for `failed` and `cancelled` deployments, recording the preparation stage in which they stopped; `failure_reason` is set only for `failed`. `revision` equals the number of persisted transitions and is the optimistic-concurrency token. `applyEvent` validates the event with the domain state machine and writes the deployment row and transition row in one immediate transaction; stale revisions and invalid transitions write nothing.

Idempotency is scoped to `(project_id, idempotency_key)`. A replay with the same key and input kind returns the stored deployment in its current state; the same key with a different kind is an `idempotency_conflict`. No other input participates in idempotency, and keys are 1–200 Unicode code points with no NUL and no unpaired surrogate.

`get` reads the deployment row and its transitions inside one deferred SQLite read transaction, so both come from the same snapshot even when another connection commits between the two reads.

## Planned operational contract

The lifecycle above is the implemented foundation. The remaining flow is expected to obey these constraints; none are implemented yet:

- A retry starts a new attempt with its own logs; earlier attempts and their logs are not mutated.
- Uploads are validated by checksum and manifest; jobs are allocated under an idempotency key, and source builds run in a disposable sandbox whose validated output is persisted atomically.
- Production is a project/service pointer to a ready immutable release, not a mutable build state. Publish switches it to the exact approved artifact without rebuilding; rollback selects a retained release.
- Previews use a unique deployment ID and configurable expiry; dynamic releases require health before being exposed. A failed route update reconciles to the previous safe state.
- Intent is persisted before external mutations and reconciled after restart. Logs carry correlation IDs and transitions are audited.
- Deletion removes the preview route and runtime. It is refused while a deployment is active, referenced by a retained rollback release or awaiting reconciliation; an active production release cannot be removed without explicit replacement or unpublish.
- Retained artifacts are reference-counted, active jobs are protected and cleanup is retryable.

## Not implemented

The following lifecycle operations are not present in `packages/domain` or `packages/storage`:

- Job allocation, queue processing and isolated source builds.
- Upload, checksum and manifest validation, and artifact storage.
- Preview URLs, routing and expiry.
- Production publish, rollback, deletion, artifact retention and garbage collection.
- Caddy routing, runtime health checks and reconciliation.
- REST/MCP API and dashboard.

The domain model ends at `preview_available`; no production pointer or release record is modelled.
