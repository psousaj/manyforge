#!/usr/bin/env bash
# Host-side backup of one ManyForge installation: the /data volume and the platform PostgreSQL volume, copied from the same
# stopped point (docs/deploy-docker.md, "Backup and restore"). Runs as root on the Docker host; the ManyForge container has
# no Docker socket and never gets one. manyforge-restore.sh sources this file for the shared parts.
#
#   manyforge-backup.sh [--config FILE]             one backup: stop, copy, restart, verify, keep, upload
#   manyforge-backup.sh [--config FILE] --recover   restart what an interrupted backup left stopped
#
# Exit status: 0 done; 1 no local backup, or a service was already down or did not come back healthy (the backup is still
# taken); 2 wrong usage or configuration; 3 the local backup is good but the remote upload failed.
set -Eeuo pipefail

NAME_RE='^manyforge-backup-[0-9]{8}T[0-9]{6}Z\.tar$'
FORMAT=1
DEFAULT_CONFIG=/etc/manyforge/backup.env
DEFAULT_HELPER_IMAGE='ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09'
HELPER_LABEL=manyforge.backup.helper
# Inside /data: caches BoxLite and the server rebuild, state of live VMs, and unfinished uploads. Only the contents are left
# out; the directories themselves stay, with their owner and mode.
DATA_SKIP=(boxlite home tmp sandbox-state mcp-staging store/.staging store/blob-cache)
CONFIG_KEYS=(DATA_VOLUME PG_VOLUME BACKUP_DIR LOCAL_KEEP REMOTE_KEEP MIN_FREE_MIB HEALTH_TIMEOUT HELPER_IMAGE PG_IMAGE
  ARTIFACT_S3_BUCKET BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_PREFIX BACKUP_S3_REGION BACKUP_S3_ACCESS_KEY_ID
  BACKUP_S3_SECRET_ACCESS_KEY S3_MAX_PUT_BYTES S3_LIST_PAGE)

# A closed output (a broken pipe) must not end a run that has the services stopped.
say() { printf 'manyforge-backup: %s\n' "$*" || true; }
warn() { printf 'manyforge-backup: %s\n' "$*" >&2 || true; }
die() { warn "ERROR: $*"; exit 1; }
usage_error() { warn "ERROR: $*"; exit 2; }

# ---- configuration ---------------------------------------------------------------------------------

