#!/usr/bin/env bash
# Local end-to-end acceptance of compiled ManyForge + the Coolify PostgreSQL stack.
# Uses only generated credentials, project-scoped Docker resources and disposable volumes.
# Does not run automatically from the test suite; run explicitly on a disposable local Docker host:
#   scripts/smoke-auth-compose.sh
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
VALIDATE_ONLY="${1:-}"
[ -z "$VALIDATE_ONLY" ] || [ "$VALIDATE_ONLY" = "--validate-only" ] || {
  echo "usage: $0 [--validate-only]" >&2
  exit 2
}

for tool in docker openssl python3 curl tar timeout; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing required tool: $tool" >&2; exit 2; }
done
docker compose version >/dev/null

PROJECT="mfauthsmoke$(openssl rand -hex 5)"
IMAGE="manyforge-smoke:${PROJECT}"
PG_IMAGE="manyforge-postgres-smoke:${PROJECT}"
PASSWORD="$(openssl rand -hex 24)"
AUTH_KEY="$(openssl rand -hex 32)"
PREVIEW_SECRET="$(openssl rand -hex 32)"
ACCOUNT_PASSWORD="$(openssl rand -hex 24)"
ACCOUNT_EMAIL="smoke-$(openssl rand -hex 8)@example.invalid"
export ACCOUNT_EMAIL ACCOUNT_PASSWORD
TMP_ROOT="${TMPDIR:-/tmp/opencode}"
mkdir -p "$TMP_ROOT"
WORK="$(mktemp -d "$TMP_ROOT/manyforge-auth-compose.XXXXXX")"
chmod 0700 "$WORK"

DATA_VOLUME="${PROJECT}-data"
PG_VOLUME="${PROJECT}-pg"
SOCKET_VOLUME="${PROJECT}-pg-socket"
RESTORE_DATA_VOLUME="${PROJECT}-restored-data"
RESTORE_PG_VOLUME="${PROJECT}-restored-pg"
RESTORE_SOCKET_VOLUME="${PROJECT}-restored-pg-socket"
HOST_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
API_HOST="management.smoke.invalid"
SITE_BASE="smoke.invalid"
SITE_HOST=""
AUTH_COOKIE=""

# Do not inherit an operator's ManyForge configuration or credentials. The only keys/passwords
# used in this harness are freshly generated above; app-database provisioning is deliberately off.
export MANYFORGE_MODE=static-artifact-only
export MANYFORGE_HOST_LAYOUT=flat
export MANYFORGE_BASE_DOMAIN="$SITE_BASE"
export MANYFORGE_MANAGEMENT_HOST="$API_HOST"
export MANYFORGE_PREVIEW_SECRET="$PREVIEW_SECRET"
export MANYFORGE_OPERATOR_PASSWORD=
export MANYFORGE_OPERATOR_PASSWORD_HASH=
export MANYFORGE_TRUSTED_PROXIES=
export MANYFORGE_BLOB_STORE=
export MANYFORGE_S3_ENDPOINT=
export MANYFORGE_S3_BUCKET=
export MANYFORGE_S3_ACCESS_KEY_ID=
export MANYFORGE_S3_SECRET_ACCESS_KEY=
export MANYFORGE_BLOB_CACHE_BYTES=
export MANYFORGE_DOMAIN_PROVIDER=
export MANYFORGE_DOMAIN_CNAME_TARGET=
export MANYFORGE_CF_ZONE_ID=
export MANYFORGE_CF_ZONE_NAME=
export MANYFORGE_CF_API_TOKEN=
export MANYFORGE_AUTH_KEY="$AUTH_KEY"
export MANYFORGE_APP_DATABASE_ADDRESS=
export MANYFORGE_SECRETS_KEY=
export MANYFORGE_RUNTIME_JAILER=
export MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES=
export MANYFORGE_RUNTIME_MAX_INSTANCES=
export MANYFORGE_RUNTIME_MAX_MEMORY_MIB=
export MANYFORGE_RUNTIME_INSTANCE_MEMORY_MIB=
export MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB=
export MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB=
export MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB=
export MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB=
export MANYFORGE_RUNTIME_MAX_REQUEST_BYTES=
export MF_PG_ADMIN_PASSWORD="$PASSWORD"
export MF_SMOKE_CANARY=
export CONTAINER_MEMORY_LIMIT=1400m

