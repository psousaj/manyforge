#!/usr/bin/env bash
# Local Docker smoke test of the platform PostgreSQL, its gate and the pg_hba matrix (ADR 0014, docs/deploy-docker.md).
#
# Brings up the one-shot volume initializer plus two of the three long-running services of docker-compose.coolify.yml with
# the real networks and addresses (postgres and pg-gate: the manyforge service itself needs /dev/kvm and a full
# configuration, and is stood in for by a throwaway container that mounts the socket volume read-only as uid 65532,
# exactly as the real one does), then, from client containers on the two internal networks, checks:
#   - the admin is reachable over the unix socket and never over the network;
#   - a tenant role reaches its own database through the gate and nothing else (not another tenant's, not postgres, not template1);
#   - nobody reaches PostgreSQL directly from the tenant network, and a tenant role is refused from any address but the gate's;
#   - the initializer scrubs its environment unconditionally (no variable can skip it), refuses a non-empty probe and
#     an unreadable non-empty probe as uid 999 without changing its mode or contents;
#   - the gate lets exactly 16 of 20 simultaneous tenant connections through at once, each holding its own lock;
#   - a restart and a repeated initializer run preserve the cluster and the independent statfs probe;
#   - an empty MF_PG_ADMIN_PASSWORD leaves PostgreSQL off (auth stays optional) and still provides the probe.
# Needs: docker with compose v2, openssl. Takes a few minutes. Removes everything it created, also on failure.
#
#   scripts/smoke-pg-gate.sh
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PROJECT="mfpgsmoke$(openssl rand -hex 3)"
OFF_PROJECT="${PROJECT}x"
PASSWORD="$(openssl rand -hex 24)"
CANARY="non-secret-smoke-canary-$(openssl rand -hex 8)"
export MF_SMOKE_CANARY="$CANARY"
BASE_IMAGE="$(sed -n 's/^FROM \(postgres@sha256:[0-9a-f]\{64\}\)$/\1/p' deploy/postgres/Dockerfile)"
[ -n "$BASE_IMAGE" ] || { echo "cannot read the postgres digest from deploy/postgres/Dockerfile" >&2; exit 2; }
TENANTDB_NET="${PROJECT}_mf-tenantdb"
PG_NET="${PROJECT}_mf-pg"
SOCKET_VOLUME="${PROJECT}_manyforge-pg-socket"
PG_VOLUME="${PROJECT}_manyforge-pg"
FAILURES=0
CHECKS=0
# The build retags the shared manyforge-postgres:latest that the compose file names. Keep the host's existing tag (if
# any) and put it back on exit, so a smoke run never leaves an unrelated local image displaced by its disposable build.
PRIOR_PG_IMAGE="$(docker image inspect -f '{{.Id}}' manyforge-postgres:latest 2>/dev/null || true)"

compose() { MF_PG_ADMIN_PASSWORD="$PASSWORD" docker compose -p "$PROJECT" -f docker-compose.coolify.yml "$@"; }
compose_off() { MF_PG_ADMIN_PASSWORD= docker compose -p "$OFF_PROJECT" -f docker-compose.coolify.yml "$@"; }
cleanup() {
  local code=$?
  docker rm -f "${PROJECT}-client" "${PROJECT}-rogue" >/dev/null 2>&1 || true
  docker volume rm -f "${PROJECT}-init-bypass" "${PROJECT}-init-restored" "${PROJECT}-init-unreadable" >/dev/null 2>&1 || true
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  compose_off down -v --remove-orphans >/dev/null 2>&1 || true
  if [ -n "$PRIOR_PG_IMAGE" ]; then docker tag "$PRIOR_PG_IMAGE" manyforge-postgres:latest >/dev/null 2>&1 || true; fi
  exit "$code"
}
trap cleanup EXIT INT TERM

pass() { CHECKS=$((CHECKS + 1)); echo "ok   - $1"; }
fail() { CHECKS=$((CHECKS + 1)); FAILURES=$((FAILURES + 1)); echo "FAIL - $1" >&2; [ -z "${2:-}" ] || echo "       $2" >&2; }

