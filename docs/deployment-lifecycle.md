# Deployment lifecycle

`packages/domain` implements the deployment-preparation state machine and `packages/storage` persists its state, plus a durable preparation job per deployment, in local SQLite. The foundation covers preparation, durable job records, the production pointer with release history, and request-handling cores for previews and production sites; job execution by a runner, public exposure, deletion and garbage collection are not implemented. `packages/server` adds the management REST API and one loopback-by-default listener over these cores ([REST API](api.md)). This page records the implemented foundation; the remaining lifecycle is planned in [Requirements](requirements.md) and [Roadmap](../ROADMAP.md).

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
- `previews` (migration 0002; rebuilt by 0017): `id_hash` (SHA-256 of the preview id, the lookup key; the id itself is never stored in the clear), `preview_id_enc` (migration 0029: the id sealed as an AES-256-GCM envelope, HKDF info `mf-preview-id-v1` over the preview secret, AAD bound to the row's `id_hash`, so the operator dashboard can list previews while a database read shows no preview hostname; `NULL` for a preview created before 0029, in which case the listing falls back to `slug` or reports no id), stable row `id` (the immutable preview generation), optional `slug`, `project_id`, `digest`, `created_at`, `expires_at` and `deleted_at`. A new random id is 12 `[a-z0-9]` characters (about 62 bits); optional readable slugs become the id, but reserved names and 12-character generated-id shapes are refused. Legacy 32-hex ids remain valid as random ids and as slugs, but their historical preview rows permanently reserve that host label to the original project; an ambiguous or cross-project legacy history is quarantined and cannot be claimed. `preview_slug_reservations` permanently binds each slug to its first project, including after deletion or expiry; only that project may reuse it, and reuse inserts a new generation rather than replacing a tombstone. Triggers enforce reservations and permit only one soft deletion while rejecting hard deletion or replacement of a live id. `PreviewStore.create` requires an explicit `ttlMs` and returns the immutable generation; `resolve` returns the latest unexpired, undeleted, unambiguous target; deletion can target that exact generation. Project-scoped deletion ignores expiry, so an expired preview that still approves its digest for `publish` can be revoked. The store does not check that the artifact exists.
- `preview_access_codes` (migration 0017): each 10-character `[a-z0-9]` access code has at least 50 bits of entropy; only its SHA-256 is stored, tied to a preview row and expiring with it. Codes are reusable until expiry. Revocation is an append-only `revoked_at` timestamp; preview deletion/expiry also makes the codes unusable.
- `release_history` (migration 0003): `project_id` (foreign key to `projects`, restricted delete), `seq` (per-project, 1-based), `digest`, `action` (`publish` or `rollback`), `at` (epoch ms), `previous_digest`; primary key `(project_id, seq)`. Triggers reject `UPDATE`, `DELETE` and `INSERT OR REPLACE`, and require every new row to continue the project's chain: `seq` is the next number, `previous_digest` equals the previous row's digest (null for the first), and a `rollback` row names a digest already in that project's history. `CHECK`s reject a no-op row (`previous_digest = digest`) and a `rollback` with no previous digest.
- `production_pointers` (migration 0003): one row per project: `project_id` (primary key, foreign key to `projects`), `digest`, `history_seq`, `updated_at`. The pointer is derived from the history: `AFTER INSERT` triggers on `release_history` create or move it in the same statement, so it always equals the project's latest history row and the store never writes it. A composite foreign key `(project_id, history_seq, digest)` into `release_history` ties it to a real row, and triggers reject deletion, `INSERT OR REPLACE`, and any direct insert or update unless `history_seq` is the project's current `max(seq)` and moves forward.
- `api_tokens` (migration 0004): `token_hash` (SHA-256 of the bearer secret; the secret itself is never stored), `scope` (`admin` or `project`), `project_id` (foreign key to `projects`, restricted delete; required for `project` scope and null for `admin`, enforced by `CHECK`), `created_at`, `revoked_at`. Triggers reject `DELETE` and `INSERT OR REPLACE` and permit only a single revocation update. `TokenStore` creates an admin token only when no live admin exists (one immediate transaction), issues project tokens, and `authenticate` returns the scope of a live token. The REST layer is described in [REST API](api.md).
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

Two backends implement the same contract (`commit`, `lookup`, `open`): the filesystem store described here (the default) and an S3-compatible object store ([ADR 0011](adr/0011-artifact-blobs-in-s3-compatible-object-storage.md), `openObjectArtifactStore`), where blobs live under `blobs/sha256/<hex>` and the manifest, written last as the commit record, under `artifacts/<projectId>/<digest>/manifest.json`; reads go through a bounded, re-hashing LRU cache. The rest of this section describes the filesystem store.

`packages/artifacts` provides `openArtifactStore({ root, limits })`, a filesystem store for verified static artifacts. The management REST API streams uploads into it and the gateways serve from it ([REST API](api.md)); it is not wired to a job runner or Caddy.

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

## Releases: publish and rollback

`ReleaseStore` (`packages/storage`) owns the production pointer and release history. A release is an immutable artifact digest; publishing and rolling back move the pointer and never rebuild, repackage or copy bytes, so production serves exactly the bytes that were previewed (or, for a direct publish, exactly the stored digest).

- `publish({ projectId, digest, expectedCurrentDigest })` accepts a digest that is referenced by a non-deleted preview of the same project and was never published, or one that was published before and is still retained (below). Preview expiry does not matter, only deletion: expiry limits access to the preview URL, not the approval of the digest. `expectedCurrentDigest` is required (`null` for the first publish) and compared with the pointer inside one immediate transaction, which appends the history row (the pointer follows through the trigger). With `direct: true` a digest with no preview that was never published is accepted too (owner decision, [ADR 0007](adr/0007-static-artifact-only-mode.md) amendment); only that rule is relaxed, and the history row is stored with `source: 'direct'` (`'preview'` otherwise, including rollbacks; migration `0016_release_source`). The caller must already have checked that the artifact belongs to the project.
- `rollback({ projectId, toDigest, expectedCurrentDigest })` accepts only a digest previously published for that project and still retained. A digest that was merely previewed returns `digest_not_published`.
- Retention applies to every re-selection: a digest that was published before, is not the current one, and is outside the retention set returns `digest_not_retained` from both `rollback` and `publish`, even if a preview of it still exists. The check runs inside the same immediate transaction, with the same query as `isProtected`. A project's first-time digests are not subject to retention. An old digest that aged out therefore cannot come back through this store.
- Idempotency: when the digest is already current the call returns `changed: false`, writes nothing and succeeds even if `expectedCurrentDigest` is stale, so a retry whose first attempt landed is harmless. Otherwise a mismatch returns `stale_current` with the digest actually live.
- Results are typed: `project_not_found`, `stale_current`, `digest_not_publishable`, `digest_not_published`, `digest_not_retained`. Malformed arguments and a bad clock reading throw `RangeError`. Time comes from the injectable `clock`, read inside the write transaction.
- `current(projectId)` reads the pointer fresh; `history(projectId, { limit, beforeSeq })` is newest-first, default 50 and at most 500 entries.
- `isProtected(projectId, digest)` is true for the digest the pointer holds (always) and for the `RELEASE_RETENTION_COUNT` (5) most recently published distinct digests besides it, ordered by last appearance in the history. A rollback inside the window changes the order, not the set; a new distinct publish pushes out the least recently selected digest. Previews are a separate reference that the store does not consider.
- Garbage collection contract: retention is checked at move time, so a deletion step must take the same write lock. It must run `BEGIN IMMEDIATE` (as `publish` and `rollback` do), evaluate `isProtected` inside that transaction and refuse to delete a protected artifact. Deleting an artifact outside that lock can race a rollback that has already passed its retention check. No GC exists yet.
- The store does not read the artifact store: callers must verify that the artifact exists before publishing. If the live digest's artifact is missing, the production gateway answers an empty 404.
- Not provided by the store itself: unpublish, project deletion, an HTTP/MCP surface and authorization (the HTTP surface and authorization live in `packages/server`, see [REST API](api.md); the agent-side SDK and MCP server in [MCP and SDK](mcp.md)).

## Preview serving core

The operator approved this target for previews:

- Each preview is served at `{previewId}.preview.<base domain}`, a per-preview wildcard host (flat layout: `pv-{previewId}.<base domain>`). The label is a legacy 32-hex id, a 12-character id or a slug returned by `PreviewStore.create`, not the deployment id.
- Previews are served from an origin separate from the management interface. Management cookies are host-only.
- Preview access has an expiry.
- This approval makes no public-availability claim. Customer exposure still requires separate owner approval under [ADR 0007](adr/0007-static-artifact-only-mode.md).
- `/projects/{projectId}` is management and dashboard navigation only. It is not a preview address.

`packages/gateway` implements the request handler only: `createPreviewGateway({ baseDomain, secret, previews, artifacts, now? })` returns `{ fetch(Request): Promise<Response> }`. The handler itself has no listener, TLS or Caddy configuration of its own; `packages/server` mounts it and its REST API creates previews and mints the access tokens.

- Host: exactly one legacy 32-hex id, 12-character short id or valid slug under `.preview.<baseDomain>`, case-insensitive, port stripped; anything else (extra labels, trailing dot, userinfo, other domains) is an empty 404. Slugs stay reserved to their original project after deletion or expiry and may be reused only by that project. Historical ids/slugs with ambiguous project ownership are quarantined. With the opt-in flat layout (`layout: "flat"`, `MANYFORGE_HOST_LAYOUT=flat`) the host is exactly `pv-<id>.<baseDomain>` instead, and the nested shape is a 404; see [REST API](api.md#flat-host-layout).
- Method: GET and HEAD serve previews. Other methods are proxied only for an authorized dynamic preview; otherwise a valid preview cookie receives 405 with `Allow`, while unauthorized, unknown and quarantined hosts receive the same empty 404.
- Access: the reusable 10-character `?k=` code is stored only as a hash, bound to that preview generation and its expiry. It is exchanged for a generation-bound `__Host-mf_preview` cookie (host-only, `Path=/`, `HttpOnly`, `Secure`, `SameSite=Lax`) and a 303 to a clean URL. Invalid attempts are rate-limited per IP and preview, including unknown or quarantined hosts; revocation invalidates all codes. Deployed v1 `?mf_token=` tokens and v1 cookies remain accepted for random preview ids (including legacy 32-hex and 12-character random ids), but are rejected for slugs. New v2 credentials bind the immutable generation, project and digest, so they cannot cross a same-project slug reuse. Without valid access, the response is an empty 404; unknown and unauthorized previews are indistinguishable. The preview id alone grants nothing.
- Expiry: an unknown, expired, deleted or quarantined preview is an empty 404; failed access-code exchanges return the same response until the rate limit is reached, then an empty 429 with `Retry-After`. Preview runtime expiry uses one absolute deadline bounded by the preview expiry and the VM lifetime cap; recovery does not extend it.
- Paths: the raw request target is decoded once; NUL, control characters, backslash, encoded `/` `\` or NUL, dot segments and empty segments return an empty 400. Resolution uses only the verified manifest: `/` is `index.html`, `dir/` is `dir/index.html`, an exact path wins, and an extension-less last segment may map to `path.html` then `path/index.html`. Otherwise `404.html` is served with status 404 if the manifest has it, else an empty 404. Files on disk that the manifest does not list are never served.
- Headers: fixed extension-to-type map with `application/octet-stream` fallback, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex`, ETag from the entry SHA-256 (with `304` on `If-None-Match`), `private, max-age=31536000, immutable` for `_astro/` and `private, no-cache` otherwise, `no-store` for error responses.
- Integrity: `lookup` is cached per `(projectId, digest)` (64 entries, misses and failures are not cached). Each served file is also `lstat`ed for type and declared size immediately before streaming with `Bun.file`; a mismatch evicts the cache entry and returns an empty 500.

Known limits: no range requests; the check between `lstat` and the read is not atomic against a hostile writer inside the store root (outside the store's trust model); stored files are `0600`, so the serving process must run as the store owner until a serving identity is decided; tokens are credentials in URLs until they expire.

## Production serving core

`createProductionGateway({ siteBaseDomain, releases, artifacts, managementHost?, previewBaseDomain?, resolveSiteLabel? })` (pass `previewBaseDomain` and `managementHost` to turn on the separation checks; nothing derives them; without `resolveSiteLabel` only the legacy `prj-` label is served) returns `{ fetch(Request): Promise<Response> }`. The handler has no listener, TLS or Caddy configuration (`packages/server` mounts it). Customer exposure remains unapproved under [ADR 0007](adr/0007-static-artifact-only-mode.md).

- Host: exactly one label under `<siteBaseDomain>`, case-insensitive, port stripped. The label is one of three names for the same project, resolved to the same live release (migration `0031_project_site_hosts`, [Site hosts](api.md#site-hosts)): the optional operator-chosen **site slug** (`meu-judoca`), the generated **site short id** `s-<12 characters>` (every project has one, it never changes) and the **legacy** `prj-<uuid>` label (the project id with `_` replaced by `-`; only the canonical `prj_<lowercase uuid>` id form has one; kept so existing addresses and certificates keep working). The legacy label carries the project id, which is public and grants nothing; a slug and a short id are looked up (`DeploymentStore.resolveSiteLabel`, through the gateway's `resolveSiteLabel` option) and resolve **only for a live project**, so a project whose deletion began is never served on them. A label that names no live project is the same empty 404 as any other unknown host. Slugs are unique across live projects, are never `s-*`, `prj-*`, `pv-*` or a generated-id shape and never a platform name, so the three label kinds and the flat layout's `pv-` preview labels cannot collide. Custom domains are unchanged.
- Public: no authentication, and no cookie is read or set. Other methods than GET and HEAD are 405. Unknown hosts, unknown projects and projects without a release are an empty 404.
- The pointer is read from `ReleaseStore.current` on every request and never cached, so a publish or rollback is visible on the next request; only verified descriptors are cached, keyed by digest, which is immutable.
- Path resolution, manifest-only serving, integrity checks (`lstat` type and size before streaming), the bounded descriptor cache, ETag/`304`, HEAD, `404.html` and content types are the same code as the preview gateway (`serve.ts`).
- Headers: `Cache-Control: public, no-cache` for everything except `_astro/`, which is `public, max-age=31536000, immutable`; `ETag` from the entry SHA-256; `X-Content-Type-Options: nosniff`; no `X-Robots-Tag` (previews send `noindex`); error responses `no-store`. Immutable caching of `_astro/` is safe for Astro output because those names are content-hashed and a pointer switch changes the HTML that references them; an artifact that reuses an `_astro/` name for different bytes would be cached stale by clients.
- Separation: construction throws if `siteBaseDomain` equals or is an ancestor of `previewBaseDomain`, or sits anywhere under it. The last rule includes the sibling of the preview domain: with previews at `<id>.preview.example.com` (`previewBaseDomain` `example.com`), `sites.example.com` is refused, as are `example.com`, `com`, `preview.example.com` and `a.b.example.com`. This is stricter than the preview gateway's own management-host guard, so a site cannot be given a cookie scope shared with previews. It also throws if `siteBaseDomain` equals, sits under or is an ancestor of `managementHost`. Both options are optional checks; an unrelated registrable domain (for example `sites.example.net`) passes. The ADR's preference for a dedicated domain listed on the Public Suffix List still applies and is not enforced.
- Same limits as previews: no range requests, stored files are `0600`, so the serving process must run as the store owner, and a hostile writer inside the store root is out of scope.

## Planned operational contract

The lifecycle and job records above are the implemented foundation; the remaining execution, routing and release behavior is not implemented. The remaining flow is expected to obey these constraints:

- A retry starts a new attempt with its own logs; earlier attempts and their logs are not mutated.
- Uploads are validated by checksum and manifest. Deployments are created idempotently under `(project_id, idempotency_key)`, and a deployment holds at most one durable preparation job (enqueue is accepted only while it is `queued`); the planned runner that claims and executes jobs while advancing the deployment state is not implemented. Source builds run in a disposable sandbox whose validated output is persisted atomically.
- Production is a project/service pointer to a ready immutable release, not a mutable build state. Publish switches it to the exact approved artifact without rebuilding; rollback selects a retained release. (Implemented for static artifacts by `ReleaseStore`; dynamic releases and the health gate are not.)
- Previews use a unique deployment ID and configurable expiry; dynamic releases require health before being exposed. A failed route update reconciles to the previous safe state.
- Intent is persisted before external mutations and reconciled after restart. Logs carry correlation IDs and transitions are audited.
- Deletion removes the preview route and runtime. It is refused while a deployment is active, referenced by a retained rollback release or awaiting reconciliation; an active production release cannot be removed without explicit replacement or unpublish.
- Retained artifacts are reference-counted, active jobs are protected and cleanup is retryable.

## Not implemented

The following lifecycle operations remain unimplemented:

- A worker that claims and executes queued jobs, any retry or attempt-limit policy, and isolated source builds.
- Source upload with its validation. (A REST upload of compiled artifacts, previews, publish and rollback exist in `packages/server`, see [REST API](api.md); the agent-side SDK and the stdio MCP server that call it exist in `packages/sdk` and `packages/mcp`, see [MCP and SDK](mcp.md).)
- Crash recovery and cleanup of `.staging/` residue, and directory-level fsync.
- Caddy routing beyond the static flow and any real deployment of TLS. (`packages/server` binds one plain-HTTP listener, loopback by default, that routes management, preview and site hosts. In front of it, a generated Caddy configuration terminates TLS with on-demand certificates approved by a loopback `ask` endpoint, verified against the real Caddy and its internal CA on loopback only; see [TLS and Caddy](tls.md). No real CA, DNS or public exposure has been exercised, direct file serving by Caddy is deferred, and customer exposure is unapproved.)
- Unpublish, deletion, artifact retention enforcement and garbage collection (only `ReleaseStore.isProtected` is provided for them to call).
- Managed-route reconciliation, runtime health checks and reconciliation.
- Dashboard, MCP tools beyond the static flow (`get_deployment`, `get_job`, `get_logs`, domains, `delete_project`), job/log/domain/audit REST resources, token revocation endpoints and per-project storage quotas.

The domain state machine ends at `preview_available`; releases are modelled only in storage (`ReleaseStore`), not as deployment states.
