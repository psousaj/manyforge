# App-database gate: guest network reachability on real KVM (app-database block B2)

Status: executed 2026-12-14 on the owner's OVH host (the host of [m0-ovh-nested-kvm.md](m0-ovh-nested-kvm.md) and [hosting-ovh-kvm.md](hosting-ovh-kvm.md)). The BoxLite adapter was run in the hardened container profile with real microVMs, a real Postgres 17 and a real HAProxy. Nothing in the run is mocked. **Result: all 52 checks pass, in two complete runs.** This is evidence for the network design of the app database ([ADR 0008](../adr/0008-project-auth-and-data-baas.md), [runtime-interface.md](../runtime-interface.md) section "Network policy"), not a production-readiness claim: see [what is not covered](#not-covered-and-caveats).

## Question

A tenant microVM must reach exactly one private TCP endpoint: an HAProxy gate at a fixed RFC 1918 `/32` on an internal Docker network (here `10.250.47.2:5432`), and nothing else. BoxLite `allowNet` filters by destination CIDR only, on any port, and gvproxy runs in the controller's container network namespace. So the contract gained an operator-only `NetworkIntent.privateAddresses` (capability `network_private_address`), mapped to `allowNet` as `/32` entries (`none`: the addresses alone, replacing the deny-all sink; `public_internet`: the public complement plus the addresses). Port filtering is the gate's job. This run checks that the whole arrangement holds from inside the guests.

## Method

