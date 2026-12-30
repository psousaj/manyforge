# ADR 0012 — Dynamic artifact hosting mode
Status: Accepted (owner decisions in the issue #14 planning session). This record is the contract for issue #14 (v0.2.0). Implemented so far: block 1 (runtime descriptor, catalog, upload validation, `artifact_runtimes`), block 2 (per-project environment values), block 3 (BoxLite artifact delivery and serve hooks) and block 4 (the hosting supervisor: instances, health-gated rollouts, restarts, reconciliation, logs; see [hosting](../hosting.md)). Routing through the gateway, the REST and MCP surface and wiring into the server follow in later blocks and this ADR is updated as each lands. Customer exposure remains unapproved ([ADR 0007](0007-static-artifact-only-mode.md)); nothing here lifts those gates.

This extends [ADR 0007](0007-static-artifact-only-mode.md) and [ADR 0003](0003-microvm-isolation.md). ADR 0007's `static-artifact-only` mode is **unchanged** and still refuses to run any tenant code. Where ADR 0007 lists "Astro SSR, Elysia, any dynamic workload, any tenant code execution" as out of scope, that is now true only of that mode.

## Context
v0.2.0 needs Astro SSR and Elysia sites hosted from pre-built artifacts. The production host has one nested-KVM VM with little memory to spare (the ManyForge container is the only large tenant of it), BoxLite is validated there with the jailer off inside a hardened container ([runtime interface](../runtime-interface.md), [M0 nested-KVM validation](../validation/m0-ovh-nested-kvm.md)), and artifacts are immutable and already content-addressed ([ADR 0002](0002-artifact-first.md), [ADR 0011](0011-artifact-blobs-in-s3-compatible-object-storage.md)). Source builds remain out of scope for this mode.

## Decision

### A new mode: `MANYFORGE_MODE=artifact-hosting`
It hosts **pre-built artifacts**, static and dynamic, and never builds source. Static artifacts behave exactly as in `static-artifact-only`. A dynamic artifact carries a runtime descriptor (below) and its server code runs **only inside a BoxLite microVM**: never on the host, never in the ManyForge process, never in a container the platform shares with tenants. If the microVM runtime cannot start (no `/dev/kvm`, missing native assets, runtime refuses), the mode refuses to start or the workload is not served; there is no host fallback.

`static-artifact-only` keeps its meaning and its refusal: an artifact that contains a runtime descriptor is rejected there (`422 dynamic_hosting_disabled`), because serving it as static files would publish the server bundle (and anything baked into it) as downloadable files. `disabled` keeps its meaning.

Until the hosting runtime is wired (later blocks of #14), `startServer` **refuses to start** (before opening or creating anything) with `MANYFORGE_MODE=artifact-hosting`, naming what is missing. The alternative, running as static plus descriptor validation, was rejected: it would accept dynamic artifacts and let previews and publishes serve their server code as static files. The mode value is accepted by configuration parsing so the variables of the later blocks can be added without another breaking change; tests that build the application directly (not through `startServer`) can exercise it.

### Tenant code runs in BoxLite microVMs inside the hardened ManyForge container, jailer off
This is the validated deployment profile (docker image, `--cap-drop ALL`, `no-new-privileges`, read-only root, `/dev/kvm` plus the `kvm` group added, no Docker socket, no blanket privileged mode). BoxLite's own jailer cannot start inside Docker, so isolation rests on the hardware boundary (KVM), the container's confinement of the VMM process, and the controls below. This is a recorded decision, not a claim that the jailer's additional layer is unnecessary: the threat model keeps that residual risk ([threat model](../threat-model.md)). Native Linux installs may turn the jailer on.

### Network egress: `none` by default
A workload's guest has no network path out: no host, no other tenant, no metadata service, no public internet. The admin-only opt-in `public_internet` allows public destinations and keeps every non-public address range blocked (the adapter's non-public CIDR list, the host's own interface addresses and the Docker bridge). It is set by the operator through the management API with an admin credential; a project-scoped token and an agent cannot grant it. *The last clause is superseded for full-access grants by the [amendment of 2026-12-30](#amendment-2026-12-30-full-access-grants-may-open-egress).* Inbound traffic reaches the guest only through the ManyForge routing layer.

### Runtime catalog: Bun only, immutable aliases
*"Bun only" is superseded by the [amendment of 2026-12-30](#amendment-2026-12-30-compiled-linux-binaries); immutability and the tenant having no choice of image stand.*

The descriptor names a runtime by an **alias** from a catalog built into ManyForge, never an image reference. v0.2 has one entry, `bun-1.4.5`, pinned to the exact `oven/bun` index digest already validated by the adapter's tests (`sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b`, Bun 1.4.5 on alpine). An alias is immutable: its image never changes; a new Bun version is a new alias and a ManyForge release. Tenants cannot choose an image, a registry, a tag or a digest. Both `astro-ssr` and `elysia` artifacts are Bun programs started from their `entry`. The artifact must already contain everything it needs (compiled output and `node_modules` if any); nothing is installed at start.

The catalog and the descriptor parser live in `packages/artifacts` (`runtime-descriptor.ts`), a dependency-free module that the server (upload validation) and the future `packages/hosting` (starting the workload) both already depend on, so the catalog has one definition and `boxlite-runtime` stays unaware of tenant concepts. The image digest is also named by the BoxLite integration suite's default image; the two must be changed together when the pinned image changes.

### The runtime descriptor
`.manyforge/runtime.json` inside the artifact. The artifact manifest (version 1) and the digest algorithm do not change: the descriptor is an ordinary manifest entry, so the digest covers it and the same artifact always means the same runtime configuration. UTF-8 JSON, at most 16 KiB, exact keys, nothing unknown accepted:

| key | rule |
| --- | --- |
| `schema` | `1` |
| `kind` | `astro-ssr` or `elysia` (`binary` added 2026-12-30, below) |
| `runtime` | an alias in the catalog (`bun-1.4.5`) |
| `entry` | a manifest path ending in `.js`, `.mjs` or `.cjs`, not under `.manyforge/` |
| `port` | optional integer 1024–65535, default 3000 |
| `health` | required: `{ path, timeoutSeconds }`. `path` (required) is origin-form: one leading `/` (not `//`), at most 256 bytes of printable ASCII, no query, fragment, backslash or `..` segment. `timeoutSeconds` is optional, 5–120, default 30 |
| `memoryMiB` | optional integer: the guest's memory. 96–4096 structurally and within the operator's minimum and maximum (see the amendment at the end); absent means the operator's default |
| `env` | optional (default empty), `{ required: [...], optional: [...] }`, each list optional: names `^[A-Z_][A-Z0-9_]{0,127}$`, at most 64 in total, no duplicates; `PORT`, `HOST`, `NODE_ENV` and `MANYFORGE_*` are reserved for the platform |

**CPU, disk and lifetime are never in the descriptor; guest memory is, bounded by the operator.** See the amendment at the end of this ADR: `memoryMiB` is the one resource a tenant may declare, because only the app knows how small its guest can be, and the operator's minimum and maximum are the limits applied by the platform.

The descriptor is validated **while the upload streams**: the file is accumulated up to 16 KiB as the store consumes it, and an invalid descriptor makes the artifact stream throw before it ends, so nothing is committed. The failure is `422 runtime_descriptor_invalid` with `details.field` naming the offending field and never echoing a value. A dynamic artifact is also capped at 128 MiB in total (static artifacts keep the 256 MiB admission limit). The validated descriptor is recorded per `(project, digest)` in SQLite (`artifact_runtimes`, migration 0010: immutable, enforced by triggers); because the artifact is the source of truth, a missing row (for example after a database restore while the artifact is still in the bucket) is rebuilt by re-parsing the descriptor from the artifact.

`/.manyforge/*` is never served on a preview or site host, for static artifacts too: the descriptor and anything under that directory are platform data, not site content.

### Environment: separate preview and production scopes
Environment values (secrets) are held per project and **per scope**, `preview` and `production`, never shared between them. Values are write-only through the API (listed by name, never returned), sealed at rest, redacted from logs, and injected into the guest only for the declared names. A preview of a dynamic artifact therefore never receives production secrets. The descriptor declares names; it never carries values. **Implemented in block 2** (migration `0011_project_env`; the `packages/secrets` crypto shared with ManyForge Auth; `GET`/`PATCH /v1/projects/:id/env`; the MCP tools `list_env` and `update_env`; `MANYFORGE_SECRETS_KEY`, required in `artifact-hosting` mode and refused in the others; see the [REST API](../api.md#environment-values)). Each update writes a new full-snapshot revision per affected scope, sealed with AES-256-GCM under HKDF info `mf-env-v1` and the AAD `projectId|env.<scope>.<NAME>.r<revision>|keyVersion`; revisions only go up; pruning goes through a prune gate and never removes the newest revision. Nothing reads the values yet: injection and rollouts are later blocks, which must also pin the revisions they use so pruning skips them. The key has no rotation and no recovery: if it is lost, the values are lost ([Docker deployment](../deploy-docker.md#manyforge_secrets_key-and-its-backup)).

### No WebSockets in v0.2
The routing layer proxies HTTP request/response only. Upgrade requests are refused. Server-sent events are subject to the platform's response timeouts. Revisit with evidence from the first customer.

### Resource defaults
Lean, sized for the production host (the instance cap below is superseded by the amendment at the end: there is no cap by default): `MANYFORGE_RUNTIME_MAX_INSTANCES=2`, `MANYFORGE_RUNTIME_MAX_MEMORY_MIB=512` (the total across all running guests, not per guest), a ManyForge container budget of about 1100 MiB, and admission floors below which the host refuses to start another guest: **600 MiB of free memory and 3 GiB of free disk**. These are defaults of variables introduced with the runtime block; the numbers are recorded here so the host sizing and the Compose memory limit agree. Instances beyond the limit queue or are refused with `503`; they are never allowed to oversubscribe the host. On-demand activation and scale-to-zero remain v0.4.0.

### Customer exposure gates still apply
Nothing in this ADR approves customer exposure. Before any public preview or customer deployment of a dynamic site, ADR 0007's and AGENTS.md's gates still apply and additionally: tenant isolation verified on the production profile (egress `none` proven from inside a guest, no path to the host, other guests or metadata), quotas enforced, environment scopes and redaction verified, health-gated routing and cleanup after crash verified, durable recovery and backup/restore (including artifacts in the bucket and the derived descriptor table), and the owner's separate approval.

## Consequences
- A new mode value and, in later blocks, runtime variables; `static-artifact-only` deployments are unaffected and their digests are identical.
- Uploads gain an extra, bounded validation step and an extra response field (`runtime`), `null` for static artifacts.
- A tenant cannot influence the image, the resources or the network policy through the artifact; only through names the operator approves.
- Only Bun programs are hosted. A site that needs another runtime waits for a catalog entry and a ManyForge release.
- The 128 MiB cap and the 512 MiB guest budget mean large dynamic artifacts and memory-hungry SSR apps are refused or fail health; that is intended on this host.

## Alternatives rejected
- **Run as static plus validation until the runtime exists:** unsafe (above).
- **Tenant-chosen image or image digest:** a tenant could pull arbitrary code and registries, and the host would have to trust an image it has never validated.
- **Resources in the descriptor:** lets an artifact ask for more than the host has.
- **Reusing one env scope for previews and production:** a preview link given to a customer would execute code with production secrets.
- **Node and Deno runtimes now:** no validated image, more surface to patch; a catalog entry can be added later.
- **Host-side Bun process under a sandbox wrapper:** forbidden by the architecture: tenant code never runs on the host.

## Rollback
Rolling back the ManyForge **binary** to a release older than a migration this database has applied (for example 0033) is refused at startup (`unknown migration`): restore the backup taken before the upgrade. To stop running tenant code without changing the binary, set `MANYFORGE_MODE=static-artifact-only` (or `disabled`). Dynamic artifacts already stored stay in the store and are not served; their rows in `artifact_runtimes` are harmless. No data is deleted.

## Block 4: the hosting supervisor (implemented)
Decided and built in `packages/hosting` ([documentation](../hosting.md), [KVM evidence](../validation/hosting-ovh-kvm.md)):
- **Instances are recreated, never resumed.** One microVM per instance, `owner.deploymentId = rin_<id>`, rebuilt from SQLite after any controller restart; the adapter is opened with `isOwnerLive = () => false`.
- **The release pointer moves only after a candidate passed the health gate**, in one immediate transaction with the rollout's `switched` status, and routing is promoted in the same synchronous block. A failed gate, a refused move or a crash before that point leaves the old release and its instance untouched.
- **Health:** two consecutive 2xx within the descriptor's `timeoutSeconds`, polled every 500 ms with the public `Host`; liveness every 15 s, three failures restart.
- **Restarts:** same VM with 1, 2, 4, 8, 16, 32, 60 s backoff; five exits in 15 minutes is a crash loop, one fresh VM is tried, then the instance is `failed` and routing is 503. No automatic rollback.
- **Capacity, in the owner's lean budget:** 2 instances and 512 MiB of guest memory, floors of 600 MiB `MemAvailable`, cgroup headroom and 3 GiB of disk. A preview never evicts; a production rollout pauses the least-recently-routed preview; another project's production is never evicted.
- **Logs:** a 256 KiB redacted ring per instance, an hour of retention for destroyed ones, a 64 KiB redacted file (0600) for crashed or failed ones.
- **Environment revisions in use are pinned** (live instances, unfinished rollouts, the last completed rollout), by the store and by triggers.
- **Astro recipe:** `vite.ssr.noExternal: true` (dependencies bundled). The pruned-closure alternative does not fit the upload admission limit of 5,000 entries.

## Amendment (2026-12-17): guest memory per instance, and no instance cap by default

**Why.** The host has 3.8 GiB and two vCPUs. A fixed 256 MiB guest and a default cap of two instances kept many small apps off a host that has room for them. Memory, not a count, is what the host runs out of.

**Decisions.**
- **Memory is per instance.** The descriptor gains one optional key, `memoryMiB` (integer). It is the single resource a tenant may declare, and the earlier rule "resources are never in the descriptor" is narrowed to CPU, disk and lifetime. Rationale: the app is the only party that knows how small its guest can be; the operator keeps control through bounds the tenant cannot cross, and an app that declares nothing gets the operator's default (256 MiB).
- **Operator bounds.** `MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB` (default 96, never lower), `MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB` (default 512), `MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB` (default 256, within them). A descriptor outside min..max is refused at upload: `422 runtime_descriptor_invalid`, `details {field: "memoryMiB", reason: "out-of-range"}` (`invalid` for a non-integer). The descriptor itself is bounded structurally to 96..4096, so a stored artifact stays readable when the operator's bounds change; the supervisor clamps to the operator's current bounds when it starts the VM.
- **The floor is 96 MiB** (`RUNTIME_MIN_MEMORY_MIB`): the guest kernel and agent (about 50 MiB, from the M0 measurements of a 256 MiB guest with a 37 MiB Elysia server) plus about 40 MiB for the app. It is a documented floor, **not a measured one**: no guest under 128 MiB has been booted in the repository's evidence (the adapter's old floor was 128; 8 MiB fails to boot). A boot test at 96 on real KVM is outstanding.
- **Persistence.** `artifact_runtimes.memory_mib` (migration 0026), nullable: `NULL` is undeclared, so the operator default applies.
- **No instance cap by default.** `MANYFORGE_RUNTIME_MAX_INSTANCES` is optional (any integer 1..100000); unset, `capacity.instances.max` is `null`. The former range of 1 to 16 and default of 2 had no technical reason behind them: instance ids are random, host ports are dynamic and there are no per-VM subnets. The memory total, `MANYFORGE_RUNTIME_MAX_MEMORY_MIB` (default 512, the **sum of running guests at their own sizes**), is the bound; where a finite count is needed the BoxLite adapter derives it as `floor(total / minimum)`.
- **Admission is all or nothing, before anything is created.** One instance of `M` MiB must fit the cap (if set), the guest total, `MemAvailable - (M + 128) >= floor` and the cgroup headroom `>= M + 128` (128 MiB is the VMM overhead; no cgroup limit means unbounded), else `503 runtime_capacity` with nothing created. The floor check is therefore stricter than before (previously `MemAvailable >= floor` ignored the VM about to start). A production rollout may pause least-recently-routed previews, chosen by memory, but only when pausing some of them makes it fit; otherwise it pauses nothing and is refused.
- **The container's memory limit is optional** (`CONTAINER_MEMORY_LIMIT` unset means `mem_limit: 0`, unlimited). The operator then balances the total against the host's other services; the sizing formula is in [deploy-docker](../deploy-docker.md#sizing-the-memory).

**Consequences.** More, smaller apps fit; the host-side cost of a tiny VM (about 115 MiB resident plus its guest) exceeds its guest memory, so the guest total undercounts host cost when VMs are many and small, which is why the host floor and the VMM allowance in admission remain. Websockets, scale-to-zero and a measured sub-128 MiB boot remain open.

## Amendment (2026-12-30): compiled Linux binaries

**Why.** Owner decision (issue #29): host any HTTP server compiled for Linux x86-64 (`bun build --compile`, Go, Rust) without adding a runtime per language. This widens the scope beyond Astro and Elysia and supersedes "Only Bun programs are hosted".

**Decisions.**
- **A third kind, `binary`, and a second immutable alias, `linux-x64-v1`.** Each catalog entry declares the kinds it runs, so `binary` runs only on `linux-x64-v1` and the Bun kinds only on `bun-1.4.5`. The tenant still chooses no image. A newer image is a new alias (`linux-x64-v2`).
- **Image:** `gcr.io/distroless/cc-debian13` (Google's distroless, Debian 13, glibc 2.41), the `debug` variant, pinned by index digest. It has what a compiled server links to (glibc, `libgcc_s`, `libstdc++`, OpenSSL, zlib), CA certificates and time zone data, and the BusyBox `sleep`, `mkdir`, `tar` and `rm` the adapter runs in the guest; about 31 MB unpacked. Rejected: `debian:trixie-slim` (no CA certificates, about 84 MB), `buildpack-deps:trixie-curl` (about 188 MB), the Debian 12 distroless (older glibc).
- **Start:** `["/app/<entry>"]`, no tenant arguments, no shell; `PORT`, `HOST=0.0.0.0` and `NODE_ENV` as for Bun apps. Health gate, restarts, liveness, rollouts, recycling, egress and resource limits are the same code path.
- **Delivery:** the entry of a `binary` app is the only guest file with mode 0755. The host store keeps 0600, and nothing of the tenant runs on the host.
- **Upload check:** the first 64 bytes of `entry` must be a 64-bit little-endian x86-64 ELF of type `ET_EXEC` or `ET_DYN` with a non-zero entry point. It rejects mistakes early and is not a security boundary (the microVM is): a static PIE and a shared library are both `ET_DYN`, and missing libraries are only found at start.
- **A program that cannot start** fails the health gate like any other, and the live release keeps serving. A missing shared library puts the loader's message in the instance log. A missing ELF interpreter (a musl-dynamic program) ends with exit code 127 and only the guest's own line `executable '/app/<entry>' not found in $PATH` (observed on KVM; BoxLite 0.16.4's source uses 126 when not permitted). When a `binary` exits 126 or 127 having printed nothing of its own, the supervisor adds a fixed line suggesting a static or glibc build.
- **Per-file limit.** A Bun binary is about 104 MiB, over the 64 MiB per-file admission limit. An artifact that contains the descriptor may have a file up to 128 MiB; its total stays capped at 128 MiB, and static artifacts keep 64 MiB. With an S3 blob cache smaller than 128 MiB, the limit is the cache size.
- **Reserved names are unchanged.** `BUN_*` and `NODE_OPTIONS` stay reserved for every kind: a Bun-compiled program reads them, and the environment belongs to the project, which may switch kinds between releases.
- **Persistence:** migration 0033 rebuilds `artifact_runtimes` with the wider `kind` check, keeping every row, constraint and trigger.

**Evidence and what is open.** The fixtures (`packages/hosting/fixtures/build-binaries.ts`) were run in the pinned image with **plain Docker**, a compatibility check and not a microVM validation: programs of 104 MiB (Bun), 5.5 MiB (Go, static) and 0.4 MiB (Rust, glibc) answered with resident memory of about 29, 6 to 7 and 2 MiB (much of it reclaimable file pages). The same fixtures then ran on **KVM microVMs** on the production host (2026-12-30, commit `7609fbc`, BoxLite 0.16.4, throwaway projects over the remote MCP): Go, Rust and Bun each went through upload, preview, health gate, publish and rollback, and served an environment value; `DATABASE_URL` reached the Rust server. The binary with a missing library was refused at publish with the loader's message in its preview log while the live release kept serving, a script was refused at upload (`not-elf`), and the musl binary failed as described above. Starting took 2 to 4 s for Go and Rust and about 12 s for Bun, plus one image pull. Resident memory of the whole VM process on the host, one idle sample each: Rust 119 MiB and Go 124 MiB (`memoryMiB` 96), Bun 174 MiB (128); the two live Bun apps on the same host used 158 and 194 MiB (256). Cloudflare answered `413` to a 109 MB request body and let a 64 MB one through to ManyForge.

A compiled Rust probe in the same guest (egress `none`) could not connect to public addresses, the metadata address, the Docker bridge or the container network, saw no `/dev/kvm` or Docker socket, and had 1 CPU, about 73 MiB of memory (`memoryMiB` 96) and only the platform's and the project's variables. Names still resolve in that guest, the DNS channel already recorded from M0 ([runtime interface](../runtime-interface.md)). A program that never listens was refused at publish (`health_gate_failed`) and the live release kept serving.

**Still open:** the KVM cases in `hosting.boxlitetest.ts` were not run as a suite; a complete authenticated gzip upload through Cloudflare was not run (the Bun artifact went through the chunked MCP upload).

## Amendment (2026-12-30): full-access grants may open egress

**Why.** Owner decision: an agent that deploys an app which calls an external service must be able to turn that access on, without the operator doing it by hand. This reverses "an agent cannot grant it" for full-access grants.

**Decisions.**
- `PUT /v1/projects/:id/runtime/egress` and the MCP tool `set_internet_access` change the policy. Both need full access: an admin token, the dashboard session or a full-access grant, like `create_project`. A project token or a one-project grant is refused.
- The default stays `none`. `public_internet` keeps its meaning: every public address and port over IPv4; private ranges, the metadata address, the host and the Docker bridge stay blocked.
- A live dynamic app is moved by a health-gated `recycle` rollout. A running preview changes at `restart_preview`.

**Accepted residual risk.** A full-access agent steered by injected text (in logs, pages or files) can open one project's egress. That project's code can then send its data out, or abuse the host's IP address.

**Mitigations.** The full-access requirement; the tool description and agent guide ask for the user's agreement (guidance, not a control); one server log line per change with the kind of credential; the policy and each VM's policy are visible in the runtime view and the dashboard's API; private ranges stay blocked. There is no audit record beyond the log.