write_override() {
  local path="$1" data_volume="$2" pg_volume="$3" socket_volume="$4"
  cat >"$path" <<EOF
services:
  manyforge:
    image: ${IMAGE}
    environment:
      MANYFORGE_OPERATOR_PASSWORD: !reset null
      MANYFORGE_OPERATOR_PASSWORD_HASH: !reset null
    ports: !override
      - "127.0.0.1:${HOST_PORT}:8080"
    devices: !override []
    group_add: !override []
  postgres:
    image: ${PG_IMAGE}
  postgres-volume-init:
    image: ${PG_IMAGE}
  pg-gate:
    image: manyforge-pg-gate-smoke:${PROJECT}
volumes:
  manyforge-data:
    name: ${data_volume}
  manyforge-pg:
    name: ${pg_volume}
  manyforge-pg-socket:
    name: ${socket_volume}
networks:
  mf-tenantdb:
    name: ${PROJECT}-mf-tenantdb
  mf-pg:
    name: ${PROJECT}-mf-pg
EOF
  chmod 0600 "$path"
}

INITIAL_OVERRIDE="$WORK/initial-compose.override.yml"
RESTORE_OVERRIDE="$WORK/restore-compose.override.yml"
write_override "$INITIAL_OVERRIDE" "$DATA_VOLUME" "$PG_VOLUME" "$SOCKET_VOLUME"
write_override "$RESTORE_OVERRIDE" "$RESTORE_DATA_VOLUME" "$RESTORE_PG_VOLUME" "$RESTORE_SOCKET_VOLUME"

compose() { docker compose -p "$PROJECT" -f docker-compose.coolify.yml -f "$1" "${@:2}"; }

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  compose "$INITIAL_OVERRIDE" down --volumes --remove-orphans >/dev/null 2>&1 || true
  compose "$RESTORE_OVERRIDE" down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker volume rm -f "$DATA_VOLUME" "$PG_VOLUME" "$SOCKET_VOLUME" \
    "$RESTORE_DATA_VOLUME" "$RESTORE_PG_VOLUME" "$RESTORE_SOCKET_VOLUME" >/dev/null 2>&1 || true
  docker image rm -f "$IMAGE" "$PG_IMAGE" "manyforge-pg-gate-smoke:${PROJECT}" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$code"
}
trap cleanup EXIT INT TERM

fail() { echo "FAIL - $1" >&2; exit 1; }
pass() { echo "ok   - $1"; }
sanitized_tail() {
  python3 - "$1" <<'PY'
import os, sys
import re
from pathlib import Path
text = Path(sys.argv[1]).read_text(errors="replace")
for name, value in os.environ.items():
    if not re.search(r"(?:PASSWORD|PASS|KEY|SECRET|TOKEN|AUTH_DATABASE_URL)", name, re.IGNORECASE):
        continue
    if value:
        text = text.replace(value, "[REDACTED]")
text = re.sub(r"\bmfk_[A-Za-z0-9_-]+\b", "[REDACTED_TOKEN]", text)
print("\n".join(text.splitlines()[-24:]))
PY
}

# Render in private storage: `compose config` contains the generated database password and Auth key.
for override in "$INITIAL_OVERRIDE" "$RESTORE_OVERRIDE"; do
  compose "$override" config >"$WORK/rendered.yml" 2>/dev/null || fail "Compose configuration did not render"
  if [ "$override" = "$INITIAL_OVERRIDE" ]; then
    rendered_data="$DATA_VOLUME"; rendered_pg="$PG_VOLUME"; rendered_socket="$SOCKET_VOLUME"
  else
    rendered_data="$RESTORE_DATA_VOLUME"; rendered_pg="$RESTORE_PG_VOLUME"; rendered_socket="$RESTORE_SOCKET_VOLUME"
  fi
  python3 - "$WORK/rendered.yml" "$HOST_PORT" "$IMAGE" "$PG_IMAGE" \
    "manyforge-pg-gate-smoke:${PROJECT}" "$rendered_data" "$rendered_pg" "$rendered_socket" <<'PY' || fail "rendered Compose isolation checks failed"
