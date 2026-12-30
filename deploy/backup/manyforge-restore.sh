#!/usr/bin/env bash
# Restores one backup of manyforge-backup.sh into EMPTY volumes: the /data volume and the PostgreSQL volume together, never one
# project. Nothing is written until the archive, its manifest and the targets have all been checked.
#
#   manyforge-restore.sh [--config FILE] [--data-volume NAME] [--pg-volume NAME|none] ARCHIVE.tar
#   manyforge-restore.sh [options] --from-s3 manyforge-backup-YYYYMMDDTHHMMSSZ.tar     fetch it to BACKUP_DIR first
#   manyforge-restore.sh [options] --list-s3                                           list the remote backups
#
# ARCHIVE.tar.sha256 must lie next to the archive. Volume names default to DATA_VOLUME and PG_VOLUME of the configuration,
# which is optional when both are given on the command line. Missing target volumes are created.
set -Eeuo pipefail

# shellcheck source=deploy/backup/manyforge-backup.sh
source "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/manyforge-backup.sh"

SUPPORTED_PG_MAJOR=17
WORK=''
WIPE=()

# shellcheck disable=SC2329 # called from the EXIT trap
wipe() { # volume
  helper --cap-add DAC_OVERRIDE --mount "type=volume,src=$1,dst=/target,volume-nocopy" -- \
    find /target -mindepth 1 -delete
}

# shellcheck disable=SC2329 # the EXIT trap
restore_cleanup() {
  local code=$? volume
  trap - EXIT
  trap '' INT TERM HUP PIPE
  set +e
  [ -z "$BG_PID" ] || kill "$BG_PID" 2>/dev/null
  if [ "${#WIPE[@]}" != 0 ]; then
    remove_helpers
    # These volumes were verified empty before anything was written, so emptying them again loses nothing.
    local users
    for volume in "${WIPE[@]}"; do
      # Never delete under a running container, nor when Docker cannot say that there is none.
      if users="$(users_of "$volume")" && [ -z "$users" ] && wipe "$volume"; then
        warn "emptied $volume again: no partial restore is left behind"
      else
        warn "DANGER: $volume holds a partial restore; remove the volume before trying again"
      fi
    done
  fi
  [ -z "$WORK" ] || rm -rf -- "$WORK"
  exit "$code"
}

# 0: the volume exists; 1: Docker says it does not. Dies when Docker cannot tell.
volume_exists() { # volume
  local error
  error="$(docker volume inspect "$1" 2>&1 >/dev/null)" && return 0
  [[ "$error" =~ [Nn]o\ such\ volume ]] || die "cannot ask Docker about volume $1"
  return 1
}

manifest() { sed -n "s/^$1=//p" "$WORK/manifest.txt" | head -n 1; }

# Every member of a volume tar stays below the directory it is unpacked into.
check_member_names() { # tar.gz
  local listing="$WORK/names"
  tar -tPzf "$1" >"$listing" || return 1
  ! grep -qvE '^\./' "$listing" || return 1
  ! grep -qE '(^|/)\.\.(/|$)' "$listing"
}

# shellcheck disable=SC2329 # run through in_background
extract() { # tar.gz, volume
  gzip -dc -- "$1" | helper --interactive --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER \
    --mount "type=volume,src=$2,dst=/target,volume-nocopy" -- tar --numeric-owner --same-owner -xpf - -C /target
}

list_remote() {
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/manyforge-restore.XXXXXX")"
  s3_list "$WORK" | sort
}

