#!/bin/sh
# The real initializer. It runs only from mf-volume-init, which re-execs unconditionally through
# /usr/bin/env -i with PATH, LANG, PGDATA and MF_PG_INITIALIZE, so initdb and everything it starts
# never see a Coolify variable, a password variable or anything else from the caller.
set -eu

case "${MF_PG_INITIALIZE:-}" in
  ''|1) ;;
  *)
    echo "mf-postgres: refusing an unexpected MF_PG_INITIALIZE value" >&2
    exit 78
    ;;
esac

# Defense in depth: if the wrapper's unconditional scrub were ever bypassed, no Coolify/ManyForge variable
# (including the admin password and the smoke canary) may reach initdb or anything it starts. MF_PG_INITIALIZE
# is the one allowed MF_* value.
leaked=$(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' | grep -E '^(MANYFORGE_|MF_)' | grep -vx 'MF_PG_INITIALIZE' || true)
if [ -n "$leaked" ]; then
  echo "mf-postgres: refusing to run with an unexpected inherited environment ($(echo "$leaked" | tr '\n' ' '))" >&2
  exit 78
fi

PGDATA=${PGDATA:-/var/lib/postgresql/data}
PROBE="$PGDATA/statfs-probe"

refuse() { echo "mf-postgres: $1" >&2; exit 78; }

# Classify the probe directory: 0 when it holds no entry at all (including hidden ones), 1 when it has
# an entry, 2 when it cannot be enumerated or searched. A glob would silently treat an unreadable directory
# as empty and then expose its contents via the chmod below; ls can also enumerate a readable but
# non-searchable empty directory, so require both read and search permission before listing. ls's failure
# and a filename made only of newlines must both fail closed. The marker is written inside the command
# substitution so an empty directory is the only result that equals it. The check only reports; it never
# deletes anything.
probe_state() {
  if [ ! -r "$PROBE" ] || [ ! -x "$PROBE" ]; then
    return 2
  fi
  if ! listing=$(ls -A -- "$PROBE" 2>/dev/null && printf '.mf-listing-end'); then
    return 2
  fi
  [ "$listing" = '.mf-listing-end' ] && return 0
  return 1
}

if [ -s "$PGDATA/PG_VERSION" ]; then
  [ "$(cat "$PGDATA/PG_VERSION")" = 17 ] || refuse "refusing to use an unrecognized PostgreSQL data layout"
  if [ -L "$PROBE" ] || { [ -e "$PROBE" ] && [ ! -d "$PROBE" ]; }; then
    refuse "refusing to use an unrecognized statfs probe layout"
  fi
  # A restored cluster may carry anything in the probe; only a truly empty, enumerable directory is exposed
  # to ManyForge. Refuse before install -d can chmod an unreadable directory and reveal its contents.
  if [ -d "$PROBE" ]; then
    probe_rc=0
    probe_state || probe_rc=$?
    case "$probe_rc" in
      0) ;;
      1) refuse "refusing to expose a non-empty statfs probe" ;;
      *) refuse "refusing to expose a non-empty statfs probe (it cannot be enumerated)" ;;
    esac
  fi
  install -d -m 0755 "$PROBE"
  exit 0
fi

# An absent PG_VERSION is only a new volume when no unexpected entry is present.
for item in "$PGDATA"/* "$PGDATA"/.[!.]* "$PGDATA"/..?*; do
  [ -e "$item" ] || [ -L "$item" ] || continue
  [ "$item" = "$PROBE" ] || refuse "refusing to initialize an unrecognized PostgreSQL data layout"
done
if [ -L "$PROBE" ] || { [ -e "$PROBE" ] && [ ! -d "$PROBE" ]; }; then
  refuse "refusing to use an unrecognized statfs probe layout"
fi
if [ -d "$PROBE" ]; then
  probe_rc=0
  probe_state || probe_rc=$?
  case "$probe_rc" in
    0) rmdir "$PROBE" ;;
    1) refuse "refusing to initialize over a non-empty statfs probe" ;;
    *) refuse "refusing to initialize over a non-empty statfs probe (it cannot be enumerated)" ;;
  esac
fi

# initdb requires an empty target. Initialize the cluster here, then recreate the stable probe
# before Compose releases either consumer; the server container never removes the probe.
if [ "${MF_PG_INITIALIZE:-}" = 1 ]; then
  umask 077
  pwfile=$(mktemp /tmp/mf-pg-init.XXXXXX)
  trap 'rm -f "$pwfile"' EXIT HUP INT TERM
  { head -c 48 /dev/urandom | base64 -w0 | tr -d '\n='; echo; } > "$pwfile"
  initdb \
    --username=postgres \
    --pwfile="$pwfile" \
    --auth-local=peer --auth-host=reject \
    --encoding=UTF8 --locale=C.UTF-8 --locale-provider=builtin --builtin-locale=C.UTF-8 \
    --data-checksums \
    -D "$PGDATA" >/dev/null
  rm -f "$pwfile"
  trap - EXIT HUP INT TERM
fi
install -d -m 0755 "$PROBE"
