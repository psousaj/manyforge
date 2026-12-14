#!/usr/bin/env bash
# Docker entrypoint: the platform may inject every Coolify variable into every service.
# Re-exec with an explicit allowlist and no caller-controlled bypass flag.
set -Eeuo pipefail
exec /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin \
  LANG="${LANG:-C.UTF-8}" \
  PGDATA="${PGDATA:-/var/lib/postgresql/data}" \
  MF_PG_ADMIN_PASSWORD="${MF_PG_ADMIN_PASSWORD:-}" \
  /usr/local/bin/mf-postgres-start "$@"
