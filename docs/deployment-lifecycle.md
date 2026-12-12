# Deployment lifecycle

`packages/domain` implements the deployment-preparation state machine and `packages/storage` persists its state, plus a durable preparation job per deployment, in local SQLite. The foundation ends at preparation and durable job records; job execution by a runner, preview serving, publish, rollback and deletion are not implemented. This page records the implemented foundation; the remaining lifecycle is planned in [Requirements](requirements.md) and [Roadmap](../ROADMAP.md).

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
- `preparation_jobs`: `seq` (autoincrement, FIFO order), `deployment_id` (unique, foreign key to `deployments`, restricted delete), `state` (`queued`, `leased`, `succeeded`, `failed` or `cancelled`), `enqueued_at`, `attempts`, `lease_token` (`mf1.<seq>.<attempts>.<nonce>`), `leased_at`, `lease_expires_at`, `finished_at`, `failure_reason`, `cancelled_while_leased`; checks mirror the lease, terminal, token and bound invariants below, partial indexes order queued rows and index lease expiry, and an update trigger rejects terminal rewrites and changes to job identity or decreasing `attempts`.
- `schema_migrations`: `id`, `checksum`.

`during` is set only for `failed` and `cancelled` deployments, recording the preparation stage in which they stopped; `failure_reason` is set only for `failed`. `revision` equals the number of persisted transitions and is the optimistic-concurrency token. `applyEvent` validates the event with the domain state machine and writes the deployment row and transition row in one immediate transaction; stale revisions and invalid transitions write nothing.

Idempotency is scoped to `(project_id, idempotency_key)`. A replay with the same key and input kind returns the stored deployment in its current state; the same key with a different kind is an `idempotency_conflict`. No other input participates in idempotency, and keys are 1–200 Unicode code points with no NUL and no unpaired surrogate.

`get` reads the deployment row and its transitions inside one deferred SQLite read transaction, so both come from the same snapshot even when another connection commits between the two reads.

## Durable preparation jobs

`PreparationJobStore` records at most one job per deployment and never a second: `deployment_id` is unique, and re-enqueueing returns the existing job in its current state, including terminal ones. A new job is accepted only while the deployment is `queued`; enqueue reads the deployment's status, but the store never writes deployment or transition rows. `attempts` counts leases granted; no attempt limit is enforced and no retry is scheduled.

Order is FIFO by enqueue sequence (`seq`), not by clock, and a recovered job keeps its original position. The store reads one trusted, injectable epoch-millisecond `clock` (default `Date.now`) once per mutating operation, inside its write transaction after the lock is held, so callers cannot supply times; a lease is valid while `now < leaseExpiresAt` and a backwards clock step can lengthen it.

`claimNext` grants an exclusive lease on the oldest queued job, or returns nothing when none is queued. Selection and update run in one immediate transaction guarded by `state = 'queued'` and the observed `attempts`, so two worker connections cannot lease the same job, and `attempts` increments on every grant. An expired lease is not reclaimed by a claim; `recoverExpired` must return it to the queue first. A lease is bounded to 1–86,400,000 ms (24 hours); a `CHECK` rejects an inconsistent or longer lease. Each claim returns an opaque bearer `leaseToken` of the form `mf1.<sequence>.<attempts>.<nonce>`, binding it to the job and the persisted claim number. Migration 0001 enforces that shape, so a token from an earlier claim cannot equal the current one even if the nonce source restarts and repeats; the nonce is 1–64 characters of `[A-Za-z0-9_-]` and the whole token is at most 128 characters. `get` never returns the token, and `renewLease` moves the expiry to `now + leaseMs` only for the current token holder before expiry.

`complete` finishes the job as `succeeded` or `failed` only for the current, unexpired lease token. A failed outcome carries a reason of 1–1000 well-formed Unicode code points without NUL and schedules nothing. `cancel` records cancellation of a queued or leased job and revokes any held lease immediately, so the worker's later `renewLease` or `complete` is rejected; `whileLeased` records that a worker may still have work in flight, which the store does not stop. Cancelling an already-cancelled job is a no-op (`changed: false`), a `succeeded` or `failed` job is rejected with `already_finished`, and an unknown deployment with `job_not_found`. `recoverExpired` returns every lease with `leaseExpiresAt <= now` to the queue, revoking its token and keeping its attempts, and is the only path that recovers an orphaned claim.

Malformed arguments (bad duration, token or reason) and an invalid clock reading or nonce throw `RangeError`; unknown jobs, state conflicts and stale or expired leases return typed results and write nothing. `succeeded`, `failed` and `cancelled` are terminal and immutable. The store records job state only: it does not run work, advance the deployment state machine, apply retry or scheduling policy, or prevent a recovered or cancelled worker from having already produced side effects; callers decide what to do with `attempts` and each outcome.

## Artifact store

`packages/artifacts` provides `openArtifactStore({ root, limits })`, a filesystem store for verified static artifacts. It is implemented in the working tree and is not yet wired to HTTP, the job runner, previews or Caddy; nothing is deployed or served by it.