import sys
from pathlib import Path
text = Path(sys.argv[1]).read_text()
checks = {
    "loopback ephemeral port": (
        "host_ip: 127.0.0.1" in text
        and f'published: "{sys.argv[2]}"' in text
        and "target: 8080" in text
    ),
    "unique ManyForge image": sys.argv[3] in text,
    "unique PostgreSQL image": sys.argv[4] in text,
    "unique gate image": sys.argv[5] in text,
    "app database address unset": 'MANYFORGE_APP_DATABASE_ADDRESS: ""' in text,
    "operator password and hash unset": "MANYFORGE_OPERATOR_PASSWORD" not in text,
    "isolated disposable volumes": all(f"name: {name}" in text for name in sys.argv[6:9]),
}
for label, ok in checks.items():
    if not ok:
        print(label, file=sys.stderr)
raise SystemExit(0 if all(checks.values()) else 1)
PY
done
pass "rendered Compose uses disposable images, isolated volumes, loopback port and no app-database address"
if [ "$VALIDATE_ONLY" = "--validate-only" ]; then
  echo "Compose validation passed; no images, containers, networks or volumes were started."
  exit 0
fi

python3 - <<'PY' || fail "Docker already has a network overlapping the stack's fixed internal subnets; refusing to touch it"
import ipaddress, json, subprocess, sys
ids = subprocess.check_output(["docker", "network", "ls", "-q"], text=True).split()
if not ids:
    raise SystemExit(0)
networks = json.loads(subprocess.check_output(["docker", "network", "inspect", *ids], text=True))
fixed = [ipaddress.ip_network("10.250.47.0/29"), ipaddress.ip_network("10.250.47.8/29")]
conflicts = []
for network in networks:
    for config in network.get("IPAM", {}).get("Config") or []:
        subnet = config.get("Subnet")
        if not subnet:
            continue
        candidate = ipaddress.ip_network(subnet, strict=False)
        if any(candidate.version == reserved.version and candidate.overlaps(reserved) for reserved in fixed):
            conflicts.append(network.get("Name", "unknown"))
if conflicts:
    print("existing Docker network overlaps a required fixed internal subnet; refusing to modify it", file=sys.stderr)
    raise SystemExit(1)
PY

echo "== build the actual images and start ManyForge before PostgreSQL"
# postgres-volume-init builds the unique PostgreSQL image; the pg-gate image is likewise unique.
if ! compose "$INITIAL_OVERRIDE" build manyforge postgres-volume-init pg-gate >"$WORK/build.log" 2>&1; then
  echo "sanitized build diagnostic:" >&2
  sanitized_tail "$WORK/build.log" >&2
  fail "local image build failed"
fi
if ! compose "$INITIAL_OVERRIDE" up --pull never -d --wait --wait-timeout 180 manyforge >"$WORK/up-late.log" 2>&1; then
  echo "sanitized ManyForge startup diagnostic:" >&2
  sanitized_tail "$WORK/up-late.log" >&2
  docker logs "${PROJECT}-manyforge-1" >"$WORK/manyforge-startup.log" 2>&1 || true
  sanitized_tail "$WORK/manyforge-startup.log" >&2
  fail "ManyForge did not become healthy before PostgreSQL was started"
fi
if docker ps --format '{{.Names}}' | grep -Fx "${PROJECT}-postgres-1" >/dev/null; then
  fail "PostgreSQL started before the explicit late-boot step"
fi
pass "compiled ManyForge became healthy while PostgreSQL was still stopped"

echo "== start the real platform PostgreSQL and gate"
if ! compose "$INITIAL_OVERRIDE" up --pull never -d --wait --wait-timeout 180 postgres pg-gate >"$WORK/up-pg.log" 2>&1; then
  fail "platform PostgreSQL and pg-gate did not become healthy"
