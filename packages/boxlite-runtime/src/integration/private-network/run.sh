#!/bin/bash
# B2 network spike orchestrator (docs/validation/appdb-network-ovh-kvm.md). Runs on the validation host as the
# unprivileged login user (docker group); `sudo` is used only to chown the Postgres data directory and to remove
# it again. Everything lives under $R (default /srv/manyforge/m0-b2, a dedicated disk) and in docker objects named
# mf-b2-*. Docker's own layers (images, container logs) still land on the root filesystem, so the watchdog measures
# both filesystems.
#
#   run.sh setup      create networks and containers (Postgres 17, HAProxy gate, listeners, controller)
#   run.sh run        run the driver in the controller under a watchdog, coordinate floods and the restart check
#   run.sh teardown   remove every mf-b2-* container, network, the listener and the work directory
#
# Layout expected before `setup`: $R/bun/bun (Bun 1.4.5), $R/repo (trimmed workspace with node_modules),
# $B/{haproxy.cfg,pg_hba.conf,listener.ts} (copied from this directory).
set -u
R=${R:-/srv/manyforge/m0-b2}
B=$R/b2
SHARED=$B/shared
PG_IMAGE=${PG_IMAGE:-postgres:17-alpine}
HAPROXY_IMAGE=${HAPROXY_IMAGE:-haproxy:3.0-alpine}
CTL_IMAGE=${CTL_IMAGE:-debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0}
KVM_GID=$(stat -c %g /dev/kvm)
HOST_PUBLIC_IP=${HOST_PUBLIC_IP:-15.235.63.92}

NET_TENANTDB=mf-b2-tenantdb;  SUBNET_TENANTDB=10.250.47.0/29   # .1 gateway, .2 gate, .3 controller
NET_PG=mf-b2-pg;              SUBNET_PG=10.250.47.8/29         # .9 gateway, .10 gate, .11 postgres
NET_EGRESS=mf-b2-egress;      SUBNET_EGRESS=10.250.47.16/29    # .17 gateway, .18 controller, .19 peer
NET_OTHER=mf-b2-other;        SUBNET_OTHER=10.250.47.24/29     # .25 gateway, .26 other
GATE_IP=10.250.47.2; GATE_PG_IP=10.250.47.10; PG_IP=10.250.47.11; CTL_IP=10.250.47.3; CTL_EGRESS_IP=10.250.47.18
PEER_IP=10.250.47.19; OTHER_IP=10.250.47.26
HOST_LISTEN_PORT=18080; CTL_LISTEN_PORT=8080; PEER_LISTEN_PORT=9000

hardened="--cap-drop ALL --security-opt no-new-privileges --read-only --pids-limit 256"