- `root` is an operator-owned, private directory. It must be an existing real directory (not a symlink, with no symlinked ancestors), owned by the current user and not group- or world-writable. Relative, unnormalized, symlinked or file roots are rejected. The store does not defend against another local writer inside `root`.
- Layout: `.staging/<uuid>/` for in-progress commits; `artifacts/<projectId>/<digest>/manifest.json` for internal metadata; `artifacts/<projectId>/<digest>/serve/<paths>` as the only subtree intended for serving. Directories are created `0700` and files `0600`.
- `commit` validates the manifest first, then accepts files one at a time from a byte-chunk stream. Each file must match a manifest path exactly; unexpected, duplicate or missing files are rejected. Each file is written with `O_EXCL|O_NOFOLLOW`, and its declared size and SHA-256 are enforced while streaming, so an oversize chunk is refused before it is written. Each chunk is copied before it is hashed and written, so later mutation by the producer cannot change the stored bytes. Cancellation is checked between chunks and once more immediately before the final `rename`; a rename that has already been submitted is not undone.
- Before any staging is created, the longest entry's absolute staging and final paths must fit Linux `PATH_MAX` (UTF-8 bytes plus NUL ≤ 4096); otherwise the commit fails with `path-too-long`. The limit therefore depends on the length of `root`.
- Publication is all-or-nothing: the artifact directory is created in staging and moved to `artifacts/<projectId>/<digest>/` with one `rename`. Until that rename, the artifact is not visible through `lookup`. An identical artifact that already exists is never overwritten; the commit still verifies the supplied bytes and returns `created: false`. A commit removes only its own staging directory. If that removal fails, the commit rejects with `cleanup-failed` (keeping the original error as `cause` and the removal error as `cleanupError`), even for a duplicate commit, and that staging directory is left in place.
- Admission limits gate new uploads only. Stored manifests are read against fixed persisted bounds (10,000 entries, 1,024 path bytes), so tightening admission limits never makes a retained artifact unreadable; `openArtifactStore` throws `TypeError` if admission limits exceed the persisted bounds.
- `lookup(projectId, digest)` checks the stored manifest against its digest, and each served file for presence, regular-file type, size and symlink-free path. It does not re-hash file bytes, which were verified on write.

Known limits:

- Crash residue in `.staging/` is not scanned or removed; recovery is deferred and no destructive scan is performed.
- Only file contents are fsynced, not directories, so the final rename is not claimed to be durable across power loss.
- Staging left behind by a `cleanup-failed` commit is not recovered automatically.
- A source that never yields a chunk cannot be interrupted by the store; the transport layer must bound it.
- Stored files are not readable by a separate serving identity yet; granting that access is a later decision.

## Preview target (approved, not implemented)

The operator approved this target for the preview work, which is not implemented:

- Each preview is served at `{deployment-id}.preview.<domain>`, a per-deployment wildcard host.
- Previews are served from an origin separate from the management interface. Management cookies are host-only.
- Preview access has an expiry.
- This approval makes no authentication or public-availability claim. Customer exposure still requires separate owner approval under [ADR 0007](adr/0007-static-artifact-only-mode.md).
- `/projects/{projectId}` is management and dashboard navigation only. It is not a preview address.

## Planned operational contract

The lifecycle and job records above are the implemented foundation; the remaining execution, routing and release behavior is not implemented. The remaining flow is expected to obey these constraints:

- A retry starts a new attempt with its own logs; earlier attempts and their logs are not mutated.
- Uploads are validated by checksum and manifest. Deployments are created idempotently under `(project_id, idempotency_key)`, and a deployment holds at most one durable preparation job (enqueue is accepted only while it is `queued`); the planned runner that claims and executes jobs while advancing the deployment state is not implemented. Source builds run in a disposable sandbox whose validated output is persisted atomically.
- Production is a project/service pointer to a ready immutable release, not a mutable build state. Publish switches it to the exact approved artifact without rebuilding; rollback selects a retained release.
- Previews use a unique deployment ID and configurable expiry; dynamic releases require health before being exposed. A failed route update reconciles to the previous safe state.
- Intent is persisted before external mutations and reconciled after restart. Logs carry correlation IDs and transitions are audited.
- Deletion removes the preview route and runtime. It is refused while a deployment is active, referenced by a retained rollback release or awaiting reconciliation; an active production release cannot be removed without explicit replacement or unpublish.
- Retained artifacts are reference-counted, active jobs are protected and cleanup is retryable.

## Not implemented

The following lifecycle operations remain unimplemented:

- A worker that claims and executes queued jobs, any retry or attempt-limit policy, and isolated source builds.
- Upload endpoints (REST/MCP) feeding the artifact store, and source upload with its validation.
- Crash recovery and cleanup of `.staging/` residue, and directory-level fsync.
- Preview URLs, routing and expiry.
- Production publish, rollback, deletion, artifact retention and garbage collection.
- Caddy routing, runtime health checks and reconciliation.
- REST/MCP API and dashboard.

The domain model ends at `preview_available`; no production pointer or release record is modelled.
