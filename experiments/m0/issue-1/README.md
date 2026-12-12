# M0 #1 diagnostic fixture (not production code)

Pinned: Bun 1.4.5 (linux-x64, glibc), `@boxlite-ai/boxlite` 0.16.4 (exact, integrity-locked in `bun.lock`).
Guest image: `alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f`
(alpine 3.22.8 OCI index; see `src/constants.ts`).

## Real-KVM lifecycle probe (for a hosted/ephemeral Linux x64 runner)

```sh
cd experiments/m0/issue-1
bun install --frozen-lockfile --ignore-scripts
bun run kvm          # no arguments, no required environment variables
```

`bun run kvm` is `bash scripts/pidns-launch.sh bun src/kvm-lifecycle.ts`: the supervisor runs as **PID 1 of a
fresh, unprivileged PID namespace** with a namespace-local `/proc`:

```sh
unshare --user --map-current-user --pid --fork --mount-proc --kill-child=SIGKILL -- <exe> ...
```

Reason: pinned BoxLite 0.16.4 signals numeric PIDs (`src/boxlite/src/vmm/controller/shim.rs`,
`graceful_stop` calls `libc::kill(pid, ..)`, force-remove path included). Outside a private PID namespace a
reused PID could reach an unrelated host process. Inside it, only processes of this run exist for the SDK.
No `sudo`, no sysctl/AppArmor/permission/firewall change is made by the launcher. Separately, the
workflow applies a scoped `setfacl` entry for the runner user on `/dev/kvm` only on a disposable
GitHub-hosted VM, only after the inside probe fails to open the device with `EACCES`/`EPERM`, and
then retries once. Other probe failures fail closed.

Preflight (exit **2**, no fallback, never runs on the host instead): the PID-namespace facts below, Linux x64,
Bun == 1.4.5, SDK == 0.16.4, `/dev/kvm` openable `O_RDWR` by the current user. Namespace facts
(`src/pidns.ts`): supervisor is PID 1; `readlink /proc/self` and `NSpid` show only namespace-local ids;
launcher-recorded outer namespace (`MF1_OUTER_PIDNS`) differs from ours; `/proc` holds exactly PID 1; no effective
capabilities; `uid_map` is a single-uid mapping. Any unreadable fact fails. `bun run pidns:check` verifies
just this (no SDK, no KVM).

Reproducible commands (from `experiments/m0/issue-1`):

```sh
bun install --frozen-lockfile --ignore-scripts
bun run test            # pure decision/static tests, no microVM, no namespace
bun run pidns:check     # namespace gating only
bun run kvm             # real BoxLite lifecycle, source mode
bun run kvm:compiled    # builds out/kvm-lifecycle-compiled, runs it through the same launcher
```