fi
pass "PostgreSQL and pg-gate became healthy after ManyForge was already serving"

ADMIN_TOKEN=""
docker logs "${PROJECT}-manyforge-1" >"$WORK/server.log" 2>/dev/null || true
ADMIN_TOKEN="$(awk '/^ManyForge admin token \(shown once, not stored; save it now\):$/{getline; print; exit}' "$WORK/server.log")"
[ -n "$ADMIN_TOKEN" ] || fail "could not capture the one-time bootstrap token from the private log file"
printf 'Host: %s\nAuthorization: Bearer %s\nContent-Type: application/json\n' \
  "$API_HOST" "$ADMIN_TOKEN" >"$WORK/admin.headers"
chmod 0600 "$WORK/admin.headers"

api() {
  local method="$1" path="$2" body_file="${3:-}" output="$4"
  if [ -n "$body_file" ]; then
    curl --silent --show-error --max-time 20 -o "$output" -w '%{http_code}' \
      -X "$method" "http://127.0.0.1:${HOST_PORT}${path}" -H "@$WORK/admin.headers" \
      --data-binary "@$body_file"
  else
    curl --silent --show-error --max-time 20 -o "$output" -w '%{http_code}' \
      -X "$method" "http://127.0.0.1:${HOST_PORT}${path}" -H "@$WORK/admin.headers"
  fi
}

auth_failure_diagnostic() {
  docker logs "${PROJECT}-manyforge-1" >"$WORK/auth-diagnostics.log" 2>&1 || true
  chmod 0600 "$WORK/auth-diagnostics.log"
  python3 - "$WORK/auth-config.json" "$WORK/status" "$WORK/auth-diagnostics.log" <<'PY' >&2
import json, re, sys
from pathlib import Path
codes = {
    "auth_unavailable", "auth_provisioning_failed", "auth_provisioning_timeout",
    "auth_conflict", "auth_disabled", "project_not_found", "unauthorized",
}
reasons = {
    "postgres_unreachable", "admin_role_unsafe", "auth_schema_failed",
    "connection_capacity", "postgres_connections",
}
try:
    status = Path(sys.argv[2]).read_text().strip()
except OSError:
    status = ""
status = status if re.fullmatch(r"[1-5][0-9]{2}", status) else "unknown"
try:
    response = json.loads(Path(sys.argv[1]).read_text())
except (OSError, ValueError):
    response = {}
error = response.get("error", {}) if isinstance(response, dict) else {}
code = error.get("code") if isinstance(error, dict) else None
code = code if code in codes else "unknown"
details = error.get("details", {}) if isinstance(error, dict) else {}
reason = details.get("reason") if isinstance(details, dict) else None
reason = reason if reason in reasons else "unknown"
message = error.get("message") if isinstance(error, dict) else None
try:
    logs = Path(sys.argv[3]).read_text(errors="replace").splitlines()
except OSError:
    logs = []
state = "UNKNOWN"
for line in logs:
    if "manyforge-auth: PostgreSQL is reachable and has the connections this server needs" in line:
        state = "READY"
    elif "manyforge-auth: PostgreSQL is not reachable at startup" in line:
        state = "PENDING"
    elif "app databases are not provisioned until this is fixed" in line:
        state = "INSUFFICIENT"
if state == "UNKNOWN" and code == "auth_unavailable":
    if message == "ManyForge Auth is unavailable until PostgreSQL capacity is verified":
        state = "PENDING_API_GATE"
    elif message == "ManyForge Auth is not configured on this server":
        state = "AUTH_UNCONFIGURED"
print(f"Auth enable diagnostics: http_status={status} error_code={code} reason={reason} capacity_state={state}")
PY
}

capacity_log_state() {
  docker logs "${PROJECT}-manyforge-1" >"$WORK/capacity-readiness.log" 2>&1 || true
  python3 - "$WORK/capacity-readiness.log" <<'PY'
import sys
from pathlib import Path
try:
    lines = Path(sys.argv[1]).read_text(errors="replace").splitlines()
except OSError:
    lines = []
state = "UNKNOWN"
for line in lines:
    if "manyforge-auth: PostgreSQL is reachable and has the connections this server needs" in line:
        state = "READY"
    elif "manyforge-auth: PostgreSQL is not reachable at startup" in line:
        state = "PENDING"
    elif "app databases are not provisioned until this is fixed" in line:
        state = "INSUFFICIENT"
print(state)
PY
}

