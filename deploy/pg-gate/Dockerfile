# syntax=docker/dockerfile:1.7
#
# The gate between tenant microVMs and the platform PostgreSQL (ADR 0014): HAProxy in TCP mode. It admits at most 48 tenant connections
# and lets at most 16 of them reach PostgreSQL at the same time; the rest queue for 10 s and are refused. No statistics page, no admin socket.
#
# HAProxy 3.0 (long-term support), Alpine, pinned by digest (multi-arch index).
FROM haproxy@sha256:f57d0d97e37be7c1bcf031663f64afab16dbb1dcd55f76085451c3904d8e5bc4

COPY --chmod=0644 haproxy.cfg /usr/local/etc/haproxy/haproxy.cfg
# The base image runs as the unprivileged `haproxy` user (uid 99); the ports are above 1023.
USER 99:99
EXPOSE 5432
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 CMD ["haproxy", "-c", "-q", "-f", "/usr/local/etc/haproxy/haproxy.cfg"]