restore_main() {
  local config="${MANYFORGE_BACKUP_CONFIG:-$DEFAULT_CONFIG}" required=no data_target='' pg_target='' archive='' remote_name='' list=no
  while [ $# -gt 0 ]; do
    case "$1" in
      --config) [ $# -ge 2 ] || usage_error "--config needs a file"; config="$2"; required=yes; shift 2 ;;
      --data-volume) [ $# -ge 2 ] || usage_error "--data-volume needs a name"; data_target="$2"; shift 2 ;;
      --pg-volume) [ $# -ge 2 ] || usage_error "--pg-volume needs a name"; pg_target="$2"; shift 2 ;;
      --from-s3) [ $# -ge 2 ] || usage_error "--from-s3 needs a backup name"; remote_name="$2"; shift 2 ;;
      --list-s3) list=yes; shift ;;
      -h | --help) sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 0 ;;
      -*) usage_error "unknown argument $1" ;;
      *) [ -z "$archive" ] || usage_error "only one archive"; archive="$1"; shift ;;
    esac
  done
  umask 077
  load_config "$config" "$required"
  trap restore_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  if [ "$list" = yes ] || [ -n "$remote_name" ]; then
    check_remote_config
    [ "$REMOTE" = yes ] || usage_error "no remote destination is configured"
  fi
  if [ "$list" = yes ]; then
    list_remote
    exit 0
  fi
  if [ -n "$remote_name" ]; then
    [ -z "$archive" ] || usage_error "give either an archive or --from-s3"
    [[ "$remote_name" =~ $NAME_RE ]] || usage_error "--from-s3 takes a name like manyforge-backup-20260101T040000Z.tar"
  else
    [ -n "$archive" ] || usage_error "which archive? (see --help)"
    [ -f "$archive" ] || die "$archive does not exist"
  fi

  DATA_VOLUME="${data_target:-$DATA_VOLUME}"
  PG_VOLUME="${pg_target:-$PG_VOLUME}"
  check_volume_name "--data-volume (or DATA_VOLUME)" "$DATA_VOLUME"

  take_lock || die "a backup or another restore is running"

  if [ -n "$remote_name" ]; then
    archive="$BACKUP_DIR/$remote_name"
    [ ! -e "$archive" ] || die "$archive already exists; restore it directly"
    WORK="$(mktemp -d "$BACKUP_DIR/.restore.XXXXXX")"
    say "fetching $remote_name"
    in_background s3_get "$remote_name.sha256" "$WORK/$remote_name.sha256" || die "fetch failed"
    in_background s3_get "$remote_name" "$WORK/$remote_name" || die "fetch failed"
    [ "$(cut -c1-64 "$WORK/$remote_name.sha256")" = "$(sha256_of "$WORK/$remote_name")" ] ||
      die "the downloaded archive does not match its checksum"
    mv -- "$WORK/$remote_name.sha256" "$archive.sha256"
    mv -- "$WORK/$remote_name" "$archive"
    rm -rf -- "$WORK"
  fi

  # ---- the archive ----
  [ -f "$archive.sha256" ] || die "$archive.sha256 is missing; the archive cannot be verified"
  say "verifying $archive"
  [ "$(cut -c1-64 "$archive.sha256")" = "$(sha256_of "$archive")" ] || die "checksum mismatch: the archive is corrupted"
  WORK="$(mktemp -d "$BACKUP_DIR/.restore.XXXXXX")"
  local listing member
  listing="$(tar -tvf "$archive")" || die "the archive cannot be read"
  while IFS= read -r member; do
    [[ "$member" =~ ^-.*\ (manifest\.txt|data\.tar\.gz|pg\.tar\.gz)$ ]] || die "unexpected content in the archive"
  done <<<"$listing"
  [ -z "$(tar -tf "$archive" | sort | uniq -d)" ] || die "unexpected content in the archive"
  tar -xOf "$archive" manifest.txt >"$WORK/manifest.txt" || die "the archive has no manifest"
  local format volumes pg_version
  format="$(manifest format)"
  [ "$format" = "$FORMAT" ] || die "unsupported backup format '$format' (this tool reads format $FORMAT)"
  volumes="$(manifest volumes)"
  pg_version="$(manifest pg_version)"
  local members=(data.tar)
  case "$volumes" in
    data) ;;
    data,pg) members+=(pg.tar) ;;
    *) die "unsupported volume list '$volumes' in the manifest" ;;
  esac
  if [ "$volumes" = data,pg ]; then
    [ "$PG_VOLUME" != none ] && [ -n "$PG_VOLUME" ] || die "this backup holds PostgreSQL too: give --pg-volume (both are restored together)"
    check_volume_name "--pg-volume (or PG_VOLUME)" "$PG_VOLUME"
    [ "$PG_VOLUME" != "$DATA_VOLUME" ] || usage_error "the two target volumes are the same"
    if [ "$pg_version" != none ]; then
      local major="$SUPPORTED_PG_MAJOR" image_major=''
      image_major="$(docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$PG_IMAGE" 2>/dev/null | sed -n 's/^PG_MAJOR=//p')" || true
      [ -z "$image_major" ] || major="$image_major"
      [ "$pg_version" = "$major" ] || die "the backup is PostgreSQL $pg_version and this stack runs PostgreSQL $major"
    fi
  elif [ -n "$PG_VOLUME" ] && [ "$PG_VOLUME" != none ]; then
    say "this backup holds no PostgreSQL volume; $PG_VOLUME is left alone"
  fi
  for member in "${members[@]}"; do
    tar -xOf "$archive" "$member.gz" >"$WORK/$member.gz" || die "$member.gz is missing from the archive"
    [ "$(sha256_of "$WORK/$member.gz")" = "$(manifest "sha256\.$member\.gz")" ] || die "$member.gz does not match the manifest"
    gzip -t -- "$WORK/$member.gz" || die "$member.gz is not a valid gzip stream"
    check_member_names "$WORK/$member.gz" || die "$member.gz holds unsafe or unreadable entries"
  done

  # ---- the targets ----
  local targets=("$DATA_VOLUME") volume users
  [ "$volumes" = data ] || targets+=("$PG_VOLUME")
  ensure_helper_image
  remove_helpers
  for volume in "${targets[@]}"; do
    volume_exists "$volume" || continue
    users="$(users_of "$volume")" || die "cannot ask Docker who uses $volume"
    [ -z "$users" ] || die "volume $volume is in use by a running container; stop the stack first"
    local content
    content="$(helper --cap-add DAC_READ_SEARCH --mount "type=volume,src=$volume,dst=/target,readonly,volume-nocopy" -- \
      find /target -mindepth 1 -print -quit)" || die "cannot inspect $volume"
    [ -z "$content" ] || die "volume $volume is not empty; restore only into new volumes"
  done

  local index=0 restore_started
  restore_started="$(date +%s%N)"
  for volume in "${targets[@]}"; do
    volume_exists "$volume" || { docker volume create "$volume" >/dev/null; say "created volume $volume"; }
    WIPE+=("$volume")
    say "restoring $volume"
    in_background extract "$WORK/${members[$index]}.gz" "$volume" || die "restoring $volume failed"
    index=$((index + 1))
  done
  # A container that ran on a target meanwhile (a redeploy) saw a partial restore, and may have written to it.
  for volume in "${targets[@]}"; do
    check_unused_since "$volume" "$restore_started" \
      "do NOT use these volumes: stop the stack, remove ${targets[*]} and restore again"
  done
  WIPE=()

  say "RESTORE OK: ${targets[*]} from $(basename "$archive")"
  cat <<EOF

Backup taken $(manifest created) from image '$(manifest image)' (commit '$(manifest commit)'), SQLite migration '$(manifest sqlite_migration)'.

Next steps:
  1. Set the ORIGINAL keys in the environment of the stack: MANYFORGE_SECRETS_KEY, MANYFORGE_AUTH_KEY,
     MANYFORGE_PREVIEW_SECRET, the MANYFORGE_S3_* values, MF_PG_ADMIN_PASSWORD and the operator password.
     None of them is in the backup, and new keys cannot read the restored data.
  2. Point the stack at these volumes and start it with the same image or a newer one (never an older one).
  3. Verify with existing data, not container health: open a published site and a preview, sign in an existing
     Auth account, run a query of a database-backed app (docs/deploy-docker.md, "Verifying a restore").
EOF
  exit 0
}

restore_main "$@"
