#!/usr/bin/env bash
# Operator-run app-database acceptance against real PostgreSQL and KVM, beside (never in) production.
# Run as uid/gid 1000 with Docker access and KVM access. See the final comments for packaging.
set -Eeuo pipefail
umask 077

readonly ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
readonly SCRIPT_DIR="$ROOT/scripts/appdb-host-validation"
readonly DISK_ROOT=/srv/manyforge
readonly MIN_AVAILABLE_MIB=600
readonly TENANT_SUBNET="${MF_TEST_TENANT_SUBNET:-10.250.49.0/29}"
readonly PG_SUBNET="${MF_TEST_PG_SUBNET:-10.250.49.8/29}"

fail() { echo "appdb-host-validation: $*" >&2; exit 2; }
for tool in docker python3 openssl curl tar ip mountpoint realpath stat df bun sudo timeout; do
  command -v "$tool" >/dev/null 2>&1 || fail "missing required tool: $tool"
done
[[ $EUID -ne 0 && "$(id -u)" == 1000 ]] || fail "run as uid 1000, not root"
[[ "$(id -g)" == 1000 ]] || fail "run with primary gid 1000"
id -nG | tr ' ' '\n' | grep -qx docker || fail "uid 1000 must have Docker access"
[[ -c /dev/kvm && -r /dev/kvm && -w /dev/kvm ]] || fail "/dev/kvm must be accessible"
[[ -d "$DISK_ROOT" && ! -L "$DISK_ROOT" ]] || fail "$DISK_ROOT must be a real directory"
mountpoint -q "$DISK_ROOT" || fail "$DISK_ROOT must be its own mounted test disk"
[[ "$(stat -c '%u:%g:%a' "$DISK_ROOT")" == "0:0:755" ]] || fail "$DISK_ROOT must remain root:root 0755"
[[ "$(stat -c '%d' "$DISK_ROOT")" != "$(stat -c '%d' /)" ]] || fail "$DISK_ROOT must be on a separate disk"
[[ "$(awk '/^MemAvailable:/ {print int($2/1024); exit}' /proc/meminfo)" -ge "$MIN_AVAILABLE_MIB" ]] ||
  fail "MemAvailable must be at least ${MIN_AVAILABLE_MIB} MiB"

readonly ADDRESSES="$(
  python3 - "$TENANT_SUBNET" "$PG_SUBNET" <<'PY'
import ipaddress, json, subprocess, sys
tenant, pg = map(lambda s: ipaddress.ip_network(s, strict=True), sys.argv[1:])
if tenant.version != 4 or pg.version != 4 or tenant.prefixlen != 29 or pg.prefixlen != 29 or tenant.overlaps(pg):
    raise SystemExit("test network pair must be two distinct IPv4 /29 subnets")
ids = subprocess.check_output(["docker", "network", "ls", "-q"], text=True).split()
networks = json.loads(subprocess.check_output(["docker", "network", "inspect", *ids], text=True)) if ids else []
for network in networks:
    for item in (network.get("IPAM", {}).get("Config") or []):
        subnet = item.get("Subnet")
        if subnet:
            candidate = ipaddress.ip_network(subnet, strict=False)
            if candidate.version == 4 and any(candidate.overlaps(n) for n in (tenant, pg)):
                raise SystemExit("test subnet overlaps an existing Docker network")
routes = json.loads(subprocess.check_output(["ip", "-j", "route", "show"], text=True))
for route in routes:
    dst = route.get("dst")
    if dst and dst != "default":
        candidate = ipaddress.ip_network(dst, strict=False)
        if candidate.version == 4 and any(candidate.overlaps(n) for n in (tenant, pg)):
            raise SystemExit("test subnet overlaps a host route")
def host(net, offset):
    return str(net.network_address + offset)
print(json.dumps({
  "tenant": str(tenant), "pg": str(pg),
  "gate_tenant": host(tenant, 2), "manyforge": host(tenant, 3),
  "gate_pg": host(pg, 2), "postgres": host(pg, 3),
}))
PY
)" || fail "subnet pair is occupied or invalid; refusing before creating resources"

readonly PROJECT="mfappdb$(openssl rand -hex 6)"
for owned in "${PROJECT}-manyforge-1" "${PROJECT}-postgres-1" "${PROJECT}-postgres-volume-init-1" \
  "${PROJECT}-pg-gate-1" "${PROJECT}-tenantdb" "${PROJECT}-pg"; do
  docker ps -aq --filter "name=^/${owned}$" | grep -q . && fail "random disposable resource name is already occupied"
  docker network inspect "$owned" >/dev/null 2>&1 && fail "random disposable resource name is already occupied"
done
docker image inspect "manyforge-appdb-validation:$PROJECT" >/dev/null 2>&1 && fail "random image tag is occupied"
docker image inspect "manyforge-postgres-appdb-validation:$PROJECT" >/dev/null 2>&1 && fail "random image tag is occupied"
docker image inspect "manyforge-pg-gate-appdb-validation:$PROJECT" >/dev/null 2>&1 && fail "random image tag is occupied"
for owned in "${PROJECT}_manyforge-data" "${PROJECT}_manyforge-pg" "${PROJECT}_manyforge-pg-socket"; do
  docker volume inspect "$owned" >/dev/null 2>&1 && fail "random disposable volume name is occupied"
done
readonly RUN_DIR="$(sudo -n sh -c '
  set -eu
  root=/srv/manyforge
  mountpoint -q "$root"
  test "$(stat -c "%u:%g:%a" "$root")" = 0:0:755
  test "$(stat -c "%d" "$root")" != "$(stat -c "%d" /)"
  d=$(mktemp -d "$root/appdb-host-validation.XXXXXXXX")
  if ! chown 1000:1000 "$d" || ! chmod 0700 "$d"; then rmdir "$d"; exit 1; fi
  test "$(stat -c "%u:%g:%a" "$d")" = 1000:1000:700
  printf "%s\n" "$d"
')" || fail "could not create a private child under $DISK_ROOT with sudo"
[[ "$RUN_DIR" =~ ^/srv/manyforge/appdb-host-validation\.[A-Za-z0-9]+$ ]] ||
  fail "sudo returned an unexpected run directory"
readonly EVIDENCE="$RUN_DIR/evidence.jsonl"
readonly EVIDENCE_OUT="$PWD/appdb-host-validation-${PROJECT}.jsonl"
[[ ! -e "$EVIDENCE_OUT" ]] || fail "evidence destination already exists: $EVIDENCE_OUT"
touch "$EVIDENCE"
chmod 0600 "$EVIDENCE"

