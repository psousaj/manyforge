#!/bin/bash
# Run a command as the unprivileged `ubuntu` user (uid 1000) with kvm (gid 991) as an extra supplementary group
# for this process tree only. No persistent group change (no usermod/gpasswd/newgrp). Needs passwordless sudo.
# Capabilities are fully dropped; only the extra group membership grants /dev/kvm access.
exec sudo -n setpriv --reuid=1000 --regid=1000 --groups=1000,986,991 --inh-caps=-all --bounding-set=-all -- \
  env PATH=/srv/manyforge-m0/bun/bun-linux-x64:/usr/local/bin:/usr/bin:/bin \
  HOME=/srv/manyforge-m0/home XDG_DATA_HOME=/srv/manyforge-m0/home/.local/share TMPDIR=/srv/manyforge-m0/tmp BUN_INSTALL_CACHE_DIR=/srv/manyforge-m0/bun-cache "$@"
