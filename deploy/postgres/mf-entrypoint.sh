#!/bin/sh
# Docker entrypoint: the platform may inject every Coolify variable into every service.
# /bin/sh does not process the inherited BASH_ENV variable. Pass the password through an inherited
# pipe, not env's argv, then launch Bash with an explicit clean environment.
exec 3<<EOF
${MF_PG_ADMIN_PASSWORD:-}
EOF
exec /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin \
  LANG=C.UTF-8 \
  PGDATA=/var/lib/postgresql/data \
  /bin/bash --noprofile --norc /usr/local/bin/mf-postgres-start "$@" 3<&3