cat >"$RUN_DIR/worker.sh" <<'WORKER'
#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
ROOT=$1 SCRIPT_DIR=$2 RUN_DIR=$3 PROJECT=$4 ADDRESSES=$5 TENANT_SUBNET=$6 PG_SUBNET=$7 EVIDENCE_OUT=$8
# Report where an unexpected failure happened (line and command text only; the command text holds variable names, not values).
trap 'echo "appdb-host-validation: unexpected failure at worker line $LINENO: ${BASH_COMMAND%% *}" >&2' ERR
readonly DISK_ROOT=/srv/manyforge
readonly COMPOSE_FILE="$RUN_DIR/compose.yml"
readonly OVERRIDE="$RUN_DIR/override.yml"
readonly SOURCE="$RUN_DIR/source"
readonly WORK="$RUN_DIR/private"
readonly EVIDENCE="$RUN_DIR/evidence.jsonl"
mkdir -m 0700 "$WORK" "$SOURCE"
readonly IMAGE="manyforge-appdb-validation:$PROJECT"
readonly PG_IMAGE="manyforge-postgres-appdb-validation:$PROJECT"
readonly GATE_IMAGE="manyforge-pg-gate-appdb-validation:$PROJECT"
readonly HOST_PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')"
readonly PASSWORD="$(openssl rand -hex 24)"
readonly AUTH_KEY="$(openssl rand -hex 32)"
readonly SECRETS_KEY="$(openssl rand -hex 32)"
readonly PREVIEW_SECRET="$(openssl rand -hex 32)"
readonly FIXTURE_TOKEN="$(openssl rand -hex 32)"
readonly CANARY="$(openssl rand -hex 24)"
readonly SITE_BASE=appdb-validation.invalid
readonly API_HOST=management.appdb-validation.invalid
readonly KVM_GID="$(stat -c '%g' /dev/kvm)"
readonly HOST_EXCLUDE_ADDRESSES="${MF_HOST_EXCLUDE_ADDRESSES:?set MF_HOST_EXCLUDE_ADDRESSES to every host address tenants must not reach}"
python3 - "$HOST_EXCLUDE_ADDRESSES" <<'PY' || fail "MF_HOST_EXCLUDE_ADDRESSES must be a comma-separated list of literal IP addresses"
import ipaddress,sys
values=sys.argv[1].split(",")
if not values or any(not item.strip() for item in values):
    raise SystemExit(1)
for item in values:
    ipaddress.ip_address(item.strip())
PY

printf '{"phase":"start","project":"%s","status":"running","time":"%s"}\n' "$PROJECT" "$(date -u +%FT%TZ)" >>"$EVIDENCE"
python3 - "$EVIDENCE" "$ADDRESSES" "$TENANT_SUBNET" "$PG_SUBNET" <<'PY'
import datetime,json,sys
addresses=json.loads(sys.argv[2])
record={"phase":"isolation-preflight","status":"passed","tenant_subnet":sys.argv[3],
        "postgres_subnet":sys.argv[4],"gate_tenant":addresses["gate_tenant"],
        "gate_postgres":addresses["gate_pg"],"postgres":addresses["postgres"],
        "memory_floor_mib":600,"time":datetime.datetime.now(datetime.timezone.utc).isoformat()}
with open(sys.argv[1],"a",encoding="utf-8") as f:f.write(json.dumps(record,separators=(",",":"))+"\n")
PY
python3 - "$SOURCE" "$ROOT" "$TENANT_SUBNET" "$PG_SUBNET" "$ADDRESSES" <<'PY'
import json, pathlib, shutil, sys
dest, root, tenant, pg, addresses = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3], sys.argv[4], json.loads(sys.argv[5])
shutil.copytree(root, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns(
    ".git", "node_modules", ".cache", ".turbo", ".env", ".env.*", ".npmrc",
    # Note: no bare "secrets" pattern; packages/secrets is a source workspace the build needs.
    "*.pem", "*.key", ".secrets",
))
mapping = {
  "10.250.47.0/29": tenant,
  "10.250.47.8/29": pg,
  "10.250.47.2": addresses["gate_tenant"],
  "10.250.47.3": addresses["manyforge"],
  "10.250.47.10": addresses["gate_pg"],
  "10.250.47.11": addresses["postgres"],
}
for name in ("docker-compose.coolify.yml", "deploy/postgres/pg_hba.conf",
             "deploy/postgres/postgresql.conf", "deploy/pg-gate/haproxy.cfg"):
    path = dest / name
    text = path.read_text()
    for old, new in mapping.items():
        text = text.replace(old, new)
    path.write_text(text)
for name in ("docker-compose.coolify.yml", "deploy/postgres/pg_hba.conf",
             "deploy/postgres/postgresql.conf", "deploy/pg-gate/haproxy.cfg"):
    text=(dest/name).read_text()
    if any(old in text for old in ("10.250.47.0/29","10.250.47.8/29","10.250.47.2","10.250.47.3","10.250.47.10","10.250.47.11")):
        raise SystemExit("a production network address remained in the disposable build context")
for expected in (tenant, pg, *addresses.values()):
    files="\n".join((dest/name).read_text() for name in (
      "docker-compose.coolify.yml","deploy/postgres/pg_hba.conf",
      "deploy/postgres/postgresql.conf","deploy/pg-gate/haproxy.cfg"))
    if expected not in files:
        raise SystemExit("a disposable subnet or fixed address was not rendered")
PY

export MANYFORGE_MODE=artifact-hosting MANYFORGE_HOST_LAYOUT=flat MANYFORGE_BASE_DOMAIN="$SITE_BASE"
export MANYFORGE_MANAGEMENT_HOST="$API_HOST" MANYFORGE_PREVIEW_SECRET="$PREVIEW_SECRET"
export MANYFORGE_OPERATOR_PASSWORD= MANYFORGE_OPERATOR_PASSWORD_HASH= MANYFORGE_TRUSTED_PROXIES=
export MANYFORGE_BLOB_STORE= MANYFORGE_S3_ENDPOINT= MANYFORGE_S3_BUCKET= MANYFORGE_S3_ACCESS_KEY_ID=
export MANYFORGE_S3_SECRET_ACCESS_KEY= MANYFORGE_BLOB_CACHE_BYTES=
export MANYFORGE_DOMAIN_PROVIDER= MANYFORGE_DOMAIN_CNAME_TARGET= MANYFORGE_CF_ZONE_ID=
export MANYFORGE_CF_ZONE_NAME= MANYFORGE_CF_API_TOKEN=
export MANYFORGE_AUTH_KEY="$AUTH_KEY" MANYFORGE_SECRETS_KEY="$SECRETS_KEY"
export MANYFORGE_APP_DATABASE_ADDRESS="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["gate_tenant"])' "$ADDRESSES")"
export MANYFORGE_RUNTIME_JAILER=off MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES="$HOST_EXCLUDE_ADDRESSES"
export MANYFORGE_RUNTIME_MAX_INSTANCES=2 MANYFORGE_RUNTIME_MAX_MEMORY_MIB=512
export MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB=600 MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB=3072
export MANYFORGE_RUNTIME_MAX_REQUEST_BYTES=1048576 CONTAINER_MEMORY_LIMIT=1100m KVM_GID
export MF_PG_ADMIN_PASSWORD="$PASSWORD" MF_SMOKE_CANARY="$CANARY"
export MF_VALIDATION_TOKEN="$FIXTURE_TOKEN"

cat >"$OVERRIDE" <<YAML
services:
  manyforge:
    image: $IMAGE
    mem_limit: 1100m
    ports: !override ["127.0.0.1:$HOST_PORT:8080"]
    environment:
      MANYFORGE_OPERATOR_PASSWORD: !reset null
      MANYFORGE_OPERATOR_PASSWORD_HASH: !reset null
  postgres:
    image: $PG_IMAGE
  postgres-volume-init:
    image: $PG_IMAGE
  pg-gate:
    image: $GATE_IMAGE
networks:
  mf-tenantdb:
    name: ${PROJECT}-tenantdb
  mf-pg:
    name: ${PROJECT}-pg
volumes:
  manyforge-data:
    driver: local
    driver_opts: {type: none, o: bind, device: $RUN_DIR/manyforge-data}
  manyforge-pg:
    driver: local
    driver_opts: {type: none, o: bind, device: $RUN_DIR/postgres-data}
  manyforge-pg-socket:
    driver: local
    driver_opts: {type: none, o: bind, device: $RUN_DIR/pg-socket}
