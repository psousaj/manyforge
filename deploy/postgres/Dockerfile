# syntax=docker/dockerfile:1.7
#
# The platform PostgreSQL of ManyForge Auth and the per-project app databases (ADR 0014).
#
# The base image is the official postgres 17 image pinned by digest; the digest is the one packages/auth-service/src/pg/run-pg-tests.ts
# uses for its disposable servers (a unit test keeps them equal), so the tests and production run the same server.
# What this adds: an entrypoint that starts PostgreSQL with an empty environment (no variable of the host's compose project
# reaches the server), a configuration baked into the image (read-only root: it cannot be edited at run time), a pg_hba.conf that
# admits only ManyForge's admin and auth roles over the unix socket and tenant roles from the gate only, and the init SQL.
#
# Build:  docker build -t manyforge-postgres deploy/postgres
FROM postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9

# Debian 13, PostgreSQL 17. The base image's ENV (LANG en_US.utf8, PGDATA) is replaced: the cluster uses the builtin C.UTF-8 locale.
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin \
    LANG=C.UTF-8 \
    PGDATA=/var/lib/postgresql/data

RUN install -d -m 0755 /etc/mf-postgres
COPY --chmod=0755 mf-entrypoint.sh /usr/local/bin/mf-entrypoint
COPY --chmod=0755 mf-postgres-start.sh /usr/local/bin/mf-postgres-start
COPY --chmod=0755 mf-volume-init.sh /usr/local/bin/mf-volume-init
COPY --chmod=0755 mf-volume-init-inner.sh /usr/local/bin/mf-volume-init-inner
COPY --chmod=0644 postgresql.conf pg_hba.conf init.sql /etc/mf-postgres/

# The socket directory (shared with the ManyForge container through a volume) and the data directory belong to uid 999, so a new
# named volume starts with exactly that. Nothing else on the root filesystem is writable at run time (compose: read_only, /tmp tmpfs).
RUN install -d -o 999 -g 999 -m 0755 /run/manyforge-pg \
 && install -d -o 999 -g 999 -m 0700 "$PGDATA"

USER 999:999
VOLUME ["/var/lib/postgresql/data", "/run/manyforge-pg"]
EXPOSE 5432

# pg_isready does not authenticate. A server that is intentionally off (MF_PG_ADMIN_PASSWORD empty) reports healthy so a deployment
# without app databases does not look broken.
HEALTHCHECK --interval=15s --timeout=5s --start-period=40s --retries=5 \
  CMD ["/usr/bin/env", "-i", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin", "sh", "-c", "test -e /tmp/mf-disabled || exec pg_isready -q -h /run/manyforge-pg -U postgres -d postgres"]

ENTRYPOINT ["/usr/local/bin/mf-entrypoint"]
CMD []
