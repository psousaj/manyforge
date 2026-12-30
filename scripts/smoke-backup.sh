#!/usr/bin/env bash
# Local end-to-end test of deploy/backup (issue #17) with disposable, uniquely named containers, volumes and images.
# Removes everything it created, also on failure. Takes a few minutes.
#
#   scripts/smoke-backup.sh            all sections
#   scripts/smoke-backup.sh tools      only the failure paths, retention and S3 (stand-in containers, no image build)
#   scripts/smoke-backup.sh stack      only the round trip with the real images of docker-compose.coolify.yml
#
# The round trip runs ManyForge in artifact-hosting mode (real microVMs, so the restore must re-create them without the
# excluded BoxLite state) when /dev/kvm can be opened, else in static-artifact-only mode; SMOKE_STATIC=1 forces static.
# The remote destination is a disposable SeaweedFS S3 server (header SigV4). Cloudflare R2 itself is not exercised.
# Needs: docker with compose v2, openssl, python3, curl, flock. Builds images and pulls the helper and S3 images.
set -Eeuo pipefail
export LC_ALL=C

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
SECTIONS="${1:-all}"
case "$SECTIONS" in all | tools | stack) ;; *) echo "usage: $0 [all|tools|stack]" >&2; exit 2 ;; esac
for tool in docker openssl python3 curl tar gzip sha256sum flock; do
  command -v "$tool" >/dev/null || { echo "missing required tool: $tool" >&2; exit 2; }
done

BACKUP="$ROOT/deploy/backup/manyforge-backup.sh"
RESTORE="$ROOT/deploy/backup/manyforge-restore.sh"
BASE="ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09"
S3_IMAGE="chrislusf/seaweedfs@sha256:ac75168c58bd25cb9a01ae7e41647373c53a20894ed5696f3aa2d17f12a29e6f"
P="mfbk$(openssl rand -hex 4)"
mkdir -p /tmp/opencode
WORK="$(mktemp -d /tmp/opencode/mf-smoke-backup.XXXXXX)"
CHECKS=0
FAILURES=0
CODE=0
BG=''
COMPOSE_OVERRIDE=''
IMAGES=("manyforge-smoke:$P" "manyforge-postgres-smoke:$P" "manyforge-pg-gate-smoke:$P" "$P-tar-fails" "$P-tar-blocks" "$P-tar-half")

pass() { CHECKS=$((CHECKS + 1)); echo "ok   - $1"; }
fail() { CHECKS=$((CHECKS + 1)); FAILURES=$((FAILURES + 1)); echo "FAIL - $1" >&2; [ -z "${2:-}" ] || echo "       $2" >&2; }
check() { local name="$1"; shift; if "$@"; then pass "$name"; else fail "$name"; fi; }
abort() { fail "$1" "${2:-}"; exit 1; }

cleanup() {
  local code=$? id
  trap - EXIT INT TERM
  set +e
  [ -z "$BG" ] || kill -9 "$BG" 2>/dev/null
  [ -z "$COMPOSE_OVERRIDE" ] || compose down --volumes --remove-orphans >/dev/null 2>&1
  for id in $(docker ps -aq --filter "name=$P"); do docker rm -f "$id" >/dev/null 2>&1; done
  for id in $(docker ps -a --format '{{.ID}} {{.Label "manyforge.backup.helper.volume"}}' | awk -v p="$P" 'index($2, p) == 1 {print $1}'); do
    docker rm -f "$id" >/dev/null 2>&1
  done
  for id in $(docker volume ls -q --filter "name=$P"); do docker volume rm -f "$id" >/dev/null 2>&1; done
  docker image rm -f "${IMAGES[@]}" >/dev/null 2>&1
  # Files the S3 server or a container created may belong to another uid.
  rm -rf "$WORK" 2>/dev/null || docker run --rm -v "$(dirname "$WORK"):/w" "$BASE" rm -rf "/w/$(basename "$WORK")"
  exit "$code"
}
trap cleanup EXIT INT TERM

# Recording shims: whatever the tools put in a process argument list ends up in argv.log.
mkdir "$WORK/shim"
printf '#!/bin/sh\nprintf "%%s\\n" "curl $*" >>"%s/argv.log"\nexec %s "$@"\n' "$WORK" "$(command -v curl)" >"$WORK/shim/curl"
# The docker shim can also play a daemon that does not answer the commands matching a pattern, for a while (see fault). Only
# the tools under test go through it; the real daemon is never touched.
cat >"$WORK/shim/docker" <<EOF
#!/bin/sh
printf '%s\\n' "docker \$*" >>"$WORK/argv.log"
if [ -f "$WORK/fault" ] && [ "\$(date +%s)" -lt "\$(cat "$WORK/fault.until")" ]; then
  case "\$*" in \$(cat "$WORK/fault")) echo "Cannot connect to the Docker daemon (simulated)" >&2; exit 1 ;; esac
fi
exec $(command -v docker) "\$@"
EOF
chmod +x "$WORK/shim/curl" "$WORK/shim/docker"
fault() { # shell pattern over the docker arguments, seconds
  printf '%s' "$(($(date +%s) + ${2:-3600}))" >"$WORK/fault.until"
  printf '%s' "$1" >"$WORK/fault"
}
heal() { rm -f "$WORK/fault" "$WORK/fault.until"; }

# Runs a tool, keeps its whole output in tool.log, shows it indented; exit status in CODE, output in $WORK/out.
run() {
  CODE=0
  PATH="$WORK/shim:$PATH" "$@" >"$WORK/out" 2>&1 || CODE=$?
  sed 's/^/    | /' "$WORK/out"
  cat "$WORK/out" >>"$WORK/tool.log"
}
said() { grep -qE -- "$1" "$WORK/out"; }
expect() { # description, exit status, pattern
  if [ "$CODE" = "$2" ] && said "$3"; then pass "$1"; else fail "$1" "status $CODE (wanted $2), pattern '$3'"; fi
}
poll() { # bounded wait for a condition
  local deadline=$((SECONDS + 90))
  until "$@"; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.2
  done
}

# ---- S3 test server --------------------------------------------------------------------------------
S3_KEY="AKIA$(openssl rand -hex 8 | tr a-f A-F)"
S3_SECRET="smoke-secret-$(openssl rand -hex 20)"
BUCKET=manyforge-backups
mkdir "$WORK/s3conf"
printf '{"identities":[{"name":"smoke","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List","Tagging"]}]}' \
  "$S3_KEY" "$S3_SECRET" >"$WORK/s3conf/s3.json"
chmod 0755 "$WORK" "$WORK/s3conf"
chmod 0644 "$WORK/s3conf/s3.json"
docker run -d --name "$P-s3" -p 127.0.0.1::8333 -v "$WORK/s3conf/s3.json:/etc/s3.json:ro" "$S3_IMAGE" \
  server -s3 -s3.config=/etc/s3.json -dir=/data >/dev/null
S3_URL="http://127.0.0.1:$(docker port "$P-s3" 8333/tcp | head -n 1 | sed 's/.*://')"
s3() { # method path [curl options...]
  local method="$1" path="$2"
  shift 2
  printf 'user = "%s:%s"\n' "$S3_KEY" "$S3_SECRET" |
    curl -q --config - --aws-sigv4 aws:amz:auto:s3 -sS -X "$method" "$S3_URL/$path" "$@"
}
make_bucket() { [ "$(s3 PUT "$BUCKET" -o /dev/null -w '%{http_code}' 2>/dev/null || true)" = 200 ]; }
poll make_bucket || abort "the S3 test server did not come up"
s3_keys() { s3 GET "$BUCKET?list-type=2" -f | { grep -o '<Key>[^<]*</Key>' || true; } | sed 's/<[^>]*>//g' | sort; }
pass "disposable S3 server is up"