YAML

mkdir "$RUN_DIR/manyforge-data" "$RUN_DIR/postgres-data" "$RUN_DIR/pg-socket"
# Set modes while we still own the directories, then hand them to the container users.
chmod 0700 "$RUN_DIR/manyforge-data" "$RUN_DIR/postgres-data"
chmod 0755 "$RUN_DIR/pg-socket"
sudo -n chown 65532:65532 "$RUN_DIR/manyforge-data"
sudo -n chown 999:999 "$RUN_DIR/postgres-data" "$RUN_DIR/pg-socket"

compose() { docker compose --project-name "$PROJECT" -f "$SOURCE/docker-compose.coolify.yml" -f "$OVERRIDE" "$@"; }
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -f "$EVIDENCE" ]]; then
    if (( status != 0 )); then record failure "$status" || true; fi
    cp "$EVIDENCE" "$EVIDENCE_OUT" 2>/dev/null || true
    chmod 0600 "$EVIDENCE_OUT" 2>/dev/null || true
  fi
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker rm -f "${PROJECT}-postgres-client" >/dev/null 2>&1 || true
  docker image rm -f "$IMAGE" "$PG_IMAGE" "$GATE_IMAGE" >/dev/null 2>&1 || true
  if [[ "$RUN_DIR" =~ ^/srv/manyforge/appdb-host-validation\.[A-Za-z0-9]+$ ]] &&
     [[ "$(realpath -e "$RUN_DIR" 2>/dev/null || true)" == "$RUN_DIR" ]] &&
     [[ "$(dirname "$RUN_DIR")" == "$DISK_ROOT" ]]; then
    sudo -n rm -rf -- "$RUN_DIR"
  else
    echo "cleanup refused unexpected path: $RUN_DIR" >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() { echo "appdb-host-validation: $*" >&2; exit 1; }
record() {
  python3 - "$EVIDENCE" "$1" "$2" <<'PY'
import datetime,json,sys
with open(sys.argv[1],"a",encoding="utf-8") as f:
  f.write(json.dumps({"phase":sys.argv[2],"status":sys.argv[3],"time":datetime.datetime.now(datetime.timezone.utc).isoformat()},separators=(",",":"))+"\n")
PY
}
python3 - "$EVIDENCE" "$(docker version --format '{{.Server.Version}}')" \
  "$(docker compose version --short)" "$(bun --version)" "$(uname -r)" <<'PY'
import datetime,json,sys
record={"phase":"versions","status":"observed","docker_server":sys.argv[2],
        "docker_compose":sys.argv[3],"bun":sys.argv[4],"kernel":sys.argv[5],
        "postgres_base":"postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9",
        "haproxy_base":"haproxy@sha256:f57d0d97e37be7c1bcf031663f64afab16dbb1dcd55f76085451c3904d8e5bc4",
        "time":datetime.datetime.now(datetime.timezone.utc).isoformat()}
with open(sys.argv[1],"a",encoding="utf-8") as f:f.write(json.dumps(record,separators=(",",":"))+"\n")
PY
compose config >"$WORK/rendered-compose.yml" 2>"$WORK/config.err" || fail "Compose rendering failed"
compose config --format json 2>/dev/null | python3 -c '
import json,sys
want=sys.argv[1]
published=[]
for name,svc in json.load(sys.stdin)["services"].items():
    for p in svc.get("ports") or []:
        published.append((name,str(p.get("host_ip")),str(p.get("published"))))
ok = published==[("manyforge","127.0.0.1",want)]
print("published ports:", published, file=sys.stderr)
raise SystemExit(0 if ok else 1)
' "$HOST_PORT" || fail "rendered Compose publishes a port other than the harness loopback port; refusing to start"
docker compose --project-name "$PROJECT" -f "$SOURCE/docker-compose.coolify.yml" -f "$OVERRIDE" build manyforge postgres-volume-init pg-gate \
  >"$WORK/build.log" 2>&1 || {
    # Builds receive only source; show a tail with secret-looking tokens masked.
    tail -n 30 "$WORK/build.log" | sed -E 's/(password|token|secret|key)[^[:space:]]*/\1=<masked>/Ig' >&2
    fail "disposable image build failed"
  }
record build pass
compose up --pull never -d --wait --wait-timeout 240 >"$WORK/up.log" 2>&1 || {
  {
    echo "--- compose ps"; compose ps -a --format '{{.Service}} {{.State}} {{.Health}} {{.ExitCode}}' 2>&1
    echo "--- up.log"; tail -n 15 "$WORK/up.log"
    for svc in manyforge postgres postgres-volume-init pg-gate; do
      echo "--- $svc logs"
      compose logs --no-color --tail 25 "$svc" 2>&1 | awk '/admin token/{print "<admin-token line omitted>"; skip=1; next} skip{skip=0; next} {print}'
    done
  } | sed -E 's/(password|token|secret|key)[=:][^[:space:]]*/\1=<masked>/Ig; s#postgres(ql)?://[^[:space:]]*#<url-masked>#g' >&2
  fail "test stack failed to become healthy"
}
record start pass
# ManyForge may start before PostgreSQL. If its startup capacity check logged "not reachable", wait for the
# background "reachable" event before provisioning (otherwise the API correctly answers 409 postgres_connections).
pg_ready_wait() {
  local snapshot result
  snapshot="$(docker logs "${PROJECT}-manyforge-1" 2>&1 | python3 -c '
import sys
state="unknown"
for line in sys.stdin:
    if "PostgreSQL is not reachable at startup" in line: state="pending"
    if "PostgreSQL is reachable and has the connections this server needs" in line: state="ready"
print(state)')"
  [[ "$snapshot" == pending ]] || return 0
  set +o pipefail
  result="$(timeout 180 docker logs --follow "${PROJECT}-manyforge-1" 2>&1 | python3 -c '
import sys
for line in sys.stdin:
    if "PostgreSQL is reachable and has the connections this server needs" in line:
        print("ready"); raise SystemExit(0)
raise SystemExit(1)')"
  set -o pipefail
  [[ "$result" == ready ]]
}

readonly MANYFORGE_CONTAINER="${PROJECT}-manyforge-1"
docker logs "$MANYFORGE_CONTAINER" >"$WORK/bootstrap.log" 2>&1 || true
ADMIN_TOKEN="$(awk '/^ManyForge admin token \(shown once, not stored; save it now\):$/{getline; print; exit}' "$WORK/bootstrap.log")"
[[ -n "$ADMIN_TOKEN" ]] || fail "bootstrap admin token was not found in the private test-container log"
printf 'Host: %s\nAuthorization: Bearer %s\n' "$API_HOST" "$ADMIN_TOKEN" >"$WORK/admin.headers"
chmod 0600 "$WORK/admin.headers"

