# syntax=docker/dockerfile:1.7
#
# ManyForge packaged as an OCI image. See docs/deploy-docker.md.
#
# MANYFORGE_MODE=static-artifact-only (ADR 0007, the default): the process needs no Docker socket, no
# privileges, no capabilities and no /dev/kvm, and never loads BoxLite.
# MANYFORGE_MODE=artifact-hosting (ADR 0012): dynamic artifacts run in BoxLite microVMs started by this
# process (jailer off, MANYFORGE_RUNTIME_JAILER=off). That needs /dev/kvm and the host's kvm group in the
# container (group_add), a data volume that is not noexec, and the hardened flags of docker-compose.coolify.yml.
# Docker only packages ManyForge here; it is not the tenant runtime: no Docker socket, no privileged mode.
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

# The operator dashboard (Vue + Vite, packages/dashboard) is built here and embedded in the executable, so the image stays one file:
# `embed-dashboard-main.ts` reads the build with the server's own loader rules (regular files only, known types, bounded size) and
# writes /app/dashboard-embedded.ts, one `with { type: "file" }` import per file; the entry point below registers that manifest with
# the server before it starts. A source run (no executable) serves packages/dashboard/dist instead, or answers 503 without it.
RUN bun run --cwd packages/dashboard build \
 && bun packages/server/src/embed-dashboard-main.ts packages/dashboard/dist /app/dashboard-embedded.ts

# The container entry point is a thin wrapper around the unmodified server entry, compiled into ONE
# executable. `healthcheck` exists because the runtime image has no shell, curl or wget, and the server
# has no health endpoint: it succeeds when the listener answers any HTTP request (even a 404 for an
# unknown Host) with a non-5xx status, and fails on a refused connection, a timeout or a 5xx.
# `hash-password` reads the operator password from stdin without echo (use `docker run -it`) and prints
# the argon2id string for MANYFORGE_OPERATOR_PASSWORD_HASH (the alternative to setting the plain MANYFORGE_OPERATOR_PASSWORD); it starts no server. `unlock` clears the OAuth
# login lockout (`docker exec <container> /usr/local/bin/manyforge unlock`); it needs MANYFORGE_DATA_ROOT.
# `runtime prepare` creates, starts and destroys one box per runtime catalog image so the first preview does not
# pay for the image pull (artifact-hosting settings; run it where no manyforge holds the data volume).
# The BoxLite native addon is embedded in the executable (`with { type: "file" }`) and NAPI_RS_NATIVE_LIBRARY_PATH
# points at it BEFORE any SDK import; the SDK itself is only imported (dynamic literal import, so it is bundled) by
# artifact-hosting mode, so static mode initialises nothing of BoxLite. linux-x64 only (the addon of this build).
# `migrate-blobs [--dry-run]` copies the local artifact store to the S3-compatible bucket (ADR 0011); it reads
# the server's own MANYFORGE_S3_* environment, never deletes anything and is idempotent.
RUN cat > /app/container-entry.ts <<'EOF'
import { registerEmbeddedDashboard } from "./packages/server/src/dashboard-static.ts";
import { DASHBOARD_EMBEDDED } from "./dashboard-embedded.ts";
import boxliteAddon from "./packages/boxlite-runtime/node_modules/@boxlite-ai/boxlite-linux-x64-gnu/boxlite.linux-x64-gnu.node" with { type: "file" };
// Only a path is set here; nothing is loaded until the hosting runtime imports the SDK.
process.env.NAPI_RS_NATIVE_LIBRARY_PATH = boxliteAddon;
registerEmbeddedDashboard(DASHBOARD_EMBEDDED);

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
} else if (Bun.argv[2] === "runtime" && Bun.argv[3] === "prepare") {
  await import("./packages/server/src/runtime-prepare-main.ts");
} else if (Bun.argv[2] === "migrate-blobs") {
  await import("./packages/server/src/migrate-blobs-main.ts");
} else {
  await import("./packages/server/src/main.ts");
}
EOF
# --external playwright-core: the SDK barrel has an optional import of it that cannot be resolved (M0, docs/runtime-interface.md).
RUN bun build --compile --minify --external playwright-core ./container-entry.ts --outfile /out/manyforge \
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
    MANYFORGE_LISTEN_PORT=8080 \
    HOME=/data/home \
    XDG_DATA_HOME=/data/home/.local/share \
    TMPDIR=/data/tmp
# HOME, XDG_DATA_HOME and TMPDIR live on the data volume (BoxLite extracts ~64 MB of native assets under
# XDG_DATA_HOME; the root filesystem is read-only). artifact-hosting creates them at startup with mode 0700 and
# its preflight refuses to start on a noexec mount; static mode never touches them. /tmp stays a small tmpfs
# (BoxLite's /tmp/bl-<uid> socket directories).
# Everything else (hostnames, MANYFORGE_PREVIEW_SECRET) is deployment configuration and has no default:
# the server refuses to start without it.

VOLUME ["/data"]
USER 65532:65532
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/usr/local/bin/manyforge", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/manyforge"]