# psql as the stand-in for a tenant or for the platform; prints the combined output and returns psql's status.
# usage: client <network> <ip> <env PGUSER> <password> <db> <host> <sql>
client() {
  local network="$1" ip="$2" user="$3" password="$4" db="$5" host="$6" sql="$7"
  docker run --rm --network "$network" --ip "$ip" -e PGPASSWORD="$password" -e PGCONNECT_TIMEOUT=4 \
    "$BASE_IMAGE" psql -X -At -h "$host" -p 5432 -U "$user" -d "$db" -c "$sql" 2>&1
}
admin_sql() { docker exec -e PGPASSWORD="$PASSWORD" "${PROJECT}-postgres-1" psql -X -q -v ON_ERROR_STOP=1 -h /run/manyforge-pg -U mf_admin -d postgres -c "$1"; }
admin_value() { docker exec -e PGPASSWORD="$PASSWORD" "${PROJECT}-postgres-1" psql -X -At -h /run/manyforge-pg -U mf_admin -d postgres -c "$1"; }
tenant_backends() { admin_value "SELECT count(*) FROM pg_stat_activity WHERE usename ~ '^mfp_[0-9a-f]{32}(_pv)?\$'"; }
client_psqls() { docker exec "${PROJECT}-client" sh -c 'pgrep -c -x psql || true'; }

expect_ok() { # description, then the command
  local description="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then pass "$description"; else fail "$description" "$(echo "$out" | head -c 300)"; fi
}
expect_refused() { # description, pattern the refusal must match, then the command
  local description="$1" pattern="$2"; shift 2
  local out
  if out="$("$@" 2>&1)"; then fail "$description" "unexpectedly succeeded: $(echo "$out" | head -c 200)"; return; fi
  if echo "$out" | grep -Eq "$pattern"; then pass "$description"; else fail "$description" "refused, but not as expected: $(echo "$out" | head -c 300)"; fi
}

echo "== building and starting postgres and pg-gate (project $PROJECT)"
# The no-registry guarantee is in the compose file (pull_policy: never on the image-only service), not in a CLI flag.
config_pull="$(compose config 2>/dev/null | awk '/^  postgres:/{found=1} found && /pull_policy:/{print $2; exit}')"
[ "$config_pull" = never ] && pass "postgres is pinned to pull_policy: never in the rendered compose config" || fail "postgres has no pull_policy: never in the compose config" "$config_pull"
# Deliberately no --pull never: the configuration alone must keep compose away from a registry for the shared tag.
up_output="$(compose up -d --build --wait --wait-timeout 90 postgres pg-gate 2>&1)"
if echo "$up_output" | grep -Eq 'Pulling manyforge-postgres|manyforge-postgres.*pull'; then fail "compose tried to pull the shared PostgreSQL image instead of building it" "$(echo "$up_output" | grep -E 'Pulling|pull' | head -2)"; else pass "compose built the shared PostgreSQL image without pulling it"; fi
pass "postgres and pg-gate are healthy"
INIT="${PROJECT}-postgres-volume-init-1"
init_exit="$(docker inspect -f '{{.State.ExitCode}}' "$INIT" 2>/dev/null || echo missing)"
init_env="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$INIT" 2>/dev/null || true)"
[ "$init_exit" = 0 ] && pass "the volume initializer completed successfully" || fail "the volume initializer did not exit 0" "$init_exit"
if echo "$init_env" | grep -Eq "^(MF_PG_ADMIN_PASSWORD|MF_SMOKE_CANARY|MANYFORGE_)"; then fail "the volume initializer inherited a Coolify variable" "$(echo "$init_env" | cut -d= -f1 | tr '\n' ' ')"; else pass "the volume initializer environment is scrubbed"; fi
echo "$init_env" | grep -qx 'MF_PG_INITIALIZE=1' && pass "the enabled volume initializer received MF_PG_INITIALIZE=1" || fail "the enabled volume initializer received no initialize flag" "$init_env"
docker exec "${PROJECT}-postgres-1" test -s /var/lib/postgresql/data/PG_VERSION && pass "the initializer created the cluster before the server started" || fail "the server has no initialized cluster"
# The wrapper's scrub is unconditional: an inherited marker plus a canary must neither skip env -i nor reach initdb.
# If the old bypass existed, the inner script's environment tripwire would refuse (78) instead of initializing.
BYPASS_VOLUME="${PROJECT}-init-bypass"
docker volume create "$BYPASS_VOLUME" >/dev/null
if bypass_out="$(docker run --rm --user 999:999 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=2m --cap-drop ALL --security-opt no-new-privileges:true -v "${BYPASS_VOLUME}:/var/lib/postgresql/data" -e MF_PG_INITIALIZE=1 -e MF_VOLUME_INIT_CLEAN=1 -e MF_SMOKE_CANARY="$CANARY" --entrypoint /bin/sh manyforge-postgres:latest /usr/local/bin/mf-volume-init 2>&1)"; then
  pass "an inherited MF_VOLUME_INIT_CLEAN cannot bypass the initializer's unconditional env -i"