api() {
  local method=$1 path=$2 data=${3:-} out=$4 status request_timeout=${5:-40}
  if [[ -n "$data" ]]; then
    status="$(curl -sS --max-time "$request_timeout" -o "$out" -w '%{http_code}' -X "$method" "http://127.0.0.1:$HOST_PORT$path" -H "@$WORK/admin.headers" -H 'Content-Type: application/json' --data-binary "@$data")" || return 1
  else
    status="$(curl -sS --max-time "$request_timeout" -o "$out" -w '%{http_code}' -X "$method" "http://127.0.0.1:$HOST_PORT$path" -H "@$WORK/admin.headers")" || return 1
  fi
  if [[ "$status" -ge 400 ]]; then
    # Only the fixed error code and details keys are printed (never values that could carry a credential).
    python3 - "$out" "$method" "$path" "$status" >&2 <<'PY2' || true
import json,sys
try:
    e=json.load(open(sys.argv[1])).get("error",{})
    print(f"api {sys.argv[2]} {sys.argv[3]} -> {sys.argv[4]} code={e.get('code')} details_keys={sorted((e.get('details') or {}).keys())}")
except Exception:
    print(f"api {sys.argv[2]} {sys.argv[3]} -> {sys.argv[4]} (non-JSON body)")
PY2
  fi
  printf '%s' "$status"
}
wait_runtime_ready() {
  local since=$1 expected_project=$2 expected_kind=$3 matched pipeline_status
  set +o pipefail
  matched="$(timeout 120 docker logs --follow --since "$since" "$MANYFORGE_CONTAINER" 2>&1 |
    python3 -c '
import re,sys
project,kind=sys.argv[1:]
pattern=re.compile(
    r"^manyforge-runtime: instance ready rin_[A-Za-z0-9_-]{1,36} project="
    +re.escape(project)+r" kind="+re.escape(kind)+r"$"
)
for line in sys.stdin:
    if pattern.fullmatch(line.rstrip("\r\n")):
        print("ready "+kind)
        raise SystemExit(0)
raise SystemExit(1)
' "$expected_project" "$expected_kind")"
  pipeline_status=$?
  set -o pipefail
  [[ "$pipeline_status" == 0 && "$matched" == "ready $expected_kind" ]]
}
wait_appdb_state() {
  local since=$1 expected_project=$2 expected_scope=$3 expected_state=$4 matched pipeline_status
  set +o pipefail
  matched="$(timeout 120 docker logs --follow --since "$since" "$MANYFORGE_CONTAINER" 2>&1 |
    python3 -c '
import re,sys
project,scope,state=sys.argv[1:]
pattern=re.compile(
    r"^manyforge-appdb: database "+re.escape(project)+r"/"+re.escape(scope)
    +r" state="+re.escape(state)+r"$"
)
for line in sys.stdin:
    if pattern.fullmatch(line.rstrip("\r\n")):
        print("state="+state)
        raise SystemExit(0)
raise SystemExit(1)
' "$expected_project" "$expected_scope" "$expected_state")"
  pipeline_status=$?
  set -o pipefail
  [[ "$pipeline_status" == 0 && "$matched" == "state=$expected_state" ]]
}
wait_rollout_finished() {
  local since=$1 expected_project=$2 expected_rollout=$3 matched pipeline_status
  set +o pipefail
  matched="$(timeout 120 docker logs --follow --since "$since" "$MANYFORGE_CONTAINER" 2>&1 |
    python3 -c '
import re,sys
project,rollout=sys.argv[1:]
pattern=re.compile(
    r"^manyforge-runtime: rollout "+re.escape(rollout)+r" project="+re.escape(project)
    +r" (completed|failed|abandoned)$"
)
for line in sys.stdin:
    match=pattern.fullmatch(line.rstrip("\r\n"))
    if match:
        print("rollout-finished "+match.group(1))
        raise SystemExit(0)
raise SystemExit(1)
' "$expected_project" "$expected_rollout")"
  pipeline_status=$?
  set -o pipefail
  [[ "$pipeline_status" == 0 && "$matched" =~ ^rollout-finished\ (completed|failed|abandoned)$ ]]
}
verify_guest() {
  local host=$1 path=$2 expected_database=$3 output=$4 jar=${5:-}
  local cookie_args=()
  # $jar is a private header file holding "Cookie: ..." (Secure cookies are not replayed by curl over http).
  [[ -n "$jar" ]] && cookie_args=(-H "@$jar")
  curl --fail --silent --show-error --max-time 10 -o "$output" "${cookie_args[@]}" \
    -H "Host: $host" "http://127.0.0.1:$HOST_PORT$path" || return 1
  python3 - "$output" "$expected_database" <<'PY'
import json,sys
try:
    response=json.load(open(sys.argv[1]))
except (OSError,ValueError):
    raise SystemExit(1)
raise SystemExit(0 if response.get("database")==sys.argv[2] else 1)
PY
}
json_value() { python3 -c 'import json,sys; x=json.load(open(sys.argv[1])); print(x[sys.argv[2]])' "$1" "$2"; }
new_project() {
  local out=$1 status
  status="$(api POST /v1/projects "" "$out")"
  [[ "$status" == 201 ]] || fail "project creation returned HTTP $status"
}
create_dynamic() {
  local id=$1 headers=$2 artifact="$WORK/dynamic.bin" status digest host preview_file="$WORK/preview-${id}.json"
  printf '%s\n' "$id" >/dev/null
  mkdir -p "$WORK/fixture/server" "$WORK/fixture/.manyforge"
  cp "$SCRIPT_DIR/fixture.mjs" "$WORK/fixture/source.mjs"
  cat >"$WORK/fixture/package.json" <<'JSON'
{"private":true,"type":"module","dependencies":{"elysia":"1.4.32","postgres":"3.4.7"}}
JSON
  (cd "$WORK/fixture" && bun install --no-save --ignore-scripts >/dev/null 2>&1) || fail "fixture dependency install failed"
  # Bundle postgres itself; no guest-side package install or public network is needed.
  bun build "$WORK/fixture/source.mjs" --target=bun --outfile "$WORK/fixture/server/entry.mjs" >/dev/null 2>&1 ||
    fail "fixture bundling failed"
  python3 - "$WORK/fixture/.manyforge/runtime.json" "$WORK/fixture/server/entry.mjs" "$WORK/fixture/dynamic.bin" <<'PY'
import hashlib,json,pathlib,sys
desc=pathlib.Path(sys.argv[1])
desc.write_text(json.dumps({"schema":1,"kind":"elysia","runtime":"bun-1.4.5","entry":"server/entry.mjs","port":3000,
 "health":{"path":"/healthz","timeoutSeconds":30},"env":{"required":["DATABASE_URL"],"optional":["MF_VALIDATION_TOKEN","MF_VALIDATION_PG_DIRECT"]}},separators=(",",":")))
files=[(".manyforge/runtime.json",desc.read_bytes()),("server/entry.mjs",pathlib.Path(sys.argv[2]).read_bytes())]
files.sort(key=lambda item:item[0].encode())
manifest={"version":1,"entries":[{"path":p,"size":len(b),"sha256":hashlib.sha256(b).hexdigest()} for p,b in files]}
head=json.dumps(manifest,separators=(",",":")).encode()
with open(sys.argv[3],"wb") as f:
 f.write(len(head).to_bytes(4,"big"));f.write(head)
 for _,body in files:f.write(body)
PY
  status="$(curl -sS --max-time 90 -o "$WORK/upload.json" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$HOST_PORT/v1/projects/$id/artifacts" -H "@$headers" -H 'Content-Type: application/vnd.manyforge.artifact.v1' --data-binary "@$WORK/fixture/dynamic.bin")"
  [[ "$status" == 201 || "$status" == 200 ]] || fail "dynamic fixture upload returned HTTP $status"
  digest="$(json_value "$WORK/upload.json" digest)"
  printf '{"digest":"%s","ttlSeconds":3600}\n' "$digest" >"$WORK/preview-create.json"
  status="$(api POST "/v1/projects/$id/previews" "$WORK/preview-create.json" "$preview_file")"
  [[ "$status" == 201 ]] || fail "dynamic preview creation returned HTTP $status"
  cp "$preview_file" "$WORK/preview-${id}.saved.json"
  echo "$digest"
}
project_id() { json_value "$1" id; }
headers_for() {
  printf 'Host: %s\nAuthorization: Bearer %s\n' "$API_HOST" "$2" >"$1"
  chmod 0600 "$1"
}
api_project_create() {
  local file=$1 id token
  new_project "$file"
  id="$(project_id "$file")"; token="$(json_value "$file" token)"
  printf '%s\n%s\n' "$id" "$token"
}