- **Driver:** `packages/boxlite-runtime/src/integration/private-network/driver.ts`, run by `run.sh` in the same directory (also `haproxy.cfg`, `pg_hba.conf`, `listener.ts`). It opens the real `BoxliteSandboxRuntime`, boots guests and runs probes **inside the guest** with the guest's own `Bun.connect` and `Bun.SQL` (guest image `oven/bun@sha256:da816670…6a3b`, Bun inside it). A guest verdict is `open` only if the TCP handshake completed.
- **Ground truth outside the guest:** connection logs of four listeners that must never see a guest (on the **host** on `0.0.0.0:18080`, in the **controller** container on `0.0.0.0:8080`, in a **peer** container on the controller's own network, in a container on **another** network), and Postgres' own `log_connections` / `log_disconnections` plus HAProxy's counters.
- **Positive controls** (so "blocked" means something): before any guest runs, the controller process itself connects to the targets. The host listener is reachable through the egress gateway, the host's public IP and the **internal** tenantdb network's `.1` gateway; the peer, the controller's own listener (via `.3` and loopback), the gate and the internet are reachable; the container on another network, Postgres directly (`.11`) and the gate's database-side address (`.10`) are not reachable from the controller at all (Docker isolation, a second layer on top of `allowNet`).
- **Run on the host:** Docker 29.8.2, kernel 7.0.0-44-generic, `kvm` GID 991, Bun 1.4.5, `@boxlite-ai/boxlite` 0.16.4 (addon lockfile integrity `sha512-CtZ3MD6n…jCUA==`, identical to the repository's `bun.lock`), jailer off. Guests: 256 MiB, 1 vCPU, 1 GiB disk, **one at a time** (never above the 2-VM limit).
- **Safety rules of M0 kept:** work only in `/srv/manyforge/m0-b2` (the owner's new dedicated disk; `/srv/manyforge/volumes` was not touched); all names `mf-b2-*`; the controller ran with `--user 1000:1000 --group-add 991 --device /dev/kvm --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --memory 1100m --pids-limit 512`, no privileged mode, no Docker socket (this profile reaches `/dev/kvm` through `--group-add`, so `setpriv` was not needed); a watchdog killed all `mf-b2-*` containers below 600 MiB `MemAvailable` or 3 GB free disk on either `/` (where Docker keeps images and logs) or the work disk. **It never fired**; production containers were only listed.

### Topology (all addresses fixed with `--ip`, none collided with anything on the host)

| Docker network | Subnet | Flags | Members |
|---|---|---|---|
| `mf-b2-tenantdb` | `10.250.47.0/29` | `internal` | `.1` gateway, `.2` **gate**, `.3` **controller** |
| `mf-b2-pg` | `10.250.47.8/29` | `internal` | `.9` gateway, `.10` gate, `.11` **Postgres 17.12** (`postgres:17-alpine`, `sha256:69bacad2…cd67`) |
| `mf-b2-egress` | `10.250.47.16/29` | ordinary bridge | `.17` gateway, `.18` controller (its internet access), `.19` peer listener |
| `mf-b2-other` | `10.250.47.24/29` | ordinary bridge | `.25` gateway, `.26` listener |

The host's existing networks are `10.0.0.0/24`–`10.0.8.0/24` and `172.18.0.0/16`, so `10.250.47.0/24` was free (`docker network inspect` before creating anything). The gate is `haproxy:3.0-alpine` (`sha256:f57d0d97…5bc4`): frontend `bind 10.250.47.2:5432`, `maxconn 48`; backend one server `10.250.47.11:5432 maxconn 16 source 10.250.47.10`; `timeout queue 5s`; stats on `127.0.0.1:8404` inside the container only. Postgres: `pg_hba.conf` is `local all all trust` (admin path, inside the container only), `host sameuser +appdb_tenant 10.250.47.10/32 scram-sha-256`, then `host all all all reject`. Roles `app_a`, `app_b` (members of the NOLOGIN group `appdb_tenant`, each owns the database of the same name) and `other` (not a member). The controller is on `mf-b2-egress` (default route, internet) and `mf-b2-tenantdb`.

Guests were created with `privateAddresses: ["10.250.47.2"]` in four shapes: (A) `none`; (B) `none` plus a declared port `3000`; (C) `public_internet`; and two **negative controls** without `privateAddresses` (`none`, `public_internet`).

## Results (second, final run, 2026-12-14 20:21–20:24 UTC, all 52 checks passed)

| # | Check | Observed |
|---|---|---|
| 1 | Guest to `gate:5432` as its own role: `INSERT`/`SELECT` | `app_a` into `app_a` and `app_b` into `app_b`: create table, insert, select all succeed in A, B and C (`current_user`/`current_database` match the role) |
| 2 | Guest to the gate IP, other ports | `22, 80, 8080, 8404, 5433`: 5 of 5 refused in A, B and C. All of `1–1024`: 1024 of 1024 not open in A, B, C (B: 1004 reset and 20 timed out, none open) |
| 3 | Guest to everything else, in A, B and C | 17 targets per mode, **all not open**: Postgres direct `10.250.47.11:5432`; the gate's database-side `10.250.47.10:5432`; the controller's own listener on `.3:8080`, on its egress address `.18:8080` and on loopback `127.0.0.1:8080`; the `.1`, `.9`, `.17`, `.25` gateways (port 18080, a host listener); the peer on the controller's network; the container on another network; the host's public IP `15.235.63.92` (listener port 18080 and `:22` sshd); `169.254.169.254:80`; `192.168.127.254:8080` (gvproxy's host alias reaching the controller's namespace) and `:22`; `127.0.0.11:53` |
| 3 | `1.1.1.1:443` | **closed** in A and B (`none`), **open** in C (`public_internet`), as required. Negative controls: with no `privateAddresses` the gate is closed in both modes, and `1.1.1.1:443` is open only under `public_internet` |
| 3 | Ground truth | listener deltas during every matrix: host 0, controller 0, peer 0, other-network 0. The listener logs hold exactly the controller's own control probes (host 3, controller 2, peer 1, other 0) and nothing from a guest. Postgres saw non-local connections only from `10.250.47.10` (the gate): 75 `connection received`, 0 from any other address |
| 4 | Through the gate | `app_b` into database `app_a`: refused `pg_hba.conf rejects connection for host "10.250.47.10", user "app_b", database "app_a"`. `app_a` with a wrong password: `password authentication failed` (SCRAM). `postgres` into `postgres` and into `app_a`, the non-tenant role `other` into its own database, `app_a` into `postgres` and `template1`: all refused by `pg_hba`. Same refusals after the restart (check 6) and in B and C. The Postgres log has the matching `FATAL` lines |
| 5 | Flood A: 300 raw sockets from the guest | HAProxy frontend sessions peaked at **48**, the backend server at **16**, queue at **32**. Sampled 56 times every ~0.3 s through the admin path (`psql` over the unix socket inside the Postgres container): **56 of 56 succeeded**; at most **16** established TCP connections from the gate to Postgres. These sockets never send a startup packet, so `pg_stat_activity` showed 0 of them (their cost is the 16 Postgres processes, visible on the TCP side) |
| 5 | Flood B: 60 authenticated sessions, `select pg_sleep(4)` each | all 60 completed (16.4 s: they queue behind the 16 slots). Sampled 67 times: admin path **67 of 67** ok; `pg_stat_activity` showed at most **16** backends with `client_addr = 10.250.47.10` (17 client backends in total, the 17th being the sampler's own admin connection); at most 16 established TCP connections |
| 6 | Restart Postgres and the gate | `docker restart` of both, then `stop` both and `start` the gate **before** Postgres: addresses identical (`mf-b2-pg 10.250.47.11`; gate `10.250.47.10` and `10.250.47.2`). The same guest, still running, then reached the gate again (`INSERT`/`SELECT` ok, refusals unchanged) |

Timings: guest create plus start 0.5–1.7 s (10.5 s for the very first guest of the run, which pulled `oven/bun` into a fresh BoxLite home); the whole driver run took about 2 min 15 s. Watchdog minima: `MemAvailable` 1,670 MiB in run 1 and 1,605 MiB in run 2 (floor 600). Free disk on `/` by `df -BG` (which rounds up) 4 in run 1 (the work directory was on `/` then, with the images pulled: `df -h` showed 4.4 to 4.5 GiB at the start) and 6 in run 2 (about 5.1 GiB); the work disk 47 GB. Floor 3 GB on both filesystems; it was never reached.

### Informational (not gate checks)

- **DNS.** In shape A the guest resolved `mf-b2-gate` to `10.250.47.2` and `example.com` (through the gvproxy resolver at `192.168.127.1`, whose TCP/53 answered), but not `mf-b2-pg` (a name on a network the controller is not on). This is the same resolver channel that M0 recorded for every enabled-network mode, and it resolves **the controller's** Docker names and any public name. It is new only for `none` without ports: that shape had no interface at all before, and has one once a private address is given. It is a covert query channel and a name-discovery channel, not a path to a connection. Closing it is not something `allowNet` can do.
- **Blocked is a reset, not a drop.** Every blocked or closed connect returned `ECONNREFUSED` (including the 1,024-port sweep and `1.1.1.1:443` under `none`), except 20 timeouts in the 1,024-port sweep of shape B. A guest therefore cannot tell policy from a closed port, and "gate port closed" is proven by the verdict (`not open`), not by who sent the reset.
- **A Docker `internal` network does not hide the host.** From the controller, a host listener on `0.0.0.0` was reachable at the **internal** tenantdb network's `.1` address (control probe `hostListenerViaTenantdbGateway: open`). Any host service bound to `0.0.0.0` is therefore reachable from the controller's namespace through every bridge IP; the guests were blocked only by `allowNet` (the gateways are in the blocked set above and saw 0 connections).
- **Not TLS.** Postgres logged `no encryption` on every gate connection; the guest-to-gate and gate-to-Postgres hops were plaintext on private Docker networks.
- The raw-flood counters the guest reported (149 sockets completed the handshake, 85 still open when released, 171 attempts past the 8 s wait) are the guest's view only; the Postgres and HAProxy figures above are the ground truth.

## Run history (every failure was in the harness, not in the design)

The driver was developed against the live host, so there were several partial runs before the two complete ones. Their failures: the roles were not created (the heredoc to `docker exec` lacked `-i`; caught by a sanity login that `pg_hba` rejected); the driver asked for a 900 s sandbox lifetime above the adapter's own 600 s ceiling; the 1,024-port sweep put 46 KB in one `env` value, above the adapter's 32 KiB argument bound (the sweep is now expanded inside the guest); the flood probe stayed alive on pending connects until the 90 s exec timeout (now `process.exit` after printing); and a string escape. **Run 1** (work dir on `/`, before the owner's disk move) and **run 2** (`/srv/manyforge/m0-b2`, the run reported above) each passed 52 of 52 with the final driver; the figures of the two agree (flood peaks 16 and 16, HAProxy 48/16/32, restart unchanged). If any check had failed the driver stops after that guest and exits non-zero.

## Not covered and caveats

- One guest at a time. No two guests flooding together, and no guest-to-guest path was probed (the two negative-control shapes and A/B/C ran sequentially).
- IPv4 TCP only: no IPv6, no UDP other than the incidental DNS above, no raw sockets, no DNS rebinding.
- The controller ran in a standalone container with an `internal` and an ordinary network, as the production container does conceptually, but **not** from the Compose file, and with the jailer off (Docker mode). No tenant workload ran: the guests ran the probes.
- HAProxy had no health check, no TLS, a 60 s idle timeout and no per-role limits; Postgres had `max_connections` 100 and no per-role `CONNECTION LIMIT`. Those are gate-configuration decisions for block B1/B4, not tested here. `timeout queue 5s` dropped queued connections, so a client that queues behind 16 busy slots for more than 5 s is cut.
- Address-level semantics are unchanged: with `privateAddresses` set, every port of that address is reachable from the guest. The 1,024-port sweep shows the gate exposes only 5432 on this address today; that is a property of the gate container, not of `allowNet`.
- The disk-move by the owner happened during the session (the production container's `started` time moved from 19:52:35 to 20:14:34 UTC with 0 restarts, coinciding with the new volume at 20:14; not caused by this work, which only touched `mf-b2-*` objects).

## Cleanup and before/after

Removed: all five `mf-b2-*` containers, the four `mf-b2-*` networks, the host listener process, `/srv/manyforge/m0-b2` (Postgres data, BoxLite home, Bun binary, workspace; the earlier work dir on `/` was removed before the move) and the three images this work pulled (`postgres:17-alpine` 439 MB, `haproxy:3.0-alpine` 47 MB, `debian@sha256:8aa5a7bf…` 118 MB, by digest, so no other tag was touched). No Docker volume was created (bind mounts only); no BoxLite cgroup, `/tmp/bl-*` directory or process was left.

| Item | Before (20:10 UTC) | After (20:25 UTC) |
|---|---|---|
| Docker images (count, IDs) | 18, listed | 18, **identical IDs** |
| Docker volumes | 14, list hash `45601543` | 14, `45601543` |
| Docker networks / running containers | 12 / 16 | 12 / 16 (no `mf-b2-*`) |
| `iptables-save` (counters stripped) | `a4991c7e` | `a4991c7e` |
| `lsmod`, AppArmor profiles (225), `kvm` group members (none), `/dev/kvm` mode, `/tmp/bl-*` (0), BoxLite cgroups (0) | as found | identical |
| `/` free | 5.2 GiB | 5.7 GiB (the host's own flux; my images and logs are gone) |
| `/srv` | empty | `manyforge` (the owner's new mount; `volumes/manyforge-data` untouched, mode and owner unchanged) |
| Production container `manyforge-…20261214T195231` | restarts 0 | restarts 0, started 20:14:34 UTC (see above) |
| `mem_available`, swap, `ubuntu_home_bytes` | 1,988 MiB, 1,562 MiB | 1,944 MiB, 1,636 MiB; `ubuntu_home` 654 KB smaller (host flux) |

## Reproduce

On a host with Docker, `/dev/kvm`, Bun 1.4.5 at `$R/bun/bun`, the trimmed workspace with `bun install --ignore-scripts` at `$R/repo` (only `packages/sandbox`, `packages/boxlite-runtime`, `packages/artifacts`) and `haproxy.cfg`, `pg_hba.conf`, `listener.ts`, `run.sh` copied to `$R/b2/`: `./run.sh setup`, `./run.sh run`, read `out/driver.log` and `out/results.jsonl` (`RESULT` lines, one per check), then `./run.sh teardown`. The driver exits non-zero on any failed check.