else
  fail "the initializer obeyed an inherited scrub marker" "$(echo "$bypass_out" | tail -3)"
fi
docker run --rm --mount "type=volume,src=${BYPASS_VOLUME},dst=/d,readonly" --entrypoint /bin/sh "$BASE_IMAGE" -c 'test -s /d/PG_VERSION' && pass "the bypassed run still initialized the cluster from a scrubbed environment" || fail "the bypassed run did not initialize the cluster"
# A restored cluster whose probe carries a hidden entry is refused, and nothing in it is deleted.
RESTORED_VOLUME="${PROJECT}-init-restored"
docker volume create "$RESTORED_VOLUME" >/dev/null
docker run --rm --user 0:0 -v "${RESTORED_VOLUME}:/d" --entrypoint /bin/sh manyforge-postgres:latest -c 'mkdir -p /d/statfs-probe && printf "17\n" > /d/PG_VERSION && printf keep > /d/statfs-probe/.leftover && chown -R 999:999 /d' >/dev/null
if restored_out="$(docker run --rm --user 999:999 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=2m --cap-drop ALL --security-opt no-new-privileges:true -v "${RESTORED_VOLUME}:/var/lib/postgresql/data" -e MF_PG_INITIALIZE=1 --entrypoint /bin/sh manyforge-postgres:latest /usr/local/bin/mf-volume-init 2>&1)"; then
  fail "the initializer exposed a non-empty restored probe" "$(echo "$restored_out" | tail -2)"
elif echo "$restored_out" | grep -q 'refusing to expose a non-empty statfs probe'; then
  pass "a restored probe with a hidden entry is refused before it is exposed"
else
  fail "the non-empty restored probe was not refused as expected" "$(echo "$restored_out" | tail -3)"
fi
docker run --rm --mount "type=volume,src=${RESTORED_VOLUME},dst=/d,readonly" --entrypoint /bin/sh "$BASE_IMAGE" -c 'test -f /d/statfs-probe/.leftover && test -s /d/PG_VERSION' && pass "the refused restored layout kept its data" || fail "the refused restored layout lost data"
# An unreadable non-empty restored probe must fail closed as its owner uid 999 before install -d can chmod it;
# neither its mode nor its contents change.
UNREADABLE_VOLUME="${PROJECT}-init-unreadable"
docker volume create "$UNREADABLE_VOLUME" >/dev/null
docker run --rm --user 0:0 -v "${UNREADABLE_VOLUME}:/d" --entrypoint /bin/sh manyforge-postgres:latest -c 'mkdir -p /d/statfs-probe && printf "17\n" > /d/PG_VERSION && printf keep > /d/statfs-probe/.hidden && chown -R 999:999 /d && chmod 000 /d/statfs-probe' >/dev/null
if unreadable_out="$(docker run --rm --user 999:999 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=2m --cap-drop ALL --security-opt no-new-privileges:true -v "${UNREADABLE_VOLUME}:/var/lib/postgresql/data" -e MF_PG_INITIALIZE=1 --entrypoint /bin/sh manyforge-postgres:latest /usr/local/bin/mf-volume-init 2>&1)"; then
  fail "the initializer exposed an unreadable non-empty restored probe" "$(echo "$unreadable_out" | tail -2)"
