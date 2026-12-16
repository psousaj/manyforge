#!/bin/sh
# Prepares PGDATA before either the server or its statfs-only consumer starts (ADR 0014, docs/deploy-docker.md).
# One-shot: Compose runs it as postgres-volume-init and both consumers wait for it to complete successfully.
#
# This is only the wrapper. It re-execs the inner script UNCONDITIONALLY through /usr/bin/env -i with a pinned
# absolute interpreter and PATH: no inherited variable can skip the scrub or add anything the inner script sees.
# The only input that survives is MF_PG_INITIALIZE, normalized here to exactly "1" or empty.
set -eu

case "${MF_PG_INITIALIZE:-}" in
  '') initialize='' ;;
  1) initialize=1 ;;
  *)
    echo "mf-postgres: refusing MF_PG_INITIALIZE=$MF_PG_INITIALIZE (only 1 or empty)" >&2
    exit 78
    ;;
esac

exec /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin \
  LANG=C.UTF-8 \
  PGDATA=/var/lib/postgresql/data \
  MF_PG_INITIALIZE="$initialize" \
  /bin/sh /usr/local/bin/mf-volume-init-inner
