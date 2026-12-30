# Hosting supervisor

The supervisor ([ADR 0012](adr/0012-dynamic-artifact-hosting-mode.md), issue #14 block 4) runs dynamic artifacts in BoxLite microVMs, gates them on HTTP health, restarts them, rolls production forward without moving the release pointer until a candidate is healthy, and rebuilds everything from SQLite after a controller restart. It is the package `packages/hosting` (`@manyforge/hosting`) over the sandbox adapter (`packages/boxlite-runtime`, [runtime interface](runtime-interface.md)), the artifact store, and three SQLite stores in `packages/storage` (migrations 0012 to 0014, which must live in the storage package's single ordered migration list).

**Status.** Implemented and tested with a fake runtime and a fake clock (unit tests, a property test of the rollout invariants) and on real KVM on the OVH validation host ([evidence](validation/hosting-ovh-kvm.md)). **Not wired into the server:** `MANYFORGE_MODE=artifact-hosting` still refuses to start (block 7), the REST, SDK and MCP surface exists ([REST](api.md#dynamic-hosting-rest), block 6) but is reachable only through `createServer`'s `hosting` option, which tests use; `startServer` builds none. Customer exposure remains unapproved ([ADR 0007](adr/0007-static-artifact-only-mode.md)).

## The typed API

`createSupervisor(deps)` returns:

| Method | What it does |
| --- | --- |
| `previewCreated({previewId, projectId, digest, expiresAt})` | Starts the preview's instance in the background (`state: "starting"`). A static artifact needs none (`"static"`). Refused with `runtime_capacity` (no eviction for previews), `env_incomplete` (names missing in the **preview** scope), `unknown_runtime`, `artifact_not_found`. |
| `previewDeleted(previewId)` | Destroys the preview's instance. |
| `retireProject(projectId)` | Project deletion: refuses new work for the project from now on (`rollout` answers `project_not_found`, `startPreview` `unknown`), waits for its running rollout, then destroys every instance of the project (production and previews) and drops its routes. Resolves `false` when a VM could not be confirmed gone. Idempotent; touches no store. See [project deletion](api.md#project-deletion). |
| `restartPreview(previewId)` | Brings back a paused or failed preview with a fresh instance, or replaces a running one whose VM has another egress policy than the project's. |
| `publish({projectId, digest, expectedCurrentDigest})` | A production rollout of kind `publish` (or `recycle` when the digest is already live but its instance is not healthy). Resolves when the rollout finished, with a typed outcome. The digest that is already live (and healthy, or static) is answered at once without a rollout or the project's rollout queue: `{ok: true, changed: false, rolloutId: undefined}`. The outcome has `cleanupPending: true` when the old instance's destroy was rejected after the switch. |
| `rollback({projectId, toDigest, expectedCurrentDigest})` | The same machinery, kind `rollback`. |
| `applyEnv({projectId})` | Kind `env_change`: a candidate with the newest production env revision; a no-op when the live instance already runs it. |
| `routeFor({kind: "site", projectId} \| {kind: "preview", previewId})` | Synchronous. `{ok: true, endpoint, liveDigest, instanceId, release()}` or `{ok: false, reason}` where `reason` is `not_dynamic` (serve it statically), `unknown` (404), `starting`, `restarting`, `failed`, `paused`, `unavailable` (503). Call `release()` when the proxied request is done: a drain waits for outstanding leases, at most 30 s. |
| `logs(target, {tail, since})` | The newest redacted lines of the instance serving a target (live, retained for an hour, or persisted after a crash). |
| `status()` | Instances (id, kind, project, digest, state, env revision, recent exits, expiry, the instance's own guest memory in MiB), capacity, unfinished rollouts. |
| `reconcile()` | Startup reconciliation (below). Open the adapter with `isOwnerLive = () => false` first. |
| `idle()`, `close()` | Wait for outstanding work; stop timers. `close` does not touch VMs: they end with the adapter and the next start reconciles. |

The adapter takes its serve hooks when it is opened, before the supervisor exists: create `createRuntimeHooks()` first, pass `hooks.onServeOutput` and `hooks.onServeExit` to `BoxliteSandboxRuntime.open`, and hand the same object to `createSupervisor`, which attaches itself.

## Instances

An **instance** is one microVM running one artifact digest with one environment revision. Instances are **recreated from SQLite, never resumed**: after a restart every unfinished instance is `lost` and a new one is created.

- One sandbox per instance, `owner = {projectId, deploymentId: rin_<id>}`; source: the catalog image of the descriptor's alias (`imageRef`, digest-pinned), network `none` unless the project's [egress policy](#egress) says otherwise, one declared port (the descriptor's), the **guest memory of its release** (the descriptor's `memoryMiB`, else `MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB`, 256 MiB by default; see [Admission](#admission)), 1 vCPU, 1 GiB disk.
- The artifact is delivered with the adapter's `deliverArtifact` from the artifact store's `open` (size, and for object storage the hash, verified on every read), into `/app`. The platform directory `.manyforge/` is not delivered.
- Started with `serve(["bun", "--no-install", "/app/<entry>"], cwd /app, env)`; the env is the scope revision's values plus `PORT`, `HOST=0.0.0.0` and `NODE_ENV=production`. Provisioning (VM create, delivery, serve, gate) is **serialized**: one at a time.
- **Managed variables (the app database).** When the project has a ready app database ([ADR 0014](adr/0014-app-databases.md)), the supervisor injects `DATABASE_URL` in memory (built from the sealed password, never stored) and adds the gate address (`MANYFORGE_APP_DATABASE_ADDRESS`) to the instance's `network.privateAddresses`, so the microVM can reach the database gate through its `none` egress. A managed name counts as present for the descriptor's `env.required`, and the log redactor covers both the whole URL and the bare password. A project has one database: previews and production receive the same credentials, whichever scope asks. Nothing changes a credential while the project runs (there is no rotation), so nothing recycles or restarts instances because of it.
- **Preview identity.** A preview runtime instance and its recovery record are bound to the immutable preview row generation (`previews.id`), project and digest, not just the URL slug/hash. Reusing a slug cannot attach to an older VM or lease, even for identical artifact bytes. Historical mixed-project slug ownership is quarantined and requires a different name.
- Lifetime: production 7 days (the adapter's `maxLifetimeSeconds`); a preview `min(its own expiry, 24 h)`, also given to the adapter.

### A destroy the runtime rejects

`retire` resolves `true` when the VM is confirmed gone. When the adapter rejects the destroy (other than `not_found`, which is gone), the instance is already out of service, but the guest is recorded in a pending registry: it **keeps its capacity slot** (`capacity.used` and admission count running instances plus pending guests), its instance row is not claimed `destroyed` (it stays `draining`; a failed instance is recorded `failed` at once), and `cleanup_pending` is emitted. A timer retries with backoff `DESTROY_RETRY_DELAYS_MS` (2 s, 5 s, 15 s, 30 s, then 60 s) up to `DESTROY_RETRY_MAX_ATTEMPTS` (20); a confirmed destroy releases the slot, writes `destroyed` and emits `cleanup_confirmed`. After the last attempt `cleanup_abandoned` is emitted and the guest stays held, never released on a guess; the next start's reconciliation destroys every leftover VM. In a production rollout this is the `cleanupPending` flag of the outcome (the pointer has moved, so it cannot fail the rollout); `retireProject` (project deletion) returns `false` while a guest of the project is unconfirmed, so the deletion's `runtime` step fails and a repeat retries.

### Health gate and liveness

After `serve` returns, `GET <health.path>` is sent to the instance's loopback endpoint every 500 ms with the public host name in `Host`. The instance is **ready after two consecutive 2xx within `timeoutSeconds`**; otherwise (or if the process dies meanwhile) it never became healthy. A ready instance is checked every 15 s; **three consecutive failures restart it** (the VM is stopped and started, then the process is re-served; a hung process cannot be killed more finely through the adapter).

### Restarts

When the process exits (exit hook) or a restart attempt fails, it is re-served **in the same VM** after 1, 2, 4, 8, 16, 32, then 60 seconds; the schedule resets after 10 minutes healthy. **Five exits in 15 minutes is a crash loop:** one fresh VM is tried (the old one destroyed, a new one created and provisioned); if that also crash-loops, or cannot become healthy, the instance is `failed`, its VM destroyed, and routing answers 503 (`failed`). **There is no automatic rollback** and nothing restarts a failed instance by itself: publish, `applyEnv` or `restartPreview` does.

### Previews

A dynamic preview creates an instance with the **preview** env scope. When its lifetime ends, or the instance is evicted, the preview is **paused**: routing answers 503 `paused` until `restartPreview`. `previewDeleted` destroys the instance. A paused preview needs no row: it is a preview with no live instance.

## Compiled binaries (kind `binary`)

Alias `linux-x64-v1` ([ADR 0012 amendment](adr/0012-dynamic-artifact-hosting-mode.md#amendment-2026-12-30-compiled-linux-binaries); run on KVM on 2026-12-30). The process is `/app/<entry>` with no arguments, in `/app`, and only that file is executable. Everything else (environment, health gate, restarts, rollouts, egress, limits) is as for a Bun app. When it cannot start, read the instance logs: a missing shared library or a too-new glibc is reported there by the loader; a program built against musl has no loader in the guest and cannot run. It exits 127 with the guest's line `executable '/app/<entry>' not found in $PATH`. On a 126 or 127 exit with no output from the program, the log gets the platform's line suggesting a static or glibc build. A runtime failure (not an exit) adds no such line.

## Production rollouts

Kinds: `publish`, `rollback`, `env_change`, `recycle`. An [egress change](#egress) is applied as a `recycle`; there is no `egress_change` kind. Steps:

1. **Admission** with nothing started: the digest is publishable (a dry run of the release store's own check), the production env scope has every name the descriptor requires (`env_incomplete` lists the missing ones), the runtime alias is in the catalog, and there is room.
2. **First release only:** retire the project's previews and empty its app database (`resetForGoLive`; a failure ends the rollout `database_reset_failed`, nothing started). A publish of a project that already has a release, a rollback, an env change and a recycle skip this. See [app databases](app-databases.md#the-first-publish-empties-the-database-once). Then start the **candidate** (a new instance, its VM beside the old one) and run its health gate. **The release pointer is untouched until this passes.**
3. Mark the route pending (`candidate_ready`).
4. In **one immediate transaction**: `ReleaseStore.publish/rollback` (only when the digest changes) and the rollout set `switched`.
5. **Promote the route synchronously**, with no `await` between 4 and 5, so a request is routed to the old or the new instance, never to nothing.
6. **Drain** the old instance (outstanding leases, at most 30 s), then destroy it.

A failed gate, a failed provision, or a refused move (`stale_current`, a digest that stopped being publishable) destroys the candidate and keeps the old release, its route and its instance untouched. At most one unfinished rollout per project (a partial unique index) plus an in-memory per-project mutex: two calls for one project run one after the other. After a **recycle at 6 days 23 hours** a healthy replacement takes over (retried every 15 minutes if it cannot run); a publish of the live digest whose instance is down is a recycle.

### Invariants

(a) The release pointer never moves to a dynamic digest that has not passed the health gate. (b) After an operation completes, routing agrees with the pointer. (c) No more VMs than the budget, and none belongs to a terminal instance. (d) No rollout is left unfinished once its operation returned. They are asserted by a property test over random operations (publishes, rollbacks, env changes, unhealthy or undeliverable candidates, crashes, other writers moving the pointer, time, restarts) and the first is checked by mutation: ignoring the gate result fails the suite.

### Environment revisions are pinned

A revision of a scope cannot be pruned while a non-terminal instance of that scope's kind uses it, while an unfinished rollout uses it (production), or while it is the revision of the project's **last completed production rollout** (what a restart recreates production from). `ProjectEnvStore` skips pinned revisions and migration 0013 refuses to delete them even with the prune gate armed by hand.

## Reconciliation on startup

1. `isOwnerLive = () => false`: the adapter destroys every sandbox of a previous run, and the supervisor destroys any `runtime` sandbox still listed.
2. Unfinished instances become `lost`; `switched` rollouts become `completed`; other unfinished rollouts become `failed` with reason `interrupted` (their pointer was never moved).
3. Production is recreated, **one project at a time**, for every project whose current release is a dynamic artifact, with the env revision of its last completed rollout (the newest revision if there is none). This includes workloads requiring a managed database: only those wait on the actual managed-credential recovery, and they still take priority over previews. User-managed `DATABASE_URL` with managed databases disabled does not wait on that dependency.
4. Then previews whose VM was crash-lost, newest first, as many as fit; the rest stay paused. Expired, deleted, paused and evicted previews do not restart.

Production that cannot be recreated is `failed` (503); the pointer is not moved. While reconciling, production answers `starting`.

## Admission

**Memory decides how many instances run.** The operator's settings ([deploy-docker](deploy-docker.md#environment-variables) has the table): `MANYFORGE_RUNTIME_MAX_MEMORY_MIB` (512 by default) is the **sum of the running guests' memory**, each at its own size; `MANYFORGE_RUNTIME_MAX_INSTANCES` is an optional cap on the count (unset: none); `MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB` (256) is the guest of an app that declares none; `MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB` (96, never lower) and `MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB` (512) bound what an app may declare. They nest: the minimum, the default and the maximum in that order, and the total holds at least the minimum and the default. `readHostingConfig` parses them; the server's configuration wires them in.

**An app declares its guest memory** with the optional `memoryMiB` of its runtime descriptor ([ADR 0012](adr/0012-dynamic-artifact-hosting-mode.md#amendment-2026-12-17-guest-memory-per-instance-and-no-instance-cap-by-default)). It is validated at upload against the operator's minimum and maximum (`422 runtime_descriptor_invalid`, `field: memoryMiB`, `reason: out-of-range`), stored with the artifact's runtime row (migration 0026) and fixed for that release: the release's candidate, previews, restarts, crash-loop fresh VMs, in-place recycles and recreation after a restart all create the VM with the same size. If the operator later narrows the bounds, the supervisor clamps the value into them when it starts the VM (`instanceMemoryFor`), so a VM is never created outside the current limits.

**All or nothing, before anything exists.** To admit one instance of `M` MiB the supervisor checks, in this order and without creating a record, a VM or a disk: the instance cap (only if set); the guest total (`sum of running guests + M <= MANYFORGE_RUNTIME_MAX_MEMORY_MIB`, where a guest whose destroy is not confirmed still counts); then the host floors, which include the VMM's overhead (128 MiB): after `M + 128` MiB the host's `MemAvailable` must still be at least 600 MiB (`memory_floor`), the container's cgroup must have `M + 128` MiB of headroom (`cgroup_headroom`; a cgroup with no limit is unbounded and skipped), and the data volume must have 3 GiB free (`disk_floor`). A refusal leaves nothing behind. The first check that fails is the `refusal` reported: `instances`, `memory`, `memory_floor`, `cgroup_headroom` or `disk_floor` (`503 runtime_capacity`). The floor is measured after the VM: that is stricter than before this amendment, where a host at exactly 600 MiB admitted a 256 MiB guest.

At capacity a **preview** gets `runtime_capacity` and never evicts. A **production rollout** may pause previews to make room, but only after a plan shows that pausing some of them is enough: previews are taken least-recently-routed first (any project) and the plan takes the fewest whose slots, guest memory and host memory (guest plus VMM overhead) make the candidate fit **by memory**; none is paused when even all of them would not be enough (a total too small for the candidate, the disk floor, a host short of memory). If after pausing the real host still refuses, that is `runtime_capacity` and the pointer is unmoved. **Another project's production is never evicted.** `capacity` in `status()` reports `used` (instances plus unconfirmed guests), `max` (the cap, or `null` when none is set), `memoryMiB` (the sum in use) and `maxMemoryMiB`.

### Project groups

A project may carry an optional group label ([REST API: Project groups](api.md#project-groups)) that identifies several separate projects together. It is accounting only: the supervisor, admission, routing, rollouts and eviction never look at it, and no project gains access to another's instances, environment or database. It exists so the operator (and an admin agent) can read one number for, say, `clinicare-api` plus `clinicare-web` plus `clinicare-landing`. The admin runtime view (`GET /v1/runtime`) sums, per group, the instances that hold a guest VM and **each instance's own guest memory** (`status()` reports it per instance, the same figure admission charges), and lists the group's static-only projects with zero. The project runtime view (`GET /v1/projects/:id/runtime`) shows the project's own `group`.

### Egress

`project_runtime.egress` is `none` (default, also with no row) or `public_internet` (the adapter keeps every non-public range, the host's own addresses and the Docker bridge blocked). It is read when a VM is created, so a running VM keeps the policy it started with.

It is set through `PUT /v1/projects/:id/runtime/egress` or the MCP tool `set_internet_access` ([REST API](api.md#internet-access-egress)), by the operator or a full-access grant. The supervisor's part:

- `setEgress` stores the value (only when it differs) and emits `egress_changed`. The server logs `manyforge-runtime: egress <policy> project=<id> by=<operator_session|admin_token|mcp_grant>`. The log is the only record of who changed it.
- `applyEgress` replaces a live production instance whose VM has another policy: a health-gated `recycle` of the same digest, with the env revision it runs with. It queues behind the project's running rollout, so a candidate that started with the old policy is replaced too. It needs room for a second VM (`runtime_capacity` otherwise).
- Each instance in `status()` has `egress`: what its VM was created with. It is kept in memory only; after a ManyForge restart every VM is new and has the stored policy.
- A restart in the same VM keeps the VM's policy. A crash loop's fresh VM, an in-place replacement and any new VM take the stored one.
- A guest with another policy whose destroy has not answered, or was rejected, is reported (`egressCleanupPending()`, `egressCleanupPendingProjects()`) until it is confirmed gone. `applyEgress` waits for a destroy in flight and retries a rejected one. An in-flight destroy holds no capacity slot; a rejected one does.
- A restart of ManyForge destroys the old VMs; reconciliation creates the new ones with the stored policy.
- Previews are not replaced until `restartPreview`, which checks the start limit, the environment and the capacity before it retires the running one.

## Logs

Each instance has a **256 KiB ring** fed from the adapter's `onServeOutput` and the supervisor's own events (`system` lines of fixed text). Every environment value of at least four characters is replaced by `[REDACTED:NAME]` before it enters the ring, in each stream separately, with a carry-over window so a value split across chunks is still found (a complete line is released at once; a trailing partial value at the end of the stream is masked). Exact values only: an encoding of a value (base64, URL escapes) or a transformed secret is not recognised, and a value under four characters is not redacted. A destroyed instance's ring is kept in memory for an hour (at most 20 rings). For a crashed or failed instance the **last 64 KiB**, already redacted, are written to `<data>/runtime/logs/<instance id>.log` (mode 0600, atomically), removed after 7 days and trimmed to 32 MiB in total, oldest first.

## Data model

Migrations 0012-0014 hold runtime instances/rollouts and project runtime policy. Migration 0022 adds immutable preview generation to instance identity (0021's managed-credential retry table was removed by 0024). Rows are never deleted; identity is immutable; a terminal status is final; events and failure reasons are fixed codes or numbers, never tenant text. Instance states: `provisioning`, `ready`, `restarting`, `draining`, and the terminal `failed`, `lost`, `destroyed`. Rollout states: `starting`, `candidate_ready`, `switched`, `completed`, `failed` (a `switched` rollout can no longer fail: the pointer has moved).

## Gateway proxy

`packages/gateway/src/proxy.ts`. Both gateways ask `artifact_runtimes` (the row is immutable, so a positive answer is cached per digest) and send a dynamic artifact to the supervisor's `routeFor` instead of the file store; a static artifact is served exactly as before.

- **The upstream never comes from the request.** The project or preview id comes from the validated host label; the endpoint comes only from `routeFor`, and only a loopback endpoint is dialled. A route whose `liveDigest` differs from the pointer read on this request (or from the preview's own digest) is `503`, `no-store`, `Retry-After: 5`. The route's lease is held for the whole response stream and released once, on end, error, cut-off or client cancel.
- **Methods and upgrade.** GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS; CONNECT, TRACE and anything else are 405. A static site and a static preview still take GET and HEAD only. A request with `Upgrade` is `501 websocket_unsupported` before the app is asked.
- **Bodies and time.** Request and response bodies stream (no buffering, `redirect: manual`, no decompression). The request body is capped at 10 MiB (`MANYFORGE_RUNTIME_MAX_REQUEST_BYTES` is read by the server wiring in block 7): a declared length over it is 413 before routing, a streamed body is cut off at it. Connect 5 s (502), response headers 60 s (504), total 300 s; Bun's per-request idle timeout is raised to 120 s for proxied requests only.
- **Headers.** Hop-by-hop headers and those named in `Connection` are dropped both ways; `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `CF-Connecting-IP`, `True-Client-IP` and `X-ManyForge-*` from the client are replaced by `Host` and `X-Forwarded-Host` (the public authority), `X-Forwarded-Proto: https` and one `X-Forwarded-For` (the trusted client IP). The preview access cookie is removed from `Cookie`; `Authorization` is kept. A tenant `Set-Cookie` named `__Host-mf_preview` or `__Host-mf_auth.*` is dropped, and in the flat layout so is any with a `Domain` attribute. Previews get `X-Robots-Tag: noindex`.
- **Bounds.** 64 requests in flight per instance and 512 in total, then 503 with `Retry-After`; and 16 per client address and instance (the address the gateway computed, behind trusted proxies), then `429` with `Retry-After`, so one client cannot hold all of an instance's slots.
- **Lengths and tenant response headers.** The client's `Content-Length` is never forwarded as it is: with a declared length the pump counts exactly that many bytes (a longer or shorter body is a `400`, never passed on), without one the body is chunked, and nothing is declared for a request without a body. `X-Accel-*`, `X-Sendfile` and `X-Lighttpd-Send-File` are stripped from tenant responses (a proxy in front, such as nginx, would act on them).
- **Answers.** A paused preview: 503 with a short HTML page (and `restart_preview` through the API, block 6). A failed or crash-looping production: 503 without `Retry-After`. Starting, restarting or unavailable: 503 with it. Unknown: the usual empty 404. `/api/auth*` and `/.manyforge/*` stay reserved.
- A preview takes a non-GET method only with a valid access cookie; the token exchange stays GET.

## Fairness and bounds (audit M2, M3, L3, L4)

- **Logs.** A ring holds at most 4,096 lines and 256 KiB, each line charged its text plus a fixed 64 bytes, in a circular buffer (constant-time eviction). The redaction matcher is compiled once per project, scope and environment revision and shared by every instance of it. Each instance has an output budget (a 512 KiB burst, then 128 KiB/s): the excess is dropped, never buffered, and reported as a `system` line (`output dropped: N bytes in M writes`, at most once a second). Retired rings (kept an hour) are capped at 20 and 2 MiB in total.
- **Rollout calls and provisioning.** A project has at most one running and one queued publish, rollback or env apply; the next is `rollout_in_progress` at once. Provisioning is serialized with two lanes: same-VM restarts, a crashed production's fresh VM and the planned in-place replacement run before queued provisioning (never preempting the one running). A project may start 10 dynamic previews per 10 minutes (`rate_limited`, `429 too_many_previews` over REST).
- **Eviction.** A production rollout pauses least-recently-used previews only when that can fix what was refused: the instance or guest-memory budget; a host memory or cgroup floor only if the previews' VMs hold enough to satisfy it (and then only as many as it takes); never for the disk floor. Status routes use `stateOf`, which takes no lease and does not refresh `lastUsed`, so polling a status does not keep a preview alive.

## Production lifetime (audit H1)

The adapter halts every VM at its lifetime (7 days for production) and refuses `start` and `serve` after it. A rolling recycle starts a replacement at 6 days 23 hours and retries every 15 minutes; with every slot used by a production (two productions and the default budget of two) it can never get one, so **10 minutes before the deadline the VM is replaced in place**: drained, destroyed, recreated with a fresh lifetime, with the route answering `503 restarting` for the few seconds that takes (the event is `fresh_vm` with detail `in_place`). A VM recreated by a crash loop also gets a fresh lifetime and goes through the same admission and host floors as any other VM.

## Decisions and limits

- **Astro recipe:** bundle the dependencies (`vite.ssr.noExternal: true`); see the [evidence](validation/hosting-ovh-kvm.md#astro-ssr-recipe). A pruned `node_modules` closure of the same app is about 9,600 files and does not fit the 5,000-entry upload admission limit.
- The supervisor drives the adapter's `serve` one process per instance; a hung process is restarted by stopping and starting the VM because the adapter has no kill-by-process call.
- The health `Host` header is the public host when the supervisor knows the preview id (not after a restart, when only the hash is stored): the fallback is `localhost`.
- Environment values are held in plaintext in the controller's memory for the life of an instance (to restart it and to redact its output) and are passed to the adapter in `serve`'s `env`; the adapter's KVM suite shows they reach no file of the BoxLite home.
- Not covered: workers without an HTTP port, persistent guest disk, ARM64, websockets, per-instance egress controls beyond `none`/`public_internet`, more than two VMs, soak. Changing the policy through the API has no KVM run of its own: the network modes themselves were checked earlier ([hosting](validation/hosting-ovh-kvm.md), [app database](validation/appdb-network-ovh-kvm.md)).
