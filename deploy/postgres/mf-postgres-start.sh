#!/usr/bin/env bash
# Starts the private platform PostgreSQL after the entrypoint has replaced the inherited environment with its fixed allowlist.
set -Eeuo pipefail

CONF=/etc/mf-postgres/postgresql.conf
INIT_SQL=/etc/mf-postgres/init.sql
BOOT_SOCKET_DIR=/tmp/mf-boot

# The password arrives over fd 3 from the /bin/sh entrypoint, never in env's argv. Read the whole pipe so an embedded
# newline is rejected by the check below instead of being silently truncated to its first line.
if ! MF_PG_ADMIN_PASSWORD="$(cat <&3)"; then
  echo "mf-postgres: the password pipe (fd 3) is unavailable" >&2
  exit 78
fi
exec 3<&-
# Keep the value in this shell only. It is explicitly added to psql's environment during init,
# but never inherited by pg_ctl, postgres, or unrelated children.
export -n MF_PG_ADMIN_PASSWORD

if [ -z "${MF_PG_ADMIN_PASSWORD:-}" ]; then
  echo "mf-postgres: MF_PG_ADMIN_PASSWORD is empty: PostgreSQL stays off (ManyForge Auth and app databases are not in use)." >&2
  : > /tmp/mf-disabled
  exec sleep infinity
fi
# Characters that would break the connection URL compose builds from it, or a SQL literal: refuse rather than guess.
if ! [[ "$MF_PG_ADMIN_PASSWORD" =~ ^[A-Za-z0-9._~-]{24,128}$ ]]; then
  echo "mf-postgres: MF_PG_ADMIN_PASSWORD must be 24-128 characters of A-Z a-z 0-9 . _ ~ - (for example: openssl rand -hex 24)" >&2
  exit 78
fi

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "mf-postgres: refusing to start because the initialized cluster is missing PG_VERSION" >&2
  exit 78
fi

# The final configuration (and its pg_hba.conf) applies to the temporary server too. It listens on a socket in /tmp only.
mkdir -p "$BOOT_SOCKET_DIR"
chmod 0700 "$BOOT_SOCKET_DIR"
env -i PATH="$PATH" LANG="$LANG" PGDATA="$PGDATA" pg_ctl -D "$PGDATA" -w -t 60 -s \
  -o "-c config_file=$CONF -c listen_addresses= -c unix_socket_directories=$BOOT_SOCKET_DIR" \
  start
trap 'pg_ctl -D "$PGDATA" -m immediate -s stop >/dev/null 2>&1 || true' ERR
# The clean environment gives psql the password without putting it in argv; the SQL uses :'admin_password' for safe literal quoting.
MF_PG_ADMIN_PASSWORD="$MF_PG_ADMIN_PASSWORD" psql -X -q -v ON_ERROR_STOP=1 -h "$BOOT_SOCKET_DIR" -U postgres -d postgres -f "$INIT_SQL"
trap - ERR
env -i PATH="$PATH" LANG="$LANG" PGDATA="$PGDATA" pg_ctl -D "$PGDATA" -m fast -w -t 60 -s stop
rm -rf "$BOOT_SOCKET_DIR"

# The long-running server has no use for the password.
unset MF_PG_ADMIN_PASSWORD
exec postgres -D "$PGDATA" -c "config_file=$CONF" "$@"
