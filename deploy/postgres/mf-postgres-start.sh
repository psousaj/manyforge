#!/usr/bin/env bash
# Starts the private platform PostgreSQL after the entrypoint has replaced the inherited environment with its fixed allowlist.
set -Eeuo pipefail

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
  # Compose's volume-init service creates the statfs bind-subpath before ManyForge starts. It must not be present
  # inside the initdb target, which has to be empty; the other container's bind mount keeps the same-filesystem probe usable.
  rmdir "$PGDATA/statfs-probe" 2>/dev/null || true
  # The superuser password exists only in this process (process substitution), is never written to disk by us and is set to NULL by init.sql.
  initdb \
    --username=postgres \
    --pwfile=<(head -c 48 /dev/urandom | base64 -w0 | tr -d '\n=' ; echo) \
    --auth-local=peer --auth-host=reject \
    --encoding=UTF8 --locale=C.UTF-8 --locale-provider=builtin --builtin-locale=C.UTF-8 \
    --data-checksums \
    -D "$PGDATA" >/dev/null
fi
install -d -m 0755 "$PGDATA/statfs-probe"

# The final configuration (and its pg_hba.conf) applies to the temporary server too. It listens on a socket in /tmp only.
mkdir -p "$BOOT_SOCKET_DIR"
chmod 0700 "$BOOT_SOCKET_DIR"
env -i PATH="$PATH" LANG="$LANG" PGDATA="$PGDATA" pg_ctl -D "$PGDATA" -w -t 60 -s \
  -o "-c config_file=$CONF -c listen_addresses= -c unix_socket_directories=$BOOT_SOCKET_DIR" \
  start
trap 'pg_ctl -D "$PGDATA" -m immediate -s stop >/dev/null 2>&1 || true' ERR
# The clean environment gives psql the password without putting it in argv; the SQL uses :'admin_password' for safe literal quoting.
psql -X -q -v ON_ERROR_STOP=1 -h "$BOOT_SOCKET_DIR" -U postgres -d postgres -f "$INIT_SQL"
trap - ERR
env -i PATH="$PATH" LANG="$LANG" PGDATA="$PGDATA" pg_ctl -D "$PGDATA" -m fast -w -t 60 -s stop
rm -rf "$BOOT_SOCKET_DIR"

# The long-running server has no use for the password.
unset MF_PG_ADMIN_PASSWORD
exec postgres -D "$PGDATA" -c "config_file=$CONF" "$@"
