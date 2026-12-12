# M0 issue #1 — runtime probe validation

Status: evidence recorded 2026-12-12 against HEAD `2585447`. Issue #1 and the M0 gate remain
open. In the current revision both lifecycle entries are gated on a private PID namespace; each
phase child must also complete a bounded supervisor handshake before the SDK is imported. The
PID-namespace gate, a KVM VM, a GitHub Actions run and a clean-host VM were **not** executed for
this revision. Earlier WSL2 and Docker addon observations are retained at the end of this report
as prior-probe history.

## Scope

- Fixture: `experiments/m0/issue-1` (diagnostic fixture, not production code).
- Workflow: `.github/workflows/m0-kvm.yml` (manual-only).
- Current baseline: HEAD `2585447`. The historical evidence below was recorded before this
  revision and is not attributed to this baseline.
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
first. The workflow job, separately, runs its real-KVM Python preflight before its own namespace
preflight and only then starts the lifecycle.

## Current revision: local final preparation checks

Run from `experiments/m0/issue-1`; `actionlint` runs from the repository root. These are local
static/unit/build checks: no PID namespace, microVM, KVM device or GitHub runner was used.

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
prerequisite, not execution evidence. The compiled binary was not executed in this revision.

Separately, at the repository root, `bun run typecheck` and `bun run test` (102 pass) passed
earlier. They are not part of this fixture's final preparation and were not re-run for this
report.

## Workflow status

`.github/workflows/m0-kvm.yml` is `workflow_dispatch` only, with `contents: read`, no environments
or secrets and pinned action revisions. It has one `kvm` job on `ubuntu-24.04` and:

1. verifies the GitHub-hosted x64 runner and Bun 1.4.5;
2. runs the real-KVM Python preflight (open `/dev/kvm`, `KVM_GET_API_VERSION` 12,
   `KVM_CREATE_VM`), adding only a scoped `/dev/kvm` ACL for the runner user when needed;
3. runs the unprivileged PID-namespace preflight (`bun run pidns:check`);
4. installs the fixture with the frozen lockfile;
5. runs the source lifecycle (`bun run kvm`);
6. builds the compiled lifecycle, copies it into a fresh private directory with no `node_modules`
   at that path or any parent, and runs it through the launcher.

Unit tests are local only; the workflow has no unit-test step. The isolated compiled directory
avoids fixture `node_modules` ancestry, but the runner still has Bun and Node installed. That is
not a clean-host proof.

The workflow has not been dispatched or published, and no GitHub run exists. Commands for a later
dispatch, when the owner decides to run it:

```sh
gh workflow run m0-kvm.yml
gh run list --workflow m0-kvm.yml
gh run watch <run-id>
```

## Limits and open items

- No current-revision environment test ran: no PID namespace, no KVM VM, no GitHub runner and no
  clean-host VM. The current-revision evidence is limited to the local static/unit/build checks
  above and the code they inspect.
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
- This report: `docs/validation/m0-issue-1.md`