elif echo "$unreadable_out" | grep -q 'refusing to expose a non-empty statfs probe'; then
  pass "an unreadable non-empty restored probe is refused before chmod"
else
  fail "the unreadable restored probe was not refused as expected" "$(echo "$unreadable_out" | tail -3)"
fi
docker run --rm --user 0:0 --mount "type=volume,src=${UNREADABLE_VOLUME},dst=/d,readonly" --entrypoint /bin/sh "$BASE_IMAGE" -c 'test "$(stat -c %a /d/statfs-probe)" = 0 && test "$(cat /d/statfs-probe/.hidden)" = keep && test -s /d/PG_VERSION' && pass "the refused unreadable probe kept its mode and data" || fail "the refused unreadable layout changed its mode or lost data"
docker volume rm -f "$BYPASS_VOLUME" "$RESTORED_VOLUME" "${PROJECT}-init-unreadable" >/dev/null

echo "== the server's own posture"
env_dump="$(docker exec "${PROJECT}-postgres-1" sh -c 'tr "\0" "\n" </proc/1/environ')"
if echo "$env_dump" | grep -Eq "^(MF_PG_ADMIN_PASSWORD|MF_SMOKE_CANARY|MANYFORGE_)"; then fail "the postgres process has a forbidden environment variable" "$(echo "$env_dump" | cut -d= -f1 | tr '\n' ' ')"; else pass "postgres environment is scrubbed"; fi
cmdline="$(docker exec "${PROJECT}-postgres-1" sh -c 'tr "\0" "\n" </proc/1/cmdline')"
if echo "$cmdline" | grep -Fq "$PASSWORD"; then fail "the postgres process command line contains the admin password"; else pass "the postgres process command line contains no admin password"; fi
gate_env_dump="$(docker exec "${PROJECT}-pg-gate-1" sh -c 'tr "\0" "\n" </proc/1/environ')"
if echo "$gate_env_dump" | grep -Fq "$CANARY"; then fail "the HAProxy process received the canary environment variable"; else pass "HAProxy environment is scrubbed"; fi
roles="$(docker exec "${PROJECT}-postgres-1" psql -X -At -h /run/manyforge-pg -U postgres -d postgres -c "SELECT rolname || ':' || (rolpassword IS NULL) || ':' || rolsuper || ':' || rolbypassrls || ':' || rolreplication || ':' || rolcreatedb || ':' || rolcreaterole FROM pg_authid WHERE rolname IN ('postgres','mf_admin') ORDER BY 1")"
[ "$roles" = $'mf_admin:false:false:false:false:true:true\npostgres:true:true:true:true:true:true' ] && pass "mf_admin is CREATEDB CREATEROLE and nothing more; the postgres role has no password" || fail "role attributes" "$roles"
[ "$(docker exec "${PROJECT}-postgres-1" psql -X -At -h /run/manyforge-pg -U postgres -d postgres -c "SELECT count(*) FROM pg_database WHERE datname IN ('postgres','template1') AND has_database_privilege('public', datname, 'CONNECT')")" = 0 ] && pass "PUBLIC cannot connect to postgres or template1" || fail "PUBLIC CONNECT on the maintenance databases"
[ "$(docker exec "${PROJECT}-postgres-1" psql -X -At -h /run/manyforge-pg -U postgres -d postgres -c "SELECT pg_has_role('mf_admin','pg_signal_backend','MEMBER') AND pg_has_role('mf_admin','pg_read_all_stats','MEMBER') AND has_parameter_privilege('mf_admin','temp_file_limit','SET')")" = t ] && pass "mf_admin may monitor statistics, signal backends and set temp_file_limit" || fail "mf_admin grants"

echo "== a stand-in for ManyForge: uid 65532, the socket volume read-only"
expect_ok "the admin connects over the read-only socket mount, as a local (not network) client" \
  docker run --rm --user 65532:65532 -v "${SOCKET_VOLUME}:/run/manyforge-pg:ro" -e PGPASSWORD="$PASSWORD" "$BASE_IMAGE" \
    psql -X -At -h /run/manyforge-pg -U mf_admin -d postgres -c "SELECT current_user, inet_client_addr() IS NULL, current_setting('max_connections')"