# The file is parsed, never sourced: a secret with `$` or a backquote stays what it is and nothing in it is executed.
load_config() { # file, required(yes|no)
  local file="$1" required="$2" line number=0 key value known candidate mode
  for key in "${CONFIG_KEYS[@]}"; do unset "$key"; printf -v "$key" '%s' ''; done
  if [ ! -e "$file" ]; then
    [ "$required" = no ] || usage_error "configuration file $file does not exist"
  else
    [ -r "$file" ] || usage_error "configuration file $file is not readable"
    mode="$(stat -c %a "$file")"
    (( (8#$mode & 8#077) == 0 )) || usage_error "configuration file $file holds credentials: chmod 600 it"
    while IFS= read -r line || [ -n "$line" ]; do
      number=$((number + 1))
      line="${line%$'\r'}"
      [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
      # Never echo the line itself: it may be a credential.
      [[ "$line" =~ ^([A-Z0-9_]+)=(.*)$ ]] || usage_error "$file line $number is not KEY=VALUE"
      key="${BASH_REMATCH[1]}"; value="${BASH_REMATCH[2]}"
      if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then value="${BASH_REMATCH[1]}"; fi
      known=no
      for candidate in "${CONFIG_KEYS[@]}"; do [ "$candidate" != "$key" ] || known=yes; done
      [ "$known" = yes ] || usage_error "$file line $number: unknown setting $key"
      printf -v "$key" '%s' "$value"
    done <"$file"
  fi
  : "${BACKUP_DIR:=/srv/manyforge/backups}" "${LOCAL_KEEP:=7}" "${REMOTE_KEEP:=14}" "${MIN_FREE_MIB:=2048}"
  : "${HEALTH_TIMEOUT:=180}" "${HELPER_IMAGE:=$DEFAULT_HELPER_IMAGE}" "${PG_IMAGE:=manyforge-postgres:latest}"
  : "${BACKUP_S3_REGION:=auto}" "${S3_MAX_PUT_BYTES:=5000000000}" "${S3_LIST_PAGE:=1000}"
  for key in REMOTE_KEEP HEALTH_TIMEOUT S3_MAX_PUT_BYTES S3_LIST_PAGE; do
    [[ "${!key}" =~ ^[1-9][0-9]{0,11}$ ]] || usage_error "$key must be a positive integer"
  done
  [[ "$LOCAL_KEEP" =~ ^(0|[1-9][0-9]{0,11})$ ]] || usage_error "LOCAL_KEEP must be 0 or a positive integer"
  [[ "$MIN_FREE_MIB" =~ ^[0-9]{1,9}$ ]] || usage_error "MIN_FREE_MIB must be a number of MiB"
  [[ "$BACKUP_DIR" = /* && "$BACKUP_DIR" != / ]] || usage_error "BACKUP_DIR must be an absolute path"
}

check_volume_name() { # setting, value
  [[ "$2" != *'<'* ]] || usage_error "$1 still holds the placeholder of backup.env.example: put the volume's name (docker volume ls)"
  [[ "$2" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]+$ ]] || usage_error "$1 must be the name of a Docker volume"
}

# Sets REMOTE=yes|no. All of endpoint, bucket, prefix and both credentials, or none of them.
check_remote_config() {
  local key missing='' present=no
  for key in BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_PREFIX BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY; do
    if [ -n "${!key}" ]; then present=yes; else missing="$missing $key"; fi
  done
  REMOTE=no
  [ "$present" = yes ] || return 0
  [ -z "$missing" ] || usage_error "the remote destination is partly configured; missing:$missing"
  # Older curl (7.81, Ubuntu 22.04) does not sign the headers it sends: every request is refused. Say so before stopping anything.
  local version
  version="$(curl -q --version | awk 'NR==1 {print $2}')"
  if ! [[ "$version" =~ ^([0-9]+)\.([0-9]+) ]] || ((BASH_REMATCH[1] * 1000 + BASH_REMATCH[2] < 7088)); then
    usage_error "the remote destination needs curl 7.88 or later (found ${version:-none})"
  fi
  BACKUP_S3_ENDPOINT="${BACKUP_S3_ENDPOINT%/}"
  [[ "$BACKUP_S3_ENDPOINT" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ || "$BACKUP_S3_ENDPOINT" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]] ||
    usage_error "BACKUP_S3_ENDPOINT must be https://host[:port] (plain http only on loopback)"
  [[ "$BACKUP_S3_BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || usage_error "BACKUP_S3_BUCKET is not a bucket name"
  BACKUP_S3_PREFIX="${BACKUP_S3_PREFIX#/}"; BACKUP_S3_PREFIX="${BACKUP_S3_PREFIX%/}"
  [ -n "$BACKUP_S3_PREFIX" ] || usage_error "BACKUP_S3_PREFIX must not be empty"
  [[ "$BACKUP_S3_PREFIX" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ && ! "/$BACKUP_S3_PREFIX/" =~ /\.\.?/ ]] ||
    usage_error "BACKUP_S3_PREFIX may hold only letters, digits, '.', '_', '-' and '/'"
  [[ "$BACKUP_S3_REGION" =~ ^[A-Za-z0-9-]+$ ]] || usage_error "BACKUP_S3_REGION is not a region name"
  [[ "$BACKUP_S3_ACCESS_KEY_ID$BACKUP_S3_SECRET_ACCESS_KEY" != *$'\n'* ]] || usage_error "the S3 credentials contain a newline"
  REMOTE=yes
}

# ManyForge's own objects live under blobs/ and artifacts/ (ADR 0011). Backups never share them.
check_prefix_against_artifacts() { # artifact bucket (may be empty)
  [ "$REMOTE" = yes ] && [ -n "$1" ] && [ "$1" = "$BACKUP_S3_BUCKET" ] || return 0
  case "${BACKUP_S3_PREFIX%%/*}" in
    blobs | artifacts) usage_error "BACKUP_S3_PREFIX is under an artifact key prefix of the artifact bucket" ;;
  esac
}

# ---- shared helpers --------------------------------------------------------------------------------

take_lock() { # wait(yes|no)
  mkdir -p "$BACKUP_DIR"
  exec 9>>"$BACKUP_DIR/.lock"
  flock -n 9
}

# A throwaway container is the only thing that touches volume contents: no network, read-only root, no capabilities but the
# ones asked for. --log-driver none keeps an archive streamed over stdout out of the container's log file.
helper() { # docker run options... -- command...
  local options=()
  while [ "$1" != -- ]; do options+=("$1"); shift; done
  shift
  docker run --rm --pull never --log-driver none --network none --read-only --security-opt no-new-privileges \
    --cap-drop ALL --user 0:0 --label "$HELPER_LABEL=1" --label "$HELPER_LABEL.volume=$DATA_VOLUME" \
    "${options[@]}" --entrypoint "$1" "$HELPER_IMAGE" "${@:2}"
}

ensure_helper_image() {
  docker image inspect "$HELPER_IMAGE" >/dev/null 2>&1 && return 0
  say "pulling the helper image $HELPER_IMAGE"
  docker pull -q "$HELPER_IMAGE" >/dev/null || die "cannot pull the helper image"
}

remove_helpers() {
  local id
  for id in $(docker ps -aq --filter "label=$HELPER_LABEL.volume=$DATA_VOLUME" 2>/dev/null); do
    docker rm -f "$id" >/dev/null 2>&1 || true
  done
}

# A question Docker does not answer is never an answer: these fail instead of saying "nothing there".

# Running containers that mount the volume, without this tool's helpers.
users_of() { # volume
  local id ids helpers
  helpers="$(docker ps -q --no-trunc --filter "label=$HELPER_LABEL")" || return 1
  ids="$(docker ps -q --no-trunc --filter "volume=$1")" || return 1
  helpers=" ${helpers//$'\n'/ } "
  for id in $ids; do
    [[ "$helpers" == *" $id "* ]] || printf '%s\n' "$id"
  done
}

# 0: the container exists; 1: Docker says there is no such container; 2: Docker cannot tell.
container_lookup() { # id
  local error
  error="$(docker container inspect -f . "$1" 2>&1 >/dev/null)" && return 0
  [[ "$error" =~ [Nn]o\ such\ (container|object) ]] && return 1
  return 2
}

daemon_up() { docker version --format '{{.Server.Version}}' >/dev/null 2>&1; }

# Bounded wait for a daemon that is restarting or briefly unreachable.
daemon_ready() {
  daemon_up && return 0
  warn "the Docker daemon does not answer; waiting up to ${HEALTH_TIMEOUT}s"
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  until daemon_up; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 1
  done
}

# Dies unless nothing runs on the volume and nothing has run on it since the mark (nanoseconds since the epoch).
check_unused_since() { # volume, mark, what happened
  local users all id label started
  users="$(users_of "$1")" || die "cannot ask Docker who uses $1; $3"
  [ -z "$users" ] || die "a container started on $1 (redeploy?); $3"
  all="$(docker ps -aq --filter "volume=$1")" || die "cannot ask Docker who used $1; $3"
  for id in $all; do
    label="$(docker inspect -f "{{index .Config.Labels \"$HELPER_LABEL\"}}" "$id")" || die "cannot inspect a container on $1; $3"
    [ "$label" != 1 ] || continue
    started="$(docker inspect -f '{{.State.StartedAt}}' "$id")" || die "cannot inspect a container on $1; $3"
    [[ "$started" = 0001-* ]] || [ "$(date -d "$started" +%s%N)" -lt "$2" ] || die "a container ran on $1; $3"
  done
}

# Long work runs in the background so that a signal reaches the trap at once instead of after the work. It does not inherit
# the lock: when this script is killed, an orphaned child must not keep --recover from restarting the services.
BG_PID=''
in_background() {
  "$@" 9>&- &
  BG_PID=$!
  local code=0
  wait "$BG_PID" || code=$?
  BG_PID=''
  return "$code"
}

sha256_of() { local out; out="$(sha256sum -- "$1")"; printf '%s' "${out%% *}"; }

# ---- S3 (curl) -------------------------------------------------------------------------------------

curl_quote() { local s="${1//\\/\\\\}"; printf '%s' "${s//\"/\\\"}"; }

# The credentials go to curl on stdin (--config -), never in argv or the environment. -q ignores any ~/.curlrc.
# Sets S3_STATUS to the HTTP status (000 when there was no answer); the body goes to the --output the caller gave.
s3_request() { # payload-sha256, curl arguments...
  local payload="$1"
  shift
  S3_STATUS="$(printf 'user = "%s:%s"\n' "$(curl_quote "$BACKUP_S3_ACCESS_KEY_ID")" "$(curl_quote "$BACKUP_S3_SECRET_ACCESS_KEY")" |
    curl -q --config - --aws-sigv4 "aws:amz:$BACKUP_S3_REGION:s3" --silent --show-error --connect-timeout 20 \
      --speed-limit 1024 --speed-time 120 --retry 2 -H "x-amz-content-sha256: $payload" --write-out '%{http_code}' "$@")" || {
    S3_STATUS="${S3_STATUS:-000}"
    return 1
  }
}

EMPTY_SHA256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
s3_url() { printf '%s/%s/%s/%s' "$BACKUP_S3_ENDPOINT" "$BACKUP_S3_BUCKET" "$BACKUP_S3_PREFIX" "$1"; }
s3_error() { # body file
  local code=''
  [ ! -s "$1" ] || code="$(grep -o '<Code>[A-Za-z0-9]*</Code>' "$1" | head -n 1 | sed 's/<[^>]*>//g')" || true
  printf 'HTTP %s%s' "$S3_STATUS" "${code:+ $code}"
}

s3_put() { # file, object name, scratch directory
  local file="$1" name="$2" body="$3/s3.out" size
  size="$(stat -c %s "$file")"
  if [ "$size" -gt "$S3_MAX_PUT_BYTES" ]; then
    warn "$name is $size bytes; this tool uploads with a single PUT, which stops at $S3_MAX_PUT_BYTES bytes (S3 and R2: about 5 GB)"
    return 1
  fi
  : >"$body"
  if ! s3_request "$(sha256_of "$file")" --output "$body" --upload-file "$file" "$(s3_url "$name")" || [ "$S3_STATUS" != 200 ]; then
    warn "upload of $name failed: $(s3_error "$body")"
    return 1
  fi
  : >"$body"
  if ! s3_request "$EMPTY_SHA256" --head --output "$body" "$(s3_url "$name")" || [ "$S3_STATUS" != 200 ] ||
    ! grep -qi "^content-length: $size"$'\r\\?$' "$body"; then
    warn "upload of $name could not be confirmed (HTTP $S3_STATUS)"
    return 1
  fi
}

s3_get() { # object name, destination file
  if ! s3_request "$EMPTY_SHA256" --output "$2" "$(s3_url "$1")" || [ "$S3_STATUS" != 200 ]; then
    warn "download of $1 failed: $(s3_error "$2")"
    rm -f "$2"
    return 1
  fi
}

s3_delete() { # object name, scratch directory
  local body="$2/s3.out"
  : >"$body"
  if ! s3_request "$EMPTY_SHA256" --output "$body" -X DELETE "$(s3_url "$1")" || [[ "$S3_STATUS" != 20[04] ]]; then
    warn "deletion of $1 failed: $(s3_error "$body")"
    return 1
  fi
}

url_encode() {
  local s="$1" out='' c i
  local LC_ALL=C
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [A-Za-z0-9._~-]) out+="$c" ;;
      *) printf -v c '%%%02X' "'$c"; out+="$c" ;;
    esac
  done
  printf '%s' "$out"
}

# Prints the archive names directly under the prefix. Query parameters are in the sorted order SigV4 signs.
s3_list() { # scratch directory
  local body="$1/s3.list" token='' query key name
  while :; do
    query="list-type=2&max-keys=$S3_LIST_PAGE&prefix=$(url_encode "$BACKUP_S3_PREFIX/")"
    [ -z "$token" ] || query="continuation-token=$(url_encode "$token")&$query"
    : >"$body"
    if ! s3_request "$EMPTY_SHA256" --output "$body" "$BACKUP_S3_ENDPOINT/$BACKUP_S3_BUCKET?$query" || [ "$S3_STATUS" != 200 ]; then
      warn "listing the remote backups failed: $(s3_error "$body")"
      return 1
    fi
    while IFS= read -r key; do
      key="${key#<Key>}"; key="${key%</Key>}"
      name="${key#"$BACKUP_S3_PREFIX/"}"
      if [ "$name" != "$key" ] && [[ "$name" =~ $NAME_RE ]]; then printf '%s\n' "$name"; fi
    done < <(grep -o '<Key>[^<]*</Key>' "$body" || true)
    grep -q '<IsTruncated>true</IsTruncated>' "$body" || return 0
    token="$(grep -o '<NextContinuationToken>[^<]*</NextContinuationToken>' "$body" | sed 's/<[^>]*>//g')" || true
    [ -n "$token" ] || { warn "the remote listing is truncated without a continuation token"; return 1; }
  done
}

# ---- stopping and restarting -----------------------------------------------------------------------

STATE_FILE=''
STOPPED=no
STARTED=()

is_running() { docker inspect -f '{{.State.Running}}' "$1"; }

# Containers that mount the volume of a role and are not in the state file: someone else started them. Fails when Docker
# cannot tell.
others_on() { # role
  local id listed data pg
  listed=" $(cut -f2 "$STATE_FILE" | tr '\n' ' ') "
  data="$(users_of "$DATA_VOLUME")" || return 1
  if [ "$1" = data ]; then
    for id in $data; do [[ "$listed" == *" $id "* ]] || printf '%s ' "${id:0:12}"; done
  else
    pg="$(users_of "$PG_VOLUME")" || return 1
    data=" ${data//$'\n'/ } "
    for id in $pg; do
      [[ "$listed" == *" $id "* || "$data" == *" $id "* ]] || printf '%s ' "${id:0:12}"
    done
  fi
}

# Starts one stopped container of the state file. 0: it runs, or nothing is left to do for it; 1: it is down and will stay
# down (removed and not replaced); 2: it may be down and is worth another run (Docker cannot tell, or it did not start).
restart_one() { # role, id, name
  local role="$1" id="$2" name="$3" found=0 running others attempt unsure
  unsure="SERVICE DOWN: Docker cannot tell the state of container $name; run '--recover' again"
  container_lookup "$id" || found=$?
  if [ "$found" = 2 ]; then warn "$unsure"; return 2; fi
  if [ "$found" = 0 ]; then
    # A `docker stop` that was interrupted goes on in the daemon: the container still looks running and would go down
    # after this. Asking again waits until it really is stopped.
    if [ "$(cat "$STATE_FILE.stopping" 2>/dev/null)" = "$id" ]; then
      docker stop "$id" >/dev/null 2>&1 || { warn "$unsure"; return 2; }
    fi
    running="$(is_running "$id")" || { warn "$unsure"; return 2; }
    if [ "$running" = true ]; then STARTED+=("$id"); return 0; fi
  fi
  others="$(others_on "$role")" || { warn "$unsure"; return 2; }
  if [ "$found" = 1 ]; then
    if [ -n "$others" ]; then
      warn "container $name was removed during the backup (redeploy?); ${others% } now runs on the volume"
      return 0
    fi
    warn "SERVICE DOWN: container $name was removed and nothing replaced it: redeploy the stack now"
    return 1
  fi
  if [ -n "$others" ]; then
    warn "not starting $name: ${others% } already runs on the same volume"
    return 0
  fi
  for attempt in 1 2 3; do
    if docker start "$id" >/dev/null; then
      say "started $name"
      STARTED+=("$id")
      return 0
    fi
    warn "docker start $name failed (attempt $attempt of 3)"
    # Spaced, so that a fault of a few seconds is survived.
    if [ "$attempt" != 3 ]; then sleep 5; daemon_ready || break; fi
  done
  warn "SERVICE DOWN: $name did not start: run 'docker start $name' or redeploy the stack"
  return 2
}

# PostgreSQL first, then ManyForge; exactly the containers that were stopped. A container that a redeploy replaced is never
# started next to its replacement, and a service left without any container is reported loudly. Returns non-zero when
# something is or may be down. The state file is removed only when every container in it was accounted for.
restart_services() {
  [ -n "$STATE_FILE" ] && [ -f "$STATE_FILE" ] || return 0
  local role kind id name result down=0 keep=0
  STARTED=()
  if ! daemon_ready; then
    STOPPED=no # the wait is spent: the cleanup trap does not repeat it
    warn "SERVICE DOWN: the Docker daemon does not answer, nothing was restarted; run '--recover' once it does ($STATE_FILE is kept)"
    return 1
  fi
  remove_helpers
  for role in pg data; do
    while IFS=$'\t' read -r -u 8 kind id name; do
      [ "$kind" = "$role" ] || continue
      result=0
      restart_one "$role" "$id" "$name" || result=$?
      [ "$result" = 0 ] || down=1
      [ "$result" != 2 ] || keep=1
    done 8<"$STATE_FILE"
  done
  [ "$keep" = 1 ] || rm -f "$STATE_FILE" "$STATE_FILE.stopping"
  STOPPED=no
  return "$down"
}

# Bounded wait for the restarted containers and whatever else runs on the two volumes: healthy, or running when it has no
# healthcheck. A restarted container that exits again is not healthy, and neither is one Docker cannot describe.
wait_healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT)) id ids pg state found pending
  while :; do
    pending=''
    pg=''
    if ids="$(users_of "$DATA_VOLUME")" && { [ "$PG_VOLUME" = none ] || pg="$(users_of "$PG_VOLUME")"; }; then
      # shellcheck disable=SC2086 # container ids, one word each
      for id in $(printf '%s\n' "${STARTED[@]}" $ids $pg | sort -u); do
        found=0
        container_lookup "$id" || found=$?
        [ "$found" != 1 ] || continue
        state="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}}' "$id" 2>/dev/null)" || state=unknown
        [ "$state" = 'running healthy' ] || pending+=" $(docker inspect -f '{{.Name}}' "$id" 2>/dev/null | tr -d /)($state)"
      done
    else
      pending=' (Docker does not answer)'
    fi
    [ -n "$pending" ] || return 0
    if [ "$SECONDS" -ge "$deadline" ]; then
      warn "not healthy after ${HEALTH_TIMEOUT}s:$pending"
      return 1
    fi
    sleep 1
  done
}

load_state_volumes() { # state file
  local line_role a b
  while IFS=$'\t' read -r line_role a b; do
    if [ "$line_role" = volumes ]; then DATA_VOLUME="$a"; PG_VOLUME="$b"; fi
  done <"$1"
}

recover() {
  STATE_FILE="$BACKUP_DIR/.stopped-containers"
  [ -f "$STATE_FILE" ] || return 0
  warn "an earlier backup was interrupted with services stopped; restarting them"
  local configured_data="$DATA_VOLUME" configured_pg="$PG_VOLUME" code=0
  load_state_volumes "$STATE_FILE"
  if ! restart_services; then code=1; elif ! wait_healthy; then code=1; fi
  DATA_VOLUME="$configured_data"; PG_VOLUME="$configured_pg"
  return "$code"
}

# ---- retention -------------------------------------------------------------------------------------

# Only files of this tool's exact name, only complete ones (with their checksum). The backup just written is never removed,
# except with LOCAL_KEEP=0: then the caller has confirmed it at the remote destination, so it and every older one go.
prune_local() { # current archive name
  local file kept=0
  while IFS= read -r file; do
    [[ "$file" =~ $NAME_RE ]] && [ -f "$BACKUP_DIR/$file.sha256" ] || continue
    kept=$((kept + 1))
    if [ "$LOCAL_KEEP" = 0 ]; then
      [[ "$file" > "$1" ]] && continue
    else
      [ "$kept" -le "$LOCAL_KEEP" ] || [ "$file" = "$1" ] && continue
    fi
    rm -f -- "$BACKUP_DIR/$file" "$BACKUP_DIR/$file.sha256"
    say "removed local backup $file"
  done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'manyforge-backup-*.tar' -printf '%f\n' | sort -r)
}

prune_remote() { # current archive name, scratch directory
  local file kept=0 list="$2/remote.names"
  s3_list "$2" >"$list" || return 1
  while IFS= read -r file; do
    kept=$((kept + 1))
    [ "$kept" -le "$REMOTE_KEEP" ] || [ "$file" = "$1" ] && continue
    s3_delete "$file" "$2" && s3_delete "$file.sha256" "$2" || return 1
    say "removed old remote backup $file"
  done < <(sort -r "$list")
}

# ---- backup ----------------------------------------------------------------------------------------

WORK=''
PARTIAL=''
backup_cleanup() {
  local code=$?
  trap - EXIT
  trap '' INT TERM HUP PIPE
  set +e
  [ -z "$BG_PID" ] || kill "$BG_PID" 2>/dev/null
  if [ "$STOPPED" = yes ]; then
    warn "the backup failed; restarting the services"
    if ! restart_services; then code=1; elif wait_healthy; then warn "services are healthy again"; fi
  fi
  [ -z "$WORK" ] || rm -rf -- "$WORK"
  [ -z "$PARTIAL" ] || rm -f -- "$PARTIAL" "$PARTIAL.sha256"
  exit "$code"
}

report_down() { # service, volume
  local id ids state found=''
  ids="$(docker ps -aq --no-trunc --filter "volume=$2")" || die "cannot ask Docker about $2"
  for id in $ids; do
    state="$(docker inspect -f '{{if not .State.Running}}{{.Name}} (exit code {{.State.ExitCode}}, error "{{.State.Error}}"){{end}}' "$id")" ||
      state="$id (cannot be inspected)"
    [ -z "$state" ] || found+="${found:+; }${state#/}"
  done
  warn "ERROR: SERVICE DOWN: no $1 container runs on $2; stopped on it: ${found:-none}"
}

container_env() { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1"; }

archive_volume() { # volume, destination, tar options...
  local volume="$1" destination="$2"
  shift 2
  helper --cap-add DAC_READ_SEARCH --mount "type=volume,src=$volume,dst=/src,readonly,volume-nocopy" -- \
    tar --numeric-owner "$@" -cf - -C /src . >"$destination"
}

run_backup() {
  check_volume_name DATA_VOLUME "$DATA_VOLUME"
  [ -n "$PG_VOLUME" ] || usage_error "PG_VOLUME must name the PostgreSQL volume, or be 'none' for an installation without it"
  if [ "$PG_VOLUME" != none ]; then
    check_volume_name PG_VOLUME "$PG_VOLUME"
    [ "$PG_VOLUME" != "$DATA_VOLUME" ] || usage_error "DATA_VOLUME and PG_VOLUME are the same"
  fi
  check_remote_config
  [ "$LOCAL_KEEP" != 0 ] || [ "$REMOTE" = yes ] ||
    usage_error "LOCAL_KEEP=0 needs a remote destination: no copy of the backup would be left"
  check_prefix_against_artifacts "$ARTIFACT_S3_BUCKET"
  take_lock || die "another backup or restore is running"
  trap backup_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  trap '' PIPE

  daemon_up || die "the Docker daemon does not answer"
  STATE_FILE="$BACKUP_DIR/.stopped-containers"
  recover || die "the services from the interrupted backup are not healthy; fix that before backing up"
  find "$BACKUP_DIR" -maxdepth 1 -type d -name '.work-manyforge-backup-*' -exec rm -rf -- {} +
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'manyforge-backup-*.partial*' -delete

  local volumes=("$DATA_VOLUME") volume
  [ "$PG_VOLUME" = none ] || volumes+=("$PG_VOLUME")
  for volume in "${volumes[@]}"; do
    docker volume inspect "$volume" >/dev/null 2>&1 || die "volume $volume does not exist"
  done
  ensure_helper_image
  remove_helpers

  # What runs on the volumes now. By volume, not by name: the platform renames containers on every deploy.
  local data_ids pg_ids='' id absent=no
  data_ids="$(users_of "$DATA_VOLUME")" || die "cannot ask Docker who uses $DATA_VOLUME"
  if [ "$PG_VOLUME" != none ]; then
    local pg_users
    pg_users="$(users_of "$PG_VOLUME")" || die "cannot ask Docker who uses $PG_VOLUME"
    for id in $pg_users; do
      [[ $'\n'"$data_ids"$'\n' == *$'\n'"$id"$'\n'* ]] || pg_ids+="$id"$'\n'
    done
  fi
  for id in $data_ids $pg_ids; do
    [ "$(docker inspect -f '{{.HostConfig.AutoRemove}} {{.State.Paused}}' "$id")" = 'false false' ] ||
      die "container $(docker inspect -f '{{.Name}}' "$id" | tr -d /) is paused or started with --rm and could not be restarted; wait for it to finish"
  done

  local image='' image_id='' commit='' artifact_bucket='' on_data environment
  on_data="$(docker ps -aq --no-trunc --filter "volume=$DATA_VOLUME")" || die "cannot ask Docker about $DATA_VOLUME"
  for id in $on_data; do
    [ -z "$artifact_bucket" ] || break
    environment="$(container_env "$id")" || die "cannot inspect a container on $DATA_VOLUME"
    artifact_bucket="$(sed -n 's/^MANYFORGE_S3_BUCKET=//p' <<<"$environment")"
    if [ "$PG_VOLUME" = none ] && [ -n "$(sed -n '/^MANYFORGE_AUTH_DATABASE_URL=./p' <<<"$environment")" ]; then
      usage_error "this installation uses PostgreSQL (MANYFORGE_AUTH_DATABASE_URL is set) but PG_VOLUME is 'none'"
    fi
  done
  check_prefix_against_artifacts "$artifact_bucket"
  id="${data_ids%%$'\n'*}"
  if [ -n "$id" ]; then
    image="$(docker inspect -f '{{.Config.Image}}' "$id")"
    image_id="$(docker inspect -f '{{.Image}}' "$id")"
    commit="$(container_env "$id" | sed -n 's/^SOURCE_COMMIT=//p')"
    [ -n "$commit" ] || commit="$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$id")"
    [ "$commit" != '<no value>' ] || commit=''
  fi

  # A volume nobody runs on means a service is already down. Its data is still worth copying, but the run fails and removes
  # nothing. ManyForge mounts a subpath of the PostgreSQL volume, so only other containers (pg_ids) count for PostgreSQL.
  if [ -z "$data_ids" ]; then report_down ManyForge "$DATA_VOLUME"; absent=yes; fi
  if [ "$PG_VOLUME" != none ] && [ -z "$pg_ids" ]; then report_down PostgreSQL "$PG_VOLUME"; absent=yes; fi

  # Refuse for lack of space before anything is stopped: the raw tar and its compressed copies need at most twice the data.
  local mounts=(--mount "type=volume,src=$DATA_VOLUME,dst=/src/data,readonly,volume-nocopy")
  [ "$PG_VOLUME" = none ] || mounts+=(--mount "type=volume,src=$PG_VOLUME,dst=/src/pg,readonly,volume-nocopy")
  local used code=0
  used="$(helper --cap-add DAC_READ_SEARCH "${mounts[@]}" -- sh -c '
    test -f /src/data/manyforge.db || exit 10
    [ ! -d /src/pg ] || test -s /src/pg/PG_VERSION || test -d /src/pg/statfs-probe || exit 11
    total=$(du -sk /src 2>/dev/null | cut -f1)
    cd /src/data
    for d in "$@"; do [ ! -d "$d" ] || total=$((total - $(du -sk "$d" 2>/dev/null | cut -f1))); done
    echo "$total"' sh "${DATA_SKIP[@]}")" || code=$?
  case "$code" in
    0) ;;
    10) die "volume $DATA_VOLUME holds no manyforge.db: wrong DATA_VOLUME?" ;;
    11) die "volume $PG_VOLUME is not a PostgreSQL volume of this stack: wrong PG_VOLUME?" ;;
    *) die "could not inspect the volumes (status $code)" ;;
  esac
  local free need
  free="$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4}')"
  need=$((2 * used + MIN_FREE_MIB * 1024))
  [ "$free" -ge "$need" ] ||
    die "not enough disk in $BACKUP_DIR: $((free / 1024)) MiB free, $((need / 1024)) MiB needed (data twice plus MIN_FREE_MIB=$MIN_FREE_MIB)"

  local stamp name
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  name="manyforge-backup-$stamp.tar"
  [ ! -e "$BACKUP_DIR/$name" ] || die "$name already exists"
  WORK="$BACKUP_DIR/.work-${name%.tar}"
  mkdir "$WORK"

  # ---- stopped ----
  {
    printf 'volumes\t%s\t%s\n' "$DATA_VOLUME" "$PG_VOLUME"
    for id in $data_ids; do printf 'data\t%s\t%s\n' "$id" "$(docker inspect -f '{{.Name}}' "$id" | tr -d /)"; done
    for id in $pg_ids; do printf 'pg\t%s\t%s\n' "$id" "$(docker inspect -f '{{.Name}}' "$id" | tr -d /)"; done
  } >"$STATE_FILE.tmp"
  sync -f "$STATE_FILE.tmp"
  mv "$STATE_FILE.tmp" "$STATE_FILE"
  sync "$BACKUP_DIR" # the rename too must survive a power loss once something is stopped
  STOPPED=yes
  local stop_started_ms stopped_at
  stop_started_ms="$(date +%s%3N)"
  for id in $data_ids $pg_ids; do
    say "stopping $(docker inspect -f '{{.Name}}' "$id" | tr -d /)"
    # Each container's own stop timeout applies.
    printf '%s' "$id" >"$STATE_FILE.stopping"
    docker stop "$id" >/dev/null 9>&- || die "could not stop a container"
    rm -f "$STATE_FILE.stopping"
    [ "$(docker inspect -f '{{.State.ExitCode}}' "$id")" != 137 ] ||
      warn "a container had to be killed at the end of its stop timeout; the copy is crash-consistent"
  done
  stopped_at="$(date +%s%N)"
  local users
  for volume in "${volumes[@]}"; do
    users="$(users_of "$volume")" || die "cannot ask Docker who uses $volume"
    [ -z "$users" ] || die "something started on $volume while the services were being stopped"
  done

  say "copying $DATA_VOLUME"
  local skip=(--anchored) directory
  for directory in "${DATA_SKIP[@]}"; do skip+=("--exclude=./$directory/*"); done
  in_background archive_volume "$DATA_VOLUME" "$WORK/data.tar" "${skip[@]}" || die "copying $DATA_VOLUME failed"
  if [ "$PG_VOLUME" != none ]; then
    say "copying $PG_VOLUME"
    in_background archive_volume "$PG_VOLUME" "$WORK/pg.tar" || die "copying $PG_VOLUME failed"
  fi

  # Anything that ran on a volume while it was being copied makes the pair inconsistent.
  for volume in "${volumes[@]}"; do
    check_unused_since "$volume" "$stopped_at" "discarding the copy"
  done

  restart_services || die "a service did not come back"
  local up_ms
  up_ms="$(date +%s%3N)"
  [ -z "$data_ids$pg_ids" ] ||
    say "services were down for $(awk -v ms=$((up_ms - stop_started_ms)) 'BEGIN {printf "%.1f", ms / 1000}') s (first stop to last start)"

  # ---- services are back: everything below costs no downtime ----
  local healthy=yes
  wait_healthy || healthy=no
  [ "$absent" = no ] || healthy=no
  [ "$healthy" = no ] ||
    say "services are healthy ($(awk -v ms=$(($(date +%s%3N) - stop_started_ms)) 'BEGIN {printf "%.1f", ms / 1000}') s after the first stop)"

  local members=(data.tar) pg_version=none migration
  [ "$PG_VOLUME" = none ] || members+=(pg.tar)
  if [ -f "$WORK/pg.tar" ]; then
    pg_version="$(tar -xOf "$WORK/pg.tar" ./PG_VERSION 2>/dev/null || echo none)"
  fi
  # The schema_migrations rows are the id immediately followed by its 64-character checksum, in the database or its WAL.
  migration="$({ tar -xOf "$WORK/data.tar" ./manyforge.db 2>/dev/null; tar -xOf "$WORK/data.tar" ./manyforge.db-wal 2>/dev/null || true; } |
    grep -aoE '0[0-9]{3}_[a-z0-9_]+[0-9a-f]{64}' | sed -E 's/.{64}$//' | sort | tail -n 1)" || migration=''

  say "compressing"
  local member
  for member in "${members[@]}"; do
    in_background gzip -- "$WORK/$member" || die "compression failed"
  done
  {
    printf 'format=%s\ncreated=%s\n' "$FORMAT" "$stamp"
    printf 'volumes=%s\n' "$([ "$PG_VOLUME" = none ] && echo data || echo data,pg)"
    printf 'data_volume=%s\npg_volume=%s\n' "$DATA_VOLUME" "$PG_VOLUME"
    printf 'image=%s\nimage_id=%s\ncommit=%s\n' "$image" "$image_id" "$commit"
    printf 'sqlite_migration=%s\npg_version=%s\n' "$migration" "$pg_version"
    for member in "${members[@]}"; do printf 'sha256.%s.gz=%s\n' "$member" "$(sha256_of "$WORK/$member.gz")"; done
  } >"$WORK/manifest.txt"

  PARTIAL="$BACKUP_DIR/$name.partial"
  local packed=(manifest.txt)
  for member in "${members[@]}"; do packed+=("$member.gz"); done
  in_background tar -cf "$PARTIAL" -C "$WORK" "${packed[@]}" || die "writing the archive failed"

  say "verifying"
  for member in "${members[@]}"; do
    rm -f -- "$WORK/$member.gz"
    tar -xOf "$PARTIAL" "$member.gz" >"$WORK/check.gz"
    [ "$(sha256_of "$WORK/check.gz")" = "$(sed -n "s/^sha256\.$member\.gz=//p" "$WORK/manifest.txt")" ] ||
      die "$member.gz does not match the manifest"
    in_background gzip -t -- "$WORK/check.gz" || die "$member.gz is not a valid gzip stream"
  done
  rm -f -- "$WORK/check.gz"
  printf '%s  %s\n' "$(sha256_of "$PARTIAL")" "$name" >"$BACKUP_DIR/$name.sha256"
  sync -f "$PARTIAL"
  mv -- "$PARTIAL" "$BACKUP_DIR/$name"
  PARTIAL=''
  say "LOCAL BACKUP OK: $BACKUP_DIR/$name ($(stat -c %s "$BACKUP_DIR/$name") bytes)"
  # With the services unhealthy, older backups may be what is needed: remove none. With LOCAL_KEEP=0 nothing is removed
  # before the upload is confirmed.
  if [ "$healthy" = no ]; then
    warn "services are not healthy: no older backup is removed"
  elif [ "$LOCAL_KEEP" != 0 ]; then
    prune_local "$name"
  fi

  local result=0
  if [ "$REMOTE" = yes ]; then
    say "uploading to s3://$BACKUP_S3_BUCKET/$BACKUP_S3_PREFIX/"
    # The checksum goes first: an archive that is listed always has its checksum.
    if in_background s3_put "$BACKUP_DIR/$name.sha256" "$name.sha256" "$WORK" &&
      in_background s3_put "$BACKUP_DIR/$name" "$name" "$WORK"; then
      say "REMOTE UPLOAD OK: $BACKUP_S3_PREFIX/$name"
      if [ "$healthy" = yes ]; then
        prune_remote "$name" "$WORK" || { warn "REMOTE RETENTION FAILED (the upload is good)"; result=3; }
        [ "$LOCAL_KEEP" != 0 ] || prune_local "$name"
      fi
    else
      warn "REMOTE UPLOAD FAILED: the only copy of this backup is local: $BACKUP_DIR/$name is good and was kept; no remote backup was removed"
      result=3
    fi
  else
    say "no remote destination configured"
  fi
  if [ "$healthy" = no ]; then
    warn "ERROR: the backup was written but the services are not healthy"
    result=1
  fi
  exit "$result"
}

main() {
  local config="${MANYFORGE_BACKUP_CONFIG:-$DEFAULT_CONFIG}" mode=backup
  while [ $# -gt 0 ]; do
    case "$1" in
      --config) [ $# -ge 2 ] || usage_error "--config needs a file"; config="$2"; shift 2 ;;
      --recover) mode=recover; shift ;;
      -h | --help) sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 0 ;;
      *) usage_error "unknown argument $1" ;;
    esac
  done
  umask 077
  load_config "$config" yes
  if [ "$mode" = recover ]; then
    # A held lock means a backup is running and owns the state file.
    [ -f "$BACKUP_DIR/.stopped-containers" ] || exit 0
    take_lock || { say "a backup is running; leaving its services to it"; exit 0; }
    recover || exit 1
    exit 0
  fi
  run_backup
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
