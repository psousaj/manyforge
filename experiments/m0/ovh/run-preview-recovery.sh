#!/usr/bin/env bash
# Owner-run, focused real-KVM preview recovery check. The coordinator creates one private parent
# below the root-owned /srv/manyforge mount; this runner only creates a unique child inside it.
# It never chmods/chowns /srv/manyforge and never removes files outside its own child directory.
#
# Local packaging (from the repository root). This contains only git-tracked working-tree files
# and the three required new files; ignored files, node_modules, .git and secrets are not archived:
#   {
#     git ls-files -z
#     printf '%s\\0' \
#       experiments/m0/ovh/run-preview-recovery.sh \
#       experiments/m0/ovh/build-preview-recovery-fixture.sh \
#       packages/hosting/src/integration/preview-recovery.boxlitetest.ts
#   } | tar --null --files-from=- -czf /tmp/opencode/manyforge-preview-recovery-src.tgz
#
# Owner coordinator on the OVH host, with /srv/manyforge mounted as a separate disk and still
# root:root 0755, creates/chowns only the new directory (uid/gid 1000):
#   PARENT=$(sudo -n sh -c '
#     set -eu
#     mountpoint -q /srv/manyforge
#     test "$(stat -c %u:%g:%a /srv/manyforge)" = 0:0:755
#     test "$(stat -c %d /srv/manyforge)" != "$(stat -c %d /)"
#     d=$(mktemp -d /srv/manyforge/mf-kvm.XXXXXXXX)
#     if ! chown 1000:1000 "$d" || ! chmod 0700 "$d"; then rmdir "$d"; exit 1; fi
#     test "$(stat -c %u:%g:%a "$d")" = 1000:1000:700
#     printf "%s\\n" "$d"
#   ')
#   scp /tmp/opencode/manyforge-preview-recovery-src.tgz owner-host:"$PARENT/source.tgz"
#   scp "$(readlink -f "$(command -v bun)")" owner-host:"$PARENT/bun"
#   # In the coordinator's systemd PrivateTmp=yes isolated scope:
#   ssh owner-host "mkdir -m 0700 '$PARENT/source' &&
#     tar -xzf '$PARENT/source.tgz' -C '$PARENT/source' &&
#     chmod 0700 '$PARENT/bun' &&
#     sudo -n setpriv --reuid=1000 --regid=1000 --groups=1000,991 \
#       --inh-caps=-all --bounding-set=-all -- env \
#       PATH='$PARENT:/usr/local/bin:/usr/bin:/bin' \
#       BUN_BIN='$PARENT/bun' \
#       bash '$PARENT/source/experiments/m0/ovh/run-preview-recovery.sh' '$PARENT'"
#
# The PrivateTmp=yes scope is mandatory: BoxLite's SDK uses /tmp/bl-<uid> for sockets. The test
# requires that namespace and scopes adapter reconciliation to that namespace; it does not sweep
# shared /tmp, host cgroups, Docker state, or any other host resource. The run child is retained.
set -Eeuo pipefail
umask 077

readonly ROOT=/srv/manyforge
readonly MIN_AVAILABLE_MIB=600
readonly MIN_FREE_DISK_MIB=3072

fail() {
  echo "preview-recovery runner: $*" >&2
  exit 2
}

[[ $EUID -ne 0 && $(id -u) == 1000 && $(id -g) == 1000 ]] ||
  fail "run as the unprivileged uid/gid 1000 KVM test identity"