probe_listing="$(docker run --rm --user 65532:65532 --mount "type=volume,src=${PG_VOLUME},dst=/run/manyforge-pgdata,readonly,volume-subpath=statfs-probe" "$BASE_IMAGE" sh -c 'test ! -e /run/manyforge-pgdata/PG_VERSION && test -z "$(ls -A /run/manyforge-pgdata)" && echo isolated')"
[ "$probe_listing" = isolated ] && pass "ManyForge can statfs the empty probe, not list PostgreSQL PGDATA" || fail "ManyForge's probe mount exposes PGDATA" "$probe_listing"

echo "== a repeated initializer run and a restart preserve the initialized cluster and the independent uid 65532 probe"
cluster_id="$(docker exec "${PROJECT}-postgres-1" psql -X -At -h /run/manyforge-pg -U postgres -d postgres -c 'SELECT system_identifier FROM pg_control_system()')"
if reinit_out="$(compose run --rm --no-deps postgres-volume-init 2>&1)"; then
  pass "the initializer is idempotent on a live cluster"
else
  fail "re-running the initializer failed" "$(echo "$reinit_out" | tail -5)"
fi
[ "$(docker exec "${PROJECT}-postgres-1" psql -X -At -h /run/manyforge-pg -U postgres -d postgres -c 'SELECT system_identifier FROM pg_control_system()')" = "$cluster_id" ] && pass "the repeated initializer did not replace the cluster" || fail "the repeated initializer changed the cluster identity"
probe_listing="$(docker run --rm --user 65532:65532 --mount "type=volume,src=${PG_VOLUME},dst=/run/manyforge-pgdata,readonly,volume-subpath=statfs-probe" "$BASE_IMAGE" sh -c 'test ! -e /run/manyforge-pgdata/PG_VERSION && test -z "$(ls -A /run/manyforge-pgdata)" && echo isolated')"
[ "$probe_listing" = isolated ] && pass "the uid 65532 probe stays isolated after the repeated initializer" || fail "the probe changed during the repeated initializer" "$probe_listing"
compose restart postgres >/dev/null
compose up -d --wait --wait-timeout 90 --pull never postgres pg-gate >/dev/null
restarted_id="$(docker exec "${PROJECT}-postgres-1" psql -X -At -h /run/manyforge-pg -U postgres -d postgres -c 'SELECT system_identifier FROM pg_control_system()')"
[ "$cluster_id" = "$restarted_id" ] && pass "PostgreSQL restart preserved the existing cluster" || fail "PostgreSQL restart changed the cluster identity"
probe_listing="$(docker run --rm --user 65532:65532 --mount "type=volume,src=${PG_VOLUME},dst=/run/manyforge-pgdata,readonly,volume-subpath=statfs-probe" "$BASE_IMAGE" sh -c 'test ! -e /run/manyforge-pgdata/PG_VERSION && test -z "$(ls -A /run/manyforge-pgdata)" && echo isolated')"
[ "$probe_listing" = isolated ] && pass "the uid 65532 probe remains stable after PostgreSQL restart" || fail "the probe changed during PostgreSQL restart" "$probe_listing"
expect_refused "the admin is refused over the network, through the gate" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  client "$TENANTDB_NET" 10.250.47.4 mf_admin "$PASSWORD" postgres 10.250.47.2 "SELECT 1"
expect_refused "the postgres superuser is refused over the network, through the gate" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  client "$TENANTDB_NET" 10.250.47.4 postgres "$PASSWORD" postgres 10.250.47.2 "SELECT 1"
expect_refused "a wrong admin password is refused over the socket" 'password authentication failed' \
  docker run --rm --user 65532:65532 -v "${SOCKET_VOLUME}:/run/manyforge-pg:ro" -e PGPASSWORD=wrong "$BASE_IMAGE" psql -X -At -h /run/manyforge-pg -U mf_admin -d postgres -c "SELECT 1"

