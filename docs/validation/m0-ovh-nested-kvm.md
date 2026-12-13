# M0 validation on a nested-KVM host (issues #1–#4)

Status: executed 2026-12-13 on the owner's OVH host. This report supersedes the hosted-runner
blocker in [m0-issue-1.md](m0-issue-1.md) with real hardware-virtualized evidence. It records what
ran, what failed and what was not tested. It does not close any issue: acceptance remains with the
owner. Section 7 lists open items per issue.

All experiment code is in `experiments/m0/ovh/` (diagnostic only, not production code, never imported
by ManyForge). Every number below was observed in the runs described; nothing is extrapolated.

## 1. Environment and pinned inputs

### Host (before any change)

| Item | Value |
|---|---|
| Provider / type | OVH VPS, itself an OpenStack/KVM guest (NIC MAC `fa:16:3e:…`) with nested virtualization |
| OS / kernel | Ubuntu 26.04 LTS, `7.0.0-44-generic`, x86_64, glibc 2.43 |
| CPU | 2 vCPU, `Intel Core Processor (Haswell, no TSX)`, `vmx` + `ept`, `kvm_intel nested=Y` |
| Memory / swap | 3814 MiB total, about 2.1 GiB available at start; 2 GiB swap (1.3 GiB used by the host's own workloads) |
| Disk | `/dev/sda1` 38 GB, 7.0 GB free at start |
| `/dev/kvm` | `crw-rw---- root:kvm`, `kvm` GID **991**; the `ubuntu` user is **not** in `kvm` |
| Docker | 29.8.2; AppArmor + seccomp builtin profiles active |
| Security sysctls | `kernel.apparmor_restrict_unprivileged_userns=1`, `kernel.unprivileged_userns_clone=1`, `user.max_user_namespaces=11848` (read, never written) |
| Other tenants | 16 production containers (Coolify, NPM, cloudflared, Vaultwarden, Postgres, Zabbix, AI Memory, Executor, the ManyForge container). Untouched. |

### Pinned versions

| Component | Version / pin |
|---|---|
| Bun | 1.4.5 (`1.4.5+a7733435c`, linux-x64 glibc), `bun build --compile --target=bun-linux-x64` |
| BoxLite SDK | `@boxlite-ai/boxlite` **0.16.4**; native addon `@boxlite-ai/boxlite-linux-x64-gnu` 0.16.4 (lockfile integrity `sha512-CtZ3MD6nxLjTkF1O9P5olQrFcB69BDKMYZwj5/eZmh+uGS+eaN7+GqJyxxISYFB9LHaauGslCI/xprI0KmjCUA==`); runtime asset dir `v0.16.4-f938ccd-dac7ace53a2a` |
| Guest kernel (libkrunfw) | 6.12.87 (`uname -r` inside the guest) |
| Guest image (lifecycle, bench, net) | `alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f` (same pin as `m0-issue-1.md`) |
| Guest image (workloads) | `node:22-alpine` by tag, Node 22.2x. **Digest not recorded** (limitation). |
| Docker base (ManyForge image base) | `gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd` |
| Docker base (comparison) | `debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0` (`debian:13-slim`) |
| Docker test target | `busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec` (`busybox:1.37`) |
| Astro / adapter / vite | 7.5.1 / `@astrojs/node` 11.2.0 / vite 8.4.2 (lockfile in `experiments/m0/ovh/workloads/astro-app`) |
| Elysia | 1.4.32; Bun musl runtime 1.4.5 |

### How `/dev/kvm` was reached without a permanent group change

`sudo` on this host allows run-as-user only (`(ALL) NOPASSWD: ALL`, no run-as-group), so `sudo -g kvm`
is refused. The wrapper `experiments/m0/ovh/run-kvm.sh` instead runs

```sh
sudo -n setpriv --reuid=1000 --regid=1000 --groups=1000,986,991 --inh-caps=-all --bounding-set=-all -- env … <cmd>
```

so the process runs as uid 1000 with `kvm` as a **per-process** supplementary group and **no capabilities**.
`/etc/group` was never modified (`getent group kvm` stays empty before and after). Probe result as that
user: `KVM_GET_API_VERSION=12`, `KVM_CREATE_VM` ok.

## 2. Issue #1: Bun + native BoxLite SDK + compiled executable

### Results

| Criterion | Result |
|---|---|
| Native SDK import under Bun | pass |
| Full lifecycle `create → start → exec → copyIn/copyOut → publish port → metrics/info → stop → remove → runtime shutdown`, then leftover scan | **pass**. Source: jailer off and jailer on. Compiled executable: jailer on (native) and jailer off (Docker) |
| `bun build --compile` executable, run with `env -i PATH=/usr/bin:/bin`, alone in an empty directory, no Bun/Node/`node_modules` on the host | **pass** (full lifecycle, cold first run included) |
| Detached VM recovery | pass (survives a SIGKILLed creator; new process lists, execs, stops it). **Finding F1:** with the jailer on, `stop()+remove()` leaves the VM running (see below) |
| Error handling | typed errors, fast failure, no leaked VM (table below) |
| Cleanup | clean for non-detached boxes. **Findings F1–F3** for jailer/detach/cgroups below |

Compiled executable: 207,464,624 bytes (final build sha256 prefix `6205573f480a704c`), built in about 1.3 s,
embeds the 98,182,648-byte addon via `import … with { type: "file" }` plus
`process.env.NAPI_RS_NATIVE_LIBRARY_PATH = addonPath` before the SDK loads (same approach as the earlier
fixture). **`--external playwright-core` is required**: the SDK barrel pulls in `browserbox.js`, which
has an optional `playwright-core` import; without the flag the build fails with `Could not resolve:
"playwright-core"` (reproduced). The first build attempt used a template-literal dynamic import and
silently bundled only 2 modules; entries must use **literal** dynamic imports.

### Native assets (identified)

The addon (`boxlite.linux-x64-gnu.node`, 98 MB) embeds the VMM assets and extracts them **at first use**
to `$HOME/.local/share/boxlite/runtimes/<version-hash>/` (64 MB; `HOME` and `XDG_DATA_HOME` were both set to a
private directory; which of the two BoxLite reads was not isolated). `BOXLITE_RUNTIME_DIR` exists in the
binary (string present) but was **not** tested. Extracted files:

| File | Size | Notes |
|---|---|---|
| `boxlite-shim` | 26,661,080 | the VMM process (libkrun); statically linked |
| `libkrunfw.so.5` | 21,431,992 | guest kernel; copied next to the shim under `<home>/shims/<hash>/` |
| `boxlite-guest` | 11,395,408 | in-guest agent |
| `mke2fs`, `guest-mke2fs`, `guest-resize2fs`, `debugfs` | 2.8 MB, 560 kB, 399 kB, 3.4 MB | rootfs ext4 tooling |
| `bwrap` | 166,464 | jailer; **dynamically links `libcap.so.2`** |

Shared-library needs observed with `ldd`: addon → `libgcc_s.so.1`, libc, libm, libdl, libpthread;
`bwrap` → `libcap.so.2`; `boxlite-shim` static; compiled executable → glibc only. A glibc host or image is
required by construction (gnu addon, glibc Bun target); the distroless `cc-debian13` base works. musl images were not tested for the controller process.

### Paths BoxLite writes outside its `homeDir`

| Path | Purpose | Lifetime |
|---|---|---|
| `$HOME/.local/share/boxlite/runtimes/<hash>/` | extracted assets | persistent |
| `$HOME/.boxlite/apparmor/boxlite-bwrap` | generated AppArmor profile (jailer) | persistent |
| `/tmp/bl-<uid>/<box-id>/box.sock` | per-box unix socket (fixed `/tmp`, short path) | removed by `remove()`; stale after a hard kill |
| `/sys/fs/cgroup/user.slice/user-<uid>.slice/user@<uid>.service/boxlite/<box-id>/` | per-box cgroup (jailer on) | **never removed** (F3) |

The first run used the default `HOME` and wrote to `/home/ubuntu/.boxlite` and `~/.local/share/boxlite`;
those were deleted immediately, and every later run set `HOME` to the work directory.

### Timings (jailer on unless noted)

| Operation | Observed |
|---|---|
| Cold first run, compiled, fresh home (asset extraction + alpine pull + create + start) | 3,278 ms (`stageImagePrepare` 2,188, `stageBoxSpawn` 457, guest boot 544) |
| Warm `create + start + first exec`, 5 runs | 750 / 504 / 547 / 471 / 566 ms (median 547); `guestBootDurationMs` 390–533 |
| `execSync` round trip | 3–31 ms |
| `copyIn` / `copyOut` small file | 6–17 ms |
| `stop()` (non-detached) | 146–175 ms |
| `remove()` | 2–8 ms |
| `exec` with 2 s timeout on `sleep 30` | rejects after 2,004 ms: `internal error: execution timed out` |

### Error handling (jailer on)

| Case | Result |
|---|---|
| nonexistent image | `storage error: Failed to pull image … [UNAUTHORIZED]` after 330 ms |
| duplicate box name | `invalid argument: box with name '…' already exists` (2 ms) |
| `memoryMib: 8` | `engine reported an error: The VM failed to start.` |
| `cpus: 0.01` | `invalid argument: cpus must be finite and between 0.125 and 255` |
| `exec` on a never-started box | succeeds: the box is started implicitly |
| missing binary in guest | exit 127, `executable '/no/such/binary' not found in $PATH` |
| `get` unknown box | `null`; `remove` unknown box throws `not found` |
| `start()` with the jailer on but bwrap blocked | fails closed: `configuration error: The sandbox could not be initialized on this host.`; no silent fallback to unsandboxed |
| second runtime on the same home dir | `Another BoxliteRuntime is already using directory … Only one runtime instance can use a BOXLITE_HOME directory at a time.` (runtime lock) |

All SDK errors surface with code `GenericFailure`; callers must parse messages, there is no stable error enum.

### Findings

- **F1 (jailer + detach leak).** With the jailer on, a `detach: true` box stopped with `stop()`+`remove(force)` leaves the inner `bwrap` and
  the `boxlite-shim` (the actual VM) running, re-parented to PID 1, with the box record already deleted. Reproduced twice: once with a different
  process doing the stop (reattach) and once when the **same** process created and stopped the box. With the jailer **off**, the reattach variant was clean (the same-process variant was not run with the jailer off). Non-detached boxes
  with the jailer on were clean in every lifecycle run. In the second reproduction the leaked processes were not in the per-box cgroup (`/proc/<pid>/cgroup` showed the SSH session
  scope), so `cgroup.kill` on the box cgroup would not have reaped them. They were killed with `kill -9`. The adapter needs a /proc-based reaper.
- **F2 (parent death).** Non-detached box, jailer off, controlling process SIGKILLed: the shim died with it; the box record and
  `/tmp/bl-<uid>/<id>` remained. A new runtime reports it as `stopped`, and `remove()` clears both. Not tested for jailer-on non-detached.
- **F3 (cgroup leak).** 49 empty per-box cgroup directories accumulated in this session (one per jailer-on box, removal never performed
  by BoxLite). Their `memory.max`, `cpu.max` and `pids.max` were all `max`: with default options the jailer cgroup applies **no limits**; resource limits
  came from the VM configuration (section 4). They were removed with `rmdir` at cleanup.
- **F4 (misleading diagnostic).** On a missing `libcap.so.2` BoxLite prints `Cause: AppArmor restricts user namespaces`. This is a fixed heuristic; the real
  `bwrap` stderr line a few lines above it is the cause. Do not trust the "Cause:" line.

## 3. Issue #2: BoxLite in Docker and native

### Native (host, no container)

| Configuration | Result |
|---|---|
| uid 1000 + transient `kvm` group, jailer **off** | pass |
| same, jailer **on**, no AppArmor profile | **fails closed** (`bwrap: setting up uid map: Permission denied`) because of `kernel.apparmor_restrict_unprivileged_userns=1` |
| same, jailer on, BoxLite-generated profile loaded with `apparmor_parser -r` | pass (bwrap → bwrap → shim; cgroup per box) |

The generated profile (`boxlite_bwrap` + stacked `boxlite_unpriv_bwrap`) is bound to the extracted `bwrap` path, grants `userns`,
`mount`, `pivot_root`, broad file access to that binary, and denies capabilities in the child. It was loaded temporarily (profile count 225 → 227) and
**unloaded at cleanup** (back to 225). This was a deliberate, reversible exception; no sysctl or kernel module was touched. A distro-style
profile (`/etc/apparmor.d/bwrap-userns-restrict` exists on this host) or a system `bubblewrap` was **not** tested. Native jailer-on therefore needs a one-time root step
(profile install) plus `libcap2`.

### Docker (container, `--device /dev/kvm`, no privileged mode, no socket)

Base image for the cases below: distroless `cc-debian13:nonroot` (the production ManyForge base), compiled executable bind-mounted read-only, BoxLite home on a bind mount.

| Case | Flags (besides `--memory 1g --pids-limit 512`) | Result |
|---|---|---|
| **t1 (minimal)** | `--user 1000:1000 --group-add 991 --device /dev/kvm --cap-drop ALL`, jailer off | **pass** (full lifecycle, forward, stop, remove, 0 leftovers) |
| n1 | t1 without `--group-add` | `/dev/kvm: permission denied` |
| n2 | t1 without `--device` | `/dev/kvm does not exist` |
| n3 | `--user 0:0 --device /dev/kvm --cap-drop ALL` | fails: `Failed to chown …/etc/shadow to 0:42: Operation not permitted` (root needs `CAP_CHOWN` at least; not further minimized) |
| n4 | n3 plus `--group-add 991`, `no-new-privileges` | same failure |
| **p2 (hardened)** | t1 plus `--security-opt no-new-privileges --read-only --tmpfs /tmp:rw,nosuid,nodev,size=16m` (`HOME`/`TMPDIR` on a writable volume) | **pass** |
| p1 | read-only without a writable `/tmp` | fails: `Failed to create socket symlink dir /tmp/bl-1000: Read-only file system` |
| j1, j2, j4 | jailer on, distroless, default / `seccomp=unconfined` / `SYS_ADMIN` | fail: `libcap.so.2: cannot open shared object file` (distroless has no libcap) |
| d1 | jailer on, `debian:13-slim` (has libcap), default seccomp+AppArmor | fail: `No permissions to creating new namespace` |
| d2 | d1 + `seccomp=unconfined` | fail: `bwrap: Failed to make / slave: Permission denied` |
| d3 | d1 + `--cap-add SYS_ADMIN` | fail: same as d2 |
| d4 | d1 + `seccomp=unconfined` + `apparmor=unconfined` | fail: `setting up uid map: Permission denied` (unconfined processes are covered by the host's userns restriction) |
| d5, d6 | `apparmor=unconfined` only; plus `SYS_ADMIN` | fail |

**Minimal verified set:** a **non-root** user, `--device /dev/kvm`, `--group-add <host kvm GID>` (numeric; `stat -c %g /dev/kvm`, 991 here), a writable BoxLite
home (volume), and a writable `/tmp` (tmpfs is fine). Everything else stayed at Docker defaults: default seccomp and AppArmor profiles, `--cap-drop ALL`,
`no-new-privileges` and a read-only rootfs all work. Not required: `--privileged`, the Docker socket, added capabilities, `seccomp=unconfined`,
`/dev/net/tun`.

**The jailer could not be made to work inside Docker with any combination tried on this host.** In Docker mode run with `jailerEnabled: false`; the
container (non-root, default seccomp/AppArmor, no capabilities) is then the only sandbox around the shim, and the VM hardware boundary is the tenant
boundary. A custom AppArmor profile permitting `userns` inside the container was not attempted.

### Restart and cleanup in Docker (distroless, minimal flags + `no-new-privileges`)

| Test | Result |
|---|---|
| `docker stop` of a container with a running VM | exits in 0.24 s; no shim left on the host (the shim lives in the container PID namespace); box dir stays in the volume |
| `docker kill` | not exercised: the second container had already exited (name collision below) before the kill was issued |
| New container on the same volume creating a box with the same name | fails: `box with name … already exists` (stale record) |
| Recovery run in a new container | `listInfo` shows the stale box as `stopped`; `stop`+`remove` succeed; volume has 0 boxes |
| Warm boot Docker vs native (jailer off both) | Docker median 557 ms (first boot 2,310 ms incl. image pull); native 546 ms |

### Unsupported or unsuitable hosts (observed or recorded earlier)

- No usable `/dev/kvm`: WSL2 (`ENODEV`) and GitHub-hosted runners (`EACCES`, see [m0-issue-1.md](m0-issue-1.md)).
- Non-glibc userlands (the addon is `linux-x64-gnu`).
- Root-in-container with all capabilities dropped (n3/n4).
- Native jailer-on on distros with `apparmor_restrict_unprivileged_userns=1` unless a profile is installed; Docker jailer-on on this host.

## 4. Issue #3: isolation and resource limits

Limits respected: at most 2 microVMs at once, each ≤ 512 MiB and 1 vCPU. 3 GB disk budget: peak footprint 2.2 GB in the work dir plus about 170 MB of Docker images.

### Boot, idle memory, concurrency

| Measurement | Jailer on (native) | Jailer off (native) | Docker (jailer off) |
|---|---|---|---|
| Warm boot total, 5 runs | 750 / 504 / 547 / 471 / 566 ms (median 547) | 624 / 519 / 498 / 599 / 546 (median 546) | 2,310 (incl. pull) / 759 / 557 / 448 / 557 (median 557) |
| Idle RSS, 128 MiB VM | 115.9 MiB (PSS 112.8) | 112.5 | 114.4 |
| Idle RSS, 256 MiB VM | 117.4 (PSS 114.3) | 114.4 | 115.3 |
| Idle RSS, 512 MiB VM | 122.8 (PSS 119.7) | 119.5 | 120.3 |
| 2 concurrent 512 MiB VMs, both ready | 549 ms; RSS 122.7 + 122.5 (PSS ≈ 99.5 each); host MemAvailable −152 MiB | 581 ms; −164 MiB | 640 ms; −183 MiB |

Idle RSS is about 112–123 MiB regardless of configured guest RAM, mostly the libkrun/guest-kernel baseline. With the jailer, RSS is the sum of the 3-process tree (2 bwrap ≈ 2 MiB each).
`JsBoxMetrics.memoryBytes` is unreliable with the jailer (reported 2 MB, the bwrap process, vs 117 MB real), so measure from `/proc`.

### Enforcement (jailer on, 256 MiB / 1 vCPU guests)

| Limit | Test | Observed |
|---|---|---|
| vCPU | 2 busy loops for 6 s in a `cpus: 1` guest | guest `nproc` = 1; host CPU 5.82 s in 6.02 s wall = **97%** of one core |
| fractional CPU | same, `cpus: 0.5` | guest `nproc` = 1 (rounded up); host CPU **51%**: throttled to the requested fraction |
| Memory | guest process buffers 600 MB (`head \| tr \| sed`) in a 256 MiB guest | guest OOM killer killed `sed` at about 200 MB; host RSS peak **303.8 MiB** (256 + about 48 overhead); VM kept running. Host RSS did **not** shrink after the guest freed the memory (no balloon observed) |
| Disk | write 1.5 GB in a `diskSizeGb: 1` guest | stopped at 971 MB with ENOSPC; guest `df` 992 MB total |
| Guest RAM visible | `MemTotal` | 256 → 236,864 kB; 512 → 494,528; 128 → 108,036 |

Not tested: `SecurityOptions` rlimits (`maxMemory`, `maxProcesses`, …), network rate limits (`advanced.network_rate_limit` exists in the SDK), fork bombs, disk I/O throttling, more than 2 VMs (by instruction).

### Network isolation (guest → anything)

Method: TCP connect-only probes (`nc -w 3 host port`, no payload) from inside the guest. Targets: internet, the host's public IP (`:22` sshd, `:80` NPM), the Docker bridge gateway sshd, an `mf-m0-target` container I created on the default bridge, one **neighbouring production container** on a different bridge (HTTP port, connect only), `169.254.169.254:80`, and BoxLite's own gateway addresses.

**Default policy** (`outbound: enabled`, no `allowNet`), **native host**:

| Target | Result |
|---|---|
| internet (IP and DNS name, :443) | open |
| host public IP :22 and :80 | **open** |
| Docker bridge gateway :22 (host sshd) | **open** |
| container on a Docker bridge (mine) | **open** |
| neighbouring production container on another bridge | **open** |
| `192.168.127.254:22` (gvproxy "host" alias) | **open** (host sshd) |
| `169.254.169.254:80` | blocked (the **host itself can reach it**: HTTP 200; only the status code was fetched, never the content) |
| `192.168.127.1:80` (gvproxy gateway) | blocked (`:53` DNS on the same address is reachable: seen under the complement allowlist) |

**Default policy inside Docker** (container on the default bridge, jailer off): internet, host public IP :22/:80, bridge gateway sshd and the container on the same bridge are open; the neighbouring container on **another** bridge, `192.168.127.254` and metadata are blocked. The guest inherits the container's reachability.

So the default policy gives a guest a path to the host and to neighbouring services. It must never be used for tenant workloads.

**Restricting egress** (`network.outbound.allowNet`):

| Policy | Result |
|---|---|
| `["1.1.1.1/32"]` | only that address open; host, bridges, containers, metadata and other internet all blocked |
| `["0.0.0.0/0"]` | identical to the default (all internal targets open) |
| `["example.com"]` | **L7 hostname filter for ports 80/443 only**: HTTP/HTTPS to `example.com` work, `neverssl.com` fails, but TCP connects to other IPs on 80/443 succeed. **Bypassable:** `wget --header='Host: example.com' http://<host public IP>/` got a response from the host's port 80. A hostname rule is not a security boundary |
| CIDR complement (98 entries): `0.0.0.0/0` minus RFC1918, CGNAT, loopback, link-local, `192.0.0.0/24`, `198.18/15`, `224/3` and the host's own public `/32` | internet open (`1.1.1.1:443`, `8.8.8.8:53`, `example.com:443`); host public IP :22/:80, bridge gateway, container IPs, production container, metadata and `192.168.127.254` all **blocked**; only the gvproxy DNS `192.168.127.1:53` stays open |
| dummy allowlist `["192.0.2.1/32"]` (TEST-NET) | all egress blocked **while a published port still serves inbound** (`200 ok`); DNS names still resolve through gvproxy (a query channel remains) |
| `outbound: disabled` | guest has no network interface (`ip -4 addr eth0` → 0 addresses); **publishing a port is rejected** (`ports require network.outbound.mode="enabled"`) and `tunnel` is rejected (`box networking is disabled`): there is no inbound path |

**Inbound exposure:** published ports default to `hostIp 0.0.0.0` (listener `*:18080` observed). With `hostIp: "127.0.0.1"` the listener is `127.0.0.1:18082`; the public IP gets `ECONNREFUSED`. The host must proxy; ManyForge must always set `hostIp`.

Not tested: IPv6 paths and DNS rebinding (named in `docs/threat-model.md`), whether the host's own firewall exposes a `0.0.0.0` publish, raw-socket tricks.

### Filesystem and process isolation (from inside the guest)

`/dev/kvm` absent; `/srv` and `/home` exist but are image directories; `/proc/1/cgroup` is `0::/`; no virtiofs/9p mounts; only standard devices. The guest runs as `root` (image default). The host-side shim runs as the controller's uid (1000 here), so a VMM escape would land as that user; with the jailer it also sits under bwrap + a no-new-privs AppArmor child profile (not exercised by an escape attempt).

### Firecracker

Not evaluated: no blocker was found in BoxLite for these criteria. The open BoxLite issues are F1, F3 and the network defaults, all mitigable in the adapter.

## 5. Issue #4: workloads in microVMs

All three ran from the **compiled-and-extracted** pipeline described in section 2 (the Bun host process only supplies the SDK); each workload ran in a jailer-on microVM with `allowNet: ["192.0.2.1/32"]` (all egress denied), published on `127.0.0.1:<port>`, and was reached from the host with HTTP. The Astro app was built on the dev machine, not on OVH; the apps are mine, not tenant code.

| Workload | Artifact (immutable, sha256 in `workloads/artifacts.sha256`) | Guest runtime |
|---|---|---|
| Elysia 1.4.32 | `bun build --compile --target=bun-linux-x64-musl --minify`: one 103,183,896-byte binary | none (needs `libstdc++`, present in `node:22-alpine`, **absent from plain `alpine`**) |
| Astro SSR (`@astrojs/node` standalone) | `dist/` + pruned production `node_modules` (about 100 packages), 34 MB, 4.97 MB `tar.gz` | Node 22 |
| Same Astro artifact | same | Bun 1.4.5 musl binary (100,988,344 B) copied into the guest, `bun --no-install` |
| Astro SSG | `dist/` (one page), 1 file | served **outside** the sandbox from the host over HTTP (`python3 -m http.server`; Caddy not part of this run): 200 |

### Per-run numbers (256 MiB / 1 vCPU, 2 runs each; times are host-observed)

| Workload | VM boot | artifact copy-in | setup | process → first HTTP 200 | **create → first 200** | median / p95 latency (100 GETs) | server RSS in guest | VM RSS on host | host MemAvailable Δ |
|---|---|---|---|---|---|---|---|---|---|
| Elysia | 838 / 872 ms | 3,755 / 2,869 | 21 / 25 | 152 / 192 ms | **4,768 / 3,963 ms** | 0.92 / 2.16 ms; 1.07 / 2.78 | 37 MiB | 283.3 / 284.7 MiB | −201 / −241 MiB |
| Astro / Node | 806 / 752 | 220 / 204 | 1,562 / 1,442 (untar) | 800 / 644 | **3,391 / 3,044** | 2.22 / 9.29; 2.43 / 11.2 | 83 MiB | 267.4 / 266.8 | −187 / −153 |
| Astro / Bun | 793 / 753 | 3,999 / 2,877 | 1,592 / 1,256 | 570 / 391 | **6,956 / 5,283** | 3.54 / 11.73; 2.53 / 6.96 | 65 MiB | 307.8 / 308.3 | −256 / −227 |

Responses verified: Elysia `/health` (JSON) and `POST /echo` (`{"echoed":{"hi":"m0"}}`); Astro `/` rendered HTML naming the runtime (`node 22.2x`, `bun 1.4.5`) and `/api/health`. The first-ever `node:22-alpine` pull plus first boot took 8,813 ms. Guest `MemAvailable` after start was 159–178 MiB of 231 MiB.

**Pair run** (Elysia + Astro/Node concurrently, 512 MiB each): both ready in **6,455 ms**, VM RSS 288.5 and 271.9 MiB, host MemAvailable −480 MiB (1,822 MiB available at the end of the measurement), median latency 1.02 and 2.74 ms, p95 2.83 and 16.12 ms, clean teardown, 0 leftover processes.

Notes:

- The process itself is up in 130–200 ms (Elysia) or 400–800 ms (Astro); **almost all of the cold time is artifact transport and extraction**, not the VM or the framework. A 100 MB single binary costs about 3–4 s through `copyIn`; a 5 MB tarball about 0.2 s.
- **Bun/Node compatibility.** The same Astro `dist/` runs on Node 22 and on Bun 1.4.5. **Bun appears to auto-install a missing package** from the network when there is no `node_modules`: the plain `dist/` ran under Bun locally while Node failed with `ERR_MODULE_NOT_FOUND` for `clsx`. That is consistent with Bun's auto-install; the fetch itself was not separately confirmed. The artifact must ship its production dependency closure and run with `bun --no-install`; the guest ran with all egress denied and still worked.
- **Immutable artifact format used:** Astro = `tar.gz` of `dist/` plus a pruned `node_modules` (closure script `workloads/closure.mjs`; `sharp` excluded, so the Astro image service is not covered); Elysia = a single compiled executable. SHA-256 recorded for each; no manifest format was defined here (belongs to #8).
- Not tested: building inside a microVM (needs registry egress, i.e. an allowlist from section 4), persistent volumes / host bind mounts (`volumes` option exists), stdout/stderr log streaming from the guest, health-gated routing, SSG build in a sandbox.

## 6. Cleanup and before/after comparison

Created and removed: `/srv/manyforge-m0`, `/tmp/bl-1000`, `/tmp/mf-m0-snap.sh`, `/home/ubuntu/.boxlite` and `~/.local/share/boxlite` (first run only, removed
at once), 49 empty BoxLite cgroup directories plus their parent `…/user@1000.service/boxlite`, the container `mf-m0-target`, the loaded AppArmor profiles (`apparmor_parser -R`), and the
three images pulled for Docker tests (by digest, so no tag of any other image was touched; shared layers with the production image are reference-counted). Docker build cache: never used.

| Item | Before | After |
|---|---|---|
| `/` free space | 7.0 G (7,423,885,312 B) | 7.0 G |
| Docker images (count, size) | 16, 6.822 GB | 16, 6.822 GB (same repositories and IDs) |
| Docker containers | 16 (830.5 MB) | 16 (833.1 MB, production writable-layer growth) |
| Docker volumes | 16, list hash `f3d9ae74…` | 16, list hash `f3d9ae74…` (identical) |
| Docker networks | 11 | 11 (identical IDs); I created none |
| Container/image names | as listed | identical |
| `/srv` | empty | empty |
| AppArmor profiles loaded | 225 | 225 (227 while the generated profile was loaded) |
| `iptables-save` hash | `6fa1eaac…` | `6fa1eaac…` (identical) |
| `lsmod` hash | `d7bdd348…` | `d7bdd348…` (identical on re-check; one earlier sample differed by a refcount) |
| Groups (`kvm` empty, `docker: ubuntu`) | as found | unchanged |
| `/dev/kvm` | `crw-rw---- root:kvm`, mtime Dec 9 | same mode and owner; mtime now Dec 13 14:23 (use, not a change) |
| Listening ports, process count | 358 | not re-compared (host in normal flux) |
| Processes named bwrap / boxlite-shim / mf-m0 | 0 | 0 |
| `sysctl -a` hash | `01d6ef0e…` | not comparable: the hash is not stable between consecutive runs (my filter did not exclude counters such as `kernel.ns_last_pid`); I never ran `sysctl -w`, and the three keys that matter are unchanged |

Residue I cannot remove: kernel audit-log lines (`apparmor="DENIED"/"AUDIT" … userns_create`, from the jailer tests and the failed `bwrap` starts) in `dmesg`/journal, and the host's own memory/disk fluctuation from its production services. Memory availability never fell below about 1.8 GiB and free disk never below 4.4 GB during the runs (abort thresholds were 600 MiB and 3 GB).

## 7. Status, open items and recommendations

### Per issue

- **#1:** SDK import, lifecycle, exec, file transfer, port forwarding, inspection, compiled executable on a clean environment, native asset inventory, detached recovery and error handling are demonstrated. Open: F1 (jailer+detach leak), `BOXLITE_RUNTIME_DIR` untested, noexec temp directory untested here (the earlier fixture recorded that a `noexec` tmpfs breaks addon extraction), compiled binary was **not** run on a second distinct clean machine (this host has no Bun/Node, but it is a developer-managed Ubuntu with Docker and other tooling), jailer-on parent-kill behavior untested.
- **#2:** minimal Docker flags and negative cases recorded; no `--privileged`, no socket. Open: Docker jailer unreachable on this host (decision needed), root-in-container not minimized, no Compose file produced, `systemd` native service not exercised, Docker behavior under host reboot not tested.
- **#3:** boot, RSS/PSS, CPU/memory/disk enforcement, network and filesystem isolation measured. Open: IPv6/DNS rebinding, rate limits, rlimits, fork bomb, more than 2 VMs, long-duration soak.
- **#4:** Astro SSR (Node and Bun) and Elysia serve from microVMs; SSG served from the host. Open: in-VM builds, volumes, logs, Caddy in front.

### Recommendations for the BoxLite adapter (#7)

1. **Treat `outbound` as default-deny.** Never rely on the SDK default. Compute `allowNet` as the public-internet CIDR complement (excluding RFC1918, CGNAT, link-local, loopback, multicast and **every address of the host**), or the dummy `192.0.2.1/32` allowlist for no-egress workloads that still need inbound. Do not use hostname rules as a security control. `outbound: disabled` blocks inbound too, so it cannot serve a workload.
2. **Always set `hostIp: "127.0.0.1"` (or a private address) on published ports**; let Caddy proxy.
3. **Jailer policy per mode:** native: `jailerEnabled: true` with a one-time installer/`doctor` step that installs the AppArmor profile and checks `libcap2`; Docker: `jailerEnabled: false` with the hardened flags in section 3. Detect and fail loudly if the configured policy cannot start (it already fails closed).
4. **Startup reconciliation is mandatory:** `listInfo()`, remove stale records, reap orphan `boxlite-shim`/`bwrap` by scanning `/proc` against known box PIDs (F1), `rmdir` empty per-box cgroups (F3), remove stale `/tmp/bl-<uid>/*`, enforce a single runtime per home directory.
5. **Avoid `detach: true`** until F1 is resolved or worked around; in Docker mode VMs die with the container anyway. Verify process death after `stop()` instead of trusting the return.
6. **Measure memory from `/proc`**, not `JsBoxMetrics.memoryBytes`. Budget about 115–125 MiB idle RSS per VM plus the guest's working set; a 256 MiB guest peaked at 304 MiB host RSS.
7. **Transport small artifacts.** Prefer a `tar.gz` of built output plus a pruned dependency closure (5 MB in 0.2 s) over a 100 MB compiled binary (3–4 s); run Bun with `--no-install`. Evaluate volumes before settling on copy-in.
8. **Build the SDK wrapper to parse messages**: all errors are `GenericFailure`. Pin the SDK, record the runtime asset hash, bundle with `--external playwright-core` and literal dynamic imports, and give BoxLite a persistent `HOME`/`XDG_DATA_HOME` so assets (64 MB) are not re-extracted.
9. **Disk:** one distinct guest image cost about 0.4 GB of BoxLite home after conversion (`node:22-alpine`: home grew from 113 MB to 531 MB with all test layers); plan eviction and pin digests.

### Documentation follow-ups

`docs/distribution.md` (the `/dev/kvm` mapping line) and ADR 0003/0005 gained pointers to this report. No ADR decision is changed: nothing here is a reproducible blocker for Bun + native BoxLite; the findings are adapter requirements.