[[ $# == 1 ]] || fail "usage: $0 /srv/manyforge/mf-kvm.XXXXXXXX"
parent=$1
[[ "$parent" =~ ^/srv/manyforge/mf-kvm\.[A-Za-z0-9]+$ ]] || fail "parent must be one direct mf-kvm.* child of $ROOT"
[[ -d "$ROOT" && ! -L "$ROOT" ]] || fail "$ROOT must remain the real mount directory"
mountpoint -q "$ROOT" || fail "$ROOT must itself be the disposable test-disk mountpoint"
[[ "$(stat -c '%u:%g:%a' "$ROOT")" == "0:0:755" ]] || fail "$ROOT must remain root:root mode 0755 (the runner will not change it)"
[[ "$(stat -c '%d' "$ROOT")" != "$(stat -c '%d' /)" ]] || fail "$ROOT is not on a separate disk from /"
[[ -d "$parent" && ! -L "$parent" ]] || fail "coordinator parent does not exist or is a symlink"
[[ "$(realpath -e "$parent")" == "$parent" && "$(dirname "$parent")" == "$ROOT" ]] ||
  fail "coordinator parent is not a canonical direct child of $ROOT"
[[ "$(stat -c '%u:%g:%a' "$parent")" == "1000:1000:700" ]] ||
  fail "coordinator parent must be owned by 1000:1000 with mode 0700"
[[ "$(stat -c '%d' "$parent")" == "$(stat -c '%d' "$ROOT")" ]] || fail "coordinator parent is not on the mounted test disk"

# The last /tmp entry is the mount actually visible (a host tmpfs /tmp may sit underneath it).
private_tmp_root=$(awk '$5 == "/tmp" { root = $4 } END { print root }' /proc/self/mountinfo)
[[ "$private_tmp_root" == *systemd-private-* ]] ||
  fail "run only inside the coordinator's systemd PrivateTmp=yes isolated scope"

readonly BUN="$parent/bun"
readonly SOURCE="$parent/source"
[[ -x "$BUN" && "$("$BUN" --version)" == "1.4.5" ]] || fail "expected the bundled Bun 1.4.5 executable at $BUN"
[[ -d "$SOURCE" && -f "$SOURCE/AGENTS.md" && -f "$SOURCE/packages/hosting/src/integration/preview-recovery.boxlitetest.ts" ]] ||
  fail "expected the curated source bundle extracted into $SOURCE"
[[ -c /dev/kvm && -r /dev/kvm && -w /dev/kvm ]] || fail "/dev/kvm is not accessible to uid 1000"
caps=$(awk '/^CapEff:/ { print $2; exit }' /proc/self/status)
[[ "$caps" == "0000000000000000" ]] || fail "effective Linux capabilities must be empty (CapEff=$caps)"

available_memory_mib() {
  awk '/^MemAvailable:/ { print int($2 / 1024); exit }' /proc/meminfo
}
free_disk_mib() {
  df -BM --output=avail "$ROOT" | tail -n 1 | tr -d ' M'
}
guard_snapshot() {
  local memory disk
  memory=$(available_memory_mib)
  disk=$(free_disk_mib)
  [[ "$memory" =~ ^[0-9]+$ && "$disk" =~ ^[0-9]+$ ]] || return 1
  printf '%s %s\n' "$memory" "$disk"
}
guard_ok() {
  local snapshot memory disk
  snapshot=$(guard_snapshot) || return 1
  read -r memory disk <<< "$snapshot"
  (( memory >= MIN_AVAILABLE_MIB && disk >= MIN_FREE_DISK_MIB ))
}
guard_ok || fail "pre-run resource floor violated (MemAvailable >= ${MIN_AVAILABLE_MIB} MiB and ${MIN_FREE_DISK_MIB} MiB free on $ROOT required)"

run_dir=$(mktemp -d "$parent/run.XXXXXXXX")
chmod 0700 "$run_dir"
[[ "$(dirname "$run_dir")" == "$parent" && "$(stat -c '%u:%g:%a' "$run_dir")" == "1000:1000:700" ]] ||
  fail "fresh run directory failed path/owner/mode validation"
readonly RUN_DIR=$run_dir
readonly REPO="$RUN_DIR/repo"
readonly LOG_DIR="$RUN_DIR/run"
readonly WORKER="$LOG_DIR/worker.sh"
readonly GUARD_LOG="$LOG_DIR/host-guard.log"
readonly RUNNER_LOG="$LOG_DIR/runner.log"
readonly ABORT_FILE="$LOG_DIR/guard-aborted"
mkdir -m 0700 "$LOG_DIR" "$REPO"
touch "$GUARD_LOG"

cat > "$WORKER" <<'WORKER_SCRIPT'
#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
parent=$1
run_dir=$2
repo=$run_dir/repo
tar -C "$parent/source" -cf - . | tar -C "$repo" -xf -
cd "$repo"
export HOME="$run_dir/home"
export XDG_DATA_HOME="$HOME/.local/share"
export TMPDIR="$run_dir/tmp"
export BUN_INSTALL_CACHE_DIR="$run_dir/bun-cache"
export MANYFORGE_HOSTING_KVM_DIR="$run_dir/work"
export MANYFORGE_HOSTING_KVM_SINGLE_VM=1
export MANYFORGE_PREVIEW_RECOVERY_PARENT_DIR="$parent"
export MANYFORGE_PREVIEW_RECOVERY_RUN_DIR="$run_dir"
export PATH="$parent:/usr/local/bin:/usr/bin:/bin"
mkdir -m 0700 -p "$HOME" "$XDG_DATA_HOME" "$TMPDIR" "$BUN_INSTALL_CACHE_DIR"
"$parent/bun" install --frozen-lockfile --ignore-scripts
"$parent/bun" install --cwd packages/hosting/fixtures/elysia --frozen-lockfile --ignore-scripts
bash experiments/m0/ovh/build-preview-recovery-fixture.sh
exec "$parent/bun" test --timeout 300000 ./packages/hosting/src/integration/preview-recovery.boxlitetest.ts
WORKER_SCRIPT
chmod 0700 "$WORKER"

echo "starting preview recovery acceptance test"
echo "parent: $parent"
echo "unique run directory: $RUN_DIR"
echo "resource floors: MemAvailable >= ${MIN_AVAILABLE_MIB} MiB; $ROOT free >= ${MIN_FREE_DISK_MIB} MiB"
python3 - "$WORKER" "$parent" "$RUN_DIR" "$ROOT" "$GUARD_LOG" "$ABORT_FILE" "$RUNNER_LOG" \
  "$MIN_AVAILABLE_MIB" "$MIN_FREE_DISK_MIB" <<'PY' &
import os
import select
import shutil
import signal
import subprocess
import sys
from datetime import datetime, timezone

worker_path, parent, run_dir, disk_root, guard_log, abort_file, runner_log, min_mem, min_disk = sys.argv[1:]
min_mem = int(min_mem)
min_disk = int(min_disk)
worker = None
pidfd = None
poller = None

def snapshot():
    with open("/proc/meminfo", encoding="ascii") as stream:
        for line in stream:
            if line.startswith("MemAvailable:"):
                memory = int(line.split()[1]) // 1024
                break
        else:
            raise RuntimeError("MemAvailable was absent from /proc/meminfo")
    disk = shutil.disk_usage(disk_root).free // (1024 * 1024)
    return memory, disk

def log(line):
    with open(guard_log, "a", encoding="utf-8") as stream:
        stream.write(f"{datetime.now(timezone.utc).isoformat()} {line}\n")
        stream.flush()

def stop_worker():
    if worker is None or worker.poll() is not None:
        return
    try:
        os.killpg(worker.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    events = poller.poll(5000)
    if not events and worker.poll() is None:
        try:
            os.killpg(worker.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

def on_signal(signum, _frame):
    stop_worker()
    raise SystemExit(128 + signum)

signal.signal(signal.SIGTERM, on_signal)
signal.signal(signal.SIGINT, on_signal)

with open(runner_log, "wb") as output:
    worker = subprocess.Popen(
        ["bash", worker_path, parent, run_dir],
        stdin=subprocess.DEVNULL,
        stdout=output,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        close_fds=True,
    )
    pidfd = os.pidfd_open(worker.pid, 0)
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    try:
        while True:
            events = poller.poll(2000)
            memory, disk = snapshot()
            log(f"MemAvailableMiB={memory} freeDiskMiB={disk}")
            if memory < min_mem or disk < min_disk:
                with open(abort_file, "w", encoding="ascii") as stream:
                    stream.write("resource floor violated\n")
                log("ABORT resource floor violated")
                stop_worker()
                break
            if events:
                break
        status = worker.wait()
    finally:
        if worker.poll() is None:
            stop_worker()
            worker.wait()
        os.close(pidfd)
sys.exit(status if status >= 0 else 128 - status)
PY
monitor_pid=$!
trap 'kill -TERM "$monitor_pid" 2>/dev/null || true; wait "$monitor_pid" 2>/dev/null || true; exit 143' TERM
trap 'kill -INT "$monitor_pid" 2>/dev/null || true; wait "$monitor_pid" 2>/dev/null || true; exit 130' INT
set +e
wait "$monitor_pid"
worker_status=$?
set -e
trap - TERM INT

if [[ -e "$ABORT_FILE" ]]; then
  cat "$RUNNER_LOG" >&2
  fail "resource guard stopped the worker; inspect $GUARD_LOG"
fi
if ! guard_ok; then
  cat "$RUNNER_LOG" >&2
  fail "post-run resource floor violated"
fi
cat "$RUNNER_LOG"
echo "preview recovery run directory (retained): $RUN_DIR"
exit "$worker_status"
