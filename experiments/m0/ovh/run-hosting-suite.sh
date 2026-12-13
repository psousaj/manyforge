#!/bin/bash
# Runs a hosting KVM suite (packages/hosting; `hosting` = `bun run test:hosting`, the default, or `gateway` = `bun run test:gateway`) on the validation host, as uid 1000 with `kvm` as a
# per-process extra group and no capabilities, under a watchdog that kills everything of ours if the host drops below
# 600 MiB of available memory or 3 GB of free disk. Everything lives in /srv/manyforge-m0 (bun, a trimmed workspace in
# repo/, the work directory in work/). Take `host-snapshot.sh` before and after, and remove /srv/manyforge-m0 afterwards.
R=/srv/manyforge-m0
SUITE=${1:-hosting}
WATCH_LOG=$R/run/watchdog.log
: > $WATCH_LOG
( min_mem=999999; min_disk=999999
  while [ ! -e $R/run/stop-watchdog ]; do
    mem=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
    disk=$(df -B1G --output=avail / | tail -1 | tr -d ' G')
    [ "$mem" -lt "$min_mem" ] && min_mem=$mem
    [ "$disk" -lt "$min_disk" ] && min_disk=$disk
    echo "$(date -u +%T) mem=$mem disk=$disk min_mem=$min_mem min_disk=$min_disk" >> $WATCH_LOG
    if [ "$mem" -lt 600 ] || [ "$disk" -lt 3 ]; then
      echo "ABORT mem=$mem disk=$disk" >> $WATCH_LOG
      sudo -n pkill -9 -f "$R/" || true
      touch $R/run/aborted
      break
    fi
    sleep 2
  done ) &
WATCHDOG=$!
sudo -n setpriv --reuid=1000 --regid=1000 --groups=1000,991 --inh-caps=-all --bounding-set=-all -- env \
  PATH=$R/bun:/usr/local/bin:/usr/bin:/bin HOME=$R/home XDG_DATA_HOME=$R/home/.local/share TMPDIR=$R/tmp BUN_INSTALL_CACHE_DIR=$R/bun-cache \
  MANYFORGE_HOSTING_KVM_DIR=$R/work bash -c "cd $R/repo && bun test --timeout 900000 ./packages/hosting/src/integration/$SUITE.boxlitetest.ts" > $R/run/suite.log 2>&1
echo "exit=$?" >> $R/run/suite.log
touch $R/run/stop-watchdog
wait $WATCHDOG