wait_for_auth_capacity() {
  local state
  state="$(capacity_log_state)"
  if [ "$state" = READY ]; then
    pass "PostgreSQL capacity-ready event was already logged"
    return
  fi
  [ "$state" != INSUFFICIENT ] || fail "PostgreSQL reported insufficient connection capacity"
  echo "== waiting for the bounded PostgreSQL capacity-ready log event"
  # Follow the real server log; replaying history closes the race between the snapshot above and
  # attaching the follower. Python emits only fixed states, never log text. ManyForge writes these
  # readiness lines to stderr, so both streams must be read.
  local result
  result="$(timeout 180 docker logs --follow "${PROJECT}-manyforge-1" 2>&1 | python3 -c '
import sys
for line in sys.stdin:
    if "manyforge-auth: PostgreSQL is reachable and has the connections this server needs" in line:
        print("READY")
        raise SystemExit(0)
    if "app databases are not provisioned until this is fixed" in line:
        print("INSUFFICIENT")
        raise SystemExit(0)
' || true)"
  case "$result" in
    READY) pass "PostgreSQL capacity-ready event observed" ;;
    INSUFFICIENT) fail "PostgreSQL reported insufficient connection capacity" ;;
    *) fail "PostgreSQL capacity-ready event was not observed before the bounded deadline" ;;
  esac
}

api POST /v1/projects "" "$WORK/project.json" >"$WORK/status"
[ "$(cat "$WORK/status")" = 201 ] || fail "project creation failed"
PROJECT_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$WORK/project.json")"
PROJECT_TOKEN="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$WORK/project.json")"
SITE_HOST="prj-${PROJECT_ID#prj_}.${SITE_BASE}"
printf 'Host: %s\nAuthorization: Bearer %s\nContent-Type: application/vnd.manyforge.artifact.v1\n' \
  "$API_HOST" "$PROJECT_TOKEN" >"$WORK/project.headers"
chmod 0600 "$WORK/project.headers"
pass "created one disposable project"

# Store an actual static artifact so the stopped /data archive exercises artifacts as well as SQLite.
python3 - "$WORK/upload.bin" <<'PY'
import hashlib, json, sys
body = b"ManyForge Auth Compose smoke artifact\n"
manifest = json.dumps({"version": 1, "entries": [{
    "path": "index.html", "size": len(body), "sha256": hashlib.sha256(body).hexdigest()
}]}, separators=(",", ":")).encode()
with open(sys.argv[1], "wb") as out:
    out.write(len(manifest).to_bytes(4, "big"))
    out.write(manifest)
    out.write(body)
PY
curl --silent --show-error --max-time 30 -o "$WORK/artifact.json" -w '%{http_code}' \
  -X POST "http://127.0.0.1:${HOST_PORT}/v1/projects/${PROJECT_ID}/artifacts" \
  -H "@$WORK/project.headers" \
  --data-binary "@$WORK/upload.bin" >"$WORK/status"
[ "$(cat "$WORK/status")" = 201 ] || fail "static artifact upload failed"
DIGEST="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["digest"])' "$WORK/artifact.json")"
printf '{"digest":"%s","expectedCurrentDigest":null,"direct":true}' "$DIGEST" >"$WORK/publish.json"
api POST "/v1/projects/${PROJECT_ID}/publish" "$WORK/publish.json" "$WORK/publish-result.json" >"$WORK/status"
[ "$(cat "$WORK/status")" = 200 ] || fail "static artifact publish failed"

echo "== enable Auth, use actual Better Auth HTTP routes, and refuse tenant DB provisioning"
wait_for_auth_capacity
printf '{"enabled":true}' >"$WORK/auth-enable.json"
api PUT "/v1/projects/${PROJECT_ID}/auth" "$WORK/auth-enable.json" "$WORK/auth-config.json" >"$WORK/status"
if [ "$(cat "$WORK/status")" != 200 ]; then
  auth_failure_diagnostic
  fail "project Auth provisioning failed"