echo "== provisioning tenants by hand (what the provisioner does, in plain SQL)"
HEX1="$(openssl rand -hex 16)"; HEX2="$(openssl rand -hex 16)"
T1="mfp_${HEX1}"; T2="mfp_${HEX2}"; T1PV="mfp_${HEX1}_pv"
P1="$(openssl rand -hex 16)"; P2="$(openssl rand -hex 16)"; P1PV="$(openssl rand -hex 16)"
make_tenant() { # name password
  admin_sql "CREATE ROLE \"$1\" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 5 PASSWORD '$2'" >/dev/null
  admin_sql "GRANT \"$1\" TO mf_admin WITH INHERIT FALSE, SET TRUE" >/dev/null
  admin_sql "CREATE DATABASE \"$1\" OWNER \"$1\" TEMPLATE template0 ENCODING 'UTF8'" >/dev/null
  admin_sql "SET ROLE \"$1\"; REVOKE ALL ON DATABASE \"$1\" FROM PUBLIC; GRANT CONNECT ON DATABASE \"$1\" TO mf_admin; RESET ROLE" >/dev/null
  admin_sql "REVOKE \"$1\" FROM mf_admin" >/dev/null
}
make_tenant "$T1" "$P1"; make_tenant "$T2" "$P2"; make_tenant "$T1PV" "$P1PV"
pass "three tenant roles and databases created"
docker exec "${PROJECT}-postgres-1" psql -X -q -v ON_ERROR_STOP=1 -h /run/manyforge-pg -U postgres -d postgres \
  -c "REVOKE CONNECT ON DATABASE \"$T1\" FROM PUBLIC, mf_admin"
expect_refused "mf_admin has no CONNECT to the tenant database" 'permission denied for database' \
  docker run --rm --user 65532:65532 -v "${SOCKET_VOLUME}:/run/manyforge-pg:ro" -e PGPASSWORD="$PASSWORD" "$BASE_IMAGE" \
    psql -X -At -h /run/manyforge-pg -U mf_admin -d "$T1" -c "SELECT 1"
[ "$(admin_value "SELECT (pg_database_size('$T1') > 0)::text")" = true ] && pass "quota measurement uses pg_read_all_stats without CONNECT to the tenant database" || fail "admin quota measurement without CONNECT"

echo "== the pg_hba matrix, from a client on the tenant network (the gate is the only way in)"
expect_ok "a tenant reaches its own database through the gate" \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" "$T1" 10.250.47.2 "SELECT current_user, current_database(), inet_server_addr()"
expect_ok "the preview role reaches its own (preview) database" \
  client "$TENANTDB_NET" 10.250.47.4 "$T1PV" "$P1PV" "$T1PV" 10.250.47.2 "SELECT current_database()"
expect_refused "a tenant is refused another tenant's database (sameuser)" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" "$T2" 10.250.47.2 "SELECT 1"
expect_refused "a tenant is refused its own preview database (sameuser)" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" "$T1PV" 10.250.47.2 "SELECT 1"
expect_refused "a tenant is refused the postgres database" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" postgres 10.250.47.2 "SELECT 1"
expect_refused "a tenant is refused template1" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" template1 10.250.47.2 "SELECT 1"
expect_refused "a wrong tenant password is refused" 'password authentication failed' \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" wrong "$T1" 10.250.47.2 "SELECT 1"
expect_refused "a role of the wrong shape is refused even in a database of its own name" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  client "$TENANTDB_NET" 10.250.47.4 mf_admin "$PASSWORD" "$T1" 10.250.47.2 "SELECT 1"

echo "== a tenant in its own database"
expect_ok "the tenant can create tables in its database" \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" "$T1" 10.250.47.2 "CREATE TABLE t (x int); INSERT INTO t VALUES (1); SELECT count(*) FROM t"
expect_refused "the tenant cannot create a role" 'permission denied' \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" "$T1" 10.250.47.2 "CREATE ROLE x"
expect_refused "the tenant cannot read other roles' password hashes" 'permission denied' \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" "$T1" 10.250.47.2 "SELECT rolpassword FROM pg_authid"
expect_refused "the tenant cannot lift temp_file_limit (superuser-only parameter)" 'permission denied' \
  client "$TENANTDB_NET" 10.250.47.4 "$T1" "$P1" "$T1" 10.250.47.2 "SET temp_file_limit = -1"

