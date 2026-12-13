# Distribution

Native Linux: versioned release, systemd supervision, dedicated service identities, configurable data root, doctor checks and graceful shutdown. OCI: Docker Compose example with /dev/kvm mapping subject to M0; validate exact permissions, cgroups, networking, PID reaping and persistence. First validated flag set (one host, BoxLite 0.16.4, jailer off): non-root user, `--device /dev/kvm`, `--group-add <host kvm GID>`, writable data volume and `/tmp`; see [M0 nested-KVM validation](validation/m0-ovh-nested-kvm.md). No blanket privileged mode or docker.sock. Same metadata schema, API and behavior across modes. Do not require Docker for native installation.

Data root: config, database, artifacts/releases, runtime persistent volumes, gateway config/certs, encrypted secrets and backup manifests. Runtime caches and ephemeral VM state are rebuildable. Backup must coordinate SQLite consistency and persistent volume data, record versions/checksums, protect keys and test restore on clean host. Do not assume VM snapshots portable. External DB/storage requires separate backup policy; with `MANYFORGE_BLOB_STORE=s3` (ADR 0011) the artifacts are in the bucket, which the data-root backup does not cover. Upgrade uses versioned migrations and documented recovery; CLI doctor/start/stop/status/backup/restore as appropriate. No claims of one-command migration until verified.

## Caddy

Pinned version for the TLS slice: **Caddy v2.11.9** (official release, Linux amd64 and arm64). `scripts/fetch-caddy.sh` downloads `caddy_2.11.9_linux_<arch>.tar.gz` from the GitHub release and refuses it unless its SHA-512 matches the value recorded in the script, which was copied from the release's own `caddy_2.11.9_checksums.txt`:

- `linux_amd64`: `0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75`
- `linux_arm64`: `9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0`

The extracted binary is pinned by SHA-256 too (amd64 `a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf`, arm64 `762d7763ed8e303d50bf11fb0274627266907ea8c170720d7d9a6fd0b9bf5c65`, computed from the SHA-512-verified archives; the arm64 binary was hashed but never executed here). The script checks that SHA-256 on every run, cached or fresh, before executing the binary, and refuses a cached binary that does not match.

Not done: verifying the release's cosign signature (`.sig`/`.pem` next to the checksum file; `cosign` was not available), so the pin establishes integrity against the recorded value, not publisher authenticity beyond the HTTPS download from the official release. Caddy is a separate supervised process under its own identity; ManyForge generates its configuration ([TLS and Caddy](tls.md)) and is not packaged with it yet (no systemd unit or OCI image ships Caddy in this repository).