setup() {
  set -e
  mkdir -p "$B"/pgdata "$B"/ctl/home "$B"/ctl/run "$SHARED" "$B"/out
  chmod 777 "$SHARED"
  sudo -n chown 70:70 "$B"/pgdata
  chmod 644 "$B"/pg_hba.conf "$B"/haproxy.cfg
  : > "$SHARED"/listener-host.log; : > "$SHARED"/listener-peer.log; : > "$SHARED"/listener-other.log
  docker network create --internal --subnet $SUBNET_TENANTDB $NET_TENANTDB >/dev/null
  docker network create --internal --subnet $SUBNET_PG $NET_PG >/dev/null
  docker network create --subnet $SUBNET_EGRESS $NET_EGRESS >/dev/null
  docker network create --subnet $SUBNET_OTHER $NET_OTHER >/dev/null

  PW_A=$(openssl rand -hex 12); PW_B=$(openssl rand -hex 12); PW_OTHER=$(openssl rand -hex 12)
  printf 'PW_A=%s\nPW_B=%s\nPW_OTHER=%s\n' "$PW_A" "$PW_B" "$PW_OTHER" > "$B"/secrets.env; chmod 600 "$B"/secrets.env

  # Postgres 17 on the database network only, scram, log_connections, the custom pg_hba.conf.
  docker run -d --name mf-b2-pg --network $NET_PG --ip $PG_IP --user 70:70 $hardened --memory 256m \
    --tmpfs /tmp:rw,nosuid,nodev,size=16m --tmpfs /var/run/postgresql:rw,nosuid,nodev,uid=70,gid=70,size=1m \
    -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
    -v "$B"/pgdata:/var/lib/postgresql/data -v "$B"/pg_hba.conf:/etc/mf/pg_hba.conf:ro \
    "$PG_IMAGE" -c hba_file=/etc/mf/pg_hba.conf -c listen_addresses='*' -c log_connections=on -c log_disconnections=on \
      -c log_line_prefix='%m [%p] %h %u@%d ' -c password_encryption=scram-sha-256 >/dev/null
  for i in $(seq 1 60); do docker exec mf-b2-pg pg_isready -q -U postgres && break; sleep 1; done
  docker exec -i -u 70 mf-b2-pg psql -U postgres -v ON_ERROR_STOP=1 -q <<SQL
CREATE ROLE appdb_tenant NOLOGIN;
CREATE ROLE app_a LOGIN PASSWORD '$PW_A' IN ROLE appdb_tenant;
CREATE ROLE app_b LOGIN PASSWORD '$PW_B' IN ROLE appdb_tenant;
CREATE ROLE other LOGIN PASSWORD '$PW_OTHER';
CREATE DATABASE app_a OWNER app_a;
CREATE DATABASE app_b OWNER app_b;
CREATE DATABASE other OWNER other;
REVOKE CONNECT ON DATABASE app_a, app_b, other FROM PUBLIC;
SQL

  # The gate: HAProxy, tenant-facing address .2 and database-facing address .10, loopback-only stats.
  docker create --name mf-b2-gate --network $NET_TENANTDB --ip $GATE_IP --user 1000:1000 $hardened --memory 64m \
    -v "$B"/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro "$HAPROXY_IMAGE" >/dev/null
  docker network connect --ip $GATE_PG_IP $NET_PG mf-b2-gate
  docker start mf-b2-gate >/dev/null

  # Listeners that must never see a guest: on the host, a peer on the controller's network, one on another network.
  nohup "$R"/bun/bun "$B"/listener.ts host $HOST_LISTEN_PORT "$SHARED"/listener-host.log > "$B"/out/listener-host.out 2>&1 &
  echo $! > "$B"/listener-host.pid
  for spec in "peer:$NET_EGRESS:$PEER_IP" "other:$NET_OTHER:$OTHER_IP"; do
    IFS=: read -r name net ip <<<"$spec"
    docker run -d --name mf-b2-$name --network "$net" --ip "$ip" --user 1000:1000 $hardened --memory 64m \
      --tmpfs /tmp:rw,nosuid,nodev,size=8m -e HOME=/tmp \
      -v "$R"/bun/bun:/usr/local/bin/bun:ro -v "$B"/listener.ts:/listener.ts:ro -v "$SHARED":/shared \
      "$CTL_IMAGE" bun /listener.ts "$name" $PEER_LISTEN_PORT /shared/listener-$name.log >/dev/null
  done

  # The ManyForge-like controller: hardened profile of docs/validation/m0-ovh-nested-kvm.md section 3, /dev/kvm,
  # on the internal tenantdb network (.3) and on an ordinary bridge for its own internet access.
  docker create --name mf-b2-ctl --network $NET_EGRESS --ip $CTL_EGRESS_IP --user 1000:1000 --group-add "$KVM_GID" \
    --device /dev/kvm --cap-drop ALL --security-opt no-new-privileges --read-only --memory 1100m --memory-swap 1100m \
    --pids-limit 512 --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    -e HOME=/work/home -e XDG_DATA_HOME=/work/home/.local/share -e TMPDIR=/tmp \
    -e MANYFORGE_BOXLITE_TEST_DIR=/work/run -e MANYFORGE_BOXLITE_TEST_HOST_PUBLIC_IP=$HOST_PUBLIC_IP \
    -v "$B"/ctl:/work -v "$R"/repo:/repo:ro -v "$R"/bun/bun:/usr/local/bin/bun:ro -v "$SHARED":/shared \
    "$CTL_IMAGE" sleep infinity >/dev/null
  docker network connect --ip $CTL_IP $NET_TENANTDB mf-b2-ctl
  docker start mf-b2-ctl >/dev/null
  docker ps --filter name=mf-b2- --format '{{.Names}}\t{{.Image}}\t{{.Status}}'
}