echo "== reachability"
docker run -d --name "${PROJECT}-client" --network "$TENANTDB_NET" --ip 10.250.47.5 "$BASE_IMAGE" tail -f /dev/null >/dev/null
if docker exec "${PROJECT}-client" timeout 4 bash -c 'exec 3<>/dev/tcp/10.250.47.11/5432' 2>/dev/null; then fail "PostgreSQL is not reachable from the tenant network"; else pass "PostgreSQL is not reachable from the tenant network (only the gate is)"; fi
docker run -d --name "${PROJECT}-rogue" --network "$PG_NET" --ip 10.250.47.12 "$BASE_IMAGE" tail -f /dev/null >/dev/null
expect_refused "a tenant role is refused from any address but the gate's (a second container on the server network)" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  docker exec -e PGPASSWORD="$P1" -e PGCONNECT_TIMEOUT=4 "${PROJECT}-rogue" psql -X -At -h 10.250.47.11 -U "$T1" -d "$T1" -c "SELECT 1"
if docker exec "${PROJECT}-rogue" timeout 4 bash -c 'exec 3<>/dev/tcp/10.250.47.2/5432' 2>/dev/null; then fail "the gate is not reachable from the server network"; else pass "the gate is not reachable from the server network"; fi

echo "== the gate's ceiling: 20 simultaneous tenant connections asked for (4 roles x 5) occupy exactly 16 server slots"
CEILING_HEX=(); CEILING_PW=()
for i in 1 2 3 4; do
  hex="$(openssl rand -hex 16)"; pw="$(openssl rand -hex 16)"
  CEILING_HEX+=("mfp_${hex}"); CEILING_PW+=("$pw")
  make_tenant "mfp_${hex}" "$pw"
done
# Each holder connects, takes its own session-level advisory lock (so the backend is occupied by a real server-side
# lock, not merely idle), announces one line on a shared FIFO, then blocks forever on stdin. Readiness is the blocking
# read of the 16th line; there is no polling, no sleep and no pg_sleep anywhere.
docker exec "${PROJECT}-client" sh -c 'rm -f /tmp/mf-hold.sh /tmp/mf-ready && mkfifo /tmp/mf-ready'
docker exec -i "${PROJECT}-client" sh -c 'cat > /tmp/mf-hold.sh && chmod 0755 /tmp/mf-hold.sh' <<'HOLD'
#!/bin/sh
set -eu
{
  printf '%s\n' "SELECT pg_advisory_lock(hashtext(current_user || ':' || pg_backend_pid())::bigint);"
  printf '%s\n' '\o /tmp/mf-ready'
  printf '%s\n' "SELECT 'locked';"
  printf '%s\n' '\o'
  exec tail -f /dev/null
} | exec psql -X -q -At
HOLD
for i in 0 1 2 3; do
  for _ in 1 2 3 4 5; do
    docker exec -d -e PGPASSWORD="${CEILING_PW[$i]}" -e PGHOST=10.250.47.2 -e PGCONNECT_TIMEOUT=30 \
      -e PGUSER="${CEILING_HEX[$i]}" -e PGDATABASE="${CEILING_HEX[$i]}" \
      "${PROJECT}-client" sh -c 'exec /tmp/mf-hold.sh' >/dev/null 2>&1
  done
done
# The four extra contenders queue at the gate (10 s queue); they have not been refused when the 16th line arrives.
if timeout 60 docker exec "${PROJECT}-client" head -n 16 /tmp/mf-ready >/dev/null; then
  pass "the 16th of 20 simultaneous contenders acquired a server slot"
else
  fail "fewer than 16 contenders reached PostgreSQL" "the blocking readiness bound expired"