fi
python3 - "$WORK/auth-config.json" <<'PY' || fail "Auth did not reach ready state"
import json, sys
v = json.load(open(sys.argv[1]))
raise SystemExit(0 if v.get("enabled") is True and v.get("state") == "ready" else 1)
PY
pass "ManyForge Auth provisioned for the project"

expect_http() {
  local expected="$1" output="$2"; shift 2
  local actual
  actual="$("$@")" || fail "HTTP request failed before receiving a response"
  [ "$actual" = "$expected" ] || fail "HTTP request returned an unexpected status"
}

auth_request() {
  local method="$1" path="$2" json_file="$3" header_file="$4" output="$5"
  local request_headers="$WORK/auth-request.headers"
  printf 'Host: %s\nOrigin: https://%s\nContent-Type: application/json\n' "$SITE_HOST" "$SITE_HOST" >"$request_headers"
  [ -z "$AUTH_COOKIE" ] || printf 'Cookie: %s\n' "$AUTH_COOKIE" >>"$request_headers"
  chmod 0600 "$request_headers"
  local -a options=()
  [ -z "$json_file" ] || options+=(--data-binary "@$json_file")
  curl --silent --show-error --max-time 20 -D "$header_file" -o "$output" -w '%{http_code}' \
    -X "$method" "http://127.0.0.1:${HOST_PORT}${path}" -H "@$request_headers" \
    "${options[@]}"
}

python3 - "$WORK/signup.body.json" <<'PY'
import json, os, sys
with open(sys.argv[1], "w") as out:
    json.dump({"name": "Smoke Test", "email": os.environ["ACCOUNT_EMAIL"], "password": os.environ["ACCOUNT_PASSWORD"]}, out, separators=(",", ":"))
PY
chmod 0600 "$WORK/signup.body.json"
expect_http 200 "$WORK/signup.json" auth_request POST /api/auth/sign-up/email "$WORK/signup.body.json" "$WORK/signup.headers" "$WORK/signup.json"
python3 - "$WORK/signup.json" "$ACCOUNT_EMAIL" <<'PY' || fail "email signup response did not contain the disposable account"
import json, sys
v = json.load(open(sys.argv[1]))
raise SystemExit(0 if v.get("user", {}).get("email") == sys.argv[2] else 1)
PY
pass "disposable account signup succeeded over the published HTTP surface"

python3 - "$WORK/signin.body.json" <<'PY'
import json, os, sys
with open(sys.argv[1], "w") as out:
    json.dump({"email": os.environ["ACCOUNT_EMAIL"], "password": os.environ["ACCOUNT_PASSWORD"]}, out, separators=(",", ":"))
PY
chmod 0600 "$WORK/signin.body.json"
expect_http 200 "$WORK/signin.json" auth_request POST /api/auth/sign-in/email "$WORK/signin.body.json" "$WORK/signin.headers" "$WORK/signin.json"
AUTH_COOKIE="$(python3 - "$WORK/signin.headers" <<'PY'
import sys
parts = []
for line in open(sys.argv[1], errors="replace"):
    if line.lower().startswith("set-cookie:"):
        item = line.split(":", 1)[1].strip().split(";", 1)[0]
        if item.startswith(("__Host-mf_auth.", "__Secure-", "better-auth.")):
            parts.append(item)
print("; ".join(parts))
PY
)"
[ -n "$AUTH_COOKIE" ] || fail "sign-in response did not set an Auth session cookie"
expect_http 200 "$WORK/session.json" auth_request GET /api/auth/get-session "" "$WORK/session.headers" "$WORK/session.json"
python3 - "$WORK/session.json" "$ACCOUNT_EMAIL" <<'PY' || fail "sign-in session did not resolve to the disposable account"
import json, sys
v = json.load(open(sys.argv[1]))
raise SystemExit(0 if v.get("user", {}).get("email") == sys.argv[2] else 1)
PY
pass "existing disposable account signed in and returned a live session"

