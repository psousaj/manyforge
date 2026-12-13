#!/bin/bash
# usage: docker-case.sh <name> <image> <jailer 0|1> <entry> [extra docker flags...]
# Runs the compiled lifecycle (bind-mounted, read-only) in a container named mf-m0-<name> and prints a one-line verdict.
set -u
NAME=$1; IMAGE=$2; JAILER=$3; ENTRY=$4; shift 4
D=/srv/manyforge-m0/dock/$NAME
rm -rf "$D"; mkdir -p "$D/tmp"; chmod 777 "$D"; chmod 777 "$D/tmp"
OUT=$(timeout 150 docker run --rm --name "mf-m0-$NAME" \
  -v /srv/manyforge-m0/clean/mf-m0:/usr/local/bin/mf-m0:ro \
  -v "$D":/work -e HOME=/work -e TMPDIR=/work/tmp -e MF_M0_HOME=/work/boxlite-home \
  -e MF_JAILER="$JAILER" -e MF_ENTRY="$ENTRY" \
  --memory 1g --pids-limit 512 \
  "$@" "$IMAGE" /usr/local/bin/mf-m0 2>&1)
RC=$?
echo "=== case $NAME rc=$RC"
echo "$OUT" | grep -E '"step":"start"|"done"|leftover-procs|preflight|PREFLIGHT|panicked' | cut -c1-240 | head -6
grep -h -E "ERROR|stderr:|Cause:|errno" "$D"/boxlite-home/logs/* 2>/dev/null | cut -c1-200 | head -5
[ -n "${VERBOSE:-}" ] && echo "$OUT" | head -20 | cut -c1-300
rm -rf "$D"
