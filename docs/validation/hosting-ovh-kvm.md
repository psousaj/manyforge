# Hosting supervisor on real KVM (issue #14 block 4)

Status: executed 2026-12-13 on the owner's OVH host (the host of [m0-ovh-nested-kvm.md](m0-ovh-nested-kvm.md), where the production ManyForge container runs). The [hosting supervisor](../hosting.md) was run against real BoxLite microVMs, real SQLite, the real filesystem artifact store and real HTTP; nothing in the suite is mocked. This is evidence for block 4 of #14, not a production-readiness claim: customer exposure remains unapproved ([ADR 0007](../adr/0007-static-artifact-only-mode.md)), the gateway proxy (block 5), the REST/MCP surface (block 6) and the server wiring (block 7) are not built, and the suite's proxy is a 40-line harness, not the gateway.

## Method and limits

- Suite: `packages/hosting/src/integration/hosting.boxlitetest.ts` (`bun run test:hosting`), a driver that spawns `controller.ts` as a separate process (the real adapter, supervisor, SQLite, store and a tiny loopback proxy) and talks to it over stdin/stdout. A separate process is what makes the SIGKILL test possible. The fixtures are first-party apps built by `packages/hosting/fixtures/build.ts` (an Elysia bundle in three markers, an Astro SSR app in two recipes).
- Host: OVH VPS, Ubuntu 26.04, 2 vCPU with nested KVM, 3,814 MiB of RAM, 38 GB disk, `kvm` group 991. Bun 1.4.5 copied from the developer machine, BoxLite SDK 0.16.4, jailer off. The adapter was opened with the M0 budget: **at most 2 sandboxes, 256 MiB and 1 vCPU each, 1 GiB disk, 512 MiB in total**; those are adapter limits, not test conventions. The supervisor's own floors (600 MiB `MemAvailable`, 3 GiB of disk) were active too.
- Safety: work only in `/srv/manyforge-m0` (`experiments/m0/ovh/run-hosting-suite.sh`): the process ran as uid 1000 with `kvm` as a per-process group through `setpriv` and no capabilities, under a watchdog that kills everything of ours below 600 MiB `MemAvailable` or 3 GB free disk (sampled every 2 s; **it never fired**). The production container `manyforge-qcvydgrt3vbrdbmfhunvfpss-20261213T175500` was only listed and inspected read-only; nothing else on the host was touched. `/srv/manyforge-m0` and `/tmp/bl-1000` were removed afterwards.
- A local run was not possible: this developer machine's `/dev/kvm` is not usable by BoxLite (`KVM could not be opened`).

## Runs

Five runs, in order: (1) 3 of 10 pass: harness defects (previews not approved, a command field colliding with the request id); (2) 9 of 10: the Astro closure failed because the supervisor's own delivery bound was 5,000 entries, aligned afterwards to the store's persisted ceiling of 10,000; (3) 10 of 10 in 105.0 s; (4) 10 of 10 in 103.7 s, with a failed-candidate timeline added to the report: it showed that the bad fixture's 32 s was a stale `elysia-bad` build still carrying the default 30 s timeout while `build.ts` said 8 s, not a supervisor problem; (5) **10 of 10 in 81.9 s with the rebuilt fixture: the numbers below.** Runs 3, 4 and 5 agree on every measurement except the one that run 4 explained.

## Results of the final run (2026-12-13 19:18–19:19 UTC)