printf '{}' >"$WORK/signout.body.json"
chmod 0600 "$WORK/signout.body.json"
expect_http 200 "$WORK/signout.json" auth_request POST /api/auth/sign-out "$WORK/signout.body.json" "$WORK/signout.headers" "$WORK/signout.json"
expect_http 200 "$WORK/signed-out-session.json" auth_request GET /api/auth/get-session "" "$WORK/signed-out-session.headers" "$WORK/signed-out-session.json"
python3 - "$WORK/signed-out-session.json" <<'PY' || fail "sign-out left the session active"
import json, sys
v = json.load(open(sys.argv[1]))
raise SystemExit(0 if not v else 1)
PY
pass "sign-out invalidated the session"

# The management endpoint is authorized and must refuse tenant database provisioning because the
# app database address is intentionally empty, even though Auth's platform PostgreSQL is available.
expect_http 503 "$WORK/appdb-refused.json" api POST "/v1/projects/${PROJECT_ID}/database" "" "$WORK/appdb-refused.json"
python3 - "$WORK/appdb-refused.json" <<'PY' || fail "tenant database provisioning was not refused as unconfigured"
import json, sys
v = json.load(open(sys.argv[1]))
raise SystemExit(0 if v.get("error", {}).get("code") == "app_database_unavailable" else 1)
PY
pass "tenant app-database provisioning was refused with the address unset"

echo "== restart the actual ManyForge container and verify the Auth account survives"
if ! compose "$INITIAL_OVERRIDE" restart manyforge >"$WORK/restart.log" 2>&1; then
  fail "ManyForge container restart failed"
fi
if ! compose "$INITIAL_OVERRIDE" up --pull never -d --wait --wait-timeout 180 manyforge >"$WORK/restarted-up.log" 2>&1; then
  fail "ManyForge did not become healthy after restart"
fi
AUTH_COOKIE=""
expect_http 200 "$WORK/restarted-signin.json" auth_request POST /api/auth/sign-in/email "$WORK/signin.body.json" "$WORK/restarted-signin.headers" "$WORK/restarted-signin.json"
python3 - "$WORK/restarted-signin.json" "$ACCOUNT_EMAIL" <<'PY' || fail "sign-in after restart did not authenticate the existing account"
import json, sys
v = json.load(open(sys.argv[1]))
raise SystemExit(0 if v.get("user", {}).get("email") == sys.argv[2] else 1)
PY
pass "the existing Auth account signed in after process restart"

echo "== stopped paired physical backup of SQLite/artifacts and PostgreSQL, restore to fresh volumes"
if ! compose "$INITIAL_OVERRIDE" stop manyforge >"$WORK/stop-manyforge.log" 2>&1; then
  fail "could not stop ManyForge before the consistent backup"
fi
if ! compose "$INITIAL_OVERRIDE" stop postgres >"$WORK/stop-postgres.log" 2>&1; then
  fail "could not stop both state writers for a consistent backup"
fi
docker volume create "$RESTORE_DATA_VOLUME" >/dev/null
docker volume create "$RESTORE_PG_VOLUME" >/dev/null
# tar runs from the already-built PostgreSQL image; CHOWN preserves numeric owners and DAC_OVERRIDE
# permits reading the source volumes' owner-only data (ManyForge uid 65532 and PostgreSQL uid 999).
backup_volume() {
  local source="$1" archive="$2"
  docker run --rm --user 0:0 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=16m \
    --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --security-opt no-new-privileges:true \
    --mount "type=volume,src=${source},dst=/source,readonly" \
    --mount "type=bind,src=${WORK},dst=/backup" \
    --entrypoint /usr/bin/tar "$PG_IMAGE" --numeric-owner -czpf "/backup/${archive}" -C /source .
}
restore_volume() {
  local destination="$1" archive="$2"
  docker run --rm --user 0:0 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=16m \
    --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --security-opt no-new-privileges:true \
    --mount "type=volume,src=${destination},dst=/destination" \
    --mount "type=bind,src=${WORK},dst=/backup,readonly" \
    --entrypoint /usr/bin/tar "$PG_IMAGE" --numeric-owner -xzpf "/backup/${archive}" -C /destination
}
backup_volume "$DATA_VOLUME" manyforge-data.tar.gz || fail "stopped /data volume archive failed"
backup_volume "$PG_VOLUME" manyforge-pg.tar.gz || fail "stopped PostgreSQL volume archive failed"
restore_volume "$RESTORE_DATA_VOLUME" manyforge-data.tar.gz || fail "SQLite/artifact volume restore failed"
restore_volume "$RESTORE_PG_VOLUME" manyforge-pg.tar.gz || fail "PostgreSQL volume restore failed"
docker volume create "$RESTORE_SOCKET_VOLUME" >/dev/null
pass "stopped paired physical archives restored into fresh disposable data and PostgreSQL volumes"

