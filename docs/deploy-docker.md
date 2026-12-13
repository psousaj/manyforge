# Deploying the OCI image (static artifact-only mode)

The root `Dockerfile` packages ManyForge in `MANYFORGE_MODE=static-artifact-only` ([ADR 0007](adr/0007-static-artifact-only-mode.md)) for a platform such as Coolify (Dockerfile build pack, public GitHub repository) behind an **external TLS-terminating proxy**: a Cloudflare Tunnel or a reverse proxy on the host. ManyForge itself speaks plain HTTP on one port; do not set any `MANYFORGE_TLS_*` variable (that mode is for the built-in Caddy setup and forces a loopback-only listener).

Customer exposure is **not approved** (ADR 0007). Read [Limits](#limits) before pointing any public DNS at this.

## What the image is

- **Build:** multi-stage. Both base images are pinned by digest: `oven/bun:1.4.5-debian` (the Bun version in `package.json`) to build, `gcr.io/distroless/cc-debian13:nonroot` to run. They must stay on the same Debian release (glibc compatibility of the compiled executable). Dependencies come from `bun install --frozen-lockfile --ignore-scripts`.
- **Executable:** compiled with `bun build --compile` into one file, `/usr/local/bin/manyforge`, built for the architecture of the build host (the image is not multi-arch unless you build it that way). The entry is a small wrapper generated inside the Dockerfile that either runs the unmodified `packages/server/src/main.ts` or, with the argument `healthcheck`, probes the listener. No source file is changed.
- **Runtime user:** uid/gid 65532, no shell, no package manager. The image needs no Docker socket, no added capabilities, no privileged mode and no `/dev/kvm`. It also ran with `--read-only --cap-drop=ALL --security-opt no-new-privileges` (plus a `--tmpfs /tmp`) during verification; the only writable path it needs is `/data`.
- **Data:** `MANYFORGE_DATA_ROOT=/data`, declared as a `VOLUME`. The directory is created in the image owned by 65532 with mode `0700`, which ManyForge requires (it refuses a data root that is not owned by its user or is accessible by group/others), so a new Docker **named volume** works as is. A host **bind mount** must be prepared by you: `chown 65532:65532` and `chmod 0700`.
- **Port:** only `8080` (`MANYFORGE_LISTEN_PORT`) is exposed. There is no second listener (the TLS `ask` listener exists only when `MANYFORGE_TLS_*` is set).
- **Listen address:** the image sets `MANYFORGE_LISTEN_ADDRESS=0.0.0.0`. The current configuration allows a non-loopback address unless TLS is configured; no code change was needed. Inside the container that is the container network only; do not publish the port to a public interface of the host (see [Network](#network)).
- **Health check:** the server has no health endpoint and none was added. `HEALTHCHECK` runs `manyforge healthcheck`, which requests `/` on the listener and succeeds on any non-5xx response (an unknown host is an empty `404`, which counts as alive); it fails on a refused connection, a timeout or a 5xx. It tests liveness of the listener, not the database or the artifact store.

## Environment variables

| Variable | Required | Set by the image | Meaning |
| --- | --- | --- | --- |
| `MANYFORGE_MODE` | yes | `static-artifact-only` | The explicit opt-in. `disabled` is the off switch (see [REST API](api.md#modes)). |
| `MANYFORGE_DATA_ROOT` | yes | `/data` | Do not change it without moving the volume mount. |
| `MANYFORGE_LISTEN_ADDRESS` | no | `0.0.0.0` | IP literal. |
| `MANYFORGE_LISTEN_PORT` | yes | `8080` | If you change it, change the proxy target and the exposed port. |
| `MANYFORGE_MANAGEMENT_HOST` | **you set** | no | DNS name, no scheme/port. The management API (`/v1/...`) is served only on this host. |
| `MANYFORGE_PREVIEW_BASE_DOMAIN` | **you set** | no | Previews are served at `<32 hex>.preview.<this>`. |
| `MANYFORGE_SITE_BASE_DOMAIN` | **you set** | no | Published sites are served at `prj-<uuid>.<this>`. |
| `MANYFORGE_PREVIEW_SECRET` | **you set** | no | At least 32 bytes as hex. Keep it secret and keep it stable (see below). |

Unknown `MANYFORGE_*` names are rejected at startup, and the process exits with the list of missing or invalid variable names (never their values). Leave `MANYFORGE_AUTH_*`, `MANYFORGE_TRUSTED_PROXIES`, `MANYFORGE_DATA_ENABLED` and `MANYFORGE_TLS_*` unset in this deployment.

### Generating `MANYFORGE_PREVIEW_SECRET`

```sh
openssl rand -hex 32     # 64 hex characters = 32 bytes
```

Paste the output into the platform's secret/environment store. In Coolify, do not mark it (or any variable) "available at build time": the image build does not need runtime configuration, and build-time variables can end up in build output. Changing the secret invalidates every outstanding preview link and cookie (previews must be re-issued) but loses no data; it is not stored in the volume, so a restored backup needs the same value only if you want existing preview links to keep working.

## Hostnames and DNS

Three groups of names, all pointing at the same container port through your proxy or tunnel, which **must preserve the original `Host` header** (ManyForge routes by the request authority only and ignores `X-Forwarded-Host`):

| Name | Used for | DNS |
| --- | --- | --- |
| `MANYFORGE_MANAGEMENT_HOST`, e.g. `forge.example.com` | management API | one A/AAAA/CNAME record |
| `*.preview.<MANYFORGE_PREVIEW_BASE_DOMAIN>` | preview links | wildcard record |
| `*.<MANYFORGE_SITE_BASE_DOMAIN>` | published sites (`prj-<uuid>.<base>`) | wildcard record |

Constraints enforced at startup (an overlap makes the process refuse to start): the management host must not equal, be under or be above the preview base domain; the site base domain must not equal, be above or be under the preview base domain or the management host. ADR 0007 adds a rule the startup guard cannot check: give previews a **dedicated registrable domain** (ideally on the Public Suffix List) not shared with the management host or the sites, so tenant pages cannot set cookies on each other or on management.

Certificates must cover the wildcards. With Cloudflare, Universal SSL covers the apex and one wildcard level only, so `*.preview.<base>` (two labels under the registrable domain) needs another certificate (for example Cloudflare's Advanced Certificate Manager) or a different base layout; check this before choosing names. Whichever component terminates TLS must present certificates for all three groups.

The URLs ManyForge returns are always `https://<host>` with no port.

## Network

- Cloudflare Tunnel: point the tunnel's public hostnames (management host and both wildcards) at `http://<service>:8080`. Wildcard DNS records for a tunnel generally have to be created by you.
- Host reverse proxy: publish the container port on loopback only (`127.0.0.1:8080:8080`) and proxy to it. Do not publish `8080` on a public interface: it is plain HTTP and would bypass your TLS termination.
- Upload size: artifacts may be up to 256 MiB in one request (admission limits are code defaults, see [REST API](api.md#artifact-upload)). Proxies and tunnels often cap request bodies lower (Cloudflare documents a 100 MB limit on some plans); verify the limit of the path you use or uploads of large sites will fail before reaching ManyForge.

## First start and the admin token

On the first start with an empty volume the process prints **one** admin token to stdout: `ManyForge admin token (shown once, not stored; save it now)`. It is not stored in recoverable form and is not printed again on later starts. Read it from the container logs of the first deploy and store it in a password manager; treat that log as sensitive. If it is lost, see the bootstrap note in [REST API](api.md#tokens-and-authorization) (the image has no `sqlite3`; on a brand-new volume with no projects the simplest recovery is to delete the volume and start again).

Then use the SDK or REST as described in [MCP and SDK](mcp.md) and [REST API](api.md): `createProject()`, upload a compiled Astro `dist/`, `createPreview()`, `publish()`, `rollback()`.

## Backup and restore

Everything stateful is the `/data` volume: `manyforge.db` (SQLite; control-plane state, token hashes, releases) and `store/` (artifacts). Back up the whole volume. SQLite may be mid-write while the process runs, so take a consistent copy with the container **stopped**:

```sh
docker stop <container>
docker run --rm -v <volume>:/data:ro -v "$PWD":/backup ubuntu:24.04 \
  tar czpf /backup/manyforge-data.tgz -C /data .
docker start <container>
```

Restore by extracting into an empty volume as root with `-p` (preserving owner 65532 and mode `0700`) and starting the image on it:

```sh
docker run --rm -v <new-volume>:/data -v "$PWD":/backup:ro ubuntu:24.04 \
  tar xzpf /backup/manyforge-data.tgz -C /data
```

On a restored volume the admin token is not reprinted, and the preview secret comes from the environment, not the volume. The backup contains token hashes, not tokens; protect it like any credential store. Encryption of backups, scheduling and retention are yours to add. This was tried once on one host (stop, tar, restore into a new volume, start, published site served); it is not a tested disaster-recovery procedure, and no live (no-stop) backup procedure exists yet.

Run exactly **one** container on a volume: SQLite and the artifact store are single-node by design. Avoid platform features that start a second container on the same volume while the first still runs (for example rolling updates); this overlap was not validated.

## Verified locally

Docker 29.9.3, Bun 1.4.5 build image. Build, run (`--read-only --cap-drop=ALL --security-opt no-new-privileges`, named volume at `/data`, port published on `127.0.0.1`), the Docker health check became `healthy`, and the static flow ran through the published port with `Host` headers: create project, upload `dist`, preview (`accessUrl` redirect, then the page with the cookie; the bare preview URL without a token is `404`), publish, a second publish, rollback (live site matched the expected release each time), unknown host `404`, and the published site still served after `docker restart`. Not tested: a real proxy, Cloudflare Tunnel, Coolify itself, TLS, wildcard DNS, arm64, uploads near the 256 MiB limit.

## Limits

- **ManyForge Auth and Data are off** in this deployment (no PostgreSQL, no `MANYFORGE_AUTH_*`): the `/auth` management routes answer `503 auth_unavailable` and `/api/auth` on site hosts is `404`.
- **Static artifacts only**: no source builds, no Astro SSR, no Elysia, no dynamic workloads, no tenant code runs (`POST .../sources` is `501`). No KVM or BoxLite is involved.
- **Exposure is not approved (ADR 0007).** Passing this verification does not clear the acceptance gates in the ADR (authentication, per-project authorization, quotas, artifact checks, routing and cleanup evidence) for customers. Treat a public deployment as an operator-only environment. The management host carries the admin API on the public Internet if you route it that way; consider restricting it at the edge (for example an access policy or IP allowlist) in addition to the bearer token.
- No project deletion or token revocation endpoint yet, no domain verification, no audit log, no built-in TLS in this setup, no monitoring beyond the liveness probe.
- Quotas and artifact limits are code defaults (5,000 files, 256 MiB total, 64 MiB per file); there are no per-container CPU or memory settings in the image: set them in the platform.
- Rebuilds of the image are not reproducible bit-for-bit (the base images are pinned by digest, but package downloads and timestamps are not).
