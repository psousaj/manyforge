#!/usr/bin/env bash
# Local Docker smoke test of the platform PostgreSQL, its gate and the pg_hba matrix (ADR 0014, docs/deploy-docker.md).
#
# Brings up two of the three services of docker-compose.coolify.yml with the real networks and addresses (postgres and pg-gate: the
# manyforge service itself needs /dev/kvm and a full configuration, and is stood in for by a throwaway container that mounts the socket
# volume read-only as uid 65532, exactly as the real one does), then, from client containers on the two internal networks, checks:
#   - the admin is reachable over the unix socket and never over the network;
#   - a tenant role reaches its own database through the gate and nothing else (not another tenant's, not postgres, not template1);
#   - nobody reaches PostgreSQL directly from the tenant network, and a tenant role is refused from any address but the gate's;
#   - the gate lets at most 16 tenant connections through at once;
#   - an empty MF_PG_ADMIN_PASSWORD leaves PostgreSQL off (auth stays optional).
# Needs: docker with compose v2, openssl. Takes about a minute. Removes everything it created, also on failure.
#
#   scripts/smoke-pg-gate.sh
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PROJECT="mfpgsmoke$(openssl rand -hex 3)"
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

compose() { MF_PG_ADMIN_PASSWORD="$PASSWORD" docker compose -p "$PROJECT" -f docker-compose.coolify.yml "$@"; }
cleanup() {
  local code=$?
  docker rm -f "${PROJECT}-client" "${PROJECT}-rogue" "${PROJECT}-off" >/dev/null 2>&1 || true
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  docker network rm "${PROJECT}-off_default" >/dev/null 2>&1 || true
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
compose up -d --build postgres pg-gate >/dev/null
for _ in $(seq 1 60); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "${PROJECT}-postgres-1" 2>/dev/null)" = healthy ] && break
  sleep 2
done
[ "$(docker inspect -f '{{.State.Health.Status}}' "${PROJECT}-postgres-1")" = healthy ] || { echo "postgres did not become healthy" >&2; docker logs "${PROJECT}-postgres-1" 2>&1 | tail -20 >&2; exit 1; }
[ "$(docker inspect -f '{{.State.Health.Status}}' "${PROJECT}-pg-gate-1")" = healthy ] || { echo "pg-gate is not healthy" >&2; docker logs "${PROJECT}-pg-gate-1" 2>&1 | tail -20 >&2; exit 1; }
pass "postgres and pg-gate are healthy"

echo "== the server's own posture"
env_dump="$(docker exec "${PROJECT}-postgres-1" sh -c 'tr "\0" "\n" </proc/1/environ')"
if echo "$env_dump" | grep -Eq "^(MF_PG_ADMIN_PASSWORD|MF_SMOKE_CANARY|MANYFORGE_)"; then fail "the postgres process has a forbidden environment variable" "$(echo "$env_dump" | cut -d= -f1 | tr '\n' ' ')"; else pass "postgres environment is scrubbed"; fi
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
docker run -d --name "${PROJECT}-client" --network "$TENANTDB_NET" --ip 10.250.47.5 "$BASE_IMAGE" sleep 600 >/dev/null
if docker exec "${PROJECT}-client" timeout 4 bash -c 'exec 3<>/dev/tcp/10.250.47.11/5432' 2>/dev/null; then fail "PostgreSQL is not reachable from the tenant network"; else pass "PostgreSQL is not reachable from the tenant network (only the gate is)"; fi
docker run -d --name "${PROJECT}-rogue" --network "$PG_NET" --ip 10.250.47.12 "$BASE_IMAGE" sleep 600 >/dev/null
expect_refused "a tenant role is refused from any address but the gate's (a second container on the server network)" 'pg_hba.conf rejects|no pg_hba.conf entry' \
  docker exec -e PGPASSWORD="$P1" -e PGCONNECT_TIMEOUT=4 "${PROJECT}-rogue" psql -X -At -h 10.250.47.11 -U "$T1" -d "$T1" -c "SELECT 1"
if docker exec "${PROJECT}-rogue" timeout 4 bash -c 'exec 3<>/dev/tcp/10.250.47.2/5432' 2>/dev/null; then fail "the gate is not reachable from the server network"; else pass "the gate is not reachable from the server network"; fi

echo "== the gate's ceiling: 20 tenant connections asked for (4 roles x 5), at most 16 reach PostgreSQL"
CEILING_HEX=(); CEILING_PW=()
for i in 1 2 3 4; do
  hex="$(openssl rand -hex 16)"; pw="$(openssl rand -hex 16)"
  CEILING_HEX+=("mfp_${hex}"); CEILING_PW+=("$pw")
  make_tenant "mfp_${hex}" "$pw"
done
for i in 0 1 2 3; do
  for _ in 1 2 3 4 5; do
    docker exec -d -e PGPASSWORD="${CEILING_PW[$i]}" -e PGCONNECT_TIMEOUT=30 "${PROJECT}-client" \
      psql -X -At -h 10.250.47.2 -U "${CEILING_HEX[$i]}" -d "${CEILING_HEX[$i]}" -c "SELECT pg_sleep(13)" >/dev/null
  done
done
sleep 5
active="$(admin_value "SELECT count(*) FROM pg_stat_activity WHERE usename ~ '^mfp_[0-9a-f]{32}(_pv)?\$'")"
if [ "$active" -ge 1 ] && [ "$active" -le 16 ]; then pass "$active tenant backends while 20 were asked for (cap 16)"; else fail "the gate's connection cap" "$active tenant backends"; fi
sleep 11 # the queued ones time out (queue 10 s), the running ones finish

echo "== auth stays optional: an empty password leaves PostgreSQL off and builds no URL"
out="$(MF_PG_ADMIN_PASSWORD= docker compose -p "${PROJECT}x" -f docker-compose.coolify.yml config 2>/dev/null | grep 'MANYFORGE_AUTH_DATABASE_URL')"
[ "$out" = '      MANYFORGE_AUTH_DATABASE_URL: ""' ] && pass "the auth URL is empty without the password" || fail "empty password builds an empty auth URL" "$out"
docker network create "${PROJECT}-off_default" >/dev/null
docker run -d --name "${PROJECT}-off" --network "${PROJECT}-off_default" --user 999:999 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=16m \
  --health-cmd '/usr/bin/env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin sh -c "test -e /tmp/mf-disabled || exec pg_isready -q -h /run/manyforge-pg"' --health-interval 2s -e MF_PG_ADMIN_PASSWORD= \
  "$(compose images -q postgres 2>/dev/null | head -1)" >/dev/null
sleep 5
[ "$(docker inspect -f '{{.State.Running}}' "${PROJECT}-off")" = true ] && docker exec "${PROJECT}-off" test -e /tmp/mf-disabled && pass "with an empty password the container idles (no cluster, no restart loop)" || fail "empty password idles"

echo
if [ "$FAILURES" -eq 0 ]; then echo "smoke test passed: $CHECKS checks"; else echo "smoke test FAILED: $FAILURES of $CHECKS checks" >&2; exit 1; fi