write_config() { # file, data volume, pg volume, backup dir, extra lines...
  local file="$1"
  { printf 'DATA_VOLUME=%s\nPG_VOLUME=%s\nBACKUP_DIR=%s\nMIN_FREE_MIB=100\n' "$2" "$3" "$4"; shift 4; [ $# = 0 ] || printf '%s\n' "$@"; } >"$file"
  chmod 0600 "$file"
}
remote_lines() { # prefix
  printf 'BACKUP_S3_ENDPOINT=%s\nBACKUP_S3_BUCKET=%s\nBACKUP_S3_PREFIX=%s\nBACKUP_S3_ACCESS_KEY_ID=%s\nBACKUP_S3_SECRET_ACCESS_KEY=%s\n' \
    "$S3_URL" "$BUCKET" "$1" "$S3_KEY" "$S3_SECRET"
}
archives() { find "$1" -maxdepth 1 -name 'manyforge-backup-*.tar' -printf '%f\n' 2>/dev/null | sort; }
in_volume() { # volume, shell command run at its root as root
  docker run --rm -v "$1:/v" -w /v "$BASE" sh -ec "$2"
}
listing() { in_volume "$1" 'find . -printf "%P %y %U:%G %m %s\n" | sort'; }
empty_volume() { [ -z "$(in_volume "$1" 'find . -mindepth 1 -print -quit')" ]; }

# ====================================================================================================
tools_section() {
  echo "== stand-in containers: failure paths, locking, restore refusals, retention, S3"
  local data="$P-s-data" pg="$P-s-pg" app="$P-s-app" db="$P-s-db" dir="$WORK/s-backups" cfg="$WORK/s.env" remote="$WORK/s-remote.env"
  docker volume create "$data" >/dev/null
  docker volume create "$pg" >/dev/null
  local migration="0031_smoke_migration"
  in_volume "$data" "
    printf 'x${migration}$(printf 'ab%.0s' {1..32})y' >manyforge.db
    mkdir -p store/artifacts/p/d/serve/tmp store/artifacts/p/d/serve/boxlite runtime/logs boxlite/images home/.local tmp sandbox-state/sandboxes mcp-staging/u store/.staging/s store/blob-cache
    echo keep >store/artifacts/p/d/serve/tmp/page; echo keep >store/artifacts/p/d/serve/boxlite/page; echo log >runtime/logs/i.log
    for f in boxlite/images/junk home/.local/junk tmp/junk sandbox-state/sandboxes/junk mcp-staging/u/junk store/.staging/s/junk store/blob-cache/junk; do echo junk >\$f; done
    head -c 3000000 /dev/urandom >store/big
    ln -s big store/link
    chown -R 65532:65532 .; chmod 0700 . boxlite home tmp; chmod 0600 manyforge.db; chmod 0640 runtime/logs/i.log"
  in_volume "$pg" "printf '17\n' >PG_VERSION; mkdir statfs-probe base; head -c 100000 /dev/urandom >base/table; chmod 0600 base/table PG_VERSION; chown -R 999:999 .; chmod 0700 . base"
  local stay='trap "exit 0" TERM; sleep infinity & wait'
  start_app() { # name
    docker run -d --name "$1" --health-cmd 'test ! -e /data/unhealthy' --health-interval 1s --health-retries 2 --health-start-period 1s \
      -v "$data:/data" -v "$pg:/pgsub" "$BASE" sh -c "$stay" >/dev/null
  }
  docker run -d --name "$db" --health-cmd true --health-interval 1s -v "$pg:/pg" "$BASE" sh -c "$stay" >/dev/null
  start_app "$app"
  # A container on an unrelated volume with a longer name must never be touched.
  docker volume create "$data-other" >/dev/null
  docker run -d --name "$P-s-bystander" -v "$data-other:/x" "$BASE" sh -c "$stay" >/dev/null
  local bystander_started
  bystander_started="$(docker inspect -f '{{.State.StartedAt}}' "$P-s-bystander")"
  # Helper images with a tar that fails, one that waits for USR1 before the real one, and one that extracts and then fails on a
  # PostgreSQL volume.
  mkdir "$WORK/fails" "$WORK/blocks" "$WORK/half"
  printf '#!/bin/sh\nexit 2\n' >"$WORK/fails/tar"
  printf '#!/bin/sh\ntrap '\''exec /usr/bin/tar "$@"'\'' USR1\nsleep infinity &\nwait\n' >"$WORK/blocks/tar"
  printf '#!/bin/sh\n/usr/bin/tar "$@" || exit\n[ ! -e /target/PG_VERSION ]\n' >"$WORK/half/tar"
  local name
  for name in fails blocks half; do
    printf 'FROM %s\nCOPY --chmod=0755 tar /usr/local/bin/tar\n' "$BASE" >"$WORK/$name/Dockerfile"
    docker build -q -t "$P-tar-$name" "$WORK/$name" >/dev/null
  done

  write_config "$cfg" "$data" "$pg" "$dir"
  write_config "$remote" "$data" "$pg" "$dir" "$(remote_lines "host/a")" S3_LIST_PAGE=2
  both_healthy() {
    [ "$(docker inspect -f '{{.State.Running}} {{.State.Health.Status}}' "$app" "$db" 2>/dev/null | sort -u)" = 'true healthy' ]
  }
  poll both_healthy || abort "the stand-ins did not become healthy"
  untouched() { docker inspect -f '{{.State.StartedAt}}' "$app" "$db"; }

  echo "-- a good backup"
  local source_data source_pg
  source_data="$(listing "$data")"
  source_pg="$(listing "$pg")"
  run "$BACKUP" --config "$cfg"
  expect "backup succeeds and says the local copy is good" 0 'LOCAL BACKUP OK'
  expect "downtime is reported" 0 'services were down for [0-9.]+ s'
  check "both containers run and are healthy again" both_healthy
  local finished_app finished_db started_app started_db
  finished_app="$(date -d "$(docker inspect -f '{{.State.FinishedAt}}' "$app")" +%s%N)"
  finished_db="$(date -d "$(docker inspect -f '{{.State.FinishedAt}}' "$db")" +%s%N)"
  started_app="$(date -d "$(docker inspect -f '{{.State.StartedAt}}' "$app")" +%s%N)"
  started_db="$(date -d "$(docker inspect -f '{{.State.StartedAt}}' "$db")" +%s%N)"
  check "ManyForge stopped before PostgreSQL" [ "$finished_app" -lt "$finished_db" ]
  check "PostgreSQL started before ManyForge" [ "$started_db" -lt "$started_app" ]
  check "the unrelated container was not restarted" [ "$(docker inspect -f '{{.State.StartedAt}}' "$P-s-bystander")" = "$bystander_started" ]
  local first
  first="$dir/$(archives "$dir" | tail -n 1)"
  check "archive and checksum are private (0600)" [ "$(stat -c %a "$first" "$first.sha256" | sort -u)" = 600 ]
  check "sha256sum -c accepts the sidecar" sh -c "cd '$dir' && sha256sum -c --quiet '$(basename "$first").sha256'"
  tar -xOf "$first" manifest.txt >"$WORK/manifest"
  check "manifest: format, volumes, PostgreSQL major, SQLite migration" \
    sh -c "grep -qx format=1 '$WORK/manifest' && grep -qx volumes=data,pg '$WORK/manifest' && grep -qx pg_version=17 '$WORK/manifest' && grep -qx sqlite_migration=$migration '$WORK/manifest'"
  tar -xOf "$first" data.tar.gz | tar -tzf - >"$WORK/names"
  check "caches, live VM state and staging are left out" sh -c "! grep -q junk '$WORK/names'"
  check "their directories and look-alike names deeper down are kept" \
    sh -c "grep -qx ./boxlite/ '$WORK/names' && grep -qx ./tmp/ '$WORK/names' && grep -qx ./store/artifacts/p/d/serve/boxlite/page '$WORK/names' && grep -qx ./store/artifacts/p/d/serve/tmp/page '$WORK/names'"
  check "no work or partial files remain" [ -z "$(find "$dir" -name '.work-*' -o -name '*.partial' -o -name '.stopped-containers')" ]

  echo "-- restore into new volumes keeps owners, modes and content"
  run "$RESTORE" --config "$cfg" --data-volume "$P-r-data" --pg-volume "$P-r-pg" "$first"
  expect "restore succeeds and prints the next steps" 0 'RESTORE OK'
  check "/data: same files, owners, modes and sizes (minus the excluded ones)" \
    [ "$(listing "$P-r-data" | grep -v ' d ')" = "$(grep -v ' d ' <<<"$source_data" | grep -v junk)" ]
  check "/data root keeps uid 65532 and mode 0700" [ "$(in_volume "$P-r-data" 'stat -c %u:%g:%a . manyforge.db' | tr '\n' ' ')" = '65532:65532:700 65532:65532:600 ' ]
  check "PostgreSQL volume is identical" [ "$(listing "$P-r-pg" | grep -v ' d ')" = "$(grep -v ' d ' <<<"$source_pg")" ]
  check "PostgreSQL root keeps uid 999 and mode 0700" [ "$(in_volume "$P-r-pg" 'stat -c %u:%g:%a .')" = 999:999:700 ]

  echo "-- restore refusals"
  run "$RESTORE" --config "$cfg" --data-volume "$P-r-data" --pg-volume "$P-r-pg" "$first"
  expect "non-empty target volumes are refused" 1 'is not empty'
  docker volume create "$P-n-data" >/dev/null
  docker volume create "$P-n-pg" >/dev/null
  in_volume "$P-n-pg" 'touch leftover'
  run "$RESTORE" --config "$cfg" --data-volume "$P-n-data" --pg-volume "$P-n-pg" "$first"
  expect "one non-empty volume refuses the whole restore" 1 'is not empty'
  check "and the other one stays empty" empty_volume "$P-n-data"
  in_volume "$P-n-pg" 'rm leftover'
  docker run -d --name "$P-s-user" -v "$P-n-pg:/x" "$BASE" sh -c "$stay" >/dev/null
  run "$RESTORE" --config "$cfg" --data-volume "$P-n-data" --pg-volume "$P-n-pg" "$first"
  expect "a target in use is refused" 1 'in use by a running container'
  docker rm -f "$P-s-user" >/dev/null

  refused() { # description, pattern, archive
    run "$RESTORE" --config "$cfg" --data-volume "$P-c-data" --pg-volume "$P-c-pg" "$3"
    expect "$1" 1 "$2"
    check "  ... and no volume was created" sh -c "! docker volume inspect $P-c-data $P-c-pg >/dev/null 2>&1"
  }
  local bad="$WORK/bad"
  mkdir "$bad"
  cp "$first" "$bad/a.tar"
  printf 'zzzz' | dd of="$bad/a.tar" bs=1 seek=20000 conv=notrunc status=none
  cp "$first.sha256" "$bad/a.tar.sha256"
  refused "a corrupted archive is refused by its checksum" 'checksum mismatch' "$bad/a.tar"
  cp "$first" "$bad/b.tar"
  refused "an archive without checksum is refused" 'cannot be verified' "$bad/b.tar"
  reseal() { sha256sum "$1" | cut -c1-64 >"$1.sha256"; }
  forge() { # name, sed expression on the manifest
    mkdir "$bad/$1"
    tar -xf "$first" -C "$bad/$1"
    sed -i "$2" "$bad/$1/manifest.txt"
    tar -cf "$bad/$1.tar" -C "$bad/$1" manifest.txt data.tar.gz pg.tar.gz
    reseal "$bad/$1.tar"
  }
  forge format 's/^format=1/format=2/'
  refused "an unsupported format is refused" "unsupported backup format" "$bad/format.tar"
  forge major 's/^pg_version=17/pg_version=16/'
  refused "another PostgreSQL major is refused" 'PostgreSQL 16' "$bad/major.tar"
  forge member 's/^\(sha256.pg.tar.gz=\)./\10/; s/^\(sha256.pg.tar.gz=\)0\(.\)/\1f\2/'
  refused "a member that does not match the manifest is refused" 'does not match the manifest' "$bad/member.tar"
  mkdir -p "$bad/evil/in"
  echo evil >"$bad/evil/escape"
  tar -xf "$first" -C "$bad/evil" manifest.txt pg.tar.gz
  tar -czf "$bad/evil/data.tar.gz" -C "$bad/evil/in" -P ../escape
  sed -i "s/^sha256.data.tar.gz=.*/sha256.data.tar.gz=$(sha256sum "$bad/evil/data.tar.gz" | cut -c1-64)/" "$bad/evil/manifest.txt"
  tar -cf "$bad/evil.tar" -C "$bad/evil" manifest.txt data.tar.gz pg.tar.gz
  reseal "$bad/evil.tar"
  refused "a path-traversal member is refused" 'unsafe' "$bad/evil.tar"
  write_config "$WORK/half.env" "$data" "$pg" "$dir" "HELPER_IMAGE=$P-tar-half"
  run "$RESTORE" --config "$WORK/half.env" --data-volume "$P-h-data" --pg-volume "$P-h-pg" "$first"
  expect "a restore that fails half way says so" 1 'restoring .* failed'
  check "and leaves both volumes empty" sh -c "[ -z \"\$(docker run --rm -v $P-h-data:/a -v $P-h-pg:/b $BASE find /a /b -mindepth 1 -print -quit)\" ]"

  echo "-- restore: a container on the target"
  docker volume create "$P-u-data" >/dev/null
  docker volume create "$P-u-pg" >/dev/null
  docker run -d --name "$P-s-user" -v "$P-u-data:/x" "$BASE" sh -c "$stay" >/dev/null
  fault 'ps *--filter volume=*'
  run "$RESTORE" --config "$cfg" --data-volume "$P-u-data" --pg-volume "$P-u-pg" "$first"
  heal
  expect "not knowing whether a target is in use refuses the restore" 1 'cannot ask Docker who uses'
  check "  ... and nothing was written" empty_volume "$P-u-data"
  docker rm -f "$P-s-user" >/dev/null
  write_config "$WORK/late.env" "$data" "$pg" "$dir" "HELPER_IMAGE=$P-tar-blocks"
  restoring() { docker ps --no-trunc --filter "label=manyforge.backup.helper.volume=$P-q-data" --format '{{.ID}} {{.Command}}' | awk '$2 ~ /^"tar/ {print $1}'; }
  PATH="$WORK/shim:$PATH" "$RESTORE" --config "$WORK/late.env" --data-volume "$P-q-data" --pg-volume "$P-q-pg" "$first" >"$WORK/bg.out" 2>&1 &
  BG=$!
  restore_blocked() { [ -n "$(restoring)" ]; }
  poll restore_blocked || abort "the blocked restore never reached tar" "$(cat "$WORK/bg.out")"
  docker run --name "$P-s-intruder" -v "$P-q-data:/x" "$BASE" true
  restore_done() {
    local id
    for id in $(restoring); do docker kill -s USR1 "$id" >/dev/null 2>&1 || true; done
    ! kill -0 "$BG" 2>/dev/null
  }
  poll restore_done || abort "the blocked restore did not finish" "$(cat "$WORK/bg.out")"
  CODE=0
  wait "$BG" || CODE=$?
  BG=''
  cp "$WORK/bg.out" "$WORK/out"
  sed 's/^/    | /' "$WORK/out"
  cat "$WORK/out" >>"$WORK/tool.log"
  expect "a container that used a target during the restore fails it" 1 'a container ran on'
  check "no RESTORE OK is printed" sh -c "! grep -q 'RESTORE OK' '$WORK/out'"
  check "and both volumes are emptied again" sh -c "[ -z \"\$(docker run --rm -v $P-q-data:/a -v $P-q-pg:/b $BASE find /a /b -mindepth 1 -print -quit)\" ]"
  docker rm -f "$P-s-intruder" >/dev/null

  echo "-- refusals before anything is stopped"
  local before
  before="$(untouched)"
  write_config "$WORK/x.env" "$data" "$pg" "$dir" MIN_FREE_MIB=999999999
  run "$BACKUP" --config "$WORK/x.env"
  expect "too little disk is refused" 1 'not enough disk'
  write_config "$WORK/x.env" "$P-missing" "$pg" "$dir"
  run "$BACKUP" --config "$WORK/x.env"
  expect "a missing volume is refused" 1 'does not exist'
  check "and it was not created" sh -c "! docker volume inspect $P-missing >/dev/null 2>&1"
  write_config "$WORK/x.env" "$data" "$pg" "$dir" "BACKUP_S3_ENDPOINT=$S3_URL" "BACKUP_S3_BUCKET=$BUCKET"
  run "$BACKUP" --config "$WORK/x.env"
  expect "a partly configured remote is refused" 2 'partly configured'
  mkdir "$WORK/oldcurl"
  printf '#!/bin/sh\necho "curl 7.81.0 (x86_64-pc-linux-gnu)"\n' >"$WORK/oldcurl/curl"
  chmod +x "$WORK/oldcurl/curl"
  write_config "$WORK/x.env" "$data" "$pg" "$dir" "$(remote_lines host/a)"
  run env PATH="$WORK/oldcurl:$PATH" "$BACKUP" --config "$WORK/x.env"
  expect "a curl too old to sign requests is refused" 2 'needs curl 7.88'
  write_config "$WORK/x.env" "$data" "$pg" "$dir" LOCAL_KEEP=0
  run "$BACKUP" --config "$WORK/x.env"
  expect "LOCAL_KEEP=0 without a remote destination is refused" 2 'LOCAL_KEEP=0 needs a remote destination'
  write_config "$WORK/x.env" "$data" "$pg" "$dir" "$(remote_lines /)"
  run "$BACKUP" --config "$WORK/x.env"
  expect "an empty prefix is refused" 2 '(partly configured|must not be empty)'
  write_config "$WORK/x.env" "$data" "$pg" "$dir" "$(remote_lines artifacts/backups)" "ARTIFACT_S3_BUCKET=$BUCKET"
  run "$BACKUP" --config "$WORK/x.env"
  expect "an artifact prefix of the artifact bucket is refused" 2 'artifact key prefix'
  sed "s#^BACKUP_DIR=.*#BACKUP_DIR=$dir#" deploy/backup/backup.env.example >"$WORK/x.env"
  chmod 0600 "$WORK/x.env"
  run "$BACKUP" --config "$WORK/x.env"
  expect "the unedited example configuration is refused" 2 'DATA_VOLUME still holds the placeholder'
  sed -i "s#^DATA_VOLUME=.*#DATA_VOLUME=$data#" "$WORK/x.env"
  run "$BACKUP" --config "$WORK/x.env"
  expect "a half edited one too" 2 'PG_VOLUME still holds the placeholder'
  write_config "$WORK/x.env" "$data" "$pg" "$dir" 'NOT_A_SETTING=1'
  run "$BACKUP" --config "$WORK/x.env"
  expect "an unknown setting is refused" 2 'unknown setting'
  chmod 0644 "$WORK/x.env"
  run "$BACKUP" --config "$WORK/x.env"
  expect "a world-readable configuration is refused" 2 'chmod 600'
  check "none of those restarted a container" [ "$(untouched)" = "$before" ]

  echo "-- tar fails: the services come back"
  write_config "$WORK/fails.env" "$data" "$pg" "$dir" "HELPER_IMAGE=$P-tar-fails"
  local count
  count="$(archives "$dir" | wc -l)"
  run "$BACKUP" --config "$WORK/fails.env"
  expect "a failing copy fails the backup" 1 'restarting the services'
  check "both containers are healthy again" both_healthy
  check "no archive, work directory or state file is left" sh -c "[ \$(find '$dir' -name 'manyforge-backup-*.tar' | wc -l) = $count ] && [ -z \"\$(find '$dir' -name '.work-*' -o -name '.stopped-containers' -o -name '*.partial')\" ]"

  write_config "$WORK/blocks.env" "$data" "$pg" "$dir" "HELPER_IMAGE=$P-tar-blocks"
  blocked_helper() {
    docker ps --no-trunc --filter "label=manyforge.backup.helper.volume=$data" --format '{{.ID}} {{.Command}}' | awk '$2 ~ /^"tar/ {print $1}'
  }
  helper_blocked() { [ -n "$(blocked_helper)" ]; }
  start_blocked() {
    PATH="$WORK/shim:$PATH" "$BACKUP" --config "$WORK/blocks.env" >"$WORK/bg.out" 2>&1 &
    BG=$!
    poll helper_blocked || abort "the blocked backup never reached tar" "$(cat "$WORK/bg.out")"
  }
  finish_blocked() { # releases every blocked tar, collects status and output
    release() {
      local id
      for id in $(blocked_helper); do docker kill -s USR1 "$id" >/dev/null 2>&1 || true; done
      ! kill -0 "$BG" 2>/dev/null
    }
    poll release || abort "the blocked backup did not finish" "$(cat "$WORK/bg.out")"
    collect
  }
  collect() {
    CODE=0
    wait "$BG" || CODE=$?
    BG=''
    cp "$WORK/bg.out" "$WORK/out"
    sed 's/^/    | /' "$WORK/out"
    cat "$WORK/out" >>"$WORK/tool.log"
  }
  stopped() { [ "$(docker inspect -f '{{.State.Running}}' "$app" "$db" | sort -u)" = false ]; }

  echo "-- concurrency and signals"
  start_blocked
  check "services are stopped during the copy" stopped
  run "$BACKUP" --config "$cfg"
  expect "a concurrent backup is refused" 1 'another backup or restore is running'
  run "$BACKUP" --config "$cfg" --recover
  check "--recover leaves a running backup alone" stopped
  run "$RESTORE" --config "$cfg" --data-volume "$P-z-data" --pg-volume "$P-z-pg" "$first"
  expect "a restore during a backup is refused" 1 'another restore is running'
  kill -TERM "$BG"
  collect
  expect "SIGTERM fails the backup and restarts the services" 143 'restarting the services'
  check "both containers are healthy after SIGTERM" both_healthy
  check "the helper container is gone" [ -z "$(docker ps -aq --filter "label=manyforge.backup.helper.volume=$data")" ]

  start_blocked
  kill -9 "$BG"
  wait "$BG" 2>/dev/null || true
  BG=''
  check "a killed backup leaves the services stopped" stopped
  run "$BACKUP" --config "$cfg" --recover
  expect "--recover restarts them" 0 'interrupted'
  check "both containers are healthy after --recover" both_healthy
  check "--recover removed the orphaned helper and the state file" \
    sh -c "[ -z \"\$(docker ps -aq --filter label=manyforge.backup.helper.volume=$data)\" ] && [ ! -e '$dir/.stopped-containers' ]"

  echo "-- the Docker daemon does not answer"
  local state="$dir/.stopped-containers"
  write_config "$WORK/short.env" "$data" "$pg" "$dir" HEALTH_TIMEOUT=6
  leave_stopped() {
    start_blocked
    kill -9 "$BG"
    wait "$BG" 2>/dev/null || true
    BG=''
    stopped || abort "the stand-ins are not stopped"
  }
  kept() { [ -s "$state" ] && stopped; }
  leave_stopped
  fault '*'
  run "$BACKUP" --config "$WORK/short.env" --recover
  expect "--recover without a daemon reports the service as down" 1 'SERVICE DOWN'
  check "  ... and keeps the list of stopped containers" kept
  heal
  fault 'container inspect *'
  count="$(archives "$dir" | wc -l)"
  run "$BACKUP" --config "$cfg"
  heal
  expect "a backup refuses while the list cannot be resolved" 1 'cannot tell the state'
  check "  ... an inspect error is not 'removed': the list is kept" kept
  check "  ... and no archive was made" [ "$(archives "$dir" | wc -l)" = "$count" ]
  fault 'ps *--filter volume=*'
  run "$BACKUP" --config "$cfg" --recover
  heal
  expect "not knowing what runs on a volume keeps the list too" 1 'cannot tell the state'
  check "  ... with nothing started" kept
  fault 'start *' 3
  run "$BACKUP" --config "$cfg" --recover
  heal
  expect "a docker start fault of a few seconds is survived" 0 'failed \(attempt 1 of 3\)'
  check "  ... both containers are healthy and the list is gone" sh -c "[ ! -e '$state' ]"
  check "  ... and running" poll both_healthy
  leave_stopped
  fault '*' 4
  run "$BACKUP" --config "$cfg" --recover
  heal
  expect "--recover waits for a daemon that comes back" 0 'does not answer; waiting'
  check "  ... and restarts both" poll both_healthy
  count="$(archives "$dir" | wc -l)"
  start_blocked
  fault 'ps *--filter volume=*'
  finish_blocked
  heal
  expect "a consistency check Docker does not answer discards the copy" 1 'cannot ask Docker who uses'
  check "  ... no archive was kept" [ "$(archives "$dir" | wc -l)" = "$count" ]
  check "  ... the list of stopped containers is kept" kept
  run "$BACKUP" --config "$cfg" --recover
  expect "  ... and a later --recover restarts them" 0 'interrupted'
  check "  ... healthy" poll both_healthy

  echo "-- signals while a container is still stopping"
  # Ignores SIGTERM, so `docker stop` takes its whole stop timeout: the window in which an interruption lands.
  docker rm -f "$app" >/dev/null
  app="$P-s-app-slow"
  docker run -d --name "$app" --stop-timeout 4 --health-cmd true --health-interval 1s -v "$data:/data" -v "$pg:/pgsub" "$BASE" \
    sh -c 'trap "" TERM; while :; do sleep 60; done' >/dev/null
  poll both_healthy || abort "stand-ins"
  stopping() { [ -s "$dir/.stopped-containers.stopping" ]; }
  cli_running() { pgrep -P "$BG" -x docker >/dev/null || pgrep -P "$BG" -f 'docker stop' >/dev/null; }
  interrupt_stop() { # signal
    PATH="$WORK/shim:$PATH" "$BACKUP" --config "$cfg" >"$WORK/bg.out" 2>&1 &
    BG=$!
    poll stopping || abort "the backup never started stopping" "$(cat "$WORK/bg.out")"
    poll cli_running || abort "no docker stop child"
    local cli
    cli="$(pgrep -P "$BG" | head -n 1)"
    kill "-$1" "$BG"
    # As a terminal or a cgroup-wide kill would: the docker CLI dies too, the daemon goes on stopping.
    kill -TERM "$cli" 2>/dev/null || true
  }
  # Health right after the run proves nothing: the daemon may still be stopping the container. It must have been stopped
  # and then started again.
  started_at() { docker inspect -f '{{.State.StartedAt}}' "$app"; }
  local before_stop
  before_stop="$(started_at)"
  interrupt_stop TERM
  collect
  expect "SIGTERM during a stop still restarts the services" 143 'restarting the services'
  check "the slow container was really stopped and started again" [ "$(started_at)" != "$before_stop" ]
  check "both containers end up running and healthy" poll both_healthy
  before_stop="$(started_at)"
  interrupt_stop KILL
  wait "$BG" 2>/dev/null || true
  BG=''
  run "$BACKUP" --config "$cfg" --recover
  expect "--recover after a kill during a stop" 0 'interrupted'
  check "waits for the stop to finish and starts the container again" [ "$(started_at)" != "$before_stop" ]
  check "leaves both containers running and healthy" poll both_healthy
  run "$BACKUP" --config "$cfg"
  expect "a container that ignores SIGTERM is stopped after its own timeout" 0 'had to be killed'
  docker rm -f "$app" >/dev/null
  app="$P-s-app-4"
  start_app "$app"
  poll both_healthy || abort "stand-ins"

  echo "-- the platform replaces containers during the copy"
  count="$(archives "$dir" | wc -l)"
  start_blocked
  docker rm "$app" >/dev/null
  start_app "$app-2"
  finish_blocked
  expect "a replacement during the copy discards the archive" 1 'discarding'
  expect "and says which container was replaced" 1 'was removed during the backup'
  check "no archive was kept" [ "$(archives "$dir" | wc -l)" = "$count" ]
  app="$app-2"
  check "the replacement and PostgreSQL run" poll both_healthy
  start_blocked
  docker rm "$app" >/dev/null
  finish_blocked
  expect "a removed, not replaced service is reported loudly" 1 'SERVICE DOWN'
  check "PostgreSQL still came back" [ "$(docker inspect -f '{{.State.Running}}' "$db")" = true ]
  check "no retry loop state is left" [ ! -e "$dir/.stopped-containers" ]
  app="$P-s-app-3"
  start_app "$app"
  poll both_healthy || abort "stand-ins"

  echo "-- unhealthy after the restart"
  write_config "$WORK/sick.env" "$data" "$pg" "$dir" HEALTH_TIMEOUT=6 "$(remote_lines sick/a)" LOCAL_KEEP=1 REMOTE_KEEP=1
  local old="sick/a/manyforge-backup-20200101T000000Z.tar"
  s3 PUT "$BUCKET/$old" -f -o /dev/null --upload-file "$first"
  s3 PUT "$BUCKET/$old.sha256" -f -o /dev/null --upload-file "$first.sha256"
  in_volume "$data" 'touch unhealthy'
  count="$(archives "$dir" | wc -l)"
  run "$BACKUP" --config "$WORK/sick.env"
  expect "containers that stay unhealthy make the run fail" 1 'not healthy after 6s'
  expect "but the archive is kept and reported" 1 'LOCAL BACKUP OK'
  check "no older local backup is removed" [ "$(archives "$dir" | wc -l)" = $((count + 1)) ]
  check "no older remote backup is removed" [ "$(s3_keys | grep -c '^sick/a/')" = 4 ]
  in_volume "$data" 'rm unhealthy'
  poll both_healthy || abort "stand-ins"

  echo "-- a service already down before the backup"
  write_config "$WORK/down.env" "$data" "$pg" "$dir" "$(remote_lines down/a)" LOCAL_KEEP=1 REMOTE_KEEP=1
  s3 PUT "$BUCKET/down/a/manyforge-backup-20200101T000000Z.tar" -f -o /dev/null --upload-file "$first"
  s3 PUT "$BUCKET/down/a/manyforge-backup-20200101T000000Z.tar.sha256" -f -o /dev/null --upload-file "$first.sha256"
  down_run() { # what, stopped container, container this run stops and starts, expected log, remote objects afterwards
    local before_other
    before_other="$(docker inspect -f '{{.State.StartedAt}}' "$3")"
    docker stop "$2" >/dev/null
    count="$(archives "$dir" | wc -l)"
    run "$BACKUP" --config "$WORK/down.env"
    expect "$1 down: reported with its volume and stopped container, exit 1" 1 "$4"
    expect "  ... and the backup is still taken and uploaded" 1 'REMOTE UPLOAD OK'
    check "  ... no older local backup is removed" [ "$(archives "$dir" | wc -l)" = $((count + 1)) ]
    check "  ... no older remote backup is removed" [ "$(s3_keys | grep -c '^down/a/')" = "$5" ]
    check "  ... the stopped container is not started" [ "$(docker inspect -f '{{.State.Running}}' "$2")" = false ]
    check "  ... the other one was restarted" [ "$(docker inspect -f '{{.State.Running}}' "$3")" = true ]
    check "  ... by this run" [ "$(docker inspect -f '{{.State.StartedAt}}' "$3")" != "$before_other" ]
    docker start "$2" >/dev/null
    poll both_healthy || abort "stand-ins"
  }
  # A container that never started: Docker's own error is part of the report.
  docker run -d --name "$P-s-broken" -v "$data:/data" "$BASE" /no-such-binary >/dev/null 2>&1 || true
  down_run ManyForge "$app" "$db" "SERVICE DOWN: no ManyForge container runs on $data; stopped on it: .*$app \\(exit code 0, error \"\"\\)" 4
  check "  ... a failed start shows its exit code and error" said "$P-s-broken \(exit code 127, error \".*no-such-binary"
  docker rm "$P-s-broken" >/dev/null
  # The stand-in ManyForge mounts the PostgreSQL volume too, as the real one mounts a subpath of it.
  down_run PostgreSQL "$db" "$app" "SERVICE DOWN: no PostgreSQL container runs on $pg; stopped on it: .*$db \\(exit code 0" 6

  echo "-- S3: upload, list, retention, fetch"
  rm -f "$dir"/manyforge-backup-*
  : >"$dir/pre-deploy.tgz"
  : >"$dir/manyforge-data.tgz"
  : >"$dir/manyforge-backup-manual.tar"
  : >"$dir/manyforge-backup-20190101T000000Z.tar" # our pattern but no checksum: not ours to judge
  local stamp
  for stamp in 20200101T000000Z 20200102T000000Z 20200103T000000Z; do
    echo old >"$dir/manyforge-backup-$stamp.tar"
    sha256sum "$dir/manyforge-backup-$stamp.tar" | cut -c1-64 >"$dir/manyforge-backup-$stamp.tar.sha256"
    s3 PUT "$BUCKET/host/a/manyforge-backup-$stamp.tar" -f -o /dev/null --upload-file "$dir/manyforge-backup-$stamp.tar"
    s3 PUT "$BUCKET/host/a/manyforge-backup-$stamp.tar.sha256" -f -o /dev/null --upload-file "$dir/manyforge-backup-$stamp.tar.sha256"
  done
  local other
  for other in host/a/notes.txt host/a/pre-upgrade.tgz host/a/deeper/manyforge-backup-20180101T000000Z.tar host/b/manyforge-backup-20180101T000000Z.tar; do
    s3 PUT "$BUCKET/$other" -f -o /dev/null --upload-file "$dir/manyforge-backup-20200101T000000Z.tar"
  done
  write_config "$WORK/keep.env" "$data" "$pg" "$dir" "$(remote_lines host/a)" S3_LIST_PAGE=2 LOCAL_KEEP=2 REMOTE_KEEP=2
  run "$BACKUP" --config "$WORK/keep.env"
  expect "backup with a remote succeeds and says so" 0 'REMOTE UPLOAD OK'
  local new
  new="$(archives "$dir" | grep -E 'Z\.tar$' | tail -n 1)"
  check "local retention keeps the newest two complete ones and every other file" \
    [ "$(find "$dir" -maxdepth 1 ! -name '.*' -type f -printf '%f\n' | sort | tr '\n' ' ')" = "$(printf '%s\n' manyforge-backup-20190101T000000Z.tar manyforge-backup-20200103T000000Z.tar manyforge-backup-20200103T000000Z.tar.sha256 "$new" "$new.sha256" manyforge-backup-manual.tar manyforge-data.tgz pre-deploy.tgz | sort | tr '\n' ' ')" ]
  check "remote retention keeps the newest two and every unrelated object" \
    [ "$(s3_keys | grep '^host/' | tr '\n' ' ')" = "$(printf '%s\n' "host/a/$new" "host/a/$new.sha256" host/a/manyforge-backup-20200103T000000Z.tar host/a/manyforge-backup-20200103T000000Z.tar.sha256 host/a/notes.txt host/a/pre-upgrade.tgz host/a/deeper/manyforge-backup-20180101T000000Z.tar host/b/manyforge-backup-20180101T000000Z.tar | sort | tr '\n' ' ')" ]
  run "$RESTORE" --config "$WORK/keep.env" --list-s3
  expect "--list-s3 lists across result pages" 0 "^$new"
  mkdir "$WORK/clean-host"
  write_config "$WORK/clean.env" "$data" "$pg" "$WORK/clean-host" "$(remote_lines host/a)"
  run "$RESTORE" --config "$WORK/clean.env" --data-volume "$P-f-data" --pg-volume "$P-f-pg" --from-s3 "$new"
  expect "--from-s3 fetches, verifies and restores" 0 'RESTORE OK'
  check "the fetched archive equals the local one" cmp "$dir/$new" "$WORK/clean-host/$new"

  echo "-- remote failures"
  local keys
  keys="$(s3_keys)"
  sed 's/^BACKUP_S3_SECRET_ACCESS_KEY=.*/BACKUP_S3_SECRET_ACCESS_KEY=wrong-secret-value/' "$WORK/keep.env" >"$WORK/wrong.env"
  sed -i 's/^LOCAL_KEEP=.*/LOCAL_KEEP=20/; s/^REMOTE_KEEP=.*/REMOTE_KEEP=1/' "$WORK/wrong.env"
  chmod 0600 "$WORK/wrong.env"
  count="$(archives "$dir" | wc -l)"
  run "$BACKUP" --config "$WORK/wrong.env"
  expect "a refused signature exits 3 after a good local backup" 3 'REMOTE UPLOAD FAILED'
  expect "local success is reported separately" 3 'LOCAL BACKUP OK'
  check "the local copy was kept" [ "$(archives "$dir" | wc -l)" = $((count + 1)) ]
  check "nothing was removed or added remotely" [ "$(s3_keys)" = "$keys" ]
  sed 's/^REMOTE_KEEP=.*/REMOTE_KEEP=1\nS3_MAX_PUT_BYTES=1000/' "$WORK/keep.env" >"$WORK/big.env"
  chmod 0600 "$WORK/big.env"
  run "$BACKUP" --config "$WORK/big.env"
  expect "an archive over the single-PUT bound fails clearly" 3 'single PUT'
  check "and nothing remote was removed" [ "$(s3_keys | grep -c 'Z\.tar$')" = "$(grep -c 'Z\.tar$' <<<"$keys")" ]

  echo "-- LOCAL_KEEP=0: backups only at the remote destination"
  local zero="$WORK/zero-backups" older="manyforge-backup-20200101T000000Z.tar" future="manyforge-backup-29990101T000000Z.tar"
  mkdir "$zero"
  local file
  for file in "$older" "$future"; do
    echo old >"$zero/$file"
    sha256sum "$zero/$file" | cut -c1-64 >"$zero/$file.sha256"
  done
  : >"$zero/pre-deploy.tgz"
  : >"$zero/manyforge-backup-20190101T000000Z.tar"
  write_config "$WORK/zero.env" "$data" "$pg" "$zero" "$(remote_lines zero/a)" LOCAL_KEEP=0
  sed 's/^BACKUP_S3_SECRET_ACCESS_KEY=.*/BACKUP_S3_SECRET_ACCESS_KEY=wrong-secret-value/' "$WORK/zero.env" >"$WORK/zero-wrong.env"
  chmod 0600 "$WORK/zero-wrong.env"
  local_files() { find "$zero" -maxdepth 1 -type f ! -name '.*' -printf '%f\n' | sort | tr '\n' ' '; }
  kept_always() { printf '%s\n' manyforge-backup-20190101T000000Z.tar "$future" "$future.sha256" pre-deploy.tgz "$@" | sort | tr '\n' ' '; }
  remote_newest() { s3_keys | { grep '^zero/a/.*\.tar$' || true; } | tail -n 1 | sed 's#.*/##'; }

  run "$BACKUP" --config "$WORK/zero-wrong.env"
  expect "a failed upload exits 3 and says the only copy is local" 3 'the only copy of this backup is local'
  local failed
  failed="$(archives "$zero" | grep -vx -e "$older" -e "$future" -e manyforge-backup-20190101T000000Z.tar || true)"
  check "  ... the new and the older local backups are kept" \
    [ "$(local_files)" = "$(kept_always "$older" "$older.sha256" "$failed" "$failed.sha256")" ]

  in_volume "$data" 'touch unhealthy'
  sed 's/^MIN_FREE_MIB=.*/&\nHEALTH_TIMEOUT=6/' "$WORK/zero.env" >"$WORK/zero-sick.env"
  chmod 0600 "$WORK/zero-sick.env"
  count="$(archives "$zero" | wc -l)"
  run "$BACKUP" --config "$WORK/zero-sick.env"
  expect "unhealthy with LOCAL_KEEP=0: uploaded, exit 1" 1 'REMOTE UPLOAD OK'
  check "  ... and every local backup is kept, this one too" [ "$(archives "$zero" | wc -l)" = $((count + 1)) ]
  in_volume "$data" 'rm unhealthy'
  poll both_healthy || abort "stand-ins"

  run "$BACKUP" --config "$WORK/zero.env"
  expect "a successful run with LOCAL_KEEP=0 exits 0" 0 'REMOTE UPLOAD OK'
  check "  ... leaves no local backup of its own, nor the leftovers; other files stay" [ "$(local_files)" = "$(kept_always)" ]
  local only_remote
  only_remote="$(remote_newest)"
  check "  ... the backup and its checksum are at the destination" \
    [ "$(s3_keys | grep -c "^zero/a/$only_remote")" = 2 ]
  mkdir "$WORK/zero-host"
  write_config "$WORK/zero-clean.env" "$data" "$pg" "$WORK/zero-host" "$(remote_lines zero/a)" LOCAL_KEEP=0
  run "$RESTORE" --config "$WORK/zero-clean.env" --data-volume "$P-o-data" --pg-volume "$P-o-pg" --from-s3 "$only_remote"
  expect "  ... and it restores from there" 0 'RESTORE OK'
  check "  ... with the data" [ "$(in_volume "$P-o-data" 'cat runtime/logs/i.log' 2>/dev/null)" = log ]
  check "both containers are healthy at the end" both_healthy
}

# ====================================================================================================
compose() { docker compose -p "$P" -f docker-compose.coolify.yml -f "$COMPOSE_OVERRIDE" "$@"; }

stack_section() {
  local mode=static-artifact-only
  # The node can exist and be writable while KVM is not there (ENODEV), so open it.
  if [ "${SMOKE_STATIC:-}" != 1 ] && (exec 3<>/dev/kvm) 2>/dev/null; then
    mode=artifact-hosting
  else
    echo "note: KVM is not usable here (or SMOKE_STATIC=1): the re-creation of microVMs after a restore is NOT tested"
  fi
  echo "== round trip with the real images ($mode)"
  local port base=smoke.invalid api_host=management.smoke.invalid
  port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
  if grep -q '^10\.250\.47\.' < <(docker network ls -q | xargs -r docker network inspect -f '{{range .IPAM.Config}}{{println .Subnet}}{{end}}'); then
    abort "a Docker network already uses the stack's fixed subnets (another smoke test running?)"
  fi
  # Only generated keys; nothing of the operator's environment reaches the stack.
  local name
  for name in $(compose_variables); do export "$name="; done
  export MANYFORGE_MODE="$mode" MANYFORGE_HOST_LAYOUT=flat MANYFORGE_BASE_DOMAIN="$base" MANYFORGE_MANAGEMENT_HOST="$api_host"
  MANYFORGE_PREVIEW_SECRET="$(openssl rand -hex 32)"
  MANYFORGE_AUTH_KEY="$(openssl rand -hex 32)"
  MF_PG_ADMIN_PASSWORD="$(openssl rand -hex 24)"
  export MANYFORGE_PREVIEW_SECRET MANYFORGE_AUTH_KEY MF_PG_ADMIN_PASSWORD CONTAINER_MEMORY_LIMIT=
  local devices='    devices: !override []
    group_add: !override []'
  if [ "$mode" = artifact-hosting ]; then
    devices=''
    MANYFORGE_SECRETS_KEY="$(openssl rand -hex 32)"
    export MANYFORGE_SECRETS_KEY MANYFORGE_RUNTIME_JAILER=off MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES=203.0.113.10
    KVM_GID="$(stat -c %g /dev/kvm)"
    export KVM_GID
  fi

  local data="$P-data" pgdata="$P-pg" new_data="$P-new-data" new_pg="$P-new-pg"
  override() { # file, data volume, pg volume, socket volume
    cat >"$1" <<EOF
services:
  manyforge:
    image: manyforge-smoke:$P
    ports: !override
      - "127.0.0.1:$port:8080"
$devices
  postgres:
    image: manyforge-postgres-smoke:$P
  postgres-volume-init:
    image: manyforge-postgres-smoke:$P
  pg-gate:
    image: manyforge-pg-gate-smoke:$P
volumes:
  manyforge-data: { name: $2 }
  manyforge-pg: { name: $3 }
  manyforge-pg-socket: { name: $4 }
EOF
  }
  override "$WORK/first.yml" "$data" "$pgdata" "$P-socket"
  override "$WORK/second.yml" "$new_data" "$new_pg" "$P-new-socket"
  COMPOSE_OVERRIDE="$WORK/first.yml"

  echo "-- build and start"
  compose build manyforge postgres-volume-init pg-gate >"$WORK/build.log" 2>&1 || abort "image build failed" "$(tail -n 20 "$WORK/build.log")"
  up() {
    compose up --pull never -d --wait --wait-timeout 180 manyforge postgres pg-gate >"$WORK/up.log" 2>&1 ||
      abort "the stack did not become healthy" "$(tail -n 5 "$WORK/up.log"; compose logs --tail 20 manyforge)"
  }
  up
  docker logs "$P-manyforge-1" >"$WORK/server.log" 2>/dev/null
  local token
  token="$(awk '/^ManyForge admin token/{getline; print; exit}' "$WORK/server.log")"
  [ -n "$token" ] || abort "no admin token"

  # usage: http METHOD host path [curl options]; body in $WORK/body, headers in $WORK/headers, prints the status
  http() {
    local method="$1" host="$2" path="$3"
    shift 3
    curl -sS --max-time 90 -o "$WORK/body" -D "$WORK/headers" -w '%{http_code}' -X "$method" "http://127.0.0.1:$port$path" -H "Host: $host" "$@"
  }
  printf 'Authorization: Bearer %s\n' "$token" >"$WORK/admin.h"
  api() { local method="$1" path="$2"; shift 2; http "$method" "$api_host" "$path" -H "@$WORK/admin.h" "$@"; }
  json() { python3 -c 'import json,sys
v=json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."): v=v[k]
print(v)' "$WORK/body" "$1"; }

  echo "-- create real state: project, artifact, release, preview, Auth user"
  [ "$(api POST /v1/projects)" = 201 ] || abort "project creation failed"
  local project site
  project="$(json id)"
  site="prj-${project#prj_}.$base"
  if [ "$mode" = artifact-hosting ]; then
    [ "$(api PATCH "/v1/projects/$project/env" -H 'Content-Type: application/json' --data '{"scope":"both","set":{"SMOKE_GREETING":"sealed-value-survives"}}')" = 200 ] ||
      abort "env set failed" "$(cat "$WORK/body")"
  fi
  python3 - "$WORK/upload.bin" "$mode" <<'PY'
import hashlib, json, sys
if sys.argv[2] == "artifact-hosting":
    files = {
        ".manyforge/runtime.json": json.dumps({"schema": 1, "kind": "elysia", "runtime": "bun-1.4.5", "entry": "server/entry.mjs",
            "health": {"path": "/healthz", "timeoutSeconds": 60}, "env": {"required": [], "optional": ["SMOKE_GREETING"]}}).encode(),
        "server/entry.mjs": b'Bun.serve({port:Number(process.env.PORT??3000),hostname:process.env.HOST??"0.0.0.0",fetch:()=>new Response("smoke-backup-page "+(process.env.SMOKE_GREETING??""))});\n',
    }
else:
    files = {"index.html": b"smoke-backup-page\n"}
names = sorted(files, key=lambda n: n.encode())
manifest = json.dumps({"version": 1, "entries": [{"path": n, "size": len(files[n]), "sha256": hashlib.sha256(files[n]).hexdigest()} for n in names]}).encode()
open(sys.argv[1], "wb").write(len(manifest).to_bytes(4, "big") + manifest + b"".join(files[n] for n in names))
PY
  [ "$(api POST "/v1/projects/$project/artifacts" -H 'Content-Type: application/vnd.manyforge.artifact.v1' --data-binary "@$WORK/upload.bin")" = 201 ] ||
    abort "artifact upload failed" "$(cat "$WORK/body")"
  local digest status
  digest="$(json digest)"
  status="$(api POST "/v1/projects/$project/publish" -H 'Content-Type: application/json' --data "{\"digest\":\"$digest\",\"expectedCurrentDigest\":null,\"direct\":true}")"
  [ "$status" = 200 ] || [ "$status" = 202 ] || abort "publish failed ($status)" "$(cat "$WORK/body")"
  [ "$(api POST "/v1/projects/$project/previews" -H 'Content-Type: application/json' --data "{\"digest\":\"$digest\",\"ttlSeconds\":86400}")" = 201 ] ||
    abort "preview failed" "$(cat "$WORK/body")"
  local preview access_url preview_host preview_query
  preview="$(json previewId)"
  access_url="$(json accessUrl)"
  preview_host="${access_url#https://}"; preview_host="${preview_host%%/*}"
  preview_query="/${access_url#https://*/}"

  page_of() { [ "$(http GET "$1" / "${@:2}" 2>/dev/null)" = 200 ] && grep -q smoke-backup-page "$WORK/body"; }
  preview_works() {
    http GET "$preview_host" "$preview_query" >/dev/null 2>&1 || return 1
    local cookie
    cookie="$(sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\).*/\1/p' "$WORK/headers" | head -n 1)"
    [ -n "$cookie" ] && page_of "$preview_host" -H "Cookie: $cookie"
  }
  check "the published site serves" poll page_of "$site"
  check "the preview serves through its access link" poll preview_works

  local email password
  email="smoke-$(openssl rand -hex 6)@example.invalid"
  password="$(openssl rand -hex 20)"
  auth_ready() { [ "$(api PUT "/v1/projects/$project/auth" -H 'Content-Type: application/json' --data '{"enabled":true}')" = 200 ]; }
  poll auth_ready || abort "enabling Auth failed" "$(cat "$WORK/body")"
  printf '{"name":"Smoke","email":"%s","password":"%s"}' "$email" "$password" >"$WORK/signup.json"
  auth_post() { http POST "$site" "/api/auth/$1" -H "Origin: https://$site" -H 'Content-Type: application/json' --data-binary "@$WORK/signup.json"; }
  [ "$(auth_post sign-up/email)" = 200 ] || abort "sign-up failed" "$(cat "$WORK/body")"
  signs_in() {
    printf '{"email":"%s","password":"%s"}' "$email" "$password" >"$WORK/signup.json"
    [ "$(auth_post sign-in/email)" = 200 ] && grep -q "$email" "$WORK/body"
  }
  check "the Auth user signs in" signs_in

  # Junk where the server keeps rebuildable and temporary things; must not travel.
  docker run --rm --user 65532:65532 -v "$data:/v" "$BASE" sh -ec 'mkdir -p /v/tmp /v/home /v/boxlite /v/mcp-staging/x; echo junk >/v/tmp/smoke-junk; echo junk >/v/mcp-staging/x/smoke-junk'

  local dir="$WORK/stack-backups" cfg="$WORK/stack.env"
  write_config "$cfg" "$data" "$pgdata" "$dir" "$(remote_lines prod/manyforge)"
  echo "-- back up the running stack"
  local ids
  ids="$(docker ps -q --no-trunc --filter "name=$P-manyforge-1" --filter "name=$P-postgres-1" | sort)"
  run "$BACKUP" --config "$cfg"
  expect "backup of the real stack succeeds, local and remote" 0 'REMOTE UPLOAD OK'
  check "the same two containers run again" [ "$(docker ps -q --no-trunc --filter "name=$P-manyforge-1" --filter "name=$P-postgres-1" | sort)" = "$ids" ]
  check "they are healthy" [ "$(docker inspect -f '{{.State.Health.Status}}' "$P-manyforge-1" "$P-postgres-1" | sort -u)" = healthy ]
  check "the site serves again" poll page_of "$site"
  local archive newest_migration
  archive="$dir/$(archives "$dir")"
  tar -xOf "$archive" manifest.txt | sed 's/^/    | /' | tee "$WORK/manifest"
  newest_migration="$(grep -oE 'id: "0[0-9]{3}_[a-z0-9_]+"' packages/storage/src/migrations.ts | tail -n 1 | cut -d'"' -f2)"
  check "the manifest names the real SQLite migration ($newest_migration) and PostgreSQL 17" \
    sh -c "grep -q 'sqlite_migration=$newest_migration\$' '$WORK/manifest' && grep -q 'pg_version=17\$' '$WORK/manifest'"
  tar -xOf "$archive" data.tar.gz | tar -tzf - >"$WORK/names"
  check "no junk, BoxLite, home or sandbox state in the archive" \
    sh -c "! grep -qE 'smoke-junk|^\./(boxlite|home|tmp|sandbox-state|mcp-staging)/.' '$WORK/names'"
  run "$BACKUP" --config "$cfg" --recover
  check "--recover after a good run does nothing" [ "$CODE" = 0 ]

  echo "-- lose the installation, restore on a clean one from S3"
  compose down --remove-orphans >/dev/null 2>&1
  docker volume rm "$data" "$pgdata" "$P-socket" >/dev/null
  mkdir "$WORK/new-host"
  write_config "$WORK/new.env" "$new_data" "$new_pg" "$WORK/new-host" "$(remote_lines prod/manyforge)"
  run "$RESTORE" --config "$WORK/new.env" --from-s3 "$(basename "$archive")"
  expect "restore into new volumes succeeds" 0 'RESTORE OK'
  COMPOSE_OVERRIDE="$WORK/second.yml"
  up
  check "the restored stack is mounted from the new volumes" \
    [ "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$P-manyforge-1")" = "$new_data" ]
  docker logs "$P-manyforge-1" >"$WORK/restored.log" 2>&1
  check "no new admin token is minted" sh -c "! grep -q 'admin token (shown once' '$WORK/restored.log'"
  check "the existing Auth user signs in with the original keys" poll signs_in
  releases_ok() { [ "$(api GET "/v1/projects/$project/releases")" = 200 ] && [ "$(json current.digest)" = "$digest" ]; }
  check "the project and its live release are there" releases_ok
  preview_listed() { [ "$(api GET "/v1/projects/$project/previews/$preview")" = 200 ]; }
  check "the preview exists" preview_listed
  check "the published site serves" poll page_of "$site"
  check "the preview link issued before the backup works" poll preview_works
  if [ "$mode" = artifact-hosting ]; then
    page_of "$site" || true
    check "the VM was re-created and reads the sealed env value" grep -q sealed-value-survives "$WORK/body"
  fi
  run "$RESTORE" --config "$WORK/new.env" "$WORK/new-host/$(basename "$archive")"
  expect "restoring over the running installation is refused" 1 'in use by a running container'
  compose down --remove-orphans >/dev/null 2>&1
  run "$RESTORE" --config "$WORK/new.env" "$WORK/new-host/$(basename "$archive")"
  expect "restoring over its stopped volumes is refused too" 1 'is not empty'
  STACK_SECRETS=("$MF_PG_ADMIN_PASSWORD" "$MANYFORGE_AUTH_KEY" "$MANYFORGE_PREVIEW_SECRET" "${MANYFORGE_SECRETS_KEY:-$MANYFORGE_AUTH_KEY}")
}

compose_variables() { grep -oE '\$\{[A-Z_0-9]+' docker-compose.coolify.yml | cut -c3- | sort -u; }

STACK_SECRETS=()
[ "$SECTIONS" = tools ] || stack_section
[ "$SECTIONS" = stack ] || tools_section

echo "== credentials"
: >>"$WORK/tool.log"
leaked=no
for secret in "$S3_SECRET" "$S3_KEY" wrong-secret-value "${STACK_SECRETS[@]}"; do
  if grep -qF -- "$secret" "$WORK/tool.log"; then leaked=yes; fi
  if grep -qF -- "$secret" "$WORK/argv.log"; then leaked=yes; fi
done
check "no credential or key in any tool output or in a curl or docker argument list" [ "$leaked" = no ]
check "the argument log saw the S3 requests" grep -q -- '--aws-sigv4' "$WORK/argv.log"

echo
if [ "$FAILURES" -eq 0 ]; then echo "smoke test passed: $CHECKS checks"; else echo "smoke test FAILED: $FAILURES of $CHECKS checks" >&2; exit 1; fi