| What | Observed |
| --- | --- |
| Controller start on an empty database (adapter open plus reconcile) | 615 ms (reconcile 27 ms) |
| Elysia preview ready, **cold** (fresh BoxLite home: asset extraction, image pull, VM boot, delivery, `serve`, health gate) | 7,918 ms; VM RSS 201 MiB; host `MemAvailable` 2,121 MiB after |
| Preview scope used, not production | the preview answered `env: hello-preview` |
| Redaction | the workload printed `secret-in-log: <value>`; the ring held `secret-in-log: [REDACTED:FIXTURE_SECRET]` and not the value |
| First publish, with the preview's VM still live (2 VMs) | 1,777 ms |
| **Publish v2 under load** (a request every 25 ms through the proxy) | rollout 2,390 ms; **193 requests, 0 failed** (all 200); p50 4 ms, p95 12 ms, max 40 ms; the live digest changed once, v1 then v2; the old instance went `ready, draining, destroyed`; 1 VM left |
| **Crash, then restart** (`process.exit(9)` in the guest) | back in **2,009 ms** in the **same VM**: events `exited:9`, `restarting:1`, `ready`; of 30 polls at 100 ms during the gap 19 were not 200 (18 × 503 `restarting`, 1 × 502) |
| **Health-gated rollback** v2 to v1 under load | rollout 2,477 ms; 168 requests, 0 failed; digest sequence v2 then v1 |
| **Bad candidate** (health answers 500, `timeoutSeconds` 8) | the candidate listened 1.1 s after it started and was declared unhealthy at 9.59 s; **409 requests, 0 failed, every one served by v1**; pointer unchanged; the candidate's VM destroyed (1 VM left) |
| **SIGKILL of the controller**, then a new controller | the VM died with it (no sandbox left for the new controller to destroy: `leftoverSandboxesDestroyed: 0`); new controller start to ready **2,428 ms** (reconcile 2,064 ms: instance `lost`, production recreated, health-gated); first successful GET **4,950 ms after the kill**, of which 2,500 ms is a deliberate wait the test inserts before starting the new controller; the recreated instance served the same release (v1) |
| Astro SSR, recipe bundled | 17 files, 1,195,683 bytes; preview ready 2,818 ms; `bun 1.4.5` rendered, `/healthz` 200; publish 2,206 ms |
| Astro SSR, recipe closure | 9,576 files, 59,961,736 bytes (about 88 MB on disk): **refused under the upload admission limits** (`too many entries`, limit 5,000); with the store's ceiling raised to 10,000 it ran: stored in 13.6 s, preview ready in 10,900 ms |
| VM RSS (all BoxLite processes together) | 201 MiB (1 VM), 391 MiB (Elysia production plus Astro bundled), 501 MiB (Elysia production plus Astro closure) |

The suite prints one `RESULT` line per measurement and writes the same lines to `<work>/results.jsonl`.

### Host, before and after

| | before | after |
| --- | --- | --- |
| `MemAvailable` | 2,174 MiB | 2,327 MiB |
| Swap used | 1,388 MiB | 1,518 MiB |
| Free disk on `/` | 6 GB (5.3 GiB) | 6 GB (5.3 GiB) |
| Docker images / volumes / networks / running containers | 17 / 17 (hash `031a9e32`) / 12 / 16 | 17 / 17 (hash `031a9e32`) / 12 / 16 |
| Production container | restarts 0, started 2026-12-13T17:55:05Z, running | restarts 0, same start time, running |
| `iptables-save` (counters stripped) | `a4991c7e` | `a4991c7e` |
| `lsmod`, AppArmor profiles (225), `kvm` group members (none), `/dev/kvm` mode, `/srv`, `/tmp/bl-*`, BoxLite cgroups and processes | identical | identical |

Everything but time, memory, swap, disk and home size is identical (`experiments/m0/ovh/host-snapshot.sh`, taken before and after). An earlier pair (runs 1 to 3) showed a different `iptables-save` hash: that script hashed the chain packet counters (`[123:456]`), which change on every read (two reads three seconds apart differed), so it was changed to strip them; the stripped hash was not taken for that first "before" (limitation). Over all five runs the watchdog saw a **lowest `MemAvailable` of 1,488 MiB** (floor 600) and a **lowest free disk of 5 GB** by `df -BG` (floor 3); the work directory peaked at 487 MiB, the trimmed workspace install was 307 MiB, bun 107 MiB; free space ended at 4.6 GiB while running.

## Astro SSR recipe

**Decision: bundle the dependencies (`vite.ssr.noExternal: true`).** Both recipes run the same app on Bun 1.4.5 (`bun --no-install server/entry.mjs`) inside the microVM; the difference is the artifact. Bundled: 17 files and 1.2 MB, ready in 2.0 to 2.8 s, about 190 MiB of VM RSS. Pruned closure (dependencies external, a production `node_modules` copied from the closure script): **9,576 files and 60 MB, which does not fit the 5,000-entry upload admission limit**, takes 13.6 s to store and 10.9 s to become ready, and about 300 MiB of VM RSS. A recipe an agent cannot upload is not a recipe. The limits of the bundled recipe: native modules cannot be bundled (the `sharp` image service is not covered, as in M0), and an app that resolves a package by a dynamic `import()` of a computed name needs that package left external. The M0 observation that Bun auto-installs a missing package without `--no-install` is why the supervisor always passes it.

## Not covered by the real-KVM run

Covered only by the unit tests (fake runtime and clock): the liveness restart after three failed checks, the crash loop and the fresh VM, the backoff schedule beyond the first step (1 s was observed; 2, 4, 8, 16, 32, 60 s were not), preview lifetime and eviction, the 6 days 23 hours recycle, capacity floors, drain with outstanding leases, reconciliation of interrupted and switched rollouts and of several previews, log retention. Not run at all: egress `public_internet`, the Compose container profile (the controller ran natively, not in the hardened container), the compiled executable, more than two VMs, a soak, an artifact in object storage, websockets. The persisted crash log (mode 0600, redacted) was seen on disk in an earlier run but is asserted only in the unit tests.
