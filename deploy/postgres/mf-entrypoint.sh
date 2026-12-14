#!/usr/bin/env bash
# Entry point of the ManyForge PostgreSQL image (ADR 0014).
#
# 1. Re-executes itself with `env -i`, keeping only PATH, LANG, PGDATA and MF_PG_ADMIN_PASSWORD: the container receives whatever the
#    deployment platform injects (Coolify gives every service every variable), and the server must never see ManyForge's keys.
# 2. First start: `initdb` (builtin C.UTF-8 locale provider) with a random superuser password that is never stored.
# 3. Every start: a temporary server on a private socket applies init.sql, which creates or repairs `mf_admin` (password taken from
#    MF_PG_ADMIN_PASSWORD, so the variable stays the single source of truth), the PUBLIC revokes and the grants, and sets the
#    `postgres` role's password to NULL (nobody can authenticate as a superuser over the network; local peer access only).
# 4. Drops the password from the environment and execs the real server.
#
# Without MF_PG_ADMIN_PASSWORD the server stays off (the deployment simply has no app databases and no auth).
set -Eeuo pipefail

if [ "${MF_ENTRYPOINT_CLEAN:-}" != "1" ]; then
  exec env -i \
    PATH="$PATH" \
    LANG="${LANG:-C.UTF-8}" \
    PGDATA="${PGDATA:-/var/lib/postgresql/data}" \
    MF_PG_ADMIN_PASSWORD="${MF_PG_ADMIN_PASSWORD:-}" \
    MF_ENTRYPOINT_CLEAN=1 \
    "$0" "$@"
fi
unset MF_ENTRYPOINT_CLEAN

CONF=/etc/mf-postgres/postgresql.conf
INIT_SQL=/etc/mf-postgres/init.sql
BOOT_SOCKET_DIR=/tmp/mf-boot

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
  echo "mf-postgres: initialising a new cluster in $PGDATA" >&2
  # The superuser password exists only in this process (process substitution), is never written to disk by us and is set to NULL by init.sql.
  initdb \
    --username=postgres \
    --pwfile=<(head -c 48 /dev/urandom | base64 -w0 | tr -d '\n=' ; echo) \
    --auth-local=peer --auth-host=reject \
    --encoding=UTF8 --locale=C.UTF-8 --locale-provider=builtin --builtin-locale=C.UTF-8 \
    --data-checksums \
    -D "$PGDATA" >/dev/null
fi

# The final configuration (and its pg_hba.conf) applies to the temporary server too. It listens on a socket in /tmp only.
mkdir -p "$BOOT_SOCKET_DIR"
chmod 0700 "$BOOT_SOCKET_DIR"
pg_ctl -D "$PGDATA" -w -t 60 -s \
  -o "-c config_file=$CONF -c listen_addresses= -c unix_socket_directories=$BOOT_SOCKET_DIR" \
  start
trap 'pg_ctl -D "$PGDATA" -m immediate -s stop >/dev/null 2>&1 || true' ERR
psql -X -q -v ON_ERROR_STOP=1 -h "$BOOT_SOCKET_DIR" -U postgres -d postgres -f "$INIT_SQL"
trap - ERR
pg_ctl -D "$PGDATA" -m fast -w -t 60 -s stop
rm -rf "$BOOT_SOCKET_DIR"

# The long-running server has no use for the password.
unset MF_PG_ADMIN_PASSWORD
exec postgres -D "$PGDATA" -c "config_file=$CONF" "$@"