# Creates a preview of a digest of project A and writes the API answer to $2.
create_preview_of() {
  local digest=$1 out=$2 status
  printf '{"digest":"%s","ttlSeconds":3600}\n' "$digest" >"$WORK/preview-create.json"
  status="$(api POST "/v1/projects/$A_ID/previews" "$WORK/preview-create.json" "$out")"
  [[ "$status" == 201 ]] || fail "preview creation returned HTTP $status"
}
# Exchanges a preview's one-time access code for the gateway cookie. Sets preview_host and PREVIEW_COOKIE_HEADER.
open_preview_session() {
  local saved=$1 preview_access preview_path code_status
  api GET "/v1/projects/$A_ID/previews/$(json_value "$saved" previewId)" "" "$WORK/preview-read.json" >/dev/null ||
    fail "read-only preview status failed"
  preview_access="$(json_value "$WORK/preview-read.json" accessUrl)"
  preview_host="$(python3 - "$preview_access" <<'PY'
import sys,urllib.parse
print(urllib.parse.urlsplit(sys.argv[1]).hostname)
PY
)"
  preview_path="$(python3 - "$preview_access" <<'PY'
import sys,urllib.parse
u=urllib.parse.urlsplit(sys.argv[1]);print(u.path+("?"+u.query if u.query else ""))
PY
)"
  # The response headers (curl -D) carry Set-Cookie; keep the jar private.
  PREVIEW_JAR="$WORK/preview.cookies"
  : >"$PREVIEW_JAR"; chmod 0600 "$PREVIEW_JAR"
  code_status="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -D "$PREVIEW_JAR" \
    -H "Host: $preview_host" "http://127.0.0.1:$HOST_PORT$preview_path")" || fail "preview access-code exchange failed"
  [[ "$code_status" == 303 ]] || fail "preview access-code exchange returned HTTP $code_status"
  PREVIEW_COOKIE_HEADER="$WORK/preview-cookie.header"
  python3 - "$PREVIEW_JAR" "$PREVIEW_COOKIE_HEADER" <<'PY2' || fail "preview access cookie was not issued"
import sys
pairs=[]
for line in open(sys.argv[1], encoding="latin-1"):
    if line.lower().startswith("set-cookie:"):
        pairs.append(line.split(":",1)[1].strip().split(";",1)[0])
if not pairs: raise SystemExit(1)
open(sys.argv[2],"w").write("Cookie: "+"; ".join(pairs)+"\n")
PY2
  chmod 0600 "$PREVIEW_COOKIE_HEADER"
}
# The number of rows the fixture counts, read through a Host header ($1) and an optional cookie header file ($2).
fixture_count() {
  local host=$1 jar=${2:-} cookie_args=()
  [[ -n "$jar" ]] && cookie_args=(-H "@$jar")
  curl -fsS --max-time 10 "${cookie_args[@]}" -H "Host: $host" "http://127.0.0.1:$HOST_PORT/count" |
    python3 -c 'import json,sys;print(json.load(sys.stdin)["count"])'
}
# Builds a distinct variant of the fixture, uploads it to project A and prints its digest.
upload_variant() {
  local tag=$1 status
  cp "$WORK/fixture/source.mjs" "$WORK/fixture/$tag.mjs"
  printf '\n// distinct appdb host-validation candidate: %s\n' "$tag" >>"$WORK/fixture/$tag.mjs"
  bun build "$WORK/fixture/$tag.mjs" --target=bun --outfile "$WORK/$tag.entry.mjs" >/dev/null 2>&1 ||
    fail "$tag candidate bundling failed"
  python3 - "$WORK/fixture/.manyforge/runtime.json" "$WORK/$tag.entry.mjs" "$WORK/$tag.bin" <<'PY'
import hashlib,json,pathlib,sys
descriptor=pathlib.Path(sys.argv[1]).read_bytes()
body=pathlib.Path(sys.argv[2]).read_bytes()
files=[(".manyforge/runtime.json",descriptor),("server/entry.mjs",body)]
files.sort(key=lambda item:item[0].encode())
manifest={"version":1,"entries":[{"path":p,"size":len(b),"sha256":hashlib.sha256(b).hexdigest()} for p,b in files]}
head=json.dumps(manifest,separators=(",",":")).encode()
with open(sys.argv[3],"wb") as f:
 f.write(len(head).to_bytes(4,"big"));f.write(head)
 for _,content in files:f.write(content)
PY
  status="$(curl -sS --max-time 90 -o "$WORK/$tag-upload.json" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$HOST_PORT/v1/projects/$A_ID/artifacts" -H "@$WORK/project-a.headers" \
    -H 'Content-Type: application/vnd.manyforge.artifact.v1' --data-binary "@$WORK/$tag.bin")"
  [[ "$status" == 201 || "$status" == 200 ]] || fail "$tag candidate upload returned HTTP $status"
  json_value "$WORK/$tag-upload.json" digest
}

# Build and upload fixture app for each tenant; database provisioning is operator-authorized.
mapfile -t PROJECT_A < <(api_project_create "$WORK/project-a.json")
mapfile -t PROJECT_B < <(api_project_create "$WORK/project-b.json")
mapfile -t PROJECT_C < <(api_project_create "$WORK/project-c.json")
A_ID=${PROJECT_A[0]} A_TOKEN=${PROJECT_A[1]} B_ID=${PROJECT_B[0]} B_TOKEN=${PROJECT_B[1]} C_ID=${PROJECT_C[0]} C_TOKEN=${PROJECT_C[1]}
pg_ready_wait || fail "PostgreSQL capacity-ready event was not logged"
record pg-capacity-ready pass
for n in a b; do
  id_var="${n^^}_ID"; id=${!id_var}
  printf '{}' >"$WORK/empty.json"
  status="$(api POST "/v1/projects/$id/database" "$WORK/empty.json" "$WORK/db-$n.json")"
  [[ "$status" == 200 ]] || fail "database provisioning for project $n returned HTTP $status"
  gate="$MANYFORGE_APP_DATABASE_ADDRESS"
  direct="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["postgres"])' "$ADDRESSES")"
  printf '{"scope":"both","set":{"MF_VALIDATION_TOKEN":"%s","MF_VALIDATION_PG_DIRECT":"%s:5432"},"apply":false}\n' \
    "$FIXTURE_TOKEN" "$direct" >"$WORK/fixture-env.json"
  status="$(api PATCH "/v1/projects/$id/env" "$WORK/fixture-env.json" "$WORK/env-$n.json")"
  [[ "$status" == 200 ]] || fail "fixture environment setup returned HTTP $status"
done
headers_for "$WORK/project-a.headers" "$A_TOKEN"
headers_for "$WORK/project-b.headers" "$B_TOKEN"
first_guest_started="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
A_DIGEST="$(create_dynamic "$A_ID" "$WORK/project-a.headers")"
record S1-provision-and-preview pass

