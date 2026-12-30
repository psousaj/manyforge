# ADR 0011 — Artifact blobs in S3-compatible object storage
Status: Accepted (owner decision: Cloudflare R2 through its S3 API, bucket `manyforge-artifacts`, private). Opt-in; the filesystem store remains the default. Implemented and tested as described; not run against Cloudflare R2 itself (see [Validation](#validation)). Customer exposure remains unapproved ([ADR 0007](0007-static-artifact-only-mode.md)).

This supersedes the statement that the artifact store is the filesystem only ([architecture](../architecture.md#state-and-storage), [ADR 0002](0002-artifact-first.md)'s storage assumption, the "private filesystem artifact store" of the artifacts package). Everything else in those documents stands: artifact-first, immutable deployments, single node, SQLite for control-plane metadata.

## Context
The production host has about 7 GB of disk free, shared with other services, and the artifact store grows with every upload (up to 256 MiB per artifact, kept for rollback). Cheap object storage with no egress fees is available (Cloudflare R2). The disk should hold only what is rebuildable or temporary.

## Decision
Artifact blobs and manifests can live in an S3-compatible bucket. SQLite stays the metadata store (projects, tokens, previews, releases). `MANYFORGE_BLOB_STORE=fs` (default) keeps today's behaviour byte for byte; `s3` selects the object store. No new dependency: SigV4 signing is Bun's own (`Bun.S3Client.presign`); the transport is `fetch`.

### Why `presign()` and `fetch`, not `S3Client.write()/stream()`
Bun 1.4.5's S3 client has no timeout and no abort (an endpoint that accepts a connection and never answers hangs the caller indefinitely), and reports bad credentials and server errors as the same opaque error. Signing with Bun and sending with `fetch` gives every request a deadline and cancellation, the exact HTTP status (404, 403, 412, 5xx are different outcomes), no redirect following with a signed URL, and conditional writes. The signed URL lives for one request and is never stored, logged or put in an error.

### Object layout (immutable; no object is ever overwritten)
- `blobs/sha256/<hex>`: file bytes, content-addressed, shared by every artifact and project that contains the same bytes.
- `artifacts/<projectId>/<digest>/manifest.json`: the artifact. It is per project, like the filesystem layout, so one project cannot reach another's artifact by guessing a digest. A tenant can only reference a blob by supplying its bytes (they are hashed on the way in), so sharing blobs reveals nothing beyond what the tenant already holds.

### Commit (the order is the crash-safety argument)
1. **Stage and verify locally.** Each file streams into private staging (`<store root>/.staging/<uuid>/`, 0700/0600, removed on every exit path) with the same checks as the filesystem store: manifest path match, declared size, SHA-256, bounded input. Nothing reaches the bucket until the whole input is valid. Staging is bounded by the admission limits.
2. **Upload each distinct blob only if absent** (`HEAD`, then `PUT` with `If-None-Match: *`), then **verify it**: size, and the ETag against the MD5 of the staged bytes (a single-part ETag); if the ETag is not that MD5 (multipart, encryption), the object is read back and its SHA-256 compared. An existing object under the address that does not match is `blob-conflict`: the commit fails and nothing is replaced; the operator deletes the bad object.
3. **Write the manifest last.** It is the commit record. An artifact exists if and only if its manifest object does.

A crash anywhere before step 3 leaves only unreferenced blobs, which no lookup can reach; a retry finds them present and verified and does not re-upload. There is no orphan sweeper, deliberately. **Garbage collection constraint:** blobs are shared, so deleting a blob or a manifest requires reference counting across every manifest of every project. No delete exists today (no project or artifact deletion in this mode); any future one must satisfy this first. Until then unreferenced blobs cost storage, not correctness.

`created` is exact for the sequential case and best-effort when two commits of the same artifact race (both may report `created: true`; the stored bytes are identical).

### Read path
The gateways ask the store to `open` a manifest entry and call `body()` only when the bytes are needed (not for `HEAD` or `304`). With object storage, `body()` goes through a bounded on-disk LRU cache (`<store root>/blob-cache/`, default 1 GiB, 0700/0600, files named only by SHA-256):
- A blob is fetched, counted against the manifest's size and **hashed while it arrives**; only if both match is it renamed into the cache and served. Mismatch, truncation, extension or a missing object is `blob-corrupt`: nothing is cached, nothing is served, the gateway answers `503` and the operator sees a log line with the object key (a digest and project id, no secret).
- Unreachable or erroring storage, or a stall past the deadline (15 s + 1 s per MiB, configurable in code), is `blob-unavailable`: `503` with `Retry-After`, never partial content. Files already in the cache keep serving.
- Concurrent reads of one blob share one fetch. `cachedBytes + inflightBytes` never exceeds the budget: a fetch reserves its size first, evicting least-recently-used entries, and waits (within its deadline) if in-flight fetches hold the rest. The budget must be at least the largest admissible static file (64 MiB), or startup refuses; a dynamic artifact's larger file (up to 128 MiB) is admitted only up to the budget.
- A cached file is trusted only as a regular file of the expected size (the cache is operator-private, the same trust as the filesystem store). A restart keeps the cache, removes temporary and unrecognised files and trims to the budget.
- Residual race: eviction unlinks; a response already reading keeps its inode, but an entry evicted between `body()` returning and the file being opened fails that request (never wrong bytes). The entry just returned is the most recently used, so it is the last candidate.
- Manifest objects are re-parsed against the persisted bounds and must hash to their key's digest; otherwise `blob-corrupt`.

### Configuration (all `MANYFORGE_*`; unknown names are still rejected)
`MANYFORGE_BLOB_STORE=fs|s3` (default `fs`), `MANYFORGE_S3_ENDPOINT` (an origin; `https`, or `http` for loopback only; credentials, path or query in it are refused), `MANYFORGE_S3_BUCKET`, `MANYFORGE_S3_REGION` (default `auto`), `MANYFORGE_S3_ACCESS_KEY_ID`, `MANYFORGE_S3_SECRET_ACCESS_KEY`, `MANYFORGE_BLOB_CACHE_BYTES` (default 1 GiB, minimum 64 MiB). S3 settings without `MANYFORGE_BLOB_STORE=s3` are an error (never silently ignored). Errors name variables and never echo values. The credentials are private fields behind prototype getters, so `JSON.stringify`, `Object.keys` and Bun's `inspect`/`console.log` of the configuration cannot show them (non-enumerable properties would not be enough; Bun prints those). Startup probes the bucket: bad credentials or a wrong bucket refuse the start with a message naming variables; an unreachable endpoint only warns, because cached sites must keep serving.

### Migration
`manyforge migrate-blobs [--dry-run]` copies the local `store/artifacts` tree through the object store's own `commit` (the same verification as an upload), skips artifacts already complete in the bucket (checked by `HEAD`), repairs missing blobs, re-checks what the bucket holds, and prints what may be removed locally. It never deletes or modifies a local file, is idempotent, and uses its own scratch directory so it is safe to run while the server is up.

### API behaviour
Storage unavailable or failing verification during an upload, preview or publish is `503 storage_unavailable` with `Retry-After`; the message is fixed (no endpoint, key or credential). Integrity events (`blob-corrupt`, `blob-conflict`) are also reported to the operator log.

## Consequences
- The disk holds a staging directory (at most one artifact per concurrent upload, the existing admission limits) and the cache (default 1 GiB), instead of every artifact.
- Availability of uncached files now depends on the bucket; a bucket outage is a `503` for those files and for uploads, not for cached files, previews already cached, rollback or release listing (they read SQLite).
- Durability and backup of artifacts move to the bucket. The `/data` backup procedure no longer covers artifacts; bucket versioning, replication or a second copy is the operator's decision. The bucket is the only copy once local files are removed.
- Cost: per upload, about two `HEAD`s and one `PUT` per distinct blob plus the manifest; per cold read, one `GET` of the manifest (cached in memory per gateway) and one per file. Check the provider's operation pricing.
- Rollback of this decision: set `MANYFORGE_BLOB_STORE=fs`. Artifacts committed only in the bucket are not visible to the filesystem store; reversing means copying them back (not implemented) or keeping the local `artifacts/` tree until sure (the migration command never removes it).

## Alternatives rejected
- **AWS SDK or another S3 library:** a large new dependency for signing four request types. Bun's signing plus `fetch` covers them with deadlines the Bun client lacks.
- **`S3Client.write()/stream()` directly:** no timeout, no abort, opaque errors (above).
- **Manifests in SQLite:** artifacts would then exist locally, and a lost database would orphan the bucket. Keeping the manifest next to its blobs makes the bucket self-describing; SQLite still owns releases and previews.
- **Serving straight from the bucket with a public or signed URL:** would bypass the gateway's per-project access control, preview tokens and the re-hash-on-read guarantee.
- **Streaming the fetch to the client while verifying:** the response would already be on the wire when a mismatch is found; verification before serving is the point.

## Validation
- Unit tests of the backend, the cache and the store against an in-process fake S3 that verifies real SigV4 presigned signatures and conditional writes (`packages/artifacts/src/*.test.ts`), with fault injection: outages, stalls, tampered, truncated and missing objects, a crash between blob upload and manifest, opaque ETags, wrong credentials, cache eviction, concurrency and restart.
- The whole static flow (upload, preview, publish, second release, rollback) with `MANYFORGE_BLOB_STORE=s3` through the server (`packages/server/src/s3-flow.test.ts`), config errors that do not leak secrets (`config-s3.test.ts`) and the migration command (`migrate-blobs.test.ts`).
- Opt-in `bun run test:s3`: the same behaviours against a real S3-compatible server (SeaweedFS 4.57, pinned by digest, in a disposable container removed afterwards), including a 20 MiB blob, a real socket, restart with a warm cache, tampering in the real bucket and migration. MinIO's community images are no longer published, which is why SeaweedFS is used.
- **Not validated:** Cloudflare R2 itself (a conditional `PUT` that R2 might ignore is harmless because every write is preceded by a `HEAD` and followed by verification; an ETag that is not the MD5 falls back to a read-back), arm64, a bucket outage in production, behaviour under the real host's disk pressure.
