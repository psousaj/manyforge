# syntax=docker/dockerfile:1.7
#
# ManyForge in MANYFORGE_MODE=static-artifact-only (ADR 0007), packaged as an OCI image.
# See docs/deploy-docker.md. Docker packages ManyForge here; it is not a tenant runtime: the image needs
# no Docker socket, no privileges, no capabilities and no /dev/kvm.
#
# Build:  docker build -t manyforge .
# Both base images are pinned by digest (multi-arch index digests). Bump them together and re-run the
# verification in docs/deploy-docker.md. The runtime image must stay on the same Debian release as the
# build image (glibc compatibility of the compiled executable).

# ---- build ---------------------------------------------------------------------------------------
# oven/bun:1.4.5-debian (Debian 13), the Bun version pinned by package.json "packageManager".
FROM oven/bun:1.4.5-debian@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa AS build
WORKDIR /app

# Dependencies first, from the lockfile only: a changed lockfile or manifest fails the build instead
# of being silently re-resolved. Dependency lifecycle scripts do not run.
COPY package.json bun.lock tsconfig.json ./
COPY packages ./packages
RUN bun install --frozen-lockfile --ignore-scripts

# The container entry point is a thin wrapper around the unmodified server entry, compiled into ONE
# executable. `healthcheck` exists because the runtime image has no shell, curl or wget, and the server
# has no health endpoint: it succeeds when the listener answers any HTTP request (even a 404 for an
# unknown Host) with a non-5xx status, and fails on a refused connection, a timeout or a 5xx.
# `hash-password` reads the operator password from stdin without echo (use `docker run -it`) and prints
# the argon2id string for MANYFORGE_OPERATOR_PASSWORD_HASH; it starts no server. `unlock` clears the OAuth
# login lockout (`docker exec <container> /usr/local/bin/manyforge unlock`); it needs MANYFORGE_DATA_ROOT.
# `migrate-blobs [--dry-run]` copies the local artifact store to the S3-compatible bucket (ADR 0011); it reads
# the server's own MANYFORGE_S3_* environment, never deletes anything and is idempotent.
RUN cat > /app/container-entry.ts <<'EOF'
if (Bun.argv[2] === "healthcheck") {
  const configured = process.env.MANYFORGE_LISTEN_ADDRESS ?? "";
  const wildcard = configured === "" || configured === "0.0.0.0" || configured === "::";
  const host = wildcard ? "127.0.0.1" : configured.includes(":") ? `[${configured}]` : configured;
  try {
    const response = await fetch(`http://${host}:${process.env.MANYFORGE_LISTEN_PORT ?? "8080"}/`, {
      signal: AbortSignal.timeout(4000),
      redirect: "manual",
    });
    await response.body?.cancel();
    process.exit(response.status < 500 ? 0 : 1);
  } catch {
    process.exit(1);
  }
} else if (Bun.argv[2] === "hash-password") {
  await import("./packages/server/src/hash-password-main.ts");
} else if (Bun.argv[2] === "unlock") {
  await import("./packages/server/src/unlock-main.ts");
} else if (Bun.argv[2] === "migrate-blobs") {
  await import("./packages/server/src/migrate-blobs-main.ts");
} else {
  await import("./packages/server/src/main.ts");
}
EOF
RUN bun build --compile --minify ./container-entry.ts --outfile /out/manyforge \
 && mkdir -p /out/data

# ---- runtime -------------------------------------------------------------------------------------
# distroless cc (glibc, libstdc++), Debian 13, non-root (uid/gid 65532), no shell, no package manager.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd

COPY --from=build --chown=0:0 --chmod=0755 /out/manyforge /usr/local/bin/manyforge
# MANYFORGE_DATA_ROOT must exist, be owned by the process user and be mode 0700 (ManyForge refuses
# anything else). Declaring it before VOLUME makes a new named volume start with exactly that.
COPY --from=build --chown=65532:65532 --chmod=0700 /out/data /data

ENV MANYFORGE_MODE=static-artifact-only \
    MANYFORGE_DATA_ROOT=/data \
    MANYFORGE_LISTEN_ADDRESS=0.0.0.0 \
    MANYFORGE_LISTEN_PORT=8080
# Everything else (hostnames, MANYFORGE_PREVIEW_SECRET) is deployment configuration and has no default:
# the server refuses to start without it.

VOLUME ["/data"]
USER 65532:65532
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/usr/local/bin/manyforge", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/manyforge"]