# Previews and production share the project's one database (mfp_<h>). Before the first publish only the preview runs.
site_a="prj-${A_ID#prj_}.$SITE_BASE"
db_a="mfp_${A_ID#prj_}"; db_a="${db_a//-/}"
db_b="mfp_${B_ID#prj_}"; db_b="${db_b//-/}"
open_preview_session "$WORK/preview-${A_ID}.saved.json"
wait_runtime_ready "$first_guest_started" "$A_ID" preview || fail "preview ready event was not logged"
verify_guest "$preview_host" "/whoami" "$db_a" "$WORK/whoami-preview.json" "$PREVIEW_COOKIE_HEADER" ||
  fail "preview guest did not report the project's one database"
cross_preview="$(curl -fsS --max-time 10 -H "@$PREVIEW_COOKIE_HEADER" -H "Host: $preview_host" "http://127.0.0.1:$HOST_PORT/probe?db=$db_b")" ||
  fail "preview cross-project probe failed"
python3 -c 'import json,sys;v=json.loads(sys.argv[1]);raise SystemExit(0 if v.get("connected") is False else 1)' "$cross_preview" ||
  fail "project A preview role connected to project B database"
# The preview writes a row into the shared database.
curl -fsS --max-time 30 -X POST "http://127.0.0.1:$HOST_PORT/fill?count=1" -H "@$PREVIEW_COOKIE_HEADER" -H "Host: $preview_host" \
  >"$WORK/preview-fill.json" || fail "preview could not write its row"
[[ "$(fixture_count "$preview_host" "$PREVIEW_COOKIE_HEADER")" == 1 ]] || fail "the preview's row was not visible to the preview"

# The project's FIRST publish stops its previews and empties the database before production starts.
printf '{"digest":"%s","expectedCurrentDigest":null}\n' "$A_DIGEST" >"$WORK/publish.json"
first_publish_started="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
status="$(api POST "/v1/projects/$A_ID/publish" "$WORK/publish.json" "$WORK/publish-result.json" 180)"
[[ "$status" == 200 || "$status" == 202 ]] || fail "first publish returned HTTP $status"
wait_runtime_ready "$first_publish_started" "$A_ID" production || fail "production ready event was not logged"
verify_guest "$site_a" /whoami "$db_a" "$WORK/whoami-production.json" ||
  fail "production guest did not report the project's one database"
first_count="$(fixture_count "$site_a")"
[[ "$first_count" == 0 ]] || fail "the first publish did not empty the database (production saw $first_count rows)"
record S1-first-publish-wipes pass

# Isolation is unchanged by the wipe: the role reaches only its own database, never another project's, the maintenance
# database, or PostgreSQL directly.
cross_project="$(curl -fsS --max-time 10 -H "Host: $site_a" "http://127.0.0.1:$HOST_PORT/probe?db=$db_b")" ||
  fail "cross-project probe failed"
python3 -c 'import json,sys;v=json.loads(sys.argv[1]);raise SystemExit(0 if v.get("connected") is False else 1)' "$cross_project" ||
  fail "project A role connected to project B database"
maintenance="$(curl -fsS --max-time 10 -H "Host: $site_a" "http://127.0.0.1:$HOST_PORT/probe?db=postgres")" ||
  fail "maintenance database probe failed"
python3 -c 'import json,sys;v=json.loads(sys.argv[1]);raise SystemExit(0 if v.get("connected") is False else 1)' "$maintenance" ||
  fail "project A role connected to the maintenance database"
direct="$(curl -fsS --max-time 10 -H "Host: $site_a" "http://127.0.0.1:$HOST_PORT/direct")" ||
  fail "direct PostgreSQL reachability probe failed"
python3 -c 'import json,sys;v=json.loads(sys.argv[1]);raise SystemExit(0 if v.get("connected") is False else 1)' "$direct" ||
  fail "tenant guest reached PostgreSQL directly"

# Third project remains a real static artifact through the same site routing.
printf '{"version":1,"entries":[{"path":"index.html","size":24,"sha256":"%s"}]}' \
  "$(printf 'appdb static validation\n' | sha256sum | cut -d' ' -f1)" >"$WORK/static-manifest.json"
python3 - "$WORK/static.bin" "$WORK/static-manifest.json" <<'PY'
import pathlib,sys
manifest=pathlib.Path(sys.argv[2]).read_bytes();body=b"appdb static validation\n"
with open(sys.argv[1],"wb") as f:f.write(len(manifest).to_bytes(4,"big"));f.write(manifest);f.write(body)
PY
headers_for "$WORK/project-c.headers" "$C_TOKEN"
status="$(curl -sS --max-time 30 -o "$WORK/static-upload.json" -w '%{http_code}' -X POST \
  "http://127.0.0.1:$HOST_PORT/v1/projects/$C_ID/artifacts" -H "@$WORK/project-c.headers" \
  -H 'Content-Type: application/vnd.manyforge.artifact.v1' --data-binary "@$WORK/static.bin")"