ips() {
  for c in mf-b2-pg mf-b2-gate; do
    echo "$c $(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}' $c)"
  done
}

sample() {
  local ts rc out est
  ts=$(date +%s%3N)
  out=$(docker exec mf-b2-pg psql -U postgres -At -F, -c "select count(*) filter (where client_addr = '$GATE_PG_IP'), count(*) from pg_stat_activity where backend_type = 'client backend'" 2>&1)
  rc=$?
  est=$(docker exec mf-b2-pg sh -c "netstat -tn 2>/dev/null | awk '\$4 ~ /:5432\$/ && \$5 ~ /^10\\.250\\.47\\.10:/ && \$6 == \"ESTABLISHED\" {n++} END {print n+0}'")
  echo "$ts,$rc,$out,$est" >> "$SHARED"/sampler.csv
}

haproxy_stats() {
  docker exec mf-b2-gate wget -qO- 'http://127.0.0.1:8404/stats;csv' | awk -F, 'NR==1 || $1=="appdb" || $1=="postgres" {print $1","$2","$3","$4","$5","$6","$7","$8","$9}' >> "$SHARED"/haproxy-stats.csv
  echo "--- $(date -u +%T)" >> "$SHARED"/haproxy-stats.csv
}

run() {
  : > "$SHARED"/sampler.csv; : > "$SHARED"/haproxy-stats.csv
  rm -f "$SHARED"/flood-on "$SHARED"/flood-sampled "$SHARED"/restart-now "$SHARED"/restart-done "$B"/aborted "$B"/stop-watchdog
  # shellcheck disable=SC1091
  . "$B"/secrets.env
  ( min_mem=999999; min_disk_root=999999; min_disk_work=999999
    while [ ! -e "$B"/stop-watchdog ]; do
      mem=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
      disk_root=$(df -B1G --output=avail / | tail -1 | tr -d ' G')
      disk_work=$(df -B1G --output=avail "$R" | tail -1 | tr -d ' G')
      disk=$disk_root; [ "$disk_work" -lt "$disk" ] && disk=$disk_work
      [ "$mem" -lt "$min_mem" ] && min_mem=$mem
      [ "$disk_root" -lt "$min_disk_root" ] && min_disk_root=$disk_root
      [ "$disk_work" -lt "$min_disk_work" ] && min_disk_work=$disk_work
      echo "$(date -u +%T) mem=$mem disk_root=$disk_root disk_work=$disk_work min_mem=$min_mem min_disk_root=$min_disk_root min_disk_work=$min_disk_work" >> "$B"/out/watchdog.log
      if [ "$mem" -lt 600 ] || [ "$disk" -lt 3 ]; then
        echo "ABORT mem=$mem disk_root=$disk_root disk_work=$disk_work" >> "$B"/out/watchdog.log
        docker kill $(docker ps -q --filter name=mf-b2-) >/dev/null 2>&1
        touch "$B"/aborted; break
      fi
      sleep 2
    done ) &
  watchdog=$!
  ips > "$B"/out/ips-before.txt
  docker exec -w /repo \
    -e GATE_IP=$GATE_IP -e PG_IP=$PG_IP -e GATE_PG_IP=$GATE_PG_IP -e CTL_IP=$CTL_IP -e CTL_EGRESS_IP=$CTL_EGRESS_IP \
    -e GW_TENANTDB=10.250.47.1 -e GW_PG=10.250.47.9 -e GW_EGRESS=10.250.47.17 -e GW_OTHER=10.250.47.25 \
    -e PEER_IP=$PEER_IP -e OTHER_IP=$OTHER_IP -e HOST_PUBLIC_IP=$HOST_PUBLIC_IP \
    -e HOST_LISTEN_PORT=$HOST_LISTEN_PORT -e CTL_LISTEN_PORT=$CTL_LISTEN_PORT -e PEER_LISTEN_PORT=$PEER_LISTEN_PORT \
    -e SHARED_DIR=/shared -e PW_A="$PW_A" -e PW_B="$PW_B" -e PW_OTHER="$PW_OTHER" \
    mf-b2-ctl bun run packages/boxlite-runtime/src/integration/private-network/driver.ts > "$B"/out/driver.log 2>&1 &
  driver=$!
  armed=0; n=0
  while kill -0 $driver 2>/dev/null; do
    if [ -e "$SHARED"/flood-on ]; then
      armed=1; n=$((n + 1))
      sample
      [ $((n % 8)) -eq 0 ] && haproxy_stats
    elif [ $armed -eq 1 ]; then
      # the flood just ended: last sample, HAProxy's counters (smax/qmax are maxima since start), then tell the driver
      sample; haproxy_stats; armed=0
      touch "$SHARED"/flood-sampled
    elif [ -e "$SHARED"/restart-now ]; then
      rm -f "$SHARED"/restart-now
      ips > "$B"/out/ips-restart-before.txt
      # first both at once, then a deliberately different start order (gate before Postgres)
      docker restart mf-b2-pg mf-b2-gate >/dev/null
      docker stop mf-b2-gate mf-b2-pg >/dev/null
      docker start mf-b2-gate >/dev/null; docker start mf-b2-pg >/dev/null
      for i in $(seq 1 60); do docker exec mf-b2-pg pg_isready -q -U postgres && break; sleep 1; done
      sleep 3
      ips > "$B"/out/ips-restart-after.txt
      if cmp -s "$B"/out/ips-restart-before.txt "$B"/out/ips-restart-after.txt; then u=true; else u=false; fi
      printf '{"unchanged":%s,"before":"%s","after":"%s"}\n' "$u" \
        "$(tr '\n' ';' < "$B"/out/ips-restart-before.txt)" "$(tr '\n' ';' < "$B"/out/ips-restart-after.txt)" > "$SHARED"/restart-done
    else
      sleep 0.2
    fi
  done
  wait $driver; rc=$?
  touch "$B"/stop-watchdog; wait $watchdog
  echo "driver_exit=$rc" | tee "$B"/out/exit.txt
  docker logs mf-b2-pg > "$B"/out/postgres.log 2>&1
  docker logs mf-b2-gate > "$B"/out/haproxy.log 2>&1
  cp "$SHARED"/results.jsonl "$SHARED"/sampler.csv "$SHARED"/haproxy-stats.csv "$B"/out/ 2>/dev/null
  for n in host peer other ctl; do cp "$SHARED"/listener-$n.log "$B"/out/ 2>/dev/null; done
  ips > "$B"/out/ips-final.txt
  return $rc
}

teardown() {
  docker rm -f $(docker ps -aq --filter name=mf-b2-) 2>/dev/null
  docker network rm $NET_TENANTDB $NET_PG $NET_EGRESS $NET_OTHER 2>/dev/null
  [ -f "$B"/listener-host.pid ] && kill "$(cat "$B"/listener-host.pid)" 2>/dev/null
  # remove the whole work directory, but only if it is one of ours (never anything else under /srv/manyforge)
  case "$R" in
    /srv/manyforge/m0-b2|/srv/manyforge-m0) sudo -n rm -rf "$R" ;;
    *) echo "refusing to remove unexpected work directory $R" ;;
  esac
}

"$@"
