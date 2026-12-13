# M0 BoxLite validation on a nested-KVM host (diagnostic, not production code)

Evidence report: [`docs/validation/m0-ovh-nested-kvm.md`](../../../docs/validation/m0-ovh-nested-kvm.md).
Nothing here is imported by ManyForge. Pinned: Bun 1.4.5, `@boxlite-ai/boxlite` 0.16.4 (see `package.json`, `bun.lock`).

## Layout

| Path | Purpose |
|---|---|
| `run-kvm.sh` | runs a command as uid 1000 with `kvm` as a per-process supplementary group, no capabilities, `HOME`/`XDG_DATA_HOME` redirected into the work dir. No persistent group change. Edit the hardcoded uid/GIDs (`1000`, `986` docker, `991` kvm) and paths for another host. Pass variables through `env` inside the wrapper (`./run-kvm.sh env MF_JAILER=1 bun src/lifecycle.ts`); `sudo` resets the environment otherwise. |
| `src/lifecycle.ts` | #1: create/start/exec/copy/port/metrics/stop/remove + leftover scan |
| `src/detached.ts` | #1: detached VM, SIGKILLed creator, reattach, `hold`/`same` phases for Docker and leak tests |
| `src/recovery.ts` | #1/#2: reconcile stale boxes after a hard kill |
| `src/errors.ts` | #1: SDK error behavior |
| `src/bench.ts` | #3: boot, idle RSS/PSS, 2 concurrent VMs; `MF_PHASE=limits\|mem` for CPU/memory/disk enforcement |
| `src/net.ts`, `src/net2.ts`, `src/net3.ts` | #3: guest egress probes, `allowNet` semantics, CIDR complement, Host-header spoof, dummy allowlist |
| `src/workload.ts` | #4: Elysia / Astro-Node / Astro-Bun inside microVMs (`MF_PHASE=solo\|pair`) |
| `src/compiled.ts` | compiled-executable entry; `MF_ENTRY=lifecycle\|detached\|recovery\|bench\|net\|net2\|net3\|errors\|workload` |
| `docker-case.sh` | #2: one Docker case with chosen flags, one-line verdict |
| `workloads/` | Astro SSR app, Elysia app, dependency-closure script, artifact checksums |

## Reproduce (Linux x86_64 glibc host with usable `/dev/kvm`)

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
./run-kvm.sh env MF_JAILER=0 bun src/lifecycle.ts
# compiled, jailer on needs libcap2 and a loaded AppArmor profile on hosts with
# kernel.apparmor_restrict_unprivileged_userns=1 (BoxLite prints the exact `apparmor_parser -r` command):
bun build --compile --target=bun-linux-x64 --external playwright-core --outfile=out/mf-m0 src/compiled.ts
```

Docker case (jailer off), after bind-mounting the compiled executable:

```sh
docker run --rm --user 1000:1000 --group-add "$(stat -c %g /dev/kvm)" --device /dev/kvm --cap-drop ALL \
  --security-opt no-new-privileges --read-only --tmpfs /tmp:rw,nosuid,nodev,size=16m \
  -v "$PWD/out/mf-m0:/usr/local/bin/mf-m0:ro" -v "$PWD/data:/work" \
  -e HOME=/work -e TMPDIR=/work/tmp -e MF_M0_HOME=/work/boxlite-home -e MF_JAILER=0 \
  gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd /usr/local/bin/mf-m0
```

## Notes on fidelity

- `src/lifecycle.ts` received a type-only refactor (a local alias for the box handle, so `tsc` passes) after the recorded runs; behavior is unchanged but the file was not re-run on the host afterwards because the host was already restored.
- Artifacts (`astro-ssr.tar.gz`, `elysia-musl`, `bun-musl-bin`) are not committed; rebuild with the `workloads/` sources and compare with `workloads/artifacts.sha256` (binaries embed build paths, so a byte-identical rebuild is not guaranteed).
- The Astro app was built on a developer machine, not on the validation host; the apps are first-party, not tenant code.