[[ "$status" == 201 || "$status" == 200 ]] || fail "static upload returned HTTP $status"
C_DIGEST="$(json_value "$WORK/static-upload.json" digest)"
printf '{"digest":"%s","expectedCurrentDigest":null,"direct":true}\n' "$C_DIGEST" >"$WORK/static-publish.json"
status="$(api POST "/v1/projects/$C_ID/publish" "$WORK/static-publish.json" "$WORK/static-publish-result.json")"
[[ "$status" == 200 ]] || fail "static publish returned HTTP $status"
[[ "$(curl -sS --max-time 10 -H "Host: prj-${C_ID#prj_}.$SITE_BASE" "http://127.0.0.1:$HOST_PORT/")" == "appdb static validation" ]] ||
  fail "third-project static site did not serve"
record S1-isolation-and-static pass

# Capture the credential privately through a fixture-only bearer-protected endpoint, for the secret scan at the end.
curl -fsS --max-time 10 -H "Host: $site_a" -H "X-MF-Validation: $FIXTURE_TOKEN" \
  -o "$WORK/old-credential.json" "http://127.0.0.1:$HOST_PORT/__validation/credential" ||
  fail "could not retrieve fixture credential privately"
python3 - "$WORK/old-credential.json" "$WORK/old-url" <<'PY'
import json,pathlib,sys
pathlib.Path(sys.argv[2]).write_text(json.load(open(sys.argv[1]))["url"])
PY
chmod 0600 "$WORK/old-url"
old_password="$(python3 - "$WORK/old-url" <<'PY'
import pathlib,sys,urllib.parse
print(urllib.parse.urlsplit(pathlib.Path(sys.argv[1]).read_text()).password or "")
PY
)"
[[ -n "$old_password" ]] || fail "fixture credential was malformed"
db_container="${PROJECT}-postgres-1"

# S2: a LATER publish never touches the data. Production writes a row, a distinct release goes live, the row is still there.
curl -fsS --max-time 30 -X POST "http://127.0.0.1:$HOST_PORT/fill?count=1" -H "Host: $site_a" \
  >"$WORK/production-fill.json" || fail "production could not write its row"
[[ "$(fixture_count "$site_a")" == 1 ]] || fail "the production row was not visible to production"
later_digest="$(upload_variant later)"
printf '{"digest":"%s","expectedCurrentDigest":"%s","direct":true}\n' "$later_digest" "$A_DIGEST" >"$WORK/publish-later.json"
later_started="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
status="$(api POST "/v1/projects/$A_ID/publish" "$WORK/publish-later.json" "$WORK/publish-later-result.json" 180)"
[[ "$status" == 200 || "$status" == 202 ]] || fail "later publish returned HTTP $status"
if [[ "$status" == 202 ]]; then
  later_rollout="$(python3 - "$WORK/publish-later-result.json" <<'PY'
import json,sys
print(json.load(open(sys.argv[1])).get("rolloutId") or "")
PY
)"
  [[ -n "$later_rollout" ]] || fail "later publish queued without a rollout id"
  wait_rollout_finished "$later_started" "$A_ID" "$later_rollout" || fail "later publish rollout terminal event was not logged"
fi
wait_runtime_ready "$later_started" "$A_ID" production || fail "later production ready event was not logged"
verify_guest "$site_a" /whoami "$db_a" "$WORK/whoami-later.json" || fail "production after the later publish did not report its database"
later_count="$(fixture_count "$site_a")"
[[ "$later_count" == 1 ]] || fail "a later publish changed the database (production saw $later_count rows, expected 1)"
A_DIGEST="$later_digest"
record S2-later-publish-preserves-data pass

# Quota is intentionally exercised through the public operator routes and guest writes.
curl -fsS --max-time 30 -X POST "http://127.0.0.1:$HOST_PORT/fill?count=200" -H "Host: $site_a" \
  >"$WORK/fill.json" || fail "quota fixture could not insert its bounded test data"
count_before="$(curl -fsS --max-time 10 -H "Host: $site_a" "http://127.0.0.1:$HOST_PORT/count" | python3 -c 'import json,sys;print(json.load(sys.stdin)["count"])')"
printf '{"quotaBytes":1048576}' >"$WORK/quota-small.json"
quota_suspend_started="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
status="$(api POST "/v1/projects/$A_ID/database/quota" "$WORK/quota-small.json" "$WORK/quota-small-result.json")"
[[ "$status" == 200 ]] || fail "small quota request returned HTTP $status"
wait_appdb_state "$quota_suspend_started" "$A_ID" production suspended ||
  fail "quota suspension event was not logged"
docker logs "$MANYFORGE_CONTAINER" 2>&1 | grep -q "manyforge-appdb: ALERT database over quota, suspended: $A_ID/production" ||
  fail "the over-quota suspension alert was not logged"
api GET "/v1/projects/$A_ID/database" "" "$WORK/database-read.json" 5 >/dev/null ||
  fail "could not confirm quota-suspended database state"
python3 - "$WORK/database-read.json" <<'PY' || fail "database did not suspend at the small quota"
import json,sys
v=json.load(open(sys.argv[1])).get("production") or {}
raise SystemExit(0 if v.get("state")=="suspended" else 1)
PY
if curl -fsS --max-time 10 -H "Host: $site_a" "http://127.0.0.1:$HOST_PORT/whoami" >"$WORK/suspended-app.json" 2>/dev/null; then
  fail "guest application continued to connect while its database role was suspended"
fi
role="$db_a"
state_sql="$(docker exec "$db_container" psql -h /run/manyforge-pg -U postgres -d postgres -Atqc \
  "SELECT rolcanlogin::text || ':' || (SELECT count(*) FROM pg_stat_activity WHERE usename='$role')::text FROM pg_roles WHERE rolname='$role'")"
[[ "$state_sql" == "false:0" ]] || fail "quota suspension did not enforce NOLOGIN and drain sessions"
# Nothing resumes a suspended database by itself: only this operator action (raising the quota above the measured size) does.
printf '{"quotaBytes":16777216}' >"$WORK/quota-large.json"
quota_resume_started="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
status="$(api POST "/v1/projects/$A_ID/database/quota" "$WORK/quota-large.json" "$WORK/quota-large-result.json")"
[[ "$status" == 200 ]] || fail "operator quota raise returned HTTP $status"
wait_appdb_state "$quota_resume_started" "$A_ID" production ready ||
  fail "the operator quota raise did not return the database to ready"
# The app's pool reconnects on its next query; an operator would otherwise republish or restart it.
verify_guest "$site_a" /whoami "$db_a" "$WORK/whoami-resumed.json" ||
  fail "app did not recover after the operator lifted the quota suspension"
count_after="$(fixture_count "$site_a")"
[[ "$count_after" == "$count_before" ]] || fail "database contents changed across quota suspension/resume"
record S3-quota-suspend-manual-resume pass

# A preview created after go-live uses the same database as production (and its rows).
post_golive_preview_started="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
create_preview_of "$A_DIGEST" "$WORK/preview-${A_ID}.second.json"
open_preview_session "$WORK/preview-${A_ID}.second.json"
wait_runtime_ready "$post_golive_preview_started" "$A_ID" preview || fail "post-go-live preview ready event was not logged"
verify_guest "$preview_host" "/whoami" "$db_a" "$WORK/whoami-preview-after-golive.json" "$PREVIEW_COOKIE_HEADER" ||
  fail "post-go-live preview did not report the project's one database"
[[ "$(fixture_count "$preview_host" "$PREVIEW_COOKIE_HEADER")" == "$count_before" ]] ||
  fail "the post-go-live preview did not see production's rows"
record S3-preview-shares-production-database pass

# Restart only the disposable controller and wait on actual readiness, not a fixed process delay.
restart_started="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
docker restart "$MANYFORGE_CONTAINER" >/dev/null
controller_ready=false
container_health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$MANYFORGE_CONTAINER")"
case "$container_health" in
  healthy) controller_ready=true ;;
  starting)
    container_started_at="$(docker inspect --format '{{.State.StartedAt}}' "$MANYFORGE_CONTAINER")"
    set +o pipefail
    health_event="$(timeout 120 docker events --since "$container_started_at" \
      --filter "container=$MANYFORGE_CONTAINER" --filter event=health_status --format '{{json .}}' |
      python3 -c '
import json,sys
for line in sys.stdin:
    try: event=json.loads(line)
    except ValueError: continue
    state=str(event.get("status",event.get("Action","")))
    if "health_status: healthy" in state:
        print("healthy");raise SystemExit(0)
    if "health_status: unhealthy" in state:
        print("unhealthy");raise SystemExit(0)
')"
    health_status=$?
    set -o pipefail
    [[ "$health_status" == 0 && "$health_event" == healthy ]] ||
      fail "test controller did not emit a healthy Docker event before its deadline"
    controller_ready=true
    ;;
  *) fail "test controller health state after restart was $container_health" ;;
esac
[[ "$controller_ready" == true ]] || fail "test controller is not healthy"
api GET "/v1/projects/$A_ID/database" "" "$WORK/database-after-restart.json" 5 >/dev/null ||
  fail "controller did not recover its read-only database API after restart"
wait_runtime_ready "$restart_started" "$A_ID" production || fail "production recovery ready event was not logged"
wait_runtime_ready "$restart_started" "$A_ID" preview || fail "preview recovery ready event was not logged"
verify_guest "$site_a" /whoami "$db_a" "$WORK/whoami-restarted-production.json" ||
  fail "production workload failed after controller restart"
verify_guest "$preview_host" "/whoami" "$db_a" "$WORK/whoami-restarted-preview.json" "$PREVIEW_COOKIE_HEADER" ||
  fail "preview workload failed after controller restart"
count_restarted="$(fixture_count "$site_a")"
[[ "$count_restarted" == "$count_before" ]] || fail "production data changed across controller restart"
record S4-controller-restart pass

