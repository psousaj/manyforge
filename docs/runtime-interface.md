# Runtime contract

`packages/sandbox` (`@manyforge/sandbox`) is the internal typed contract: types, typed errors and pure structural validation. It contains no adapter and enforces nothing. `packages/boxlite-runtime` (`@manyforge/boxlite-runtime`) is the BoxLite adapter that implements it on hardware-isolated microVMs (issue #7); see [BoxLite adapter](#boxlite-adapter). There is no other adapter, no host-execution fallback and no Docker/shell runtime.

The `SandboxRuntime` interface exposes `capabilities()`, `create(spec)`, `start(id)`, `stop(id)`, `destroy(id)`, `exec(id, argv, options)`, `copyIn`/`copyOut`, `exposePort`, `serve`, `inspect`/`list` and `stats`. Create accepts an immutable image/artifact reference, a resource budget, network policy, declared guest ports, scoped volume mounts and lifecycle policy. Return stable runtime IDs and private endpoints. `exec` takes an argv array with mandatory `timeoutMs` and `maxOutputBytes`; `copyIn`/`copyOut` require `maxBytes`; `exposePort` and `serve` return a private endpoint. Start, stop and destroy are idempotent, and creating a sandbox for an owner and purpose that already has an identical live sandbox returns that sandbox (a different spec for it fails with `conflict`). Values are passed as structured data, never interpolated into a shell string. Build and dynamic adapters share the interface but have distinct security policies. Reconcile actual instances against durable desired state after crash; orphan handling is bounded and audited.

## Create spec

- `purpose`: `build` or `runtime`.
- `owner`: `projectId` and `deploymentId`, linking the instance to durable desired state for reconciliation.
- `source`: an OCI image reference pinned by `@sha256:` digest, or an artifact ID plus its `sha256`.
- `resources`: `cpuCount`, `memoryMiB`, `diskMiB` and `maxLifetimeSeconds`, all positive integers with no defaults.
- `network`: intent only. `none` (no egress), `allowlist` (host and port destinations) or `public_internet` (egress to public internet addresses only: never private, loopback, link-local, shared/CGNAT, metadata, multicast or host addresses; no port or hostname granularity).
- `ports` (optional): guest TCP ports the management side may reach through `exposePort`/`serve`. They are declared at creation because the runtime publishes them when the instance is created.
- `volumes`: project-scoped mounts with `volumeId`, a safe unique absolute `mountPath` and an explicit `readOnly` boolean.

## Failures and capabilities

`SandboxError` has exhaustive codes: `unsupported_capability`, `invalid_spec`, `invalid_request` (a request on an existing sandbox was refused: path, size, digest, undeclared port), `capacity_exhausted`, `timeout`, `cancelled`, `workload_exited` (carries the exit code of a served process that died), `unavailable_runtime`, `conflict` and `not_found`. Messages are built from typed fields only and never echo tenant-controlled values. Declared capabilities are `exec`, `copy_in`, `copy_out`, `expose_port`, `serve`, `stats`, `volumes`, `network_none`, `network_allowlist` and `network_public_internet`. `assertSupportedSpec` fails with `unsupported_capability` when an adapter does not report a capability the spec needs, instead of silently weakening the spec.

## Validation is not enforcement

`validateSandboxSpec` and `assertValidSandboxSpec` check structural invariants only: digest and identifier form, positive integer bounds, allowlist shape, declared ports, volume project scope, and safe unique absolute mount paths. They enforce nothing at runtime: resource bounds, network intent and volume scope are declarations that an adapter must enforce or reject, and the contract promises no isolation. The contract sets no policy (no default or maximum resources, approved images or destinations, privilege decisions) and does not choose host paths for `copyIn`/`copyOut`; callers derive them from validated IDs. Reconciliation, orphan handling and audit remain the control plane's responsibility, using `list` and `owner`; the BoxLite adapter additionally reconciles its own boxes at startup. An adapter must never fall back to host execution.

## BoxLite adapter

Status: implemented and exercised on real KVM (native on the OVH nested-KVM host, and inside the hardened container profile below). This is evidence for issue #7, not a production-readiness claim: see [what is not covered](#gaps-toward-14-dynamic-hosting). Pinned: Bun 1.4.5, `@boxlite-ai/boxlite` 0.16.4. The SDK is reached only through the narrow port in `packages/boxlite-runtime/src/sdk.ts`, which the type checker verifies against the real SDK types; unit tests substitute a double (test files only), the KVM suite never does.

### Opening, ownership and reconciliation

`BoxliteSandboxRuntime.open(options)` is the only way in. Options are explicit and have no resource defaults: `homeDir` (the BoxLite home), `stateDir` (ManyForge's own records, lock and staging; separate from and not nested in `homeDir`), `jailerEnabled` (must be stated), and `limits` (max sandboxes, total memory, per-sandbox CPU/memory/disk/lifetime ceilings, `exec` output and transfer ceilings). Optional: `artifactBaseImage`, `extraExcludedAddresses`, `keepAliveCommand`, `isOwnerLive`, `onAudit`, `onDiagnostic`, `createTimeoutMs`.

- **Single runtime per home.** A lock file in `stateDir` identifies its holder by pid, process start time and boot id, so a SIGKILLed controller or a restarted container (pid 1 again) leaves a lock that is recognised as stale. A second holder fails with `conflict`. BoxLite also refuses a second runtime on a home; that failure is mapped to `conflict` too.
- **Records.** Every sandbox has a JSON record in `stateDir/sandboxes` (atomic write). BoxLite knows boxes, only the record says which are ManyForge's and what they were created for. `destroying` is persisted before any destructive step so an interrupted destroy is completed at startup.
- **Startup reconciliation** (under the lock, before any sandbox call): orphan `boxlite-shim`/`bwrap` processes of this home are terminated (SIGTERM, grace, SIGKILL, identity re-checked by pid and start time) because the shim's command line carries no home path, so open descriptors under `<home>/boxes/` are the evidence; boxes without a trustworthy record (no record, corrupt record, other box id) are removed; records whose box is gone are dropped; destroys in progress are completed; sandboxes for which `isOwnerLive(owner, purpose)` returns false are destroyed; anything still running is stopped and owned sandboxes are recorded `stopped`; empty per-box cgroups (`rmdir` only) and stale `/tmp/bl-<uid>/<id>` directories of removed boxes are cleaned. The `ReconcileReport` (`runtime.reconciliation`) and the `onAudit` events list what was done; cleanup failures are reported and are not fatal.
- A process can open a home **once**: the SDK keeps its lock for the whole life of the process (it survives `close()` and garbage collection on 0.16.4). `close()` is therefore terminal; call it at shutdown.

### Network policy

Egress is denied by default and never relies on an SDK default (the SDK default reaches the host, its Docker bridge and neighbouring containers, M0 section 4).

| Intent | BoxLite configuration |
|---|---|
| `none`, no `ports` | `outbound: disabled` (no interface) |
| `none`, with `ports` | `allowNet: ["192.0.2.1/32"]`, a non-routable sink: all egress denied while published ports still work (`outbound: disabled` also removes the inbound path) |
| `public_internet` | `allowNet` = CIDR complement of the non-public IPv4 ranges (`0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, documentation ranges, `192.168/16`, `198.18/15`, `224/3`) and of **every address of the host**, discovered from the interfaces at startup plus `extraExcludedAddresses` |
| `allowlist` | rejected with `unsupported_capability` |

Hostname rules are never generated: M0 showed they are an L7 filter on ports 80/443 that a `Host` header spoof bypasses. Typed host:port allowlists are not offered because BoxLite filters by address only and could not honour the port. IPv4 only: IPv6 reachability and DNS rebinding were not validated. With `none` plus ports, DNS queries still resolve through the gateway (M0): a covert query channel remains. Inside Docker the host's public address is not visible on any interface; pass it as `extraExcludedAddresses`. Published ports are always bound to `127.0.0.1`; `exposePort`/`serve` refuse to return any other address.

### Resources and lifetime

Each box is created with `cpus`, `memoryMib` and `diskSizeGb` taken from the spec, never detached and never auto-removed. Memory has a 128 MiB floor (the smallest size exercised; 8 MiB fails to boot in M0) and the operator ceilings in `limits` apply; `diskMiB` must be a whole number of GiB because BoxLite sizes disks in GiB and rounding up would grant more than declared (rejected as `invalid_spec`). `maxLifetimeSeconds` counts from creation: a timer stops the VM at the deadline and later `start` fails with `timeout`; the deadline is durable, so it survives a restart. Aggregate limits (`maxSandboxes`, `maxTotalMemoryMiB`) fail with `capacity_exhausted` before BoxLite is called. Not enforced or not tested: BoxLite `SecurityOptions` rlimits, network rate limits, fork bombs, disk I/O throttling.

### Lifecycle, exec, serve and copy

- `create` reserves a durable record, calls BoxLite (bounded by `createTimeoutMs`) and cleans up completely on failure. `start`, `stop`, `destroy` are idempotent and serialised per sandbox. After `stop` the adapter verifies from `/proc` that no process of the VM survived, and kills any that did.
- Every box's main process is replaced with an inert keep-alive (`sleep infinity`, configurable). BoxLite ends `exec` for the whole box when the image's own main process exits (`oven/bun` runs a REPL that exits at once, after which every exec failed with the misleading `execution_exists`), so sandbox lifetime must not depend on the image's CMD. Work runs through `exec`/`serve`, never through the image entrypoint.
- A box's VM lives only as long as the JS handle that started it (BoxLite's shim watches a pipe owned by the handle: `Parent death detected`). The adapter keeps one handle per sandbox and never re-fetches per operation; `stop()` invalidates the handle, so a restart fetches a new one. A re-fetched handle that was garbage collected a few seconds later shut the VM down in the first KVM runs.
- `exec` streams stdout/stderr into one shared byte budget (`outputTruncated` says so), kills the guest process at `timeoutMs` (`timeout`) or on abort (`cancelled`), and never starts a stopped sandbox implicitly (`conflict`). Signal exits are reported as 128 + signal.
- `serve` starts the process in the guest, drains and keeps the last 64 KiB of its output (`serveLogs`, adapter only), and returns the loopback endpoint once the published port accepts a connection that stays open (an unbound guest port is reset by the forwarder within milliseconds). A process that exits first fails with `workload_exited`; no readiness within `readyTimeoutMs` kills it and fails with `timeout`. The same request again returns the same endpoint; a different command on the same port is a `conflict`.
- `copyIn` stages the host file privately (O_NOFOLLOW, regular files only, read at most `maxBytes + 1` bytes), verifies the optional `expectedSha256` over exactly those bytes and sends the staged copy, so a file swapped after the check cannot reach the guest. `copyOut` copies a regular file into private staging, enforces `maxBytes` and publishes it without overwriting or following links. Sandbox paths must be absolute and normalised.
- `stats` measures memory (RSS of the whole VMM process tree) and CPU time from `/proc`: `JsBoxMetrics.memoryBytes` reported 2 MB for a 117 MB VM with the jailer on (M0). Disk is the allocated blocks of the box directory.
- For `source: artifact` the adapter uses the configured `artifactBaseImage`; the artifact is delivered with `copyIn` and `expectedSha256`, then unpacked with `exec`.

### Error mapping

SDK failures are mapped from BoxLite's machine code (`errorCode`) to typed `SandboxError`s: not found, conflict (already exists, invalid state, stopped, home lock), capacity (resource exhausted, `ENOSPC`), timeout, otherwise `unavailable_runtime`. The SDK message is not forwarded: BoxLite's `Cause:` line is wrong (M0 F4) and its text can echo tenant values. The `cause` carries only the code and a sanitized, bounded excerpt (without `Cause:` lines); the same excerpt goes to `onDiagnostic` for operators.

### Tests and evidence

Unit tests (test doubles in test files only) run in `bun run test`; they cover policy, state, reconciliation, errors and the process/lock code against real processes. The KVM suite is opt-in and never skips silently:

```sh
# Linux x86_64 glibc, Bun 1.4.5, usable /dev/kvm (user in the kvm group), a disposable work directory.
# HOME/XDG_DATA_HOME must be writable: the SDK extracts about 64 MB of native assets under them on first use.
HOME=<work>/home XDG_DATA_HOME=<work>/home/.local/share \
MANYFORGE_BOXLITE_TEST_DIR=<work> bun run test:boxlite
```

It boots at most two VMs at a time (512 MiB and 1 vCPU at most, 1 GiB disk) and covers: SIGKILL of the controller with reconciliation (owned sandbox back `stopped`, unowned box and unwanted owner removed, no VM process left, lock refused to a second process); lifecycle with a verified tarball in, file out, `/proc` stats, stop/restart/destroy leaving nothing behind, 40 consecutive execs and a VM that survives garbage collection; enforcement of vCPU (97% of one core under two busy loops), memory (OOM inside a 256 MiB guest, host RSS 300 MiB, VM survives), disk (ENOSPC at 867 MiB of a 1 GiB disk), exec timeout (guest process is dead afterwards), output cap, abort and lifetime stop; default-deny egress with a host listener as ground truth (the host's public address and the Docker bridge gateway, the metadata address and loopback are unreachable in `none` with and without ports and in `public_internet`, while `1.1.1.1:443` is reachable as a positive control); and a Bun HTTP server (`oven/bun@sha256:da816670…6a3b`, `bun --no-install`) served on a loopback-only port, refused on the public address, with a crashing workload reported as `workload_exited` and the server stopped with the sandbox.

Recorded results (2026-12-13, OVH VPS: Ubuntu 26.04, kernel 7.0.0-44, 2 vCPU Haswell with nested KVM, 3.8 GiB RAM, `kvm` group per process via `setpriv` as in M0; everything under `/srv/manyforge-m0`; see `docs/validation/m0-ovh-nested-kvm.md` for the host and the before/after procedure):

- Native, jailer off: 7 of 7 tests pass (151 assertions), repeated runs stable. Idle VM RSS 110 MiB, allocated disk about 1–2 MiB for an idle alpine-class box, warm lifecycle test about 5 s, Bun server ready in about 2 s.
- Hardened container (`debian@sha256:8aa5a7bf…b44a0`, `--user 1000:1000 --group-add 991 --device /dev/kvm --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --memory 1500m`, `HOME`/`XDG_DATA_HOME` on a bind-mounted volume, jailer off): 6 of 6 run tests pass; the egress test is skipped there because it needs a listener on the host outside the container's network namespace.
- Compiled executable smoke (native, jailer off, `env -i PATH=/usr/bin:/bin`, cold home): `bun build --compile --target=bun-linux-x64 --external playwright-core` of a 30-line entry that embeds the addon (`with { type: "file" }`, `NAPI_RS_NATIVE_LIBRARY_PATH`) and opens the adapter produced a 207 MB executable that created a sandbox, started it, ran `bun --version` in the guest (1.4.5) and destroyed it. This was not run inside the container and is not part of the suite.
- Not run on this host: jailer on (needs a root-installed AppArmor profile and `libcap2`, M0 section 3), more than two VMs, soak, IPv6.

Observations that changed the adapter (all reproduced on 0.16.4): the main-process dependency above; the handle lifetime above; `stop()` invalidating the handle; one runtime per home per process lifetime; `BOXLITE_RUNTIME_DIR` is where BoxLite looks for its runtime binaries, not where it extracts them (pointing it at an empty directory fails with `The VM failed to start`), so relocate extraction with `HOME`/`XDG_DATA_HOME` only; `exec` `maxOutputBytes` must be 1024–10485760 when using `execSync` (the adapter streams and bounds output itself); with the jailer off the shim dies with its controller within about half a second even when SIGSTOPped (a parent-death signal), so real orphans arise only with the jailer on or detached boxes (M0 F1), which is why the reaper is verified against real processes in unit tests but was not met by a real VM here.

### Gaps toward #14 (dynamic hosting)

- **Volumes** (`volumes: false`): needs a project-scoped mount design with the data service (ADR 0008/0009). The adapter rejects specs with volumes.
- **Typed allowlist destinations** (`network_allowlist: false`): builds and installs that need registry egress must use `public_internet` today (any public address, any port). A per-destination policy needs a proxy or firewall layer BoxLite does not offer.
- **Health-gated routing, restart policy and log streaming**: `serve` returns an endpoint after a TCP-level readiness check; HTTP health checks, crash restart, port-to-hostname routing through Caddy and persistent logs belong to #14. VMs die with the controller, so every deploy must be re-served after a restart (reconciliation marks them `stopped`).
- **Source builds and artifact transport**: nothing here unpacks or validates tenant tarballs on the host (that stays in the artifact pipeline); large payloads cost seconds through `copyIn` (M0: 100 MB about 3–4 s).
- **Capacity beyond the M0 budget**: no test beyond two concurrent VMs, no soak, no fork-bomb or I/O-throttle test, no image eviction (one distinct guest image costs about 0.4 GB of BoxLite home).
- **Jailer-on native mode**: supported by an option but untested here; needs the AppArmor profile step and `libcap2` (M0). The cgroup reaper (F3) is only unit tested.
- **Compiled executable in the container**: the smoke above ran natively only; the production entry point, the image and the container profile together are untested.

### Docker image changes needed (not applied: the Dockerfile is unchanged)

For tenant execution in the container profile above (jailer off; native assets and flags verified here and in M0):

- Runtime stage: keep distroless `cc` (non-root 65532) and a compiled executable that embeds the platform addon (`import … with { type: "file" }` plus `NAPI_RS_NATIVE_LIBRARY_PATH` before the SDK loads, `--external playwright-core`, literal dynamic imports; M0 section 2). The asset directory and the state directories below are the only writable paths besides `/tmp`.
- **Writable asset directory:** set `HOME` and `XDG_DATA_HOME` to a path on the data volume (for example `/data/home`). The SDK extracts about 64 MB (`boxlite-shim`, `libkrunfw.so.5`, `boxlite-guest`, `mke2fs` tools, `bwrap`) under `$XDG_DATA_HOME/boxlite/runtimes/<version-hash>` on first use; with a read-only root filesystem nothing else works. Do not set `BOXLITE_RUNTIME_DIR`. The directory must not be on a `noexec` mount (M0).
- **BoxLite home and ManyForge state** on the data volume as two separate directories (for example `/data/boxlite` and `/data/sandbox-state`).
- **Writable `/tmp`** (tmpfs): BoxLite creates `/tmp/bl-<uid>` socket directories; without it start fails with `Read-only file system`.
- **`libcap2`** (`libcap.so.2`) is needed only by the extracted `bwrap`, that is only when the jailer is on. Jailer-off runs passed on distroless without it (M0 t1/p2) and on `debian:13-slim` here. Install it (or copy the library into the image) only if native-style jailer mode is ever enabled in the container, which M0 could not make work.
- **Run flags:** `--device /dev/kvm`, `--group-add <host kvm gid>` (numeric; `stat -c %g /dev/kvm`), `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only`, non-root. No `--privileged`, Docker socket, added capabilities or `seccomp=unconfined`. This differs from the current static-only image, which needs none of it; keep a separate Compose profile or service for dynamic hosting.
- Pass the host's public address to the adapter (`extraExcludedAddresses`); the container cannot see it.
- Memory budget: about 115–125 MiB idle RSS per VM plus the guest working set (a 256 MiB guest peaked at 300 MiB), plus the controller.

## M0 validation

M0 validates the native BoxLite SDK on Bun and the compiled executable, OCI compatibility, KVM access, network isolation, persistence, cleanup and resource overhead. Node may serve as a diagnostic baseline, not a second implementation. The evidence is in `docs/validation/m0-ovh-nested-kvm.md`; reopen the architecture decision only on documented blockers. None was found in the adapter work: the findings above are adapter requirements.
