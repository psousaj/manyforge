#!/usr/bin/env bash
# Run <command...> as PID 1 of a FRESH, UNPRIVILEGED PID namespace with a namespace-local /proc.
#
#   scripts/pidns-launch.sh <command> [args...]
#
# Pinned BoxLite 0.16.4 signals numeric PIDs; inside this namespace those can only be PIDs of this run, so
# a reused PID cannot reach an unrelated host process. No sudo, no sysctl, no permission or firewall change.
# Fails closed (exit 2) when the namespace cannot be created; there is no fallback to running without it.
# The command itself (kvm-lifecycle.ts) independently re-verifies namespace facts and refuses otherwise.
set -euo pipefail

fail() { echo "PIDNS LAUNCH FAIL: $*" >&2; exit 2; }

[ "$#" -ge 1 ] || fail "usage: $0 <command> [args...]"
[ "$(uname -s)" = "Linux" ] || fail "Linux is required"
[ "$(id -u)" -ne 0 ] || fail "refusing to run as root: the harness must run unprivileged"
command -v unshare >/dev/null 2>&1 || fail "unshare (util-linux) not found"

help="$(unshare --help 2>&1 || true)"
for opt in --user --map-current-user --pid --fork --mount-proc --kill-child; do
  grep -q -e "${opt}" <<<"${help}" || fail "this util-linux unshare lacks ${opt} ($(unshare --version 2>&1 | head -n1))"
done

# The launcher's own PID namespace: the child must end up in a DIFFERENT one.
outer="$(readlink /proc/self/ns/pid)" || fail "cannot read own PID namespace"
case "${outer}" in pid:\[[0-9]*\]) ;; *) fail "unexpected PID namespace id '${outer}'" ;; esac

# Failure to create the namespaces (AppArmor userns restriction, max_user_namespaces=0, ...) surfaces as a
# non-zero unshare exit with its own message before the command runs; we do not retry or relax anything.
exec env MF1_OUTER_PIDNS="${outer}" \
  unshare --user --map-current-user --pid --fork --mount-proc --kill-child=SIGKILL -- "$@"