The only automated runner is `.github/workflows/m0-kvm.yml` (manual `workflow_dispatch`, `contents: read`, one
`kvm` job, no environments/secrets): `gh workflow run m0-kvm.yml`. It was first dispatched on 2026-12-12 against
commit `d92cd7d` on hosted `ubuntu-24.04`; the real-KVM preflight passed but the PID-namespace preflight failed
closed, so both lifecycle steps were skipped ([run 49003053762](https://github.com/psousaj/manyforge/actions/runs/49003053762),
job 150724140097, 10 s). A second dispatch ([run 49003806890](https://github.com/psousaj/manyforge/actions/runs/49003806890),
job 150726518628) ran on hosted `ubuntu-22.04` (`20261207.385.1`, kernel `6.8.0-1073-azure`): the PID namespace
was created (PID 1, uid map `1001→1001`, `CapEff=0`, namespace-local `/proc`), the outside KVM probe passed
(API 12, `KVM_CREATE_VM`), and the frozen install passed, but the source lifecycle preflight inside the namespace
failed `open(/dev/kvm)` with `EACCES` (node `0660`, `uid/gid 65534` as mapped) and exited 2. The compiled step
was skipped; no SDK boot or lifecycle ran. A third dispatch ([run 49005487621](https://github.com/psousaj/manyforge/actions/runs/49005487621),
job 150731962766) also ran on hosted `ubuntu-22.04`: the namespace preflight passed, the outside probe also failed
`EACCES` (diagnostic), the inside Python probe first failed `EACCES`, the workflow then added the scoped named-user
ACL (`getfacl` showed `user:runner:rw-`, mask `rw-`) and the retried inside probe returned `KVM_GET_API_VERSION=12`
and `KVM_CREATE_VM ok`; the runner groups were `[4, 100, 101, 126, 1001]`, excluding the device GID `109`. The
frozen install passed, but the source lifecycle's Bun supervisor still failed `open(/dev/kvm)` with `EACCES` and
exited 2, and the compiled step was skipped. The ACL made real KVM access work inside the Python probe at that
instant; the preflight's final `ls -l /dev/kvm` showed the ACL indicator `+`, but the run does not show that the ACL
persisted until the later Bun open or why that open failed. The workflow now records read-only `/dev/kvm` snapshots
(numeric `stat` inode/mode/uid/gid/ctime and `getfacl -n`) after a successful KVM preflight and before the source
run, and again after a source failure; on failure it also runs a Python open-only diagnostic through the same
launcher (no ioctl, no VM) with a trap that preserves the original exit. These steps add no ACL and make no host
change. A fourth dispatch ([run 49006381056](https://github.com/psousaj/manyforge/actions/runs/49006381056),
job 150734849231, hosted `ubuntu-22.04`, HEAD `6f9ad08`, 8 s) ran them. The inside Python probe passed
(API 12, `KVM_CREATE_VM`) right after the ACL was applied, but the first numeric `getfacl -n` after the
preflight showed no entry for uid 1001, and the three `/dev/kvm` snapshots were identical (inode 368,
mode `660`, uid 0, gid 109). The source Bun `open(/dev/kvm)` failed `EACCES` and exited 2; the after-Bun
Python open-only diagnostic also failed `EACCES` (errno 13). The compiled step was skipped; no SDK boot or
lifecycle ran. So the named ACL was not retained into the source step, and the failure is not isolated to
Bun. The run does not establish who removed the entry or by what mechanism. No further unchanged retries
are planned; the next step needs a dedicated disposable Linux KVM runner with persistent per-user
permissions, or an explicit, reviewed, narrowly scoped runner-policy decision. No privilege or architecture
change was made. The current revision probes KVM inside the same launcher (outside is
diagnostic) and retries only an `EACCES`/`EPERM` open after a scoped runner-user ACL; other failures fail closed.
Ubuntu 22.04 is a supported hosted label but is queued for deprecation (`actions/runner-images` issue #14254), not a
product target.

Evidence report (what ran, what did not): [`docs/validation/m0-issue-1.md`](../../../docs/validation/m0-issue-1.md).
Pinned upstream sources relied on (v0.16.4):
[`box_impl.rs#L3264-L3309`](https://github.com/boxlite-ai/boxlite/blob/v0.16.4/src/boxlite/src/litebox/box_impl.rs#L3264-L3309),
[`rt_impl.rs#L1321-L1374`](https://github.com/boxlite-ai/boxlite/blob/v0.16.4/src/boxlite/src/runtime/rt_impl.rs#L1321-L1374),
[`runtime/lock.rs`](https://github.com/boxlite-ai/boxlite/blob/v0.16.4/src/boxlite/src/runtime/lock.rs),
[`tests/copy.rs`](https://github.com/boxlite-ai/boxlite/blob/v0.16.4/src/boxlite/tests/copy.rs).

Why phases: `JsBoxlite.close()` is a no-op and a BoxLite home is guarded by an exclusive `flock`,
so a second runtime exists only after the first process exited. The supervisor runs each phase as an
**owned child process**, signals only that child (SIGKILL on its single timeout), and starts another
phase only after `close` (or a confirmed spawn failure). Phase children take only `--phase <name> <dir>`
plus `MF1_RUN_ID` and refuse anything but a supervisor-issued, owned `0700` non-symlink run directory.
`run.json` binds the run to the supervisor's PID namespace id, PID 1 start time and a random handshake key.
Before the native SDK is imported (and before any evidence file is written) a phase child must (a) repeat the
namespace-local procfs / `NSpid` / single-uid `uid_map` / no-capabilities / bound-namespace / parent==PID 1
checks and (b) complete a bounded IPC challenge over the channel the supervisor spawned it with
(`src/handshake.ts`: supervisor hello+MAC, child MAC, supervisor go, all HMAC-SHA256 over run id, phase,
namespace id, the child's namespace pid and a fresh challenge; 5 s bounds; the child closes the channel
before the SDK loads so a detached VM cannot inherit it). A hand-started or adopted (reparented to PID 1)
`--phase` has no live supervisor channel and exits 2; outside a real PID namespace it fails the checks in (a).
This is an accident/adoption guard; a hostile actor with the same UID who can read the private run directory or
alter the code is not a security boundary here.

1. `create` - digest-pinned image, detached box, loopback-only auto-allocated host port. The box
   id is written durably to `ev/owned.json` as soon as it is known, then pid/`startedAt`, then the
   host port. Published ports come from the **started handle's** `box.info()` (unresolved for an
   unattached handle upstream). Exec ok / exact exit 7 / guest-shell 127, copyIn/copyOut under `/root`
   with sha256, `/bin/busybox nc` responder serving a per-run token. Exits **without** shutdown.
2. `reattach` - new process: before any exec, runtime metadata (`getInfo` pid + `startedAt`), the saved
   port's real `/proc/net/tcp{,6}` loopback listener and the served token must match; only then
   `get`/exec, after which `b.info()` must show the same published port. Missing box: `get()==null`,
   `remove()` -> `not_found`. Exits without shutdown.
3. `remove` - same instance after two generations; stop + non-force remove. After the worker exited, the
   **supervisor** independently requires: the recorded VM pid gone (an inert zombie counts as gone, as in
   upstream `is_process_alive`; PID 1 does not reap orphans), no listener on the recorded port, and **no
   process left in the private namespace** besides itself (polled up to 10 s, read-only), plus an
   unmodified worker `verified: true`. Never the DB row, never only the launcher pid. The worker's exit code
   is only a claim: `PASS remove` is printed (and the run can pass) only after this independent check; this
   is the **primary** verdict.
4. `cleanup` - only if removal was not verified. SDK `stop` + **non-force** `remove` of the recorded box only
   (the force-remove fallback was deleted); refuses unknown boxes; then the same independent check. Anything
   unverifiable (unknown identity, live pid, listener, residual process, unreadable `/proc`) preserves the
   private run directory (`$TMPDIR/mf1-*`) and reports its path. This **recovery** verdict is kept separate:
   `remove` unverified + `cleanup` verified still exits **1**; JSON `cleanup.nature` is `primary-verified`,
   `recovery-verified` or `unverified`, with `primaryRemove` and `recoveryCleanup` problems listed apart.

Containment is not cleanup: if processes remain, the result says `containedByNamespaceTeardown: true` with
`residualProcesses` (`pid:comm:state`, no command lines) and exit is **1**; the namespace teardown that kills
them when the supervisor exits is never counted as SDK cleanup success. Nothing outside the owned phase
children is ever signalled.

Loopback reads of the published port use `fetch(..., { redirect: "error" })` (`src/loopback-http.ts`); a 3xx
from the guest is a failure and its destination is never contacted.

Exit codes: 0 pass (only an independently verified primary remove), 1 failure / unverified cleanup, 2 preflight (incl. PID-namespace isolation), 130/143
interrupted. Phase bounds: create 8 min, others 2 min. Result JSON (`schema .../4`, incl. `isolation` facts):
stdout and `out/kvm-lifecycle-result.json` (`KVM_RESULT_PATH` overrides), written on every outcome incl.
mismatches. No host-wide process scanning, no command-line logging; `/proc/net/tcp` read/parse errors are
failures, never an empty table (only an absent `tcp6` is accepted).

Compiled variant: `bun run kvm:compiled` (the workflow runs it after the source run, through the same
launcher) builds `out/kvm-lifecycle-compiled` with the addon embedded; it re-invokes itself for phases.
Result file: `out/kvm-lifecycle-compiled-result.json`, `"mode": "compiled"`. Not a clean-host proof.

### Real vs. test-double

* **Real BoxLite lifecycle checks** (only when the workflow/KVM run executes): everything in phases
  `create`/`reattach`/`remove`/`cleanup` and the `/proc` population + listener checks in the supervisor.
* **Pure tests with fabricated facts / in-memory channels / loopback synthetic responders** (`bun run test`:
  `pidns`, `verdict`, `handshake`, `loopback-http`, `static-contract`): namespace gating, `/proc` parsing,
  zombie/residual classification, the removal verdict and primary-vs-recovery exit decision, handshake
  accept/reject (incl. no supervisor / foreign key / wrong pid or phase), 302 not followed (a second loopback
  responder is never hit), and static properties of the launcher/workflow/package scripts. They create no
  namespace and no microVM and are **not** KVM or hardware evidence. They run locally only: the Actions
  workflow is deliberately KVM-only and has no unit-test step.

### Status and limits

**No VM phase has run and no SDK lifecycle has run for this fixture.** The dev host has no
usable KVM (prior WSL2 observation in the evidence report). The first workflow dispatch
([run 49003053762](https://github.com/psousaj/manyforge/actions/runs/49003053762), `ubuntu-24.04`) passed the
real-KVM preflight outside the namespace (`/dev/kvm` open, `KVM_GET_API_VERSION=12`, `KVM_CREATE_VM` ok) but
failed to create the unprivileged PID namespace: `unshare: write failed /proc/self/uid_map: Operation not
permitted` (util-linux 2.39.3). The step observed `kernel.apparmor_restrict_unprivileged_userns=1`,
`kernel.unprivileged_userns_clone=1` and `user.max_user_namespaces=55554`; the run reports the permission failure
and not a causal mechanism beyond it. Both lifecycle steps (source and compiled) were skipped. A second dispatch
([run 49003806890](https://github.com/psousaj/manyforge/actions/runs/49003806890), job 150726518628, `ubuntu-22.04`
image `20261207.385.1`, kernel `6.8.0-1073-azure`) created the PID namespace (PID 1, uid map `1001→1001`,
`CapEff=0`, namespace-local `/proc`), passed the outside KVM probe (API 12, `KVM_CREATE_VM`) and the frozen
install, then failed the source lifecycle preflight inside the namespace at `open(/dev/kvm)` with `EACCES`
(node `0660`, `uid/gid 65534` as mapped), exit 2. The compiled step was skipped; no SDK boot or lifecycle ran. A
likely but unestablished explanation is a group-mapping issue: the device's host ownership/group is not mapped into
the user namespace; the run did not inspect the host ownership, ACL or full group mapping.

Static validation actually run locally for the earlier revision (Bun 1.4.5, frozen lockfile, no
microVM/namespace): `bun run typecheck` clean; `bun test src` 46 pass / 0 fail (5 files; fabricated facts,
in-memory channels, loopback responders); `bash -n scripts/pidns-launch.sh` ok; `actionlint` 1.7.12 on
`.github/workflows/m0-kvm.yml` clean (shellcheck integration not available, so inline shell is not
shellcheck-linted); `bun run build:kvm-compiled` compiles (23 modules, built only, not executed); repo root
`bun run test` 102 pass and `bun run typecheck` clean. For the probe/ACL change at the base revision, coordinator
checks passed `actionlint` and the 13 static-contract tests then in the suite. For the added Bun-failure
diagnostics, `actionlint` and all 14 static-contract tests passed. Those tests read text only and are not KVM or hardware evidence.

A third dispatch ([run 49005487621](https://github.com/psousaj/manyforge/actions/runs/49005487621), job
150731962766, `ubuntu-22.04`) passed the PID-namespace preflight as on the second run. Its outside probe also
failed `open(/dev/kvm)` with `EACCES` (diagnostic); its inside Python probe first failed `EACCES`; the workflow
applied the scoped named-user ACL (`getfacl` showed `user:runner:rw-` and mask `rw-`) and the retried inside probe
returned `KVM_GET_API_VERSION=12` and `KVM_CREATE_VM ok`. The probe reported runner groups
`[4, 100, 101, 126, 1001]`, which do not include the device GID `109`. The frozen install passed. The source
lifecycle (`bun run kvm`) then still failed its preflight at `open(/dev/kvm)` with `EACCES` and exited 2, and the
compiled step was skipped. No SDK lifecycle, VM or compiled run occurred. The ACL enabled real KVM access inside
the Python probe at that instant, and the preflight's final `ls -l /dev/kvm` showed the ACL indicator `+`, but the
run does not establish that the ACL persisted until the Bun step or why the subsequent Bun open failed; no cause is
assumed.

The workflow now records read-only `/dev/kvm` snapshots (numeric `stat` inode/mode/uid/gid/ctime and `getfacl -n`)
after a successful KVM preflight and before the source run, and again after a source failure. On a source failure
it also runs a Python open-only diagnostic through the same launcher (`after-bun`); that diagnostic issues no ioctl
and creates no VM, and a trap preserves the original exit status. These steps add no ACL and make no host change. A
fourth dispatch was made (run 49006381056; see the summary above). Its ACL and snapshot results are recorded
in the evidence report, not repeated here.

Empirical unknowns:

* whether the hosted image lets the unprivileged namespace open `/dev/kvm`. On `ubuntu-24.04` (image `ubuntu24`
  `20261129.29.1`) namespace creation failed at `uid_map`; on `ubuntu-22.04` (`20261207.385.1`) the namespace was
  created but the source lifecycle's `open(/dev/kvm)` failed `EACCES` inside it. On the third run the outside
  probe also failed `EACCES`, the scoped ACL made the inside Python probe pass (API 12, `KVM_CREATE_VM`) even
  though the runner groups `[4, 100, 101, 126, 1001]` excluded the device GID `109`, yet the source `bun run
  kvm` open still failed `EACCES`; why the ACL did not carry to that open is unknown. The fourth run (49006381056) saw the entry already absent at the first numeric `getfacl -n` after the preflight; who removed it and how is still unknown. Host controls are
  deliberately not edited and nothing falls back;
* whether BoxLite 0.16.4's own jailer (it references bubblewrap/cgroup reaping, `jailer::reap_box`) and the
  libkrun shim work inside that nested unprivileged namespace, and whether `/dev/kvm` access (ACL) still works in
  it. Not reached: every run stopped before the SDK lifecycle (the first at namespace creation, the second and
  third at the source preflight);
* whether `readdir /proc` shows only helper processes the SDK is expected to have (anything else left after
  `remove` is, by design, a failure);
* first-run assumptions: detached box survives creator exit, `box.info()` resolves the port on the started
  handle and on `b.info()` after attach, `busybox nc -ll -e` under `setsid` keeps serving.

Known limits (fail closed): socket identity is not recorded. The launcher uses a separate mount namespace
for its local `/proc` but shares the host network and does not isolate the rest of the filesystem. This is
signal/PID containment, not tenant isolation; teardown of residual processes is a reported failure.

## Import / compiled-executable diagnostics (no KVM needed)

```sh
bun run typecheck
bun run build:probe            # compiled, addon NOT embedded
bun run build:probe-embedded   # compiled, addon embedded via `with { type: "file" }`
```

Observed with Bun 1.4.5 / SDK 0.16.4 (see the evidence report for exact results):

1. `bun build --compile` fails unless `--external playwright-core` is passed (lazy optional peer
   import in `browserbox.js`).
2. The compiled `native-probe` does **not** embed the `.node` (napi loader uses `createRequire`),
   so import fails in a clean userland: "Cannot find native binding".
3. `native-probe-embedded` embeds the 98 MB `.node`; Bun extracts it to
   `$TMPDIR/.bun-<uid>-<hash>.node` (persists after exit) and dlopens it. `$TMPDIR` must allow
   exec mappings (Docker `--tmpfs` defaults to `noexec` and fails with
   "failed to map segment from shared object").
4. Import succeeds without KVM; constructing `JsBoxlite` does not
   (`unsupported: KVM could not be opened.` / `KVM is not available on this host.`).
