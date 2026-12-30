# Deploying the OCI image (static and dynamic hosting)

The root `Dockerfile` packages ManyForge in `MANYFORGE_MODE=static-artifact-only` ([ADR 0007](adr/0007-static-artifact-only-mode.md)) for a platform such as Coolify (Dockerfile build pack, public GitHub repository) behind an **external TLS-terminating proxy**: a Cloudflare Tunnel or a reverse proxy on the host. ManyForge itself speaks plain HTTP on one port; do not set any `MANYFORGE_TLS_*` variable (that mode is for the built-in Caddy setup and forces a loopback-only listener).

The same image runs in two modes. **Static** (`MANYFORGE_MODE=static-artifact-only`, the default) needs no privileges and never initialises BoxLite. **Dynamic** (`MANYFORGE_MODE=artifact-hosting`, [ADR 0012](adr/0012-dynamic-artifact-hosting-mode.md)) runs Astro SSR and Elysia apps in BoxLite microVMs started by this process: it needs `/dev/kvm` and extra settings, described in [Dynamic hosting](#dynamic-hosting-artifact-hosting-mode).

Customer exposure is **not approved** (ADR 0007). Read [Limits](#limits) before pointing any public DNS at this.

## What the image is

- **Build:** multi-stage. Both base images are pinned by digest: `oven/bun:1.4.5-debian` (the Bun version in `package.json`) to build, `gcr.io/distroless/cc-debian13:nonroot` to run. They must stay on the same Debian release (glibc compatibility of the compiled executable). Dependencies come from `bun install --frozen-lockfile --ignore-scripts`.
- **Executable:** compiled with `bun build --compile` into one file, `/usr/local/bin/manyforge`, built for the architecture of the build host (the image is not multi-arch unless you build it that way). The entry is a small wrapper generated inside the Dockerfile that either runs the unmodified `packages/server/src/main.ts` or, with the argument `healthcheck`, probes the listener. No source file is changed.
- **Runtime user:** uid/gid 65532, no shell, no package manager. The image needs no Docker socket, no added capabilities and no privileged mode; `/dev/kvm` only in dynamic mode. It also ran with `--read-only --cap-drop=ALL --security-opt no-new-privileges` (plus a `--tmpfs /tmp`) during verification; the only writable path it needs is `/data`.
- **Data:** `MANYFORGE_DATA_ROOT=/data`, declared as a `VOLUME`. The directory is created in the image owned by 65532 with mode `0700`, which ManyForge requires (it refuses a data root that is not owned by its user or is accessible by group/others), so a new Docker **named volume** works as is. A host **bind mount** must be prepared by you: `chown 65532:65532` and `chmod 0700`.
- **Port:** only `8080` (`MANYFORGE_LISTEN_PORT`) is exposed. There is no second listener (the TLS `ask` listener exists only when `MANYFORGE_TLS_*` is set).
- **Listen address:** the image sets `MANYFORGE_LISTEN_ADDRESS=0.0.0.0`. The current configuration allows a non-loopback address unless TLS is configured; no code change was needed. Inside the container that is the container network only; do not publish the port to a public interface of the host (see [Network](#network)).
- **Health check:** the server has no health endpoint and none was added. `HEALTHCHECK` runs `manyforge healthcheck`, which requests `/` on the listener and succeeds on any non-5xx response (an unknown host is an empty `404`, which counts as alive); it fails on a refused connection, a timeout or a 5xx. It tests liveness of the listener, not the database or the artifact store.

### Volumes on another disk

If the Docker volumes live on another disk (bind mounts in `/etc/fstab`, especially with `nofail`), order Docker after those mounts, or containers can start at boot on an empty directory. Create `/etc/systemd/system/docker.service.d/manyforge-volumes.conf`, then run `systemctl daemon-reload`:

```ini
[Unit]
WantsMountsFor=/var/lib/docker/volumes/<resource-id>_manyforge-data/_data /var/lib/docker/volumes/<resource-id>_manyforge-pg/_data
```

`WantsMountsFor=` needs systemd 256 or later; Docker still starts if a mount fails. On older versions use `RequiresMountsFor=`, which keeps Docker down if the disk is missing.

## Environment variables

| Variable | Required | Set by the image | Meaning |
| --- | --- | --- | --- |
| `MANYFORGE_MODE` | yes | `static-artifact-only` | The explicit opt-in. `disabled` is the off switch (see [REST API](api.md#modes)). |
| `MANYFORGE_DATA_ROOT` | yes | `/data` | Do not change it without moving the volume mount. |
| `MANYFORGE_LISTEN_ADDRESS` | no | `0.0.0.0` | IP literal. |
| `MANYFORGE_LISTEN_PORT` | yes | `8080` | If you change it, change the proxy target and the exposed port. |
| `MANYFORGE_MANAGEMENT_HOST` | **you set** | no | DNS name, no scheme/port. The management API (`/v1/...`) is served only on this host. |
| `MANYFORGE_HOST_LAYOUT` | no | no | `nested` (default) or `flat`. `flat` puts every host one label under one shared base domain; see [Flat host layout](#flat-host-layout-cloudflare-tunnel--nginx-proxy-manager). |
| `MANYFORGE_PREVIEW_BASE_DOMAIN` | **you set** (nested) | no | Nested layout only. Previews are served at `<preview id>.preview.<this>` (legacy 32-hex id, 12-character id or slug). Refused when the layout is `flat`. |
| `MANYFORGE_SITE_BASE_DOMAIN` | **you set** (nested) | no | Nested layout only. Published sites are served at `<site slug>.<this>`, `s-<id>.<this>` and the legacy `prj-<uuid>.<this>`. Refused when the layout is `flat`. |
| `MANYFORGE_SITE_RESERVED_LABELS` | optional | empty | Comma-separated DNS labels no project may take as its **site slug** (`memory,www,api`). List here every other subdomain you run under the shared base domain (in the flat layout a slug is a host under the same base as your other services, so a project slug equal to one of them would shadow it). On top of the built-in names (`www`, `api`, `admin`, `mail`, `forge`, `dashboard`, `docs`, `mcp`, `auth`, `data`, `preview`, `status`) and the management host's label. Only new slugs are checked. See [Site hosts](api.md#site-hosts). |
| `MANYFORGE_BASE_DOMAIN` | **you set** (flat) | no | Flat layout only (required there, refused otherwise). The one shared base domain: sites `<site slug>.<this>`, `s-<id>.<this>` and the legacy `prj-<uuid>.<this>`, previews `pv-<preview id>.<this>` (legacy 32-hex id, 12-character id or slug). |
| `MANYFORGE_PREVIEW_SECRET` | **you set** | no | At least 32 bytes as hex. Keep it secret and keep it stable (see below). |
| `MANYFORGE_TRUSTED_PROXIES` | **you set** (behind a proxy) | no | Comma-separated IP literals of the proxies that connect to the container (the Docker network gateway or the tunnel's address). Without it every OAuth rate limit keys on the proxy. |
| `MANYFORGE_OPERATOR_PASSWORD` | optional, **recommended; marks remote MCP and the dashboard on** | no | the operator password in plain text, 12 to 256 characters; ManyForge hashes it (argon2id) at startup and keeps only the hash. Empty means unset. Set this **or** the hash, never both; see [Remote MCP](#remote-mcp-and-the-online-docs). **Mark it "Literal" in Coolify** if it contains `$`. |
| `MANYFORGE_OPERATOR_PASSWORD_HASH` | optional, alternative to the password | no | argon2id PHC string of the operator password, for operators who do not want the plain text in the environment. Empty means unset. **Mark it "Literal" in Coolify.** |
| `MANYFORGE_MCP_ALLOWED_ORIGINS` | no | no | Browser `Origin` values allowed at `/mcp`; leave empty unless a browser-based MCP client needs it. |
| `MANYFORGE_MCP_ALLOW_STATIC_TOKENS` | no | no | Exactly `1` lets `/mcp` accept the long-lived `mfk_` API tokens. Leave unset. |
| `MANYFORGE_SECRETS_KEY` | **you set** with `MANYFORGE_MODE=artifact-hosting`; refused otherwise | no | Hex, at least 32 bytes. Master key of per-project environment values. **Mark it "Literal" in Coolify and back it up separately** (see [below](#manyforge_secrets_key-and-its-backup)). |
| `MANYFORGE_RUNTIME_JAILER` | **you set** with `artifact-hosting`; refused otherwise | no | Exactly `off`. The jailer cannot start inside a container; this build supports nothing else, and the decision must be written down. |
| `MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES` | **you set** with `artifact-hosting`; refused otherwise | no | 1 to 16 IPv4 literals, comma-separated: **this host's public addresses**. A container cannot see them, and a guest must never reach them. |
| `MANYFORGE_RUNTIME_MAX_INSTANCES` | no | unset: **no cap** | A cap on instances (microVMs) at once, any integer from 1 to 100000. Unset or empty means none: guest memory (the next row) is the only bound. |
| `MANYFORGE_RUNTIME_MAX_MEMORY_MIB` | no | `512` | Guest memory in total: the sum of the running guests, each counted at its own size. 96 (the guest floor, or the configured minimum below) to 65536. |
| `MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB` | no | `256` | Guest memory of an app that declares none in its [runtime descriptor](api.md#dynamic-hosting-rest). 96 to 4096, within the minimum and maximum below. |
| `MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB` | no | `96` | The least an app may declare. 96 to 4096; **never below 96**, the guest floor (the guest kernel and agent plus about 40 MiB for the app). |
| `MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB` | no | `512` | The most an app may declare. 96 to 4096, at least the default instance memory. A descriptor outside the minimum and the maximum is refused at upload (`422 runtime_descriptor_invalid`, `memoryMiB`, `out-of-range`). |
| `MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB` | no | `600` | Host `MemAvailable` floor, checked at startup and before every VM. |
| `MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB` | no | `3072` | Free-disk floor of the filesystem that holds the BoxLite home, same checks. |
| `MANYFORGE_RUNTIME_MAX_REQUEST_BYTES` | no | `10485760` | Largest request body a dynamic app receives (`413` above it), 1024 to 268435456. |
| `MANYFORGE_BLOB_STORE` | no | no (`fs`) | `fs` (default) keeps artifacts on the volume; `s3` stores them in an S3-compatible bucket (Cloudflare R2). See [Artifact storage in Cloudflare R2](#artifact-storage-in-cloudflare-r2-opt-in). |
| `MANYFORGE_S3_ENDPOINT` | **you set** with `s3` | no | `https://<account id>.r2.cloudflarestorage.com` (an origin only). |
| `MANYFORGE_S3_BUCKET` | **you set** with `s3` | no | e.g. `manyforge-artifacts`. |
| `MANYFORGE_S3_REGION` | no | no (`auto`) | `auto` for R2. |
| `MANYFORGE_S3_ACCESS_KEY_ID`, `MANYFORGE_S3_SECRET_ACCESS_KEY` | **you set** with `s3` | no | The R2 API token's key pair. **Mark both "Literal" in Coolify.** |
| `MANYFORGE_BLOB_CACHE_BYTES` | no | no (1 GiB) | Upper bound of the local verified blob cache, in bytes; at least 67108864 (64 MiB). Under 134217728 (128 MiB) it also caps the size of a compiled binary. |
| `MF_PG_ADMIN_PASSWORD` | no, **turns the platform PostgreSQL on** | no | The password of `mf_admin`, the platform PostgreSQL's one login. 24 to 128 characters of `A-Za-z0-9._~-`; generate with `openssl rand -hex 24`. Empty: PostgreSQL stays off and ManyForge Auth is off (the static and dynamic modes start as before). **Not** a `MANYFORGE_` name on purpose: Coolify hands every variable to every service, and the server rejects unknown `MANYFORGE_*` names. Mark it "Literal". See [Platform PostgreSQL](#platform-postgresql-the-database-gate-and-manyforge-auth). |
| `MANYFORGE_AUTH_KEY` | **you set** with `MF_PG_ADMIN_PASSWORD` | no | Hex, at least 32 bytes (`openssl rand -hex 32`). The master key of ManyForge Auth's own secrets (each project's auth secret, providers' client secrets). The app databases' passwords are sealed with `MANYFORGE_SECRETS_KEY` instead. **Mark it "Literal" and back it up with the other keys.** |
| `MANYFORGE_AUTH_DATABASE_URL` | built by Compose | built from `MF_PG_ADMIN_PASSWORD` | `postgres://mf_admin:<password>@%2Frun%2Fmanyforge-pg/postgres`: the unix socket of the platform PostgreSQL, a local connection (no TLS, no `sslmode`). Do not set it yourself in Coolify; leave it empty. |
| `MANYFORGE_APP_DATABASE_ADDRESS` | **you set** to turn app databases on | no (off) | The database gate's private IPv4 address as the tenant microVMs reach it: `10.250.47.2` with this repository's compose networks. Needs ManyForge Auth and `artifact-hosting`. Empty: no app databases. |
| `MANYFORGE_DOMAIN_PROVIDER` | no | no (off) | `cloudflare` turns on customer-owned domains through Cloudflare for SaaS ([setup](#custom-domains-cloudflare-for-saas)). Unset: the domain routes answer `503 domains_unavailable`. (`caddy` is for the built-in Caddy setup and needs `MANYFORGE_TLS_*`, which this deployment does not use.) |
| `MANYFORGE_DOMAIN_CNAME_TARGET` | **you set** with a provider | no | What customers' CNAME points to, under the site base domain, e.g. `sites.pinheirodev.com.br`. |
| `MANYFORGE_CF_ZONE_ID` | **you set** with `cloudflare` | no | 32 lowercase hex characters, from the zone's Overview page. |
| `MANYFORGE_CF_API_TOKEN` | **you set** with `cloudflare` | no | The API token of the setup below. **Mark it "Literal" in Coolify.** |
| `MANYFORGE_CF_ZONE_NAME` | no | no | The zone's name (e.g. `pinheirodev.com.br`): refused as a customer domain. Recommended. |

Unknown `MANYFORGE_*` names are rejected at startup, and the process exits with the list of missing or invalid variable names (never their values). An **empty** value means unset for every optional variable. Leave `MANYFORGE_DATA_ENABLED` and `MANYFORGE_TLS_*` unset in this deployment; `MANYFORGE_AUTH_*` is set through `MF_PG_ADMIN_PASSWORD` and `MANYFORGE_AUTH_KEY` (see [Platform PostgreSQL](#platform-postgresql-the-database-gate-and-manyforge-auth)). The remote MCP variables are described in [MCP](mcp.md#remote-mcp-the-authorization-server) and [below](#remote-mcp-and-the-online-docs).

### `MANYFORGE_SECRETS_KEY` and its backup

`MANYFORGE_SECRETS_KEY` is the master key of the **per-project environment values** (the secrets your customers' dynamic sites read; [REST API](api.md#environment-values)). It is needed only with `MANYFORGE_MODE=artifact-hosting` (required there) and is refused in every other mode. Generate it once, from a source you trust, for example `openssl rand -hex 32`, and keep it stable.

> **If the key is lost, the environment values are lost.** The values are stored only as ciphertext in `manyforge.db`, sealed under a key derived from this one (HKDF-SHA256, info `mf-env-v1`). There is no recovery, no copy of the key in the database or the volume and no way to read them back: the API never returns a value. After a loss the names are still listed but every update of a scope that already has values fails with `503 env_unavailable`, because those values cannot be opened to carry them into a new revision. **There is no reset operation yet**: starting over means an operator removing the affected rows from `manyforge.db` by hand (the tables' triggers refuse deletes, so they must be dropped for that maintenance), after which the customer supplies every secret again. Treat the key as irreplaceable.

- **Back the key up separately** from the `/data` volume and from every database backup, in a password manager or secret store that is not the same system as the backup. A backup of `manyforge.db` that sits next to the key defeats the encryption; a backup without the key cannot be decrypted.
- **Do not change the key of a running installation.** Rotation is not implemented (only key version 1 exists): a different key makes every stored value unreadable. The auth key (`MANYFORGE_AUTH_KEY`, same warning in [data](data.md)) is a separate key with its own info string; losing one does not lose the other.
- Restoring `/data` on another host needs the same `MANYFORGE_SECRETS_KEY` in that host's environment.
- The key never appears in a log line or a startup error: configuration errors name the variable, never its value.

### Generating `MANYFORGE_PREVIEW_SECRET`

```sh
openssl rand -hex 32     # 64 hex characters = 32 bytes
```

Paste the output into the platform's secret/environment store. In Coolify, do not mark it (or any variable) "available at build time": the image build does not need runtime configuration, and build-time variables can end up in build output. Changing the secret invalidates every outstanding preview link and cookie (previews must be re-issued) but loses no data; it is not stored in the volume, so a restored backup needs the same value only if you want existing preview links to keep working.

## Artifact storage in Cloudflare R2 (opt-in)

By default artifacts are stored on the `/data` volume. On a host with little free disk, `MANYFORGE_BLOB_STORE=s3` stores artifact files and manifests in a private S3-compatible bucket instead ([ADR 0011](adr/0011-artifact-blobs-in-s3-compatible-object-storage.md)); SQLite (`manyforge.db`) stays on the volume. The volume then holds only upload staging and a bounded blob cache (`MANYFORGE_BLOB_CACHE_BYTES`, 1 GiB by default). Every file is re-hashed when it is fetched from the bucket and is never served or cached unless it matches its manifest; if the bucket is unreachable or an object fails verification, the file answers `503`, never partial content.

### Create the bucket token (Cloudflare dashboard)

1. **R2** → create the bucket `manyforge-artifacts` (private: leave "Public access" disabled and do not attach a custom domain or an `r2.dev` URL).
2. **R2 → Manage API tokens → Create API token** (an account or user token).
3. **Permissions: Object Read & Write.** **Specify bucket: `manyforge-artifacts`** only (not "Apply to all buckets"). No admin permissions are needed: ManyForge never creates, lists or deletes buckets, and it never deletes objects.
4. Create the token and copy the **Access Key ID** and **Secret Access Key** (the secret is shown once). Ignore the "Token value" and the "Use jurisdiction-specific endpoints" line unless the bucket has a jurisdiction (then use that endpoint).
5. The endpoint is on the same page: `https://<account id>.r2.cloudflarestorage.com`.

### Set the variables in Coolify

Add these as **runtime** variables (do not tick "available at build time"), and tick **Literal** on the two credentials:

```sh
MANYFORGE_BLOB_STORE=s3
MANYFORGE_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
MANYFORGE_S3_BUCKET=manyforge-artifacts
MANYFORGE_S3_REGION=auto                     # optional; auto is the default
MANYFORGE_S3_ACCESS_KEY_ID=<Access Key ID>
MANYFORGE_S3_SECRET_ACCESS_KEY=<Secret Access Key>
MANYFORGE_BLOB_CACHE_BYTES=1073741824        # optional; 1 GiB is the default
```

At startup the server checks the bucket: wrong credentials or a wrong bucket name stop it with a message that names the variables (never their values); an unreachable endpoint only prints a warning. The credentials are never logged. Rotate them by creating a new token, updating the two variables and redeploying, then deleting the old token.

### Moving existing artifacts to the bucket

Artifacts already on the volume are not visible in `s3` mode until they are copied. `migrate-blobs` needs only `MANYFORGE_DATA_ROOT` (set in the image) and the `MANYFORGE_S3_*` values, so it can run in a **one-off container on the same volume while the current (`fs`) container keeps serving**; it only reads the artifact tree. Put the values in a private env file (never on the command line) and delete it afterwards:

```sh
umask 077
cat > migrate.env <<'ENVFILE'
MANYFORGE_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
MANYFORGE_S3_BUCKET=manyforge-artifacts
MANYFORGE_S3_ACCESS_KEY_ID=<Access Key ID>
MANYFORGE_S3_SECRET_ACCESS_KEY=<Secret Access Key>
ENVFILE
docker run --rm --env-file migrate.env -v <volume>:/data <image> migrate-blobs --dry-run   # what would be copied
docker run --rm --env-file migrate.env -v <volume>:/data <image> migrate-blobs             # copy and verify
shred -u migrate.env 2>/dev/null || rm -f migrate.env
```

(Once the server already runs in `s3` mode you can instead `docker exec <container> /usr/local/bin/manyforge migrate-blobs`.) The command is idempotent (a second run uploads nothing), never deletes or changes a local file, uses its own scratch directory, and finishes by printing which local directories are verified in the bucket. Exit code 0 means every artifact is verified there, 1 means some failed (listed, and never marked removable), 2 means nothing was attempted (configuration or credentials). Cut over in this order: run it, set `MANYFORGE_BLOB_STORE=s3` (and the other variables) in Coolify and redeploy, run it once more to pick up anything uploaded in between, check a preview and a published site, and only then free the disk (the image has no shell, so from the host: `docker run --rm -v <volume>:/data ubuntu:24.04 sh -c 'rm -rf /data/store/artifacts/*'`). Until then the local copy is your rollback: set `MANYFORGE_BLOB_STORE=fs` and the old artifacts are served again.

### What changes operationally

- **Backups.** The `/data` backup no longer contains artifacts; the bucket is their only copy. Decide on R2 object versioning, replication or an extra copy yourself; ManyForge never deletes objects, so only an operator or a leaked credential can.
- **Disk.** Plan for the cache (`MANYFORGE_BLOB_CACHE_BYTES`) plus staging for concurrent uploads (up to the 256 MiB artifact limit each, at most 8 at once by default) and the SQLite database.
- **Outage behaviour.** Files already in the cache keep serving; uncached files and uploads answer `503` (`storage_unavailable` for the API) until R2 is back. Nothing is half-written: an artifact exists only after every file is verified and its manifest is written last.
- **Leftovers.** An upload that dies after some files were stored leaves unreferenced objects in the bucket (invisible, reused by a retry). There is no garbage collector yet.
- **Not covered by the automated tests:** Cloudflare R2 itself. The behaviour was verified against an in-process S3 fake and a real S3-compatible server (SeaweedFS) with `bun run test:s3`.

## Dynamic hosting (`artifact-hosting` mode)

What it adds to the static deployment: dynamic artifacts (Astro SSR, Elysia; [REST API](api.md#dynamic-hosting-rest), [hosting](hosting.md)) run in BoxLite microVMs that this one process starts, health-gates, restarts and rolls forward. Tenant code never runs in the container itself. A dynamic artifact is never served as files: without a working runtime the process refuses to start instead.

### What the host and the container need

- A Linux host with usable KVM (`/dev/kvm`; nested virtualisation works, see [M0](validation/m0-ovh-nested-kvm.md)). The container gets `--device /dev/kvm` and the host's `kvm` group by number (`group_add: ["991"]`, from `stat -c %g /dev/kvm`; `KVM_GID` in the Compose file). No capabilities are added: `cap_drop: ALL`, `no-new-privileges`, `read_only`, no `--privileged`, no Docker socket, no `seccomp=unconfined`.
- A **data volume that is not `noexec`**: BoxLite extracts about 64 MB of native assets (the VM monitor, the guest kernel, the guest agent) under `$XDG_DATA_HOME` and executes them there. The image sets `HOME=/data/home`, `XDG_DATA_HOME=/data/home/.local/share` and `TMPDIR=/data/tmp` and creates them (mode 0700) at startup; the BoxLite home is `/data/boxlite` and ManyForge's sandbox state `/data/sandbox-state`. A named volume works as is; a bind mount must be owned by uid 65532, mode 0700, and mounted without `noexec`.
- `/tmp` as a small tmpfs (`16m`): BoxLite creates its socket directories at `/tmp/bl-<uid>`; without it the first VM fails with `Read-only file system`.
- Memory: a VM is about 115 to 125 MiB resident when idle plus the guest's working set (a 256 MiB guest peaked at 300 MiB), plus the controller. Admission is all or nothing and happens before anything is created: a new instance's guest must fit `MANYFORGE_RUNTIME_MAX_MEMORY_MIB` beside the running guests, and its guest plus about 128 MiB for its VMM must leave the host's `MemAvailable` at or above the floor (600 MiB) after it starts and fit the container's cgroup headroom when it has a limit; otherwise the call is refused `503 runtime_capacity` and nothing is started. The container's `mem_limit` is **optional**: `CONTAINER_MEMORY_LIMIT` unset or empty means no limit (the Compose file renders `0`, which Docker treats as unlimited and drops); set it (for example `1400m`) to cap the container's cgroup. With no limit the cgroup counts as unbounded and only the total and the host floor protect the host. Keep 600 MiB of the **host's** memory free (the floor) and 3 GiB of disk on the data volume. See [Sizing the memory](#sizing-the-memory).
- Nothing needs `libcap` or a shell: the jailer (the only thing that does) is off and the distroless `cc` runtime stage was kept. The compiled executable embeds the BoxLite addon (`linux-x64` only in this build).

### Sizing the memory

Memory decides how many instances run (there is no instance cap unless you set `MANYFORGE_RUNTIME_MAX_INSTANCES`). Each VM costs the host its guest memory plus the VMM and shim, about 128 MiB (measured: a 128 MiB guest idles at about 115 MiB resident, a 512 MiB one at about 120 MiB), so small guests are dominated by the overhead: a 96 MiB guest costs about 224 MiB of the host. With no container limit you must balance the total against the host's other services yourself:

```
host RAM  >=  other services  +  ManyForge's own process (about 330 MiB)  +  600 MiB floor  +  sum of the running guests  +  128 MiB x number of VMs
```

That gives `MANYFORGE_RUNTIME_MAX_MEMORY_MIB` (the sum of the guests) at most `budget / (1 + 128 / average guest MiB)`, where `budget` is the host's RAM minus the other services, the controller and the floor. For example, with 1,500 MiB of budget and typical 128 MiB guests the total is at most `1500 / 2 = 750`, about six VMs. The 330 MiB for the controller is an estimate (the earlier 1,100 MiB container budget for two 256 MiB guests); measure yours. The floor is a check at the moment a VM starts, not a reservation, so leave a margin for the other services' peaks.

### Settings

Set `MANYFORGE_MODE=artifact-hosting`, `MANYFORGE_SECRETS_KEY` (required, [backup](#manyforge_secrets_key-and-its-backup)), `MANYFORGE_RUNTIME_JAILER=off` and `MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES=<the host's public IPv4 addresses>` (`curl -4 ifconfig.me`; every address the host has that tenants must not reach). The table above lists the rest; unknown `MANYFORGE_*` names are still rejected, empty means unset, and every `MANYFORGE_RUNTIME_*` variable is refused in the other modes. Errors name variables, never values.

### Startup preflight and fail-closed behaviour

Before anything is opened the process checks, and **refuses to start** (exit 1, one line per failed check, no listener bound) when any of these fails: `/dev/kvm` opens read/write; the BoxLite home, the sandbox state directory and the asset directory exist, are writable and are not on a `noexec` mount; `/tmp` is writable; the exclude addresses are set; free memory and free disk (on the filesystem that holds the BoxLite home) are at or above their floors. The last check is the **runtime lock**, taken by opening the runtime: BoxLite's home belongs to one process. If it is held, for example by a second container on the same volume during a rolling update, the new process fails closed (`the runtime lock is held by another process`) and never serves. Production and previews are recreated from SQLite in the background after the listener is up; until an instance is ready the gateways answer `503` with `Retry-After`.

**Run one container at a time.** Turn rolling updates off for the service in Coolify (or accept a short gap on each deploy). `stop_grace_period: 40s` gives the supervisor time to close its instances.

### `manyforge runtime prepare`

`docker compose run --rm manyforge runtime prepare` (with the same environment) creates, starts and destroys one box per catalog image (`bun-1.4.5`, `linux-x64-v1`), so the BoxLite assets are extracted and the image is pulled before the first preview needs it. Run it where no manyforge holds the volume (before the first start, or with the service stopped): it takes the same runtime lock and, if a server holds it, says so and exits non-zero instead of waiting.

### What to back up

Dynamic mode adds secrets to the list; losing one of them is not recoverable:

1. The **`/data` volume**: `manyforge.db` (control plane, releases, sealed env values, rollouts), `store/` (artifacts), `runtime/` (logs of crashed instances). `boxlite/` and `home/` are rebuildable caches (images and native assets; `runtime prepare` recreates them) and `sandbox-state/` is recreated by reconciliation; the [backup scripts](#backup-and-restore) leave them out.
2. **`MANYFORGE_SECRETS_KEY`**, separately from the volume: without it every stored env value is unreadable.
3. **`MANYFORGE_PREVIEW_SECRET`**: changing it invalidates every preview link and cookie.
4. **The operator password** (in `MANYFORGE_OPERATOR_PASSWORD`, or its hash in `MANYFORGE_OPERATOR_PASSWORD_HASH`): the remote MCP and dashboard login.
5. **The R2 credentials** (`MANYFORGE_S3_*`) and the bucket itself when `MANYFORGE_BLOB_STORE=s3`; the bucket is the artifact backup.
6. **The `manyforge-pg` volume and the original `MANYFORGE_AUTH_KEY`** when the platform PostgreSQL, ManyForge Auth or app databases are enabled: neither is in `/data`. Take them as part of the matching stopped set described in [Backup and restore](#backup-and-restore).

### Verified on the OVH host (block 7)

`experiments/m0/ovh/b7-validate.py`, 2026-12-13, Docker 29.x on the KVM validation host (3.8 GiB, 16 other containers, one of them the production ManyForge, untouched: 0 restarts, same start time). The image was built locally and loaded there; it ran as a separate container `mf-b7-app` with the exact hardened flags of `docker-compose.coolify.yml` (`--read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,size=16m --memory 1100m --device /dev/kvm --group-add 991`, non-root, no privileges), its own named volume and network, `127.0.0.1:3099`, `artifact-hosting`, throwaway secrets and password, `MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES=15.235.63.92`. **All checks passed** on the final run (a first run failed two for harness reasons, both fixed: `runtime prepare` used an owner id the sandbox validator refuses, and the script read a header case-sensitively).

- **Image:** 345,176,621 bytes (329 MiB) with the embedded 98 MB BoxLite addon, on `distroless/cc-debian13:nonroot`; nothing needed `libcap` or a shell.
- **`runtime prepare`:** cold volume 8.6 s (one box created, started and destroyed in 7,195 ms: assets extracted, `oven/bun` pulled); warm 2.7 s (1,144 ms).
- **Preflight and start:** listener up 1.1 s after `docker run`; first preview ready in 2.1 s (8.7 s in the run before `prepare` had warmed the volume).
- **REST through `127.0.0.1:3099` with `Host` headers:** upload the Elysia fixture (201, `runtime.kind: elysia`), preview (instance `starting`, then `ready`), the preview access token and cookie then `200 {marker: v1, env: hello-1}` with `X-Robots-Tag: noindex`, publish (2.0 s), the site `200`, `PATCH /env` apply as an `env_change` rollout (1.9 s, `completed`, the site then answers the new value), the rollout readable, `get_logs` with `[REDACTED:FIXTURE_SECRET]` and the canary absent, runtime status `ready`. Idle memory of the container: 192 MiB.
- **Restart** (`docker restart`): listener back in 0.5 s, the site `200` with the same release and env value 2.6 s after the restart (reconcile recreated the production instance from SQLite: `1 production ... recreated`).
- **A second container on the same volume** exits 1 after 1.2 s with `the runtime lock is held by another process` and never serves (BoxLite itself also refuses: `Only one runtime instance can use a BOXLITE_HOME dir`); the first keeps serving. `runtime prepare` against the live volume is refused the same way (exit 2).
- **Guest isolation inside the hardened container on its Docker network**, probed by the tenant's own code (`Bun.connect`; each of 10 targets plus a positive control), with a canary container and a host listener as ground truth (0 hits on both): the other container's IP on the network (`10.0.9.3:9000`), the ManyForge container's own IP and port (`10.0.9.2:8080`), the network gateway (`10.0.9.1`, ManyForge's port and a host listener), the host's public IP (a host listener, and `22`), `127.0.0.11:53`, the guest's own loopback at ManyForge's port, `169.254.169.254:80` and the host's global IPv6 address: all **blocked**, with egress `none` and again with `public_internet` (set in the database: no REST route sets it), where the positive control `1.1.1.1:443` was **open** and the guest's own app answered (`127.0.0.1:3000`).
- **Host:** the watchdog's lowest `MemAvailable` was 1,820 MiB (floor 600) and its lowest free disk 4.81 GB (floor 3). Afterwards the containers, network, volume and images of the test are gone; the before and after snapshots differ only in memory, swap and home size.

Not covered: the Compose file itself (the flags were passed to `docker run`), Coolify, two instances at once under the container's `mem_limit`, a multi-day run, and a rolling update by an actual platform.

## Platform PostgreSQL, the database gate and ManyForge Auth

[ADR 0014](adr/0014-app-databases.md). `docker-compose.coolify.yml` runs PostgreSQL, its tenant gate and a one-shot volume initializer next to `manyforge`, so ManyForge Auth and the per-project app databases have a PostgreSQL to use. The features are optional: **with `MF_PG_ADMIN_PASSWORD` empty the compose file builds an empty `MANYFORGE_AUTH_DATABASE_URL` (empty means unset), the `postgres` container starts and idles (healthy, no cluster, no restart loop), and the static and dynamic modes behave as before.** Compose availability still depends on the one-shot `postgres-volume-init` **even when authentication and tenant app databases are disabled**: both `manyforge` and `postgres` declare `depends_on: postgres-volume-init: condition: service_completed_successfully`, so `manyforge` does not start if the initializer cannot create or validate the empty `statfs-probe` subpath it mounts (for example an unreadable or non-empty probe, an unexpected PGDATA layout, an unexpected `MF_PG_INITIALIZE` value, or an image/build failure). That is a dependency on the volume layout, not on PostgreSQL being enabled. With PostgreSQL enabled, `manyforge` still waits only for the initializer to complete, **not for PostgreSQL to be healthy or reachable**: PostgreSQL can come up late or be down while `manyforge` has started and its own healthcheck passes (**PostgreSQL-late**). Its connection-capacity check retries in the background and auth requests answer `503` until PostgreSQL answers; app-database operations cannot work until it does either.

| Service | Image | What it is |
| --- | --- | --- |
| `postgres` | locally built `manyforge-postgres:latest` (build context `deploy/postgres`; the official `postgres:17` image pinned by digest, the digest `bun run test:pg` uses) | PostgreSQL 17, uid 999, read-only root (`/tmp` tmpfs), no capabilities, `no-new-privileges`, 256 MiB. `PATH` and `PGDATA` are pinned by the image; the entrypoint starts with an explicit allowlist and hands the admin password to the start script over an inherited pipe, never in `env`'s argv, and drops it before the long-running server. Both image healthchecks use `env -i`. The cluster uses the builtin `C.UTF-8` locale. |
| `postgres-volume-init` | Same pinned image, one-shot `/bin/sh` entrypoint | Validates or initializes the cluster before either consumer starts, then creates the stable 0755 `statfs-probe` child. `initdb` runs here before the probe exists, with a scrubbed environment and a password file (never argv); an unexpected data layout and a non-empty **or unreadable** probe fail closed before any chmod and without deleting data. PostgreSQL never removes the probe, and ManyForge mounts only this read-only subpath, not PGDATA. It is also the service whose build produces the shared `manyforge-postgres:latest` tag: deploy with `docker compose up -d --build` (the `postgres` service has no build and carries `pull_policy: never`, so it cannot fall back to a registry even without `--pull never`). |
| `pg-gate` | `deploy/pg-gate`: HAProxy 3.0 (LTS) on Alpine, pinned by digest | The only address a tenant microVM reaches. TCP mode, `maxconn 16` to PostgreSQL with a 10 s queue, 48 accepted; no statistics page, no admin socket. 48 MiB, read-only root, no capabilities. |
| `manyforge` | the root `Dockerfile` | Mounts the `manyforge-pg-socket` volume **read-only** at `/run/manyforge-pg` and connects as `mf_admin` over the unix socket. For the free-space `statfs` check it sees only the empty `statfs-probe` subpath of the PostgreSQL volume, not PGDATA; the smoke test asserts `PG_VERSION` is unavailable. It waits only for the one-shot volume initializer, never PostgreSQL health or availability. Compose 5.7.0 / Docker 29.9.3 support the volume `subpath` mount used here. |

**Networks.** Two internal networks (no route out), with fixed addresses: `mf-tenantdb` `10.250.47.0/29` (gate `.2`, manyforge `.3`) and `mf-pg` `10.250.47.8/29` (gate `.10`, postgres `.11`). PostgreSQL listens only on `10.250.47.11` and its unix socket; nothing is published to the host. The subnets were checked against the OVH host's Docker networks (`10.0.1.0/24` to `10.0.8.0/24`, `172.18.0.0/16`) and do not overlap; check again on another host (`docker network inspect` is read-only). The addresses also appear in `deploy/postgres/postgresql.conf`, `deploy/postgres/pg_hba.conf` and `deploy/pg-gate/haproxy.cfg`; a unit test (`packages/server/src/deploy-files.test.ts`) fails if the four drift apart.

**What `mf_admin` is.** `LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS`, `CONNECT` on `postgres` only, `pg_signal_backend`, and `SET` on `temp_file_limit`. `PUBLIC` has no `CONNECT` or `TEMPORARY` on `postgres` and `template1`, and the `postgres` role's password is `NULL`: nobody can log in as a superuser over the network (local peer access from inside the container only: `docker exec <postgres> psql -h /run/manyforge-pg -U postgres`). The password is applied at **every** start, so changing `MF_PG_ADMIN_PASSWORD` and redeploying rotates it.

**`pg_hba.conf`** (baked into the image, PostgreSQL 16+ regular expressions; a pattern is everything after its leading slash, with no closing slash): `mf_admin` over the socket into `postgres` and the `mfa_`, `mfd_` and `mfp_` databases; a project's `mfa_<h>_rt` into its own `mfa_<h>`; `mfp_<h>` into the database of its own name (`sameuser`), **from the gate's address only**; everything else rejected. Tenant roles never log in from anywhere else.

**Connection budget.** `max_connections = 110`, `superuser_reserved_connections = 3`: 107 ordinary connections for the 103 ManyForge's startup check requires (auth 85 + app databases 18: 16 through the gate and 2 of the provisioner). With ManyForge Data on the requirement is 184 and does not fit; keep Data off. The check runs at startup and, while PostgreSQL cannot be reached yet, **retries in the background until it answers** (a server that answers and is too small refuses to start, as before).

**First start in Coolify.** Set `MF_PG_ADMIN_PASSWORD` and `MANYFORGE_AUTH_KEY` (both "Literal") and, for app databases, `MANYFORGE_APP_DATABASE_ADDRESS=10.250.47.2` (needs `artifact-hosting` mode and `MANYFORGE_SECRETS_KEY`). Redeploy. On a **fresh** `manyforge-pg` volume (a new installation, or one that always had the password empty) the one-shot initializer runs `initdb` once before the server starts; every later deploy only validates the existing cluster and recreates the probe. Fresh initialization is not a restore: if a backup was taken while platform PostgreSQL, ManyForge Auth or app databases were enabled, restoring only `/data` and leaving `manyforge-pg` empty creates an unrelated empty cluster while the restored `manyforge.db` still references roles and databases that are not there. Restore the matching stopped PostgreSQL volume archive taken at the same point, or treat that state as lost; see [Backup and restore](#backup-and-restore). **Back up `manyforge-pg`** as part of the matching stopped set: the [host backup](#backup-and-restore) does, once installed; the compose stack by itself takes no backups.

**Checks.** `scripts/smoke-pg-gate.sh` brings up the one-shot initializer, `postgres` and `pg-gate` locally with the real networks and checks the whole matrix: the initializer builds the shared image without pulling, initializes once, re-runs through an unconditional `env -i` (an inherited marker cannot skip it), refuses a restored probe that is not empty without deleting it, also refuses an unreadable non-empty probe as uid 999 without changing its mode or contents, is idempotent on the live cluster and scrubs its environment; a restart keeps the cluster and the uid 65532 probe; the admin only over the socket, a tenant only in its own database and only through the gate, no direct path to PostgreSQL from the tenant network, exactly 16 of 20 simultaneous contenders holding a server slot, and the empty-password topology (no cluster, but a usable probe). `bun run test:pg:socket` builds the image, initializes a disposable named volume with `mf-volume-init` exactly as Compose does, removes it afterwards, and runs the auth and app-database suites against it over the unix socket.

## Custom domains (Cloudflare for SaaS)

Lets a customer serve a project on their own domain ([ADR 0013](adr/0013-custom-domains.md), [REST API](api.md#custom-domains)). ManyForge proves the customer controls the domain with a TXT record, then asks Cloudflare for SaaS to create a **custom hostname** on your zone; Cloudflare validates the customer's CNAME, issues the certificate at its edge and forwards the traffic to your **fallback origin**, which reaches ManyForge exactly like your own sites (through the Tunnel or the proxy, `Host` header unchanged: the customer's host name). Domains are `serve` (the primary, normally `www`) or `redirect` (`308` to the primary). Limits: 5 domains per project, 90 in total, which stays inside Cloudflare's 100 included custom hostnames (verify the current plan terms before relying on that number).

**What you do once, in the Cloudflare dashboard** (the examples use the zone `pinheirodev.com.br`; ManyForge itself never changes DNS or zone settings, it only manages custom hostnames):

1. **Turn on Cloudflare for SaaS** for the zone (SSL/TLS → Custom Hostnames). It may ask for a payment method even though the first 100 hostnames are included.
2. **Fallback origin.** Create a proxied DNS record `origin.pinheirodev.com.br` that reaches ManyForge the same way your other hostnames do (for a Tunnel: a CNAME to `<tunnel id>.cfargotunnel.com`), then set it under Custom Hostnames → Fallback Origin and wait for **Active**. Whatever sits behind it (Tunnel ingress rule, Nginx Proxy Manager) must accept **any** `Host` (a catch-all rule, not only your own host names), forward to ManyForge's port and keep the `Host` header. Without that, requests for customer hosts never reach ManyForge.
3. **The CNAME target.** Create a proxied record `sites.pinheirodev.com.br` CNAME → `origin.pinheirodev.com.br`. This is `MANYFORGE_DOMAIN_CNAME_TARGET`: the name customers point their `www` record at.
4. **An API token for ManyForge:** My Profile → API Tokens → Create Custom Token, permission **Zone → SSL and Certificates → Edit**, resources **Include → Specific zone → `pinheirodev.com.br`**, nothing else. Copy the token once. The zone id is on the zone's Overview page (right column).
5. **Set the variables in Coolify** (runtime, not build-time; **Literal** on the token) and redeploy:

```sh
MANYFORGE_DOMAIN_PROVIDER=cloudflare
MANYFORGE_DOMAIN_CNAME_TARGET=sites.pinheirodev.com.br
MANYFORGE_CF_ZONE_ID=<32 hex characters>
MANYFORGE_CF_API_TOKEN=<the token>
MANYFORGE_CF_ZONE_NAME=pinheirodev.com.br
```

`docker-compose.coolify.yml` passes them through (empty = off). The server refuses to start with a missing or malformed one and names the variable, never the value. At startup it lists the zone's custom hostnames once and logs any that no domain accounts for (it never deletes them).

**What a customer does** (the API returns exactly this as `dnsInstructions`): create the TXT record `_manyforge.<their host>` = `mf-verify=<token>` and the CNAME `<their host>` → `sites.pinheirodev.com.br`. An apex domain works only if their DNS provider supports CNAME flattening (ALIAS/ANAME); otherwise `www` is the primary and the apex is redirected to it at their registrar. A domain becomes reachable only when its state is `active` (typically minutes after both records exist).

**Operating it.**

- The reconciler checks due domains every 60 seconds (at most about 20 Cloudflare calls per tick, and a `429` pauses it until `Retry-After`) and each active domain once a day. A domain whose CNAME no longer points to Cloudflare for 72 hours is failed and its custom hostname deleted. Deletes are retried until Cloudflare confirms.
- To see what ManyForge believes, use the API (`GET /v1/projects/:id/domains`) or the `project_domains` table (`state`, `failure_reason`, `cleanup_pending`). Rows are never deleted; removed ones are tombstones.
- A custom hostname that exists in Cloudflare but in no row is only **reported** at startup (`manyforge-domains: ... not accounted for`). Delete it in the dashboard if it is really an orphan: ManyForge never deletes what it did not record.
- Rotating the token: create a new one, update `MANYFORGE_CF_API_TOKEN`, redeploy, delete the old token. A revoked token only makes provider calls fail (reported, rescheduled); no state changes by itself.
- Customer traffic reaches ManyForge through Cloudflare and your proxy like any other, so `MANYFORGE_TRUSTED_PROXIES` and the preview-URL logging advice above apply unchanged.

Not covered by the automated tests: Cloudflare itself (the client is tested against a local fake of its API), real DNS and a real custom hostname end to end. Run one with a domain you own before onboarding a customer.

## Hostnames and DNS

Three groups of names, all pointing at the same container port through your proxy or tunnel, which **must preserve the original `Host` header** (ManyForge routes by the request authority only and ignores `X-Forwarded-Host`):

| Name | Used for | DNS |
| --- | --- | --- |
| `MANYFORGE_MANAGEMENT_HOST`, e.g. `forge.example.com` | management API | one A/AAAA/CNAME record |
| `*.preview.<MANYFORGE_PREVIEW_BASE_DOMAIN>` | preview links | wildcard record |
| `*.<MANYFORGE_SITE_BASE_DOMAIN>` | published sites (`<slug>.<base>`, `s-<id>.<base>`, `prj-<uuid>.<base>`) | wildcard record |

Constraints enforced at startup (an overlap makes the process refuse to start): the management host must not equal, be under or be above the preview base domain; the site base domain must not equal, be above or be under the preview base domain or the management host. ADR 0007 adds a rule the startup guard cannot check: give previews a **dedicated registrable domain** (ideally on the Public Suffix List) not shared with the management host or the sites, so tenant pages cannot set cookies on each other or on management.

Certificates must cover the wildcards. With Cloudflare, Universal SSL covers the apex and one wildcard level only, so `*.preview.<base>` (two labels under the registrable domain) needs another certificate (for example Cloudflare's Advanced Certificate Manager) or a different base layout; check this before choosing names. Whichever component terminates TLS must present certificates for all three groups. **If a single-level wildcard is all you have, use the [flat host layout](#flat-host-layout-cloudflare-tunnel--nginx-proxy-manager) below.**

The URLs ManyForge returns are always `https://<host>` with no port.

## Flat host layout (Cloudflare Tunnel + Nginx Proxy Manager)

For an operator whose only certificate is Cloudflare's free Universal SSL, which covers exactly `<base>` and `*.<base>`, every host ManyForge serves must be **one label directly under one shared base domain**. Set `MANYFORGE_HOST_LAYOUT=flat` and a single `MANYFORGE_BASE_DOMAIN` instead of the preview and site base domains. The default (`nested`) layout is unchanged.

```sh
MANYFORGE_MODE=static-artifact-only
MANYFORGE_HOST_LAYOUT=flat
MANYFORGE_BASE_DOMAIN=example.com.br              # your Cloudflare zone, e.g. pinheirodev.com.br
MANYFORGE_MANAGEMENT_HOST=forge.example.com.br    # exactly one label under the base
MANYFORGE_PREVIEW_SECRET=<openssl rand -hex 32>
# MANYFORGE_PREVIEW_BASE_DOMAIN and MANYFORGE_SITE_BASE_DOMAIN must NOT be set in this layout.
```

| Host | Surface |
| --- | --- |
| `forge.<base>` (the management host) | management API (`/v1/...`) |
| `<site slug>.<base>`, `s-<12 characters>.<base>`, `prj-<uuid>.<base>` | published site (the slug is optional and operator-chosen; the short id is generated; the `prj-` uuid form is legacy) |
| `pv-<preview id>.<base>` | preview (`?k=` access code or legacy token, then host-only cookie) |
| anything else, including `<base>` itself | empty `404` |

Routing is by exact pattern only, so a site host is never served as a preview or as management, and the reverse. Startup refuses a management host that is not exactly one label under the base, or whose label starts with `prj-` or `pv-`, or that equals the base. In this layout your other services under the same base (for example `memory.<base>`) must be routed by the proxy before ManyForge, and their labels listed in `MANYFORGE_SITE_RESERVED_LABELS`, or a project could be given a slug that collides with them. The URLs ManyForge hands out (`siteUrl`, preview `url` and `accessUrl`) use this flat form, e.g. `https://pv-<preview-id>.<base>/?k=<10-character-code>`.

### Cloudflare Tunnel

- DNS: the zone's `<base>` is proxied by Cloudflare. Create a proxied (orange cloud) CNAME to the tunnel for `forge` and a wildcard `*` (so `*.<base>`), or let the tunnel's public hostname routes create them.
- Tunnel public hostnames: `forge.<base>` and `*.<base>`, both with service `http://<nginx-proxy-manager>:80` (the HTTP port of NPM). Universal SSL presents `*.<base>`; no Advanced Certificate Manager is needed because nothing sits two labels deep.
- Cloudflare terminates TLS. Browsers see `https`, which is what the `Secure`, `__Host-`-prefixed preview cookie and the `https://` URLs assume. Enable "Always Use HTTPS" on the zone so those names are never reachable over plain HTTP.

### Nginx Proxy Manager

Two proxy hosts, both `http` to ManyForge's listener (`127.0.0.1:3080` in this recipe; if NPM runs in a container, `127.0.0.1` is the NPM container itself, so use the host's address or the container network name and the port you gave `MANYFORGE_LISTEN_PORT`):

1. **Explicit management host**: Domain `forge.<base>`, forward to `127.0.0.1:3080`, plus any edge restriction you want (a Cloudflare Access policy or an NPM access list).
2. **Wildcard**: Domain `*.<base>`, forward to `127.0.0.1:3080`.

An explicit server name beats a wildcard in nginx, so `forge.<base>` always matches the first proxy host and every other label falls to the wildcard. Even if it did not, both go to the same ManyForge listener, which routes by `Host` alone. The wildcard is not an open door: ManyForge serves only `prj-<uuid>` and `pv-<hex>` labels and answers anything else with an empty `404`.

On **both** proxy hosts, open the Advanced tab and add:

```nginx
access_log off;               # preview URLs carry ?mf_token= credentials; do not write them to disk
client_max_body_size 300m;    # artifacts may be up to 256 MiB; nginx's own default is 1 MiB
proxy_request_buffering off;  # stream uploads to ManyForge instead of spooling them to NPM's disk
```

NPM preserves the original `Host` header (it forwards `$host`), which ManyForge needs. Notes on credentials in logs: `access_log off` covers nginx's access log only. nginx's *error* log can still print a request line (the URL, token included) when an upstream error occurs, Cloudflare's own logs and tunnel logs can see URLs, and a preview URL is a credential until `expiresAt`, so keep the logs of every hop private and use short preview TTLs. The preview token is swapped for a host-only cookie on first use and stripped from the URL by a `303` with `Referrer-Policy: no-referrer`.

Cloudflare's free plan limits a request body to 100 MB; a larger request fails before it reaches NPM. For an artifact upload this is the **compressed** size: the SDK, the stdio MCP server and the dashboard gzip bodies above 64 MiB ([compressed uploads](api.md#compressed-uploads); a Bun `--compile` program of 109 MB travels as about 64 MB). An upload that does not compress below 100 MB still fails there. This recipe was **not** run against a real Cloudflare Tunnel or NPM (see [Verified locally](#verified-locally)); the ManyForge side is covered by tests that call `server.fetch` and a real loopback socket with `Host` headers.

### What the shared base domain costs

All tenants' sites, every preview and the management host now share one registrable domain, so browsers treat them as the same site. See [the threat model](threat-model.md) for the consequences (cookie scope, the preview cookie staying host-only, no isolation between tenants at the `Domain=<base>` cookie level). Do not put anything else with its own cookies or login on `<base>` or on other labels of it.

## The operator dashboard

The image carries the operator dashboard (Vue + Vite, `packages/dashboard`) inside the compiled executable: the build stage runs `bun run --cwd packages/dashboard build` and embeds the result, so there is no second file, volume or port. It is **for the operator only** and has no tenant-facing role.

- **URL:** `https://<management host>/dashboard/` (the `/dashboard` form redirects). It is served on the management host only, never on a preview or site host.
- **Login:** the operator password, the same one as the remote MCP consent page. It needs `MANYFORGE_OPERATOR_PASSWORD` or `MANYFORGE_OPERATOR_PASSWORD_HASH` (see [Remote MCP and the online docs](#remote-mcp-and-the-online-docs)); with neither (or both empty) `/dashboard/` is `404` and the dashboard is off. The session is a `__Host-` cookie, 12 hours, at most 10 live; the lockout is shared with the OAuth consent page (`manyforge unlock` clears both). Details: [Dashboard session](api.md#dashboard-session).
- **HTTPS on the default port.** The cookie is `Secure` and the same-origin check compares `Origin` with exactly `https://<management host>`, so the dashboard works only through HTTPS on port 443 of the management host (Caddy, Cloudflare or a tunnel in front), with `Host` and `Origin` passed through unchanged, as for `/mcp`. Opened over plain `http://host:8080` the page loads but login is refused.
- **Headers:** a strict Content-Security-Policy (nothing inline, nothing remote, no framing), `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; hashed assets are cached for a year, `index.html` is never cached. See [Dashboard files](api.md#dashboard-files).
- **Verified:** `docker build` then `docker run` of the image serves `/dashboard/` with `index.html` and the headers above from the embedded files, and every file of the build is served byte for byte; the Playwright end-to-end test (`bun run --cwd packages/dashboard e2e`, real server from source, TLS front, Chromium) drives login, project creation, upload, preview, publish, rollback, settings, deletion and logout. Environment variables cannot be set on a static-artifact-only server (they need `MANYFORGE_SECRETS_KEY`, accepted only in `artifact-hosting` mode); the dashboard says so instead of failing.
- **From source** (no image): build once with `bun run --cwd packages/dashboard build`; the server serves `packages/dashboard/dist`. Without it `/dashboard/` answers `503` and everything else works.

## Remote MCP and the online docs

Setting `MANYFORGE_OPERATOR_PASSWORD` (or `MANYFORGE_OPERATOR_PASSWORD_HASH`) turns on the remote MCP endpoint (`https://<management host>/mcp`) and its OAuth authorization server ([ADR 0010](adr/0010-remote-mcp-and-oauth-authorization-server.md)). Without either (an empty value counts as unset, as Coolify passes blank variables as `""`) every `/oauth/*`, `/.well-known/oauth-*` and `/mcp` path is a `404`. The documentation at `https://<management host>/docs` is always served and needs no configuration.

1. **Set the password.** The simple way: put the password in `MANYFORGE_OPERATOR_PASSWORD` (12 to 256 characters). ManyForge hashes it with argon2id (`m=65536,t=3`, the same as `hash-password`) when it starts, keeps only the hash in memory, never logs it and removes the variable from its own process environment after reading it. Setting both variables stops the start; a password outside 12 to 256 characters stops it with a message naming the variable and never the value. **Trade-off:** the plain password is then readable by whoever can inspect the container configuration or the Coolify variables (`docker inspect`, the Coolify UI and its database); use the hash variant below if that is not acceptable.
   **Alternative, hash only** (the password never goes into the environment, set `MANYFORGE_OPERATOR_PASSWORD_HASH` instead; `docker-compose.coolify.yml` does not pass it, so add it to your own compose or `docker run -e` if you use it): `docker run -it --rm <image> hash-password` (or `bun run --cwd packages/server hash-password` in a checkout). It reads the password from the terminal without echo, asks twice, needs at least 12 characters and prints one line such as `$argon2id$v=19$m=65536,t=3,p=1$<salt>$<hash>`. Only `argon2id` with `m ≥ 19456` and `t ≥ 2` is accepted; anything else stops the start with a message naming the variable.
2. **Coolify: mark `MANYFORGE_OPERATOR_PASSWORD` as "Literal"** if the password contains `$` (and the hash, if you use it elsewhere, always: it contains `$`). Without "Literal", Coolify (like Docker Compose) can treat `$...` as variable references and store a mangled value. Use single quotes in a shell or an `.env` file too. Do not mark it (or any variable) "available at build time".
3. **Set `MANYFORGE_TRUSTED_PROXIES`** to the address(es) the proxy or tunnel connects to the container from (the OAuth limits and the lockout audit use the client address that the trusted proxy forwards in `X-Forwarded-For`). The server prints a warning at start when MCP is on and the list is empty.
4. **Proxy requirements.** `/mcp` and `/oauth/*` are ordinary HTTPS requests on the management host: nothing to enable beyond what `/v1` needs. The consent page sets a `__Host-` cookie (needs HTTPS) and compares `Origin` with `https://<management host>`, so the proxy must not rewrite the `Host` or `Origin` headers. Upload tools send up to about 3 MiB per request (4 MiB limit); proxy body caps must allow it.
5. **Staging**: remote uploads are staged under `/data/mcp-staging` (created 0700, emptied at start and on stop); the volume needs room for the staged bytes (at most twice the artifact limit, 512 MiB by default).
6. **Connect an agent** with `https://<management host>/mcp`; see `/docs/mcp` on your own server.

### Requirements before exposing `/mcp` and `/oauth/*`

These come from the security audit of the remote MCP implementation; the OAuth limits, the lockout and the audit log are only as good as they are met.

- **Trusted proxies, hop by hop.** Rate limits, the per-network login lockout and the audit buckets use the client address the *trusted* proxy forwards in `X-Forwarded-For`; if the proxy is not trusted they all collapse onto the proxy's address (and one guesser then locks every user out). Start the server once with MCP on and read the log line `manyforge: the first request came from peer address <ip>`: that is the address ManyForge sees, and it must be in `MANYFORGE_TRUSTED_PROXIES`. With `cloudflared` in front of Nginx Proxy Manager (the [recipe](#flat-host-layout-cloudflare-tunnel--nginx-proxy-manager)) there are two hops: the container sees NPM's address (the Docker network gateway or NPM's container IP), and NPM must append the address `cloudflared` connected from; make NPM trust the `cloudflared` hop (or have it forward `CF-Connecting-IP` as the client address) so that the **last** address in `X-Forwarded-For` that ManyForge does not trust is the real client. Verify from two networks: failing logins from one must not lock the other (`/docs/mcp` explains the per-network buckets).
- **Preserve `Host` and `Origin`.** The consent form checks `Origin` against `https://<management host>`, and issuer and resource are built from the configured host; do not rewrite `Host`, `Origin` or `Sec-Fetch-*` at any hop, and do not strip `Cookie` (the consent page uses a `__Host-` cookie, which requires HTTPS end to end as the browser sees it).
- **Cloudflare.** Turn on HSTS for the zone (or let Caddy send it) because the consent page sets `Secure` cookies and must never be served over HTTP. Add a **WAF rate-limiting rule** for `/oauth/authorize`, `/oauth/token` and `/oauth/register` (for example 30 requests per minute per IP) in addition to ManyForge's own limits, which are per instance and in memory. Do not enable "Bot Fight"/challenge pages on `/mcp` and `/oauth/*`: they break non-browser MCP clients.
- **No caching.** `/oauth/*`, `/.well-known/oauth-*` and `/mcp` answer `Cache-Control: no-store` and carry per-user tokens: make sure no CDN or proxy rule caches them (Cloudflare "Cache Everything", NPM "Cache Assets" must not apply to the management host's `/oauth`, `/.well-known` and `/mcp` paths). `/docs` is public and uses `Cache-Control: public, no-cache` with an `ETag`; caching it is fine.
- **Staging headroom.** Remote uploads are staged under `<data root>/mcp-staging`: leave room on the volume for up to twice the artifact total limit (512 MiB by default) on top of the artifact store, and keep that directory on the data volume (it is emptied at start). A full disk makes uploads fail with `server_busy`.
- **Unlocking yourself.** If the operator is ever locked out: `docker exec <container> /usr/local/bin/manyforge unlock` (needs `MANYFORGE_DATA_ROOT`, set in the image), or `POST /v1/oauth/unlock` with an admin API token.

## Network

- Cloudflare Tunnel: point the tunnel's public hostnames (management host and both wildcards) at `http://<service>:8080`. Wildcard DNS records for a tunnel generally have to be created by you.
- Host reverse proxy: publish the container port on loopback only (`127.0.0.1:8080:8080`) and proxy to it. Do not publish `8080` on a public interface: it is plain HTTP and would bypass your TLS termination.
- Upload size: artifacts may be up to 256 MiB in one request (admission limits are code defaults, see [REST API](api.md#artifact-upload)). Proxies and tunnels often cap request bodies lower (Cloudflare documents a 100 MB limit on some plans); verify the limit of the path you use or uploads of large sites will fail before reaching ManyForge.

## First start and the admin token

On the first start with an empty volume the process prints **one** admin token to stdout: `ManyForge admin token (shown once, not stored; save it now)`. It is not stored in recoverable form and is not printed again on later starts. Read it from the container logs of the first deploy and store it in a password manager; treat that log as sensitive. If it is lost, see the bootstrap note in [REST API](api.md#tokens-and-authorization) (the image has no `sqlite3`; on a brand-new volume with no projects the simplest recovery is to delete the volume and start again).

Then use the SDK or REST as described in [MCP and SDK](mcp.md) and [REST API](api.md): `createProject()`, upload a compiled Astro `dist/`, `createPreview()`, `publish()`, `rollback()`.

## Backup and restore

Stateful data is **not only** the `/data` volume. Back up every component in use from the **same quiesced point**, and restore only a matching set; mixing a SQLite file from one time with a PostgreSQL cluster or artifact bucket from another leaves broken references.

| State | Where it lives | What to back up |
| --- | --- | --- |
| Control-plane SQLite and local artifacts | `/data` volume: `manyforge.db` (SQLite; control-plane state, token hashes, releases) and `store/` (artifacts when `MANYFORGE_BLOB_STORE=fs`, the default) | Stop `manyforge` so SQLite is not mid-write, then archive the whole volume. |
| Platform PostgreSQL | The `manyforge-pg` named volume (`PGDATA`), used when `MF_PG_ADMIN_PASSWORD` is set (ManyForge Auth and/or per-project app databases) | Stop PostgreSQL and archive the volume. It is **not inside `/data`**. |
| Artifacts in R2/S3 | The bucket when `MANYFORGE_BLOB_STORE=s3` | A bucket copy, versioning or snapshot at the same stopped point. `/data` still holds `manyforge.db` (SQLite), plus upload staging and a rebuildable cache; a restored `manyforge.db` references objects that must still exist in the bucket. |
| Keys and configuration | Outside every volume | Store separately from the volume and database backups: the **original** `MANYFORGE_SECRETS_KEY`, original `MANYFORGE_AUTH_KEY`, `MANYFORGE_PREVIEW_SECRET` (needed to keep existing preview links/cookies), R2 credentials (`MANYFORGE_S3_*`), the operator password/hash and the platform admin configuration. |

**Back up the original keys separately from all data backups.** Restore the same original values, never newly generated ones: a new `MANYFORGE_SECRETS_KEY` cannot decrypt stored environment values, and a new `MANYFORGE_AUTH_KEY` cannot recover existing encrypted Auth secrets. Keeping a key in the same backup or next to the volume defeats its encryption; a backup without the key cannot be recovered. See [`MANYFORGE_SECRETS_KEY` and its backup](#manyforge_secrets_key-and-its-backup) and the Auth key warning in [auth](auth.md).

`deploy/backup/` automates this for the Docker volumes. The scripts run **on the host, as root** (the ManyForge container has no Docker socket and must not get one). One run stops ManyForge, then PostgreSQL (each with its own stop timeout), copies both volumes from that same stopped point, starts PostgreSQL and then ManyForge again, and only then compresses, checksums, verifies and uploads. Containers are found by the volume they mount, so Coolify's renaming on every deploy does not matter. A failure or signal restarts what was stopped; a redeploy during the copy discards the copy.

**In the backup:** `/data` (without `boxlite/`, `home/`, `tmp/`, `sandbox-state/`, `mcp-staging/` and the artifact staging and blob cache: rebuildable caches, live VM state and unfinished uploads) and the whole PostgreSQL volume. **Not in it:** artifacts in R2/S3 (protect the bucket itself; ManyForge never deletes objects), the keys above, and the platform's own configuration (Coolify variables).

### Install

Needs bash, Docker, GNU tar, gzip, coreutils, `flock`, and for the remote copy curl 7.88 or later (Debian 12, Ubuntu 24.04 or newer; the 7.81 of Ubuntu 22.04 signs requests wrongly and is refused). From a checkout, as root:

```sh
install -d -m 0755 /usr/local/lib/manyforge-backup
install -m 0755 deploy/backup/manyforge-backup.sh deploy/backup/manyforge-restore.sh /usr/local/lib/manyforge-backup/
install -d -m 0700 /etc/manyforge
mkdir -p -m 0700 /srv/manyforge/backups
install -m 0600 deploy/backup/backup.env.example /etc/manyforge/backup.env    # then set the volume names
install -m 0644 deploy/backup/manyforge-backup.service deploy/backup/manyforge-backup.timer \
  deploy/backup/manyforge-backup-recover.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable manyforge-backup-recover.service    # before anything is ever stopped
systemctl start manyforge-backup.service             # first backup, now: a short outage
journalctl -u manyforge-backup -n 40
systemctl enable --now manyforge-backup.timer
```

### Configuration (`/etc/manyforge/backup.env`, mode 0600)

`KEY=VALUE` lines, read and never executed; unknown keys are refused.

| Key | Default | Meaning |
| --- | --- | --- |
| `DATA_VOLUME`, `PG_VOLUME` | required | Volume names (`docker volume ls`). `PG_VOLUME=none` only for an installation without platform PostgreSQL. |
| `BACKUP_DIR` | `/srv/manyforge/backups` | Local destination. If you change it, add `ReadWritePaths=` for it to both services (`systemctl edit`). |
| `LOCAL_KEEP`, `REMOTE_KEEP` | `7`, `14` | How many backups to keep at each destination. `LOCAL_KEEP=0` keeps none on the host (backups only in R2/S3); it needs the remote destination. |
| `MIN_FREE_MIB` | `2048` | Nothing is stopped unless `BACKUP_DIR` has twice the volumes' size free plus this, also with `LOCAL_KEEP=0`: the archive is built there. |
| `HEALTH_TIMEOUT` | `180` | Seconds to wait for healthy containers after the restart. |
| `BACKUP_S3_ENDPOINT`, `_BUCKET`, `_PREFIX`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | unset | Remote copy (R2 or S3): all five or none. `BACKUP_S3_REGION` defaults to `auto`. |
| `HELPER_IMAGE` | pinned `ubuntu:24.04` | The throwaway container that reads and writes the volumes (no network, no capabilities beyond file access). |

For the remote copy use a **bucket of its own** (or at least its own prefix) and an R2 token limited to it. In the artifact bucket the prefixes `blobs/` and `artifacts/` are refused.

**Schedule:** daily at 04:00 host time, and after boot if the host was off then (`Persistent=true`). Change it with `systemctl edit manyforge-backup.timer`: an empty `OnCalendar=` line, then the new one.

**Result:** each run is one `manyforge-backup-<UTC>.tar` (manifest, `data.tar.gz`, `pg.tar.gz`) and a `.sha256` next to it. The log says `LOCAL BACKUP OK` and `REMOTE UPLOAD OK` or `FAILED` separately. Exit status: `0` done; `1` no backup, or a service was already down or did not come back healthy; `2` configuration; `3` local copy good, remote failed. **Nothing alerts you**: check `systemctl status manyforge-backup` or monitor the unit.

**Retention** deletes only complete backups with the tool's exact name, never the newest, never other files (`pre-*.tgz` and the like stay), removes nothing remotely when the upload failed, and removes nothing at all when a service is down or unhealthy. To keep a particular backup (before an upgrade), copy it and its `.sha256` elsewhere.

**Only remote (`LOCAL_KEEP=0`):** the archive is still built, verified and held in `BACKUP_DIR` during the run. After both objects are confirmed in the bucket, it and any older complete local backups are deleted. If the upload fails, the local copy is the only one: it is kept (exit `3`) until a later successful run uploads a newer backup and removes it, so copy it elsewhere if you want that point in time. A run with a service down also keeps its local copy. Other files, such as `pre-*.tgz`, are never touched.

**A service already down:** if no ManyForge container runs on the data volume, or no PostgreSQL container on its volume, the backup is still taken and uploaded, the log says `SERVICE DOWN` with the stopped containers, their exit code and Docker's error, nothing is removed and the run exits `1`. The backup never starts a container it did not stop.

**Interrupted runs:** the services are restarted by the script, by the unit's `ExecStopPost`, and after a power loss by `manyforge-backup-recover.service`; by hand: `manyforge-backup.sh --recover`. A `SERVICE DOWN` line in the log says why. If Docker did not answer or a container would not start, the list of stopped containers is kept: fix that and run `--recover`; no new backup runs until then. If a container was removed and not replaced, redeploy.

### Restore

Always the full set: there is no per-project restore. The target volumes must be **empty and unused**; missing ones are created.

1. Install the scripts as above (for a remote copy, `backup.env` needs the `BACKUP_S3_*` values).
2. Find the volume names the stack will use (Coolify: `<resource id>_manyforge-data` and `_manyforge-pg`). If a first deploy already filled them, stop the stack and remove those two volumes, after making sure they hold nothing you want.
3. Restore from a local file (with its `.sha256`) or from the bucket:

```sh
cd /usr/local/lib/manyforge-backup
./manyforge-restore.sh --list-s3
./manyforge-restore.sh --data-volume <data volume> --pg-volume <pg volume> --from-s3 manyforge-backup-<UTC>.tar
./manyforge-restore.sh --data-volume <data volume> --pg-volume <pg volume> /path/to/manyforge-backup-<UTC>.tar
```

With `LOCAL_KEEP=0` there is no local file: use `--from-s3` (the fetched copy is removed by a later successful backup).

The checksum, manifest format, PostgreSQL major and targets are all checked before anything is written; a restore that fails half way, or during which a container used the volumes, is reported as failed and empties them again.

4. Put the **original keys** in the environment of the stack.
5. Start the same image or a newer one, never an older one (the manifest records the image and SQLite migration). Compose may warn that a volume was not created by it; it uses it anyway. In `artifact-hosting` mode, first run `docker compose run --rm manyforge runtime prepare`: the BoxLite image cache is not in the backup ([details](#manyforge-runtime-prepare)).
6. Verify as below.

**Missing PostgreSQL restore is not a fresh install.** If Auth or app databases were in use, starting with an empty `manyforge-pg` makes the initializer run `initdb` for a brand-new cluster while `manyforge.db` still references the old roles and databases. That data is then not recovered; do not call it a successful restore. Likewise the R2/S3 artifact bucket must still hold the objects the restored database references.

### Verifying a restore

Container health is **not** a restore check. The ManyForge healthcheck only probes the listener for a non-5xx response; it does not test SQLite, the artifact store or PostgreSQL, and Compose waits only for the volume initializer, not for PostgreSQL health. Because of PostgreSQL-late startup, `manyforge` can report healthy while PostgreSQL is still unavailable, with auth/app-database requests answering `503` until the background check succeeds. After starting the restored installation, verify real existing data end to end:

- fetch a published site or preview artifact from the restored local store or bucket;
- on a project with ManyForge Auth enabled, **sign in an existing account** (`POST /api/auth/sign-in/email` on its site host or through the browser) and confirm the session works; signing up creates new data and does not prove restored users, the original `MANYFORGE_AUTH_KEY` or the PostgreSQL restore;
- when app databases are in use, exercise an existing database-backed app or query, not just the container health.

On a restored volume the admin token is not reprinted, and the preview secret, `MANYFORGE_SECRETS_KEY` and `MANYFORGE_AUTH_KEY` come from the environment, not the volume. The backup contains token hashes and the Auth and app databases; it is **not encrypted**, so protect both destinations like a credential store.

### Migration downgrade/restore

Run a backup (`systemctl start manyforge-backup.service`) **before** any upgrade, set that archive aside from retention, and record the original keys. After migration `0018_project_app_databases` (and later migrations), do not downgrade the binary against the same SQLite volume: the older binary may not understand the newer schema. Do not manually delete migration rows or edit the schema to simulate a rollback.

To roll back to the pre-upgrade image, restore the entire pre-upgrade set together before starting that older image with its original configuration and keys: the pre-upgrade `/data` volume (SQLite and local artifacts), the matching pre-upgrade platform PostgreSQL volume archive when PostgreSQL was enabled, and the matching pre-upgrade R2/S3 bucket state when `MANYFORGE_BLOB_STORE=s3`. Never pair a pre-upgrade SQLite file with a post-upgrade PostgreSQL cluster or bucket (or the reverse), and do not start the upgraded image on restored pre-upgrade volumes before deciding to roll back. Otherwise roll forward with a corrected image.

### What has actually been tested

`scripts/smoke-backup.sh` (local Docker, disposable resources): a round trip with the real ManyForge and PostgreSQL images in static mode (back up, delete the installation, restore from S3 into new volumes, sign in the existing Auth user, published site and earlier preview link work), with the services down **2.6 s** for a few MiB of data; and with stand-in containers the failure paths (failed copy, signals and kill during stop and copy, concurrent run, replaced containers, a service already down, refusals, retention, `LOCAL_KEEP=0`, upload failure). The S3 server was SeaweedFS with header SigV4; upload, listing, fetch and deletion were also run with curl 7.88, 8.5 and 8.18.

**In production** (Coolify on Ubuntu 26.04, root systemd unit): a backup has run, uploaded to Cloudflare R2 and downloaded byte-identical, with 15 to 20 s of downtime. The service-already-down check and `LOCAL_KEEP=0` are newer and have only run in the smoke script.

**Still untested there:** restore, microVMs re-created after a restore without `boxlite/` and `sandbox-state/`, a timer-triggered run and a reboot in the middle of a backup. Also not tested anywhere: per-project app databases, the R2 artifact bucket in the round trip, large volumes and a pre-upgrade migration rollback. Rehearse a restore on a clean host before relying on it.

**Limits:** every backup is an outage that grows with the volume size; there is no live backup. The remote copy is a single PUT, so an archive above about 5 GB fails the upload (the local copy is kept). Leftovers of a failed upload are not cleaned from the bucket.

Run exactly **one** container on a volume: SQLite and the artifact store are single-node by design. Avoid platform features that start a second container on the same volume while the first still runs (for example rolling updates). In `artifact-hosting` mode a second container is refused at startup by the runtime lock (validated, see above); in static mode nothing stops it, and the overlap was not validated.

## Verified locally

Docker 29.9.3, Bun 1.4.5 build image. Build, run (`--read-only --cap-drop=ALL --security-opt no-new-privileges`, named volume at `/data`, port published on `127.0.0.1`), the Docker health check became `healthy`, and the static flow ran through the published port with `Host` headers: create project, upload `dist`, preview (`accessUrl` redirect, then the page with the cookie; the bare preview URL without a token is `404`), publish, a second publish, rollback (live site matched the expected release each time), unknown host `404`, and the published site still served after `docker restart`. Not tested: a real proxy, Cloudflare Tunnel, Coolify itself, TLS, wildcard DNS, arm64, uploads near the 256 MiB limit.

## Limits

- **ManyForge Auth and Data are off unless platform PostgreSQL is enabled:** with `MF_PG_ADMIN_PASSWORD` and `MANYFORGE_AUTH_*` unset the `/auth` management routes answer `503 auth_unavailable` and `/api/auth` on site hosts is `404`; the Compose file still waits for the one-shot volume initializer even then (see [Platform PostgreSQL](#platform-postgresql-the-database-gate-and-manyforge-auth)).
- **No source builds** (`POST .../sources` is `501`). In static mode only compiled static artifacts are hosted and no tenant code runs; no KVM or BoxLite is involved. In `artifact-hosting` mode dynamic artifacts run in BoxLite microVMs (see [Dynamic hosting](#dynamic-hosting-artifact-hosting-mode)): at most two instances by default, no WebSockets, egress `none` unless the operator grants `public_internet`, and per-project PostgreSQL app databases are limited to 1 GiB each by default / 10 GiB total.
- **Exposure is not approved (ADR 0007).** Passing this verification does not clear the acceptance gates in the ADR (authentication, per-project authorization, quotas, artifact checks, routing and cleanup evidence) for customers. Treat a public deployment as an operator-only environment. The management host carries the admin API on the public Internet if you route it that way; consider restricting it at the edge (for example an access policy or IP allowlist) in addition to the bearer token.
- No project deletion or token revocation endpoint yet, no domain verification, no audit log, no built-in TLS in this setup, no monitoring beyond the liveness probe.
- Artifact storage in R2 was verified against an S3 fake and SeaweedFS, not against Cloudflare R2 itself; there is no garbage collection of the bucket and no deletion of artifacts.
- Quotas and artifact limits are code defaults (5,000 files, 256 MiB total, 64 MiB per file; 128 MiB per file and in total for a dynamic artifact); there are no per-container CPU or memory settings in the image: set them in the platform.
- Rebuilds of the image are not reproducible bit-for-bit (the base images are pinned by digest, but package downloads and timestamps are not).