fi
active="$(tenant_backends)"
contenders="$(client_psqls)"
[ "$active" = 16 ] && pass "exactly 16 tenant backends hold the gate's slots" || fail "the gate's connection cap" "active=$active"
[ "$contenders" = 20 ] && pass "all 20 contender sessions are alive (16 admitted, 4 queued)" || fail "the contender count" "contenders=$contenders"
holds="$(admin_value "SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND a.usename ~ '^mfp_[0-9a-f]{32}(_pv)?\$'")"
[ "$holds" = 16 ] && pass "each of the 16 backends holds its own server-side advisory lock" || fail "the 16 slots are not independently held" "locks=$holds"
# End the client sessions: the sockets close, and the server-side timeout waits for any backend that is still
# winding down instead of the script waiting a fixed time for it.
docker exec "${PROJECT}-client" pkill -TERM -x psql >/dev/null 2>&1 || true
admin_sql "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE usename ~ '^mfp_[0-9a-f]{32}(_pv)?\$'" >/dev/null
active="$(tenant_backends)"
[ "$active" = 0 ] && pass "releasing the contenders returns every gate slot" || fail "tenant backends remain after release" "$active backends"

echo "== auth stays optional: an empty password leaves PostgreSQL off and builds no URL"
out="$(MF_PG_ADMIN_PASSWORD= docker compose -p "${PROJECT}x" -f docker-compose.coolify.yml config 2>/dev/null | grep 'MANYFORGE_AUTH_DATABASE_URL')"
[ "$out" = '      MANYFORGE_AUTH_DATABASE_URL: ""' ] && pass "the auth URL is empty without the password" || fail "empty password builds an empty auth URL" "$out"
# The disabled topology reuses the same fixed subnets, so the enabled stack (and its networks) must be gone first.
docker rm -f "${PROJECT}-client" "${PROJECT}-rogue" >/dev/null 2>&1 || true
compose down --remove-orphans >/dev/null
off_up="$(compose_off up -d --wait --wait-timeout 90 postgres 2>&1)"
if echo "$off_up" | grep -Eq 'Pulling manyforge-postgres|manyforge-postgres.*pull'; then fail "the disabled topology pulled the shared image instead of reusing the local build" "$(echo "$off_up" | grep -E 'Pulling|pull' | head -2)"; else pass "the disabled topology reuses the locally built image without pulling"; fi
docker exec "${OFF_PROJECT}-postgres-1" test -e /tmp/mf-disabled && pass "with an empty password PostgreSQL idles without a cluster" || fail "empty password idles"
OFF_INIT="${OFF_PROJECT}-postgres-volume-init-1"
off_init_exit="$(docker inspect -f '{{.State.ExitCode}}' "$OFF_INIT" 2>/dev/null || echo missing)"
off_init_env="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$OFF_INIT" 2>/dev/null || true)"
[ "$off_init_exit" = 0 ] && pass "the disabled volume initializer completed successfully" || fail "the disabled volume initializer did not exit 0" "$off_init_exit"
if echo "$off_init_env" | grep -Eq "^(MF_PG_ADMIN_PASSWORD|MF_SMOKE_CANARY|MANYFORGE_)"; then fail "the disabled volume initializer inherited a Coolify variable" "$(echo "$off_init_env" | cut -d= -f1 | tr '\n' ' ')"; else pass "the disabled volume initializer environment is scrubbed"; fi
OFF_VOLUME="${OFF_PROJECT}_manyforge-pg"
no_cluster="$(docker run --rm --mount "type=volume,src=${OFF_VOLUME},dst=/data-pgdata,readonly" --entrypoint /bin/sh "$BASE_IMAGE" -c 'test ! -e /data-pgdata/PG_VERSION && test -d /data-pgdata/statfs-probe && echo no-cluster')"
[ "$no_cluster" = no-cluster ] && pass "the disabled initializer created the probe and no cluster" || fail "the disabled volume has an unexpected layout" "$no_cluster"
probe_listing="$(docker run --rm --user 65532:65532 --mount "type=volume,src=${OFF_VOLUME},dst=/run/manyforge-pgdata,readonly,volume-subpath=statfs-probe" "$BASE_IMAGE" sh -c 'test ! -e /run/manyforge-pgdata/PG_VERSION && test -z "$(ls -A /run/manyforge-pgdata)" && echo isolated')"
[ "$probe_listing" = isolated ] && pass "the stable uid 65532 probe exists when PostgreSQL is disabled" || fail "disabled topology has no usable probe" "$probe_listing"

echo
if [ "$FAILURES" -eq 0 ]; then echo "smoke test passed: $CHECKS checks"; else echo "smoke test FAILED: $FAILURES of $CHECKS checks" >&2; exit 1; fi