if ! compose "$RESTORE_OVERRIDE" up --pull never -d --wait --wait-timeout 180 manyforge postgres pg-gate >"$WORK/restore-up.log" 2>&1; then
  fail "restored ManyForge/PostgreSQL stack did not become healthy"
fi
assert_mount() {
  local container="$1" volume="$2" destination="$3" mounts
  mounts="$(docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}={{.Destination}}{{"\n"}}{{end}}{{end}}' "$container")" \
    || fail "could not inspect restored container mounts"
  printf '%s\n' "$mounts" | grep -Fqx "${volume}=${destination}" \
    || fail "restored container is not mounted from its expected disposable volume"
}
assert_mount "${PROJECT}-manyforge-1" "$RESTORE_DATA_VOLUME" /data
assert_mount "${PROJECT}-manyforge-1" "$RESTORE_PG_VOLUME" /run/manyforge-pgdata
assert_mount "${PROJECT}-manyforge-1" "$RESTORE_SOCKET_VOLUME" /run/manyforge-pg
assert_mount "${PROJECT}-postgres-1" "$RESTORE_PG_VOLUME" /var/lib/postgresql/data
assert_mount "${PROJECT}-postgres-1" "$RESTORE_SOCKET_VOLUME" /run/manyforge-pg
pass "restored containers are physically mounted from fresh restored volume names"
# A restored /data volume must not bootstrap a new administrator token; the known project ID is the
# original one and its site host/address did not change.
AUTH_COOKIE=""
expect_http 200 "$WORK/restored-signin.json" auth_request POST /api/auth/sign-in/email "$WORK/signin.body.json" "$WORK/restored-signin.headers" "$WORK/restored-signin.json"
python3 - "$WORK/restored-signin.json" "$ACCOUNT_EMAIL" <<'PY' || fail "restored sign-in did not authenticate the existing account"
import json, sys
v = json.load(open(sys.argv[1]))
raise SystemExit(0 if v.get("user", {}).get("email") == sys.argv[2] else 1)
PY
pass "the existing account authenticated after paired SQLite and PostgreSQL restore with the original Auth key"

expect_http 200 "$WORK/restored-releases.json" api GET "/v1/projects/${PROJECT_ID}/releases" "" "$WORK/restored-releases.json"
python3 - "$WORK/restored-releases.json" "$DIGEST" <<'PY' || fail "restored SQLite release record did not retain the artifact digest"
import json, sys
v = json.load(open(sys.argv[1]))
raise SystemExit(0 if v.get("current", {}).get("digest") == sys.argv[2] else 1)
PY
SITE_STATUS="$(curl --silent --show-error --max-time 15 -o "$WORK/restored-site.html" -w '%{http_code}' \
  "http://127.0.0.1:${HOST_PORT}/" -H "Host: ${SITE_HOST}")" || fail "restored site request failed"
[ "$SITE_STATUS" = 200 ] || fail "restored artifact did not serve successfully"
grep -Fq 'ManyForge Auth Compose smoke artifact' "$WORK/restored-site.html" || fail "restored artifact content did not match"
pass "restored SQLite release metadata and physical artifact bytes both survived"

echo
echo "smoke test passed: late PostgreSQL boot, real HTTP Auth, app-database refusal, restart and paired physical restore"
