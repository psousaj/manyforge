#!/bin/bash
# Read-only snapshot of the validation host, run before and after a KVM suite and diffed (docs/validation/m0-ovh-nested-kvm.md).
# It lists and hashes; it never starts, stops or changes anything. Needs passwordless sudo only for read-only reads of iptables/AppArmor.
set -u
echo "time_utc: $(date -u +%FT%TZ)"
echo "mem_available_mib: $(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)"
echo "swap_used_mib: $(awk '/SwapTotal/ {t=$2} /SwapFree/ {f=$2} END {print int((t-f)/1024)}' /proc/meminfo)"
echo "disk_free_gb_root: $(df -BG --output=avail / | tail -1 | tr -d ' G')"
echo "docker_images: $(docker images -q | wc -l)"
echo "docker_volumes: $(docker volume ls -q | wc -l) hash=$(docker volume ls -q | sort | sha256sum | cut -c1-8)"
echo "docker_networks: $(docker network ls -q | wc -l)"
echo "docker_containers_running: $(docker ps -q | wc -l)"
for name in $(docker ps --format '{{.Names}}' | grep '^manyforge-qcvydgrt3vbrdbmfhunvfpss' ); do
  echo "production_container: $name $(docker inspect -f 'restarts={{.RestartCount}} started={{.State.StartedAt}} status={{.State.Status}}' "$name")"
done
# chain packet/byte counters ("[123:456]") change continuously, so they are stripped: only the ruleset is hashed
echo "iptables_hash: $(sudo -n iptables-save 2>/dev/null | grep -v '^#' | sed 's/ \[[0-9]*:[0-9]*\]//' | sha256sum | cut -c1-8)"
echo "lsmod_hash: $(lsmod | awk 'NR>1 {print $1}' | sort | sha256sum | cut -c1-8)"
echo "kvm_group_members: '$(getent group kvm | cut -d: -f4)'"
echo "dev_kvm: $(stat -c '%A %U:%G' /dev/kvm)"
echo "srv: $(ls -A /srv | tr '\n' ' ')"
echo "tmp_bl_dirs: $(ls -d /tmp/bl-* 2>/dev/null | wc -l)"
echo "apparmor_profiles: $(sudo -n cat /sys/kernel/security/apparmor/profiles 2>/dev/null | wc -l)"
echo "boxlite_cgroups: $(find /sys/fs/cgroup -maxdepth 6 -type d -name boxlite 2>/dev/null | wc -l)"
echo "boxlite_processes: $(pgrep -fc 'boxlite' || true)"
echo "ubuntu_home_bytes: $(du -sb /home/ubuntu 2>/dev/null | cut -f1)"
