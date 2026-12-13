# M0 issue #1 — runtime probe validation

> **Update 2026-12-13:** the hosted-runner blocker recorded below was bypassed by running on a dedicated
> nested-KVM host. The real lifecycle, compiled-executable, Docker, isolation and workload results are in
> [m0-ovh-nested-kvm.md](m0-ovh-nested-kvm.md). Everything below remains the historical record of the
> GitHub Actions attempts and is not edited.

Status: local preparation evidence was recorded 2026-12-12 against HEAD `2585447`. The first GitHub
Actions dispatch ran commit `d92cd7d` (`d92cd7da6ec1141fe72ebab63c7abcef1be8e753`). The second
dispatch ([run 49003806890](https://github.com/psousaj/manyforge/actions/runs/49003806890), job
150726518628) ran on the GitHub-hosted Ubuntu 22.04 x64 image and got further: the unprivileged PID
namespace was created, the outside KVM probe passed, and the frozen install passed, but the source
lifecycle preflight then failed to open `/dev/kvm` inside the namespace with `EACCES` and exited 2.
The third dispatch ([run 49005487621](https://github.com/psousaj/manyforge/actions/runs/49005487621),
job 150731962766) ran on the same hosted Ubuntu 22.04 x64 image: the namespace preflight passed, the
outside probe also failed `EACCES` (diagnostic), the inside Python probe first failed `EACCES`, the
workflow then added the scoped named-user ACL (`user:runner:rw-`, mask `rw-`), and the retried
inside Python probe returned `KVM_GET_API_VERSION=12` and `KVM_CREATE_VM ok`; the frozen install
passed. The following source lifecycle step still failed its own `open(/dev/kvm)` with `EACCES` and
exited 2. The compiled step was skipped in every dispatch; no SDK boot, VM or lifecycle ran. The
preflight's final `ls -l /dev/kvm` showed the ACL indicator `+`, but this report does not establish
that the ACL persisted until the Bun open or why that open failed. The current revision (HEAD `fb59ac3`) probes KVM inside the same
launcher, treats the outside probe as diagnostic, and retries only an `EACCES`/`EPERM` open after a
scoped runner-user ACL on the disposable runner. A fourth dispatch ([run 49006381056](https://github.com/psousaj/manyforge/actions/runs/49006381056), job 150734849231, `ubuntu-22.04`, HEAD `6f9ad08`) showed the named ACL was not retained from the inside Python probe into the source step; the source `open(/dev/kvm)` failed `EACCES` again, and no SDK lifecycle ran (see the workflow section). Issue #1 and the M0 gate remain open. Both
lifecycle entries are gated on a private PID namespace; each phase child must also complete a
bounded supervisor handshake before the SDK is imported. Earlier WSL2 and Docker addon observations
are retained at the end of this report; the first dispatch remains recorded below.

## Scope

- Fixture: `experiments/m0/issue-1` (diagnostic fixture, not production code).
- Workflow: `.github/workflows/m0-kvm.yml` (manual-only).
- Current baseline: HEAD `6f9ad08`. The first dispatch ran `d92cd7d`; the second, third and fourth
  dispatches ran on `ubuntu-22.04` (see below; the fourth ran `6f9ad08`). Local preparation checks in the earlier table were
  recorded against `2585447`. Historical evidence below is not attributed to the current baseline.
- Pinned inputs: Bun 1.4.5 (linux-x64, glibc), `@boxlite-ai/boxlite` 0.16.4, guest
  `alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f`
  (alpine 3.22.8 OCI index).
- Lifecycle entries: `bun run kvm` (source) and `bun run kvm:compiled` (compiled binary,
  addon embedded), both using `experiments/m0/issue-1/src/kvm-lifecycle.ts` and both launched
  through `experiments/m0/issue-1/scripts/pidns-launch.sh`.
- Result schema: `manyforge-m0-issue1-kvm-lifecycle/4`, recording `isolation` facts and a
  `cleanup` object with `nature`, `primaryRemove` and `recoveryCleanup`.

This is the evidence report referred to by `experiments/m0/issue-1/README.md`.

## Current PID-namespace gate

`bun run kvm` is `bash scripts/pidns-launch.sh bun src/kvm-lifecycle.ts`; `bun run kvm:compiled`
builds `out/kvm-lifecycle-compiled` and runs it through the same launcher. The launcher refuses
root, requires Linux and a util-linux `unshare` with the required options, records the launcher's
own PID namespace in `MF1_OUTER_PIDNS`, and execs:

```sh
unshare --user --map-current-user --pid --fork --mount-proc --kill-child=SIGKILL -- <command...>
```

The launcher makes no `sudo`, sysctl, AppArmor, permission or firewall change. If the namespace
cannot be created, the launcher or `unshare` exits non-zero and nothing falls back to host
execution.

The supervisor independently re-verifies the namespace facts (`src/pidns.ts`) before creating a
run directory: it must be PID 1, `/proc` must be namespace-local (`readlink /proc/self` and a
single-value `NSpid`), the namespace must differ from `MF1_OUTER_PIDNS`, `/proc` must contain only
PID 1, effective capabilities must be zero, and `uid_map` must be a single-uid mapping of the
current user. A phase child repeats the namespace-local procfs, uid-map, capability and
bound-namespace checks, must be a direct child of the bound PID 1, and must also complete a
bounded HMAC-SHA256 IPC challenge with this run's live supervisor (`src/handshake.ts`) before
importing the SDK; it closes the channel before the SDK loads so a detached VM cannot inherit
it. A hand-started or adopted `--phase` has no live supervisor channel and exits 2; outside a
real PID namespace the namespace checks fail. This is an accident/adoption guard, not a boundary
against a hostile same-UID actor who can read the private run directory or alter the code.
`bun run pidns:check` runs the namespace check alone, without the SDK or KVM.

In `src/kvm-lifecycle.ts`, namespace problems are collected before the platform/arch/Bun/SDK
checks and before the `/dev/kvm` open, so the current lifecycle preflight gates the namespace
first. The workflow runs its PID-namespace preflight before the KVM probe; the probe runs outside
the namespace as diagnostics and inside the same unprivileged launcher as the authoritative check.

## Current revision: checks and earlier local preparation

Coordinator checks for the probe/ACL change at the base HEAD `fb59ac3` passed `actionlint` and the
13 static-contract tests then in `experiments/m0/issue-1/src/static-contract.test.ts`; a further
static-contract test covers the Bun-failure diagnostics. These tests read the launcher, workflow,
package scripts and lifecycle source as text; they are not KVM, namespace or hardware evidence.

These earlier local static/unit/build checks were run from `experiments/m0/issue-1` against the
prior revision (`2585447`); `actionlint` ran from the repository root. They used no PID namespace,
microVM, KVM device or GitHub runner; the hosted dispatches are recorded below.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile --ignore-scripts` | succeeded |
| `bun run typecheck` | succeeded |
| `bun test src` | 46 pass, 0 fail (5 files) |
| `bash -n scripts/pidns-launch.sh` | syntax ok |
| `bun run build:kvm-compiled` | succeeded; produced `out/kvm-lifecycle-compiled` |
| `actionlint .github/workflows/m0-kvm.yml` | clean (shellcheck integration not available, so inline shell is not shellcheck-linted) |

`bun test src` combines pure decision and static-contract tests, an in-memory handshake channel,
and synthetic loopback responders. The handshake tests and the loopback redirect fixture (a 302
must not contact its destination) prove only the logic; they create no namespace or microVM and
are not KVM or hardware evidence.

`build:kvm-compiled` produces the binary that `bun run kvm:compiled` runs; it is a build
prerequisite, not execution evidence. The compiled binary was not executed in any dispatch.

Separately, at the repository root, `bun run typecheck` and `bun run test` (102 pass) passed
earlier. They are not part of this fixture's preparation and were not re-run for this report.

## Workflow status and dispatches

`.github/workflows/m0-kvm.yml` is `workflow_dispatch` only, with `contents: read`, no environments
or secrets and pinned action revisions. It has one `kvm` job on `ubuntu-22.04` and:

1. verifies the GitHub-hosted x64 runner and Bun 1.4.5;
2. runs the unprivileged PID-namespace preflight (`bun run pidns:check`);
3. runs the KVM Python probe (open `/dev/kvm`, `KVM_GET_API_VERSION` 12, `KVM_CREATE_VM`) outside
   the namespace as diagnostics and inside the same `scripts/pidns-launch.sh` as the authoritative
   check; a scoped `/dev/kvm` ACL for the runner user is added only after an inside
   `EACCES`/`EPERM` on a GitHub-hosted runner, then the inside probe is retried once;
4. installs the fixture with the frozen lockfile;
5. runs the source lifecycle (`bun run kvm`);
6. builds the compiled lifecycle, copies it into a fresh private directory with no `node_modules`
   at that path or any parent, and runs it through the launcher.

The first real dispatch ran on 2026-12-12 against `d92cd7d`:
<https://github.com/psousaj/manyforge/actions/runs/49003053762> (job 150724140097, elapsed 10 s).
It used the GitHub-hosted Ubuntu 24.04 x64 image (`ImageOS=ubuntu24`,
`ImageVersion=20261129.29.1`) with Bun 1.4.5.

- The toolchain step passed: the runner reported `github-hosted`, `X64` and Bun 1.4.5.
- The then-current real-KVM preflight passed on the runner, outside the namespace: `/dev/kvm`
  opened read-write, `KVM_GET_API_VERSION` returned 12, and `KVM_CREATE_VM` succeeded. This is
  real-KVM evidence for that preflight only, not for the SDK lifecycle.
- The PID-namespace step failed while creating the unprivileged namespace: `unshare: write
  failed /proc/self/uid_map: Operation not permitted` (util-linux 2.39.3). The step also observed
  `kernel.apparmor_restrict_unprivileged_userns=1`,
  `kernel.unprivileged_userns_clone=1` and `user.max_user_namespaces=55554`. The run reports the
  permission failure; it does not establish a causal mechanism beyond that.
- The source and compiled lifecycle steps were skipped, so no SDK lifecycle, VM or compiled run
  occurred.

The job failed closed at the PID-namespace step: nothing relaxed isolation, and no sysctl or
AppArmor change was made to enable the namespace.

The second dispatch ran on the GitHub-hosted Ubuntu 22.04 x64 image (`20261207.385.1`, kernel
`6.8.0-1073-azure`):
<https://github.com/psousaj/manyforge/actions/runs/49003806890> (job 150726518628).

- The PID-namespace preflight passed: the supervisor ran as PID 1, the uid map was `1001 -> 1001`,
  `CapEff` was 0, and `/proc` was namespace-local.
- The outside KVM probe passed: `/dev/kvm` opened, `KVM_GET_API_VERSION` returned 12, and
  `KVM_CREATE_VM` succeeded.
- The frozen install passed (`bun install --frozen-lockfile --ignore-scripts`).
- The source lifecycle (`bun run kvm`) then failed its own preflight inside the namespace:
  `open(/dev/kvm, O_RDWR)` returned `EACCES`; the lifecycle recorded the node as mode `0660`,
  `uid/gid 65534` as the mapping shows it, and exited 2.
- The compiled lifecycle step was skipped. No SDK boot, VM or lifecycle occurred.

The likely explanation for the inside `EACCES` is a group-mapping issue: the device's host
ownership/group is not mapped into the unprivileged user namespace, so a group permission that
applies on the host does not apply to the mapped user; the node appearing as `uid/gid 65534` is
consistent with unmapped ownership. This is a hypothesis, not an established cause: the run did not inspect the host
ownership, ACL or the complete group mapping. No sysctl, AppArmor, `chmod` or other host-policy
change is made. The only permission change is the scoped, disposable-runner ACL in the KVM
preflight, applied only after an inside permission failure.

The third dispatch ran on the GitHub-hosted Ubuntu 22.04 x64 image:
<https://github.com/psousaj/manyforge/actions/runs/49005487621> (job 150731962766).

- The PID-namespace preflight passed, as on the second run.
- The outside KVM probe also failed `open(/dev/kvm)` with `EACCES`; the workflow treats an outside
  permission failure as diagnostics.
- The inside Python probe first failed `open(/dev/kvm)` with `EACCES`. The workflow applied the
  scoped named-user ACL for the runner; `getfacl` showed `user:runner:rw-` with mask `rw-`. The
  retried inside probe then returned `KVM_GET_API_VERSION=12` and `KVM_CREATE_VM ok`. The probe
  reported runner groups `[4, 100, 101, 126, 1001]`, which do not include the device GID `109`.
- The frozen install passed (`bun install --frozen-lockfile --ignore-scripts`).
- The following source lifecycle (`bun run kvm`) still failed its own preflight:
  `open(/dev/kvm, O_RDWR)` returned `EACCES`, and it exited 2.
- The compiled lifecycle step was skipped. No SDK boot, VM or lifecycle occurred.

The ACL enabled real KVM access inside the Python probe at that instant, but the run does not show
that the access persisted or why the subsequent Bun open failed. The preflight step's final
`ls -l /dev/kvm` showed the ACL indicator `+`, but nothing in the logs proves the ACL was still in
effect at the Bun open. The group-mapping explanation above remains a hypothesis: the third run
did not inspect the device ownership, the ACL state at the Bun step, or the full group mapping. No
sysctl, AppArmor or `chmod` change is made; the only permission change remains the scoped ACL in
the KVM preflight.

The workflow now records read-only `/dev/kvm` snapshots (numeric `stat` inode, mode, uid, gid and
ctime, plus `getfacl -n`) after a successful KVM preflight and before the source run, and again
after a source failure. On a source failure it also runs a Python open-only diagnostic through the
same unprivileged launcher (`after-bun`); that diagnostic issues no ioctl and creates no VM, and a
trap preserves the original exit status. These steps add no ACL and make no host change. A fourth
dispatch was made (see below). `actionlint` and all 14 local static-contract tests passed for this
diagnostic change.

The fourth dispatch ([run 49006381056](https://github.com/psousaj/manyforge/actions/runs/49006381056),
job 150734849231) ran on the GitHub-hosted Ubuntu 22.04 x64 image at HEAD `6f9ad08`, in 8 s:

- The PID-namespace preflight and the outside KVM probe ran as before; the outside probe failed
  `EACCES` (diagnostic).
- The inside Python probe first failed `EACCES`. The workflow applied the scoped named-user ACL and
  `getfacl` showed `user:runner:rw-`. In the same step the retried inside probe returned
  `KVM_GET_API_VERSION=12` and `KVM_CREATE_VM ok`.
- The first numeric `getfacl -n` after the preflight no longer showed an entry for `user:1001`. No
  named ACL entry was present before or after the Bun step.
- The three `/dev/kvm` snapshots (after the preflight, before the source run and after the source
  failure) were identical: inode 368, mode `660`, uid 0, gid 109, ctime
  `2026-12-12 17:52:10.299396683 +0000`.
- The source lifecycle's Bun `openSync('/dev/kvm')` failed `EACCES` and exited 2. The after-Bun
  Python open-only diagnostic also failed `EACCES` (errno 13). The compiled step was skipped. No SDK
  boot, VM or lifecycle ran.

This confirms that the named ACL was not retained through the Python `KVM_CREATE_VM` preflight into
the source step, and that the failure is not isolated to Bun. It does not establish who removed the
entry or by which mechanism. No further unchanged retries are planned. Resolving the gap needs either
a dedicated disposable Linux KVM runner with persistent per-user permissions, or an explicit, reviewed,
narrowly scoped runner-policy decision. No privilege or architecture change was made.

The revision `fb59ac3` makes the inside probe authoritative and keeps the outside
probe as diagnostics: an outside permission failure is tolerated, any other outside failure fails
closed, and the inside probe must pass. The job adds the named runner-user ACL only when the
inside open fails with `EACCES`/`EPERM`, then retries once; a failure at ioctl, `KVM_CREATE_VM` or
the namespace launcher is never treated as a permission retry. Ubuntu 22.04 is a supported hosted
label but is queued for deprecation (`actions/runner-images` issue #14254); it is not a product
target.

Unit tests are local only; the workflow has no unit-test step. The isolated compiled directory
avoids fixture `node_modules` ancestry, but the runner still has Bun and Node installed. That is
not a clean-host proof.

Commands for a later dispatch:

```sh
gh workflow run m0-kvm.yml
gh run list --workflow m0-kvm.yml
gh run watch <run-id>
```

## Limits and open items

- Four GitHub Actions runs were made. The first stopped at PID-namespace creation on
  `ubuntu-24.04`. The second created the namespace on `ubuntu-22.04` but stopped at the source
  lifecycle's `/dev/kvm` open inside it (`EACCES`, exit 2). The third created the namespace on
  `ubuntu-22.04` and opened `/dev/kvm` inside the Python probe after the scoped ACL (API 12,
  `KVM_CREATE_VM`), but the source lifecycle's Bun supervisor still failed `open(/dev/kvm)` with
  `EACCES` and exited 2. No SDK lifecycle, VM phase or clean-host VM ran in any run. The lifecycle
  evidence is limited to the passed namespace preflights, the outside KVM probe, the third run's
  inside Python probe, the failed source opens, the earlier local static/unit/build checks and the
  code they inspect.
- KVM access inside the unprivileged namespace is demonstrated only for the third run's inside
  Python probe, after the scoped ACL; it did not carry over to that run's source lifecycle Bun
  open. The run does not show that the access persisted or why the Bun open failed. Its runner
  groups `[4, 100, 101, 126, 1001]` did not include the device GID `109`, and its final preflight
  `ls -l` showed the ACL indicator `+`, but no log proves the ACL was still present at the Bun
  step. The added diagnostics are read-only and open-only; they do not assume a cause. A fourth
  dispatch (run 49006381056) ran them: the ACL was absent at the first numeric `getfacl -n` after the
  preflight, and the source Bun open failed `EACCES`. The fourth run confirms the ACL was not retained
  into the source step, but not who removed it or how.
- Source and compiled modes are designed to run as PID 1 of a private, unprivileged PID namespace
  with no `sudo` or sysctl change. The launcher records the outer namespace and the supervisor
  requires a different one; nothing changes the host namespace. The private namespace has a
  separate mount namespace for its local `/proc`; the network namespace is shared with the host.
  This is signal/PID containment, not a broader sandbox or tenant-isolation claim.
- Only an independently verified primary `remove`, with the create, reattach and remove phases ok
  and no interrupt, can make the run pass (exit 0). A recovery `cleanup` is judged separately and
  recorded in `cleanup.nature` (`primary-verified`, `recovery-verified` or `unverified`), with
  `primaryRemove` and `recoveryCleanup` problems listed apart. A verified recovery never turns a
  failed primary into a pass; the run still fails (exit 1, or 130/143 when interrupted).
- Namespace teardown kills leftovers when PID 1 exits, but that is containment, not SDK cleanup
  success. `containedByNamespaceTeardown` is reported as a failure; an unverified final outcome
  preserves the run directory.
- VM-time BoxLite helper processes and assets are unobserved; there was no VM.
- The earlier Docker matrix is addon-only. It is not native clean-host evidence and does not
  satisfy #2's Docker/KVM readiness.
- The workflow's isolated compiled directory is not a clean-host proof because the runner still
  has Bun and Node.
- `--external playwright-core` is an experimental build workaround for an unused optional peer
  import in `browserbox.js`; it is not an architecture decision and adds no ADR.

Blocker for issue #1 and the M0 gate: on hosted `ubuntu-22.04`, the scoped per-user `/dev/kvm`
permission is not kept from the inside preflight to the source lifecycle. Unblocking needs a
dedicated disposable Linux KVM runner with persistent per-user permissions, or an explicit, reviewed,
narrowly scoped runner-policy decision. This report makes no privilege, sysctl, AppArmor or
architecture change.

Issue #1 and M0 remain open.

## Prior probe revision evidence (historical)

### WSL2 host observation

The following was recorded against the earlier probe revision, when the `/dev/kvm` open was the
first lifecycle gate. It is retained as the only host observation and as KVM-availability
context. It does not describe the current preflight order and was not re-run for this revision.

Coordinator-verified on WSL2 Ubuntu 26.04.1 LTS, kernel
`6.18.58.1-microsoft-standard-WSL2`, x86_64:

- `/dev/kvm` character node is present (mode 664, uid 0, gid 991).
- `/sys/class/misc/kvm/dev` is absent.
- `os.open("/dev/kvm", O_RDWR)` fails with `ENODEV`.
- The workflow's Python preflight, run standalone on the same host, exits 2 at that open.

The probe preflight fails closed; it does not fall back to host execution.

### Prior lifecycle preflight results

Prior report excerpt (schema `.../2`; retained as history). The current code writes schema
`.../4`; the files currently in `out/` carry schema `.../3`. None of these are evidence for the
current PID-namespace gate.

Both commands exited 2 with:

```text
PREFLIGHT FAIL: cannot open /dev/kvm read-write (ENODEV): hardware virtualisation is unavailable or not permitted for this user. No fallback is attempted.
```

`out/kvm-lifecycle-result.json` (source; key fields):

```json
{
  "schema": "manyforge-m0-issue1-kvm-lifecycle/2",
  "mode": "source",
  "ok": false,
  "exitCode": 2,
  "bun": "1.4.5",
  "boxlite": "0.16.4",
  "kernel": "6.18.58.1-microsoft-standard-WSL2",
  "steps": [
    {
      "name": "preflight",
      "ok": false,
      "ms": 0,
      "error": [
        "cannot open /dev/kvm read-write (ENODEV): hardware virtualisation is unavailable or not permitted for this user. No fallback is attempted."
      ]
    }
  ],
  "reason": "preflight"
}
```

`out/kvm-lifecycle-compiled-result.json` (compiled; key fields):

```json
{
  "schema": "manyforge-m0-issue1-kvm-lifecycle/2",
  "mode": "compiled",
  "ok": false,
  "exitCode": 2,
  "bun": "1.4.5",
  "boxlite": "0.16.4",
  "kernel": "6.18.58.1-microsoft-standard-WSL2",
  "reason": "preflight"
}
```

The source result records one failed `preflight` step; the compiled result records
`reason: preflight`. No `create`, `reattach`, `remove` or `cleanup` phase ran. No VM was created
and no phase passed. The compiled binary ran locally only through preflight.

### Earlier local addon-only matrix (no KVM)

This is a separate, earlier matrix. It is not part of `bun run kvm` or `bun run kvm:compiled` and
does not exercise the supervised lifecycle or the PID namespace. Docker 29.9.3 was used with
images
`debian@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e` and
`ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391`.
The two binaries came from `bun run build:probe` and `bun run build:probe-embedded` (prior
revision, not part of the current final preparation). Run from `experiments/m0/issue-1` with
`variant` set to `native-probe` or `native-probe-embedded`:

```sh
docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges --read-only --user 10001 --tmpfs /tmp:rw,exec,nosuid,nodev,size=300m -v "$PWD/out:/probe:ro" -w /probe "$image" /bin/sh -ec 'for cmd in bun node npm; do ! command -v "$cmd"; done; test ! -d /probe/node_modules; test ! -e /dev/kvm; exec "/probe/$1"' sh "$variant"
```

Both variants exit 1 in both images. The exit status alone is not the result; the JSON stages
distinguish the paths:

- Plain `native-probe`: `import.ok=false` at 1 ms (the addon is not embedded).
- Embedded `native-probe-embedded`: `import.ok=true`, 53 ms on Debian and 56 ms on Ubuntu;
  `init.ok=false` because KVM is unavailable. The embedded run extracted the addon `.node` and
  mapped `libgcc_s`.

These are single observations, not a benchmark.

Direct `bun src/native-probe.ts` from the fixture directory imports `JsBoxlite` and maps the
BoxLite addon and `libgcc_s`; constructing the runtime fails because KVM is unavailable, so the
combined process exits 1. That exit is expected on this host and is not a pass. This separates
native addon import from runtime construction.

Coordinator-verified `noexec` check: the same Debian digest with
`--tmpfs /tmp:rw,noexec,nosuid,nodev,size=300m` makes the embedded variant fail to load the
extracted addon with `failed to map segment from shared object` and exit 1. The main command uses
an executable tmpfs because Bun extracts the embedded `.node` there.

## Evidence locations

- Fixture: `experiments/m0/issue-1/README.md`
- Current gate/support code: `experiments/m0/issue-1/scripts/pidns-launch.sh`,
  `experiments/m0/issue-1/src/pidns.ts`, `experiments/m0/issue-1/src/handshake.ts`,
  `experiments/m0/issue-1/src/loopback-http.ts`,
  `experiments/m0/issue-1/src/kvm-lifecycle.ts`, `experiments/m0/issue-1/src/verdict.ts`,
  `experiments/m0/issue-1/src/pidns-check.ts`
- Fixture tests: `experiments/m0/issue-1/src/pidns.test.ts`,
  `experiments/m0/issue-1/src/verdict.test.ts`,
  `experiments/m0/issue-1/src/handshake.test.ts`,
  `experiments/m0/issue-1/src/loopback-http.test.ts`,
  `experiments/m0/issue-1/src/static-contract.test.ts`
- Prior local result files: `experiments/m0/issue-1/out/kvm-lifecycle-result.json` and
  `experiments/m0/issue-1/out/kvm-lifecycle-compiled-result.json` (schema `.../3`, prior
  revision)
- Workflow: `.github/workflows/m0-kvm.yml`
- First GitHub Actions dispatch: <https://github.com/psousaj/manyforge/actions/runs/49003053762>
  (job 150724140097, commit `d92cd7d`, `ubuntu-24.04`)
- Second GitHub Actions dispatch: <https://github.com/psousaj/manyforge/actions/runs/49003806890>
  (job 150726518628, `ubuntu-22.04`)
- Third GitHub Actions dispatch: <https://github.com/psousaj/manyforge/actions/runs/49005487621>
  (job 150731962766, `ubuntu-22.04`)
- Fourth GitHub Actions dispatch: <https://github.com/psousaj/manyforge/actions/runs/49006381056>
  (job 150734849231, `ubuntu-22.04`, HEAD `6f9ad08`)
- This report: `docs/validation/m0-issue-1.md`
