# Hosting supervisor

The supervisor ([ADR 0012](adr/0012-dynamic-artifact-hosting-mode.md), issue #14 block 4) runs dynamic artifacts in BoxLite microVMs, gates them on HTTP health, restarts them, rolls production forward without moving the release pointer until a candidate is healthy, and rebuilds everything from SQLite after a controller restart. It is the package `packages/hosting` (`@manyforge/hosting`) over the sandbox adapter (`packages/boxlite-runtime`, [runtime interface](runtime-interface.md)), the artifact store, and three SQLite stores in `packages/storage` (migrations 0012 to 0014, which must live in the storage package's single ordered migration list).

**Status.** Implemented and tested with a fake runtime and a fake clock (unit tests, a property test of the rollout invariants) and on real KVM on the OVH validation host ([evidence](validation/hosting-ovh-kvm.md)). `startServer` wires the runtime when artifact-hosting mode is configured with its runtime and secrets dependencies; the REST, SDK and MCP surface is documented at [REST](api.md#dynamic-hosting-rest). Customer exposure remains unapproved ([ADR 0007](adr/0007-static-artifact-only-mode.md)).

## The typed API

`createSupervisor(deps)` returns:

| Method | What it does |
| --- | --- |
| `previewCreated({previewId, projectId, digest, expiresAt})` | Starts the preview's instance in the background (`state: "starting"`). A static artifact needs none (`"static"`). Refused with `runtime_capacity` (no eviction for previews), `env_incomplete` (names missing in the **preview** scope), `unknown_runtime`, `artifact_not_found`. |
| `previewDeleted(previewId)` | Destroys the preview's instance. |
| `restartPreview(previewId)` | Brings back a paused or failed preview with a fresh instance. |
| `kick(projectId)` | Synchronously marks a project dirty and schedules background convergence; it never waits for an actor or runtime operation. |
| `converge(projectId, {scope?})` | Kicks and waits for workload convergence, returning `{converged}` and never throwing. |
| `publish({projectId, digest, expectedCurrentDigest})` | A production rollout of kind `publish` (or `recycle` when the digest is already live but its instance is not healthy). Resolves when the rollout finished, with a typed outcome. |
| `rollback({projectId, toDigest, expectedCurrentDigest})` | The same machinery, kind `rollback`. |
| `applyEnv({projectId})` | Kind `env_change`: a candidate with the newest production env revision; a no-op when the live instance already runs it. |
| `routeFor({kind: "site", projectId} \| {kind: "preview", previewId})` | Synchronous. `{ok: true, endpoint, liveDigest, instanceId, release()}` or `{ok: false, reason}` where `reason` is `not_dynamic` (serve it statically), `unknown` (404), `starting`, `restarting`, `failed`, `paused`, `unavailable` (503). Call `release()` when the proxied request is done: a drain waits for outstanding leases, at most 30 s. |
| `logs(target, {tail, since})` | The newest redacted lines of the instance serving a target (live, retained for an hour, or persisted after a crash). |
| `status()` | Instances (id, kind, digest, state, env revision, recent exits, expiry), capacity, unfinished rollouts. |
| `reconcile()` | Startup reconciliation (below). Open the adapter with `isOwnerLive = () => false` first. |
| `idle()`, `close()` | Wait for outstanding work; stop timers. `close` does not touch VMs: they end with the adapter and the next start reconciles. |

The adapter takes its serve hooks when it is opened, before the supervisor exists: create `createRuntimeHooks()` first, pass `hooks.onServeOutput` and `hooks.onServeExit` to `BoxliteSandboxRuntime.open`, and hand the same object to `createSupervisor`, which attaches itself.

`ManagedEnvSource.subscribe` and the app-database store's synchronous `onChange` notifications kick affected projects after durable intent, lifecycle, credential-version, quota, suspend, or resume writes. The 60-second safety tick is a backstop, not the primary notification path. Credential readiness has a separate startup fence: managed workloads wait for it, unrelated workloads can recover, and a settling outcome kicks the pump again. Credential changes run through supervisor maintenance: the project actor and scope gate are held while every matching guest is destroyed and the adapter confirms absence, but the global provisioning lane is released before PostgreSQL work. Pending and rejected destroys remain attributed to their project/scope; maintenance refuses the database mutation and the pump retries cleanup while the scope stays gated. Startup leftover listing or destruction failures likewise keep managed scopes blocked rather than treating uncertainty as cleanup. A guest is never retained or adopted across a credential mutation; after verification, recovery reads the current release pointer and durable preview intents.

Startup database reconciliation failures are retained per project/scope and retried after supervisor pump passes. Cleanup with a known instance identity blocks only that project/scope; a known project without a recoverable scope blocks that project, but neither blocks unrelated eligible scopes. Destruction retries are driven by the bounded 60-second safety tick from the pending-destruction registry, without requiring an unrelated API request or manual kick. Unknown ownership remains a global credential-write barrier. The adapter durably records failed SDK box removals and unresolved PID/start-time identities, and rechecks those SDK boxes and process identities directly on later passes. Unreadable `/proc` identity data remains unresolved. Operators can inspect the secret-free `startupCleanup.blocked` field from `GET /v1/runtime` and request an explicit recheck with `POST /v1/runtime/startup-cleanup/recheck` (admin token only). Credential writers stay blocked until absence/removal is confirmed; if cleanup remains unresolved, an operator must resolve it before managed credentials can be changed.

The workload pump is one global single-flight over dirty projects. Every pass handles production for all dirty projects before previews; projects made dirty while a pass is running are processed on a subsequent pass. Each project has an actor for upward transitions, with lock order project actor before global provisioning. The pump never waits for reconciliation or provisioner work while holding that actor.

## Instances

An **instance** is one microVM running one artifact digest with one environment revision. Instances are **recreated from SQLite, never resumed**: after a restart every unfinished instance is `lost` and a new one is created.

- One sandbox per instance, `owner = {projectId, deploymentId: rin_<id>}`; source: the catalog image of the descriptor's alias (`imageRef`, digest-pinned), network `none` unless the project's [egress policy](#egress) says otherwise, one declared port (the descriptor's), 256 MiB, 1 vCPU, 1 GiB disk.
- The artifact is delivered with the adapter's `deliverArtifact` from the artifact store's `open` (size, and for object storage the hash, verified on every read), into `/app`. The platform directory `.manyforge/` is not delivered.
- Started with `serve(["bun", "--no-install", "/app/<entry>"], cwd /app, env)`; the env is the scope revision's values plus `PORT`, `HOST=0.0.0.0` and `NODE_ENV=production`. Provisioning (VM create, delivery, serve, gate) is **serialized**: one at a time.
- **Managed variables (the app database).** When the project has a ready app database for the scope ([ADR 0014](adr/0014-app-databases.md)), the supervisor injects `DATABASE_URL` in memory (built from the sealed password, never stored) and adds the gate address (`MANYFORGE_APP_DATABASE_ADDRESS`) to the instance's `network.privateAddresses`, so the microVM can reach the database gate through its `none` egress. A managed name counts as present for the descriptor's `env.required`, and the log redactor covers both the whole URL and the bare password. A rotation bumps the managed version, so the running production instance is recycled and previews are restarted with the new credentials.
- **Preview identity.** A preview runtime instance and its durable recovery intent are bound to the immutable preview row generation (`previews.id`), project and digest, not just the URL slug/hash. Reusing a slug cannot attach to an older VM or lease, even for identical artifact bytes. Historical mixed-project slug ownership is quarantined and requires a different name.
- Lifetime: production 7 days (the adapter's `maxLifetimeSeconds`); a preview `min(its own expiry, 24 h)`, also given to the adapter.

### Health gate and liveness

After `serve` returns, `GET <health.path>` is sent to the instance's loopback endpoint every 500 ms with the public host name in `Host`. The instance is **ready after two consecutive 2xx within `timeoutSeconds`**; otherwise (or if the process dies meanwhile) it never became healthy. A ready instance is checked every 15 s; **three consecutive failures restart it** (the VM is stopped and started, then the process is re-served; a hung process cannot be killed more finely through the adapter).

### Restarts

When the process exits (exit hook) or a restart attempt fails, it is re-served **in the same VM** after 1, 2, 4, 8, 16, 32, then 60 seconds; the schedule resets after 10 minutes healthy. **Five exits in 15 minutes is a crash loop:** one fresh VM is tried (the old one destroyed, a new one created and provisioned); if that also crash-loops, or cannot become healthy, the instance is `failed`, its VM destroyed, and routing answers 503 (`failed`). **There is no automatic rollback** and nothing restarts a failed instance by itself: publish, `applyEnv` or `restartPreview` does.

### Previews

A dynamic preview accepts a durable runtime intent and starts asynchronously with the **preview** env scope; static previews create no runtime intent. The intent carries the original instance deadline, bounded by preview expiry and the platform's 24-hour runtime lifetime. If required managed credentials are waiting, the intent remains and a readiness notification or bounded wake retries it without extending that deadline. Expiry, deletion, capacity refusal, eviction, and non-credential startup failure drop the intent; the preview is paused and `restartPreview` explicitly creates a fresh bounded intent. `previewDeleted` destroys the instance and drops its intent.

## Production rollouts

Kinds: `publish`, `rollback`, `env_change`, `recycle` (`egress_change` is not implemented). Steps:

1. **Admission** with nothing started: the digest is publishable (a dry run of the release store's own check), the production env scope has every name the descriptor requires (`env_incomplete` lists the missing ones), the runtime alias is in the catalog, and there is room.
2. Start the **candidate** (a new instance, its VM beside the old one) and run its health gate. **The release pointer is untouched until this passes.**
3. Mark the route pending (`candidate_ready`).
4. In **one immediate transaction**: `ReleaseStore.publish/rollback` (only when the digest changes) and the rollout set `switched`.
5. **Promote the route synchronously**, with no `await` between 4 and 5, so a request is routed to the old or the new instance, never to nothing.
6. **Drain** the old instance (outstanding leases, at most 30 s), then destroy it.

A failed gate, a failed provision, or a refused move (`stale_current`, a digest that stopped being publishable) destroys the candidate and keeps the old release and instance untouched. Route selection verifies that its digest still matches the production pointer, so an out-of-band pointer change yields unavailable rather than serving the old digest. Every rollout, including recycle and environment replacement, rechecks the expected release pointer in the same transaction that switches the rollout; this prevents a candidate that started for a stale digest from being promoted. At most one unfinished rollout per project (a partial unique index) plus an in-memory per-project actor: two calls for one project run one after the other. After a **recycle at 6 days 23 hours** a healthy replacement takes over. A production restart that cannot run is parked by `(digest, environment revision, credential version)` rather than retried on every safety tick; publish, rollback, environment apply, credential version change, or explicit restart changes/unparks the desired state.

### Invariants

(a) The release pointer never moves to a dynamic digest that has not passed the health gate. (b) After an operation completes, routing agrees with the pointer. (c) No more VMs than the budget, and none belongs to a terminal instance. (d) No rollout is left unfinished once its operation returned. They are asserted by a property test over random operations (publishes, rollbacks, env changes, unhealthy or undeliverable candidates, crashes, other writers moving the pointer, time, restarts) and the first is checked by mutation: ignoring the gate result fails the suite.

### Environment revisions are pinned

A revision of a scope cannot be pruned while a non-terminal instance of that scope's kind uses it, while an unfinished rollout uses it (production), or while it is the revision of the project's **last completed production rollout** (what a restart recreates production from). `ProjectEnvStore` skips pinned revisions and migration 0013 refuses to delete them even with the prune gate armed by hand.

## Reconciliation on startup

1. `isOwnerLive = () => false`: the adapter destroys every sandbox of a previous run, and the supervisor destroys any `runtime` sandbox still listed.
2. Unfinished instances become `lost`; `switched` rollouts become `completed`; other unfinished rollouts become `failed` with reason `interrupted` (their pointer was never moved).
3. Mark dirty every project with a dynamic current release or a durable preview intent. The pump attempts production first, with the env revision of its last completed rollout (the newest revision if there is none), then processes previews newest first. Production that is genuinely waiting for capacity or readiness keeps previews deferred across pump batches, including unrelated projects; a failed production attempt parked until desired state changes does not. A release that changes while recovery is waiting is re-read under its project actor; the current pointer, never a stale digest, is started.
4. A preview is recovered only while its immutable generation, durable intent revision, and deadline remain current and its deadline has not passed. Recovery consumes that intent without upserting it or shortening a later explicit-restart deadline. Credential-unready intents remain for a later wake; capacity refusal and other non-credential failures drop the intent and leave the preview paused. A boot that fails under an older managed credential version preserves the intent when a newer version is ready. Production waits on platform readiness only when it has managed-resource intent; unrelated workloads continue unless production is still pending globally.

Production that cannot be recreated is `failed` (503); the pointer is not moved. While reconciling, production answers `starting`.

## Admission

Defaults (owner's lean budget): `MANYFORGE_RUNTIME_MAX_INSTANCES=2`, `MANYFORGE_RUNTIME_MAX_MEMORY_MIB=512` (guest memory, 256 MiB each); a new VM also needs host `MemAvailable` of at least 600 MiB, free memory under the container's cgroup limit of at least 256 MiB plus 128 MiB for the VMM, and 3 GiB of free disk. `readHostingConfig` parses the two variables; wiring them into the server's configuration is block 7.

At capacity a **preview** gets `runtime_capacity` (reason `instances`, `memory`, `memory_floor`, `cgroup_headroom` or `disk_floor`) and never evicts. A **production rollout** first pauses the least-recently-routed preview (any project) and retries; if still full, `runtime_capacity` and the pointer is unmoved. **Another project's production is never evicted**, so with two production projects live a third, or a rollout of either, cannot start; this is the price of 2 instances.

### Egress

`project_runtime.egress` is `none` (default, also with no row) or `public_internet` (the adapter keeps every non-public range, the host's own addresses and the Docker bridge blocked). It is read when an instance is created. There is no API to set it yet; the store method `ProjectRuntimeStore.setEgress` exists for the admin path of a later block.

## Logs

Each instance has a **256 KiB ring** fed from the adapter's `onServeOutput` and the supervisor's own events (`system` lines of fixed text). Every environment value of at least four characters is replaced by `[REDACTED:NAME]` before it enters the ring, in each stream separately, with a carry-over window so a value split across chunks is still found (a complete line is released at once; a trailing partial value at the end of the stream is masked). Exact values only: an encoding of a value (base64, URL escapes) or a transformed secret is not recognised, and a value under four characters is not redacted. A destroyed instance's ring is kept in memory for an hour (at most 20 rings). For a crashed or failed instance the **last 64 KiB**, already redacted, are written to `<data>/runtime/logs/<instance id>.log` (mode 0600, atomically), removed after 7 days and trimmed to 32 MiB in total, oldest first.

## Data model

Migrations 0012-0014 hold runtime instances/rollouts and project runtime policy. Migrations 0025-0026 store bounded preview runtime intents and migrate then remove the transitional managed-preview-retry table. Migration 0027 backfills current, unexpired preview instances into durable intents and permits a quota resume to enter non-ready provisioning before verification. Migration 0028 was revised before any persistent deployment; no store ran version `491c1f2`. It deliberately does not infer a missing intent from a `lost` instance: an intermediate-controller loss before first readiness and a once-ready preview deliberately paused after capacity refusal are indistinguishable once the intent is gone. Existing intents remain valid; an absent intent requires operator-assisted repair. To repair, inspect the preview generation and its latest instance, confirm the preview is still current, unexpired, and intended to run (not deliberately paused), then invoke the authenticated `restartPreview` / `restart_preview` operation to create a fresh bounded intent. Do not insert directly into `preview_runtime_intents`. Instance identity is immutable; a terminal status is final; events and failure reasons are fixed codes or numbers, never tenant text. Instance states: `provisioning`, `ready`, `restarting`, `draining`, and the terminal `failed`, `lost`, `destroyed`. Rollout states: `starting`, `candidate_ready`, `switched`, `completed`, `failed` (a `switched` rollout can no longer fail: the pointer has moved).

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
- Not covered: websockets, per-instance egress controls beyond `none`/`public_internet`, an API to read or set the egress policy, more than two VMs, soak.