# S5 best-effort capacity pressure: with production and preview occupying both slots, submit a
# distinct dynamic candidate. A capacity refusal must not move the current release pointer.
pressure_digest="$(upload_variant pressure)"
printf '{"digest":"%s","expectedCurrentDigest":"%s","direct":true}\n' "$pressure_digest" "$A_DIGEST" >"$WORK/publish-pressure.json"
pressure_publish_started="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
status="$(api POST "/v1/projects/$A_ID/publish" "$WORK/publish-pressure.json" "$WORK/publish-pressure-result.json")"
# Documented outcomes: 200 when the rollout paused the least-recently-routed preview and moved the pointer;
# 202 queued; 409/503 refused with the pointer unmoved.
[[ "$status" == 200 || "$status" == 503 || "$status" == 202 || "$status" == 409 ]] ||
  fail "publish-under-capacity returned unexpected HTTP $status"
if [[ "$status" == 202 ]]; then
  rollout_id="$(python3 - "$WORK/publish-pressure-result.json" <<'PY'
import json,sys
print(json.load(open(sys.argv[1])).get("rolloutId") or "")
PY
)"
  [[ -n "$rollout_id" ]] || fail "pressure publish queued without a rollout id"
  wait_rollout_finished "$pressure_publish_started" "$A_ID" "$rollout_id" ||
    fail "capacity-pressure rollout terminal event was not logged"
  api GET "/v1/projects/$A_ID/rollouts/$rollout_id" "" "$WORK/pressure-rollout.json" 5 >/dev/null ||
    fail "could not confirm the terminal pressure rollout state"
  rollout_state="$(python3 - "$WORK/pressure-rollout.json" <<'PY'
import json,sys
print(json.load(open(sys.argv[1])).get("state",""))
PY
)"
  [[ "$rollout_state" == failed ]] || fail "capacity-pressure rollout unexpectedly completed"
fi
api GET "/v1/projects/$A_ID/releases" "" "$WORK/releases-pressure.json" >/dev/null ||
  fail "could not verify release pointer after the pressure attempt"
current_after_pressure="$(python3 - "$WORK/releases-pressure.json" <<'PY'
import json,sys
current=json.load(open(sys.argv[1])).get("current") or {}
print(current.get("digest",""))
PY
)"
if [[ "$status" == 200 ]]; then
  [[ "$current_after_pressure" == "$pressure_digest" ]] || fail "a successful pressure publish did not move the pointer to the new release"
  verify_guest "$site_a" /whoami "$db_a" "$WORK/whoami-pressure.json" ||
    fail "production after the pressure publish did not serve with its own database"
  record S5-publish-pressure pass-replaced-after-pausing-preview
else
  [[ "$current_after_pressure" == "$A_DIGEST" ]] || fail "capacity pressure changed the active release pointer"
  record S5-publish-pressure pass-refused-pointer-unmoved
fi

# Check both public log routes and Docker logs for actual generated secret material. Print only a boolean.
api GET "/v1/projects/$A_ID/logs?target=production&tail=1000" "" "$WORK/logs.json" >/dev/null ||
  fail "get_logs request failed"
docker logs "$MANYFORGE_CONTAINER" >"$WORK/controller.log" 2>&1 || true
printf '%s\n%s\n' "$old_password" "$PASSWORD" >"$WORK/scan-passwords"
cp "$WORK/old-url" "$WORK/scan-urls"
chmod 0600 "$WORK/scan-passwords" "$WORK/scan-urls"
cat "$WORK/scan-passwords" "$WORK/scan-urls" >"$WORK/scan-values"
chmod 0600 "$WORK/scan-values"
if python3 - "$WORK/logs.json" "$WORK/controller.log" "$WORK/scan-values" <<'PY'
import pathlib,sys
try:
    files=[pathlib.Path(sys.argv[1]).read_text(errors="replace"),pathlib.Path(sys.argv[2]).read_text(errors="replace")]
    values=[v for v in pathlib.Path(sys.argv[3]).read_text().splitlines() if v]
    if not values: raise ValueError("no values to scan")
    found=any(value in text for value in values for text in files)
except Exception:
    raise SystemExit(2)  # scanner error: neither clean nor found
raise SystemExit(1 if found else 0)
PY
then
  echo "S6 secret scan: clear"
else
  scan_status=$?
  if [[ "$scan_status" == 1 ]]; then
    echo "S6 secret scan: found" >&2
    fail "a generated password or database URL appeared in logs"
  fi
  fail "S6 secret scanner failed (exit $scan_status); result unknown"
fi
record S6-log-redaction pass
record complete pass
echo "Acceptance scenarios passed. Evidence JSONL: $EVIDENCE_OUT"
WORKER
chmod 0700 "$RUN_DIR/worker.sh"

set +e
python3 "$SCRIPT_DIR/guard.py" bash "$RUN_DIR/worker.sh" "$ROOT" "$SCRIPT_DIR" "$RUN_DIR" "$PROJECT" \
  "$ADDRESSES" "$TENANT_SUBNET" "$PG_SUBNET" "$EVIDENCE_OUT"
status=$?
set -e
if (( status != 0 )); then
  echo "appdb-host-validation: failed; evidence (if initialized): $EVIDENCE_OUT" >&2
  if [[ -f "$EVIDENCE" ]]; then
    printf '{"phase":"failure","status":"%s","time":"%s"}\n' "$status" "$(date -u +%FT%TZ)" >>"$EVIDENCE"
    cp "$EVIDENCE" "$EVIDENCE_OUT" 2>/dev/null || true
    chmod 0600 "$EVIDENCE_OUT" 2>/dev/null || true
  fi
  if [[ -d "$RUN_DIR" && ! -L "$RUN_DIR" &&
        "$(realpath -e "$RUN_DIR" 2>/dev/null || true)" == "$RUN_DIR" &&
        "$(dirname "$RUN_DIR")" == "$DISK_ROOT" ]]; then
    if [[ -f "$RUN_DIR/source/docker-compose.coolify.yml" && -f "$RUN_DIR/override.yml" ]]; then
      docker compose --project-name "$PROJECT" -f "$RUN_DIR/source/docker-compose.coolify.yml" \
        -f "$RUN_DIR/override.yml" down --volumes --remove-orphans >/dev/null 2>&1 || true
    fi
    docker rm -f "${PROJECT}-postgres-client" "${PROJECT}-manyforge-1" \
      "${PROJECT}-postgres-1" "${PROJECT}-postgres-volume-init-1" "${PROJECT}-pg-gate-1" >/dev/null 2>&1 || true
    docker image rm -f "manyforge-appdb-validation:$PROJECT" \
      "manyforge-postgres-appdb-validation:$PROJECT" "manyforge-pg-gate-appdb-validation:$PROJECT" >/dev/null 2>&1 || true
    sudo -n rm -rf -- "$RUN_DIR"
  fi
  exit "$status"
fi

# The worker removes its own directory on success; the JSONL evidence is copied to the caller's current directory first.

# Packaging example (run locally from repo root, then on the host):
#   { git ls-files -z; printf '%s\\0' \
#       scripts/appdb-host-validation/run.sh \
#       scripts/appdb-host-validation/guard.py \
#       scripts/appdb-host-validation/fixture.mjs; } |
#     tar --null --files-from=- -czf /tmp/opencode/appdb-host-validation.tgz
#   scp /tmp/opencode/appdb-host-validation.tgz ubuntu@HOST:~/appdb-host-validation.tgz
#   ssh ubuntu@HOST 'mkdir -m 0700 "$HOME/appdb-validation" &&
#     tar -xzf "$HOME/appdb-host-validation.tgz" -C "$HOME/appdb-validation" &&
#     cd "$HOME/appdb-validation" &&
#     MF_HOST_EXCLUDE_ADDRESSES="HOST_IPV4,HOST_IPV6" \
#       scripts/appdb-host-validation/run.sh'
# In practice, stage only the tracked source tree on the host; never include credentials or production data.
