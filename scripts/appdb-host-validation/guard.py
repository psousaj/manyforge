#!/usr/bin/env python3
"""Run a child while bounding host memory; terminate it via pidfd-driven monitoring."""
import os
import select
import signal
import subprocess
import sys

MIN_AVAILABLE_MIB = 600


def available_mib():
    with open("/proc/meminfo", encoding="ascii") as stream:
        for line in stream:
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    raise RuntimeError("MemAvailable is unavailable")


def main():
    if len(sys.argv) < 2:
        print("guard: missing command", file=sys.stderr)
        return 2
    child = subprocess.Popen(
        sys.argv[1:],
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )
    pidfd = os.pidfd_open(child.pid, 0)
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    try:
        while True:
            events = poller.poll(2000)
            free = available_mib()
            if free < MIN_AVAILABLE_MIB:
                print(
                    f"appdb-host-validation: MemAvailable below {MIN_AVAILABLE_MIB} MiB; aborting",
                    file=sys.stderr,
                )
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                if not poller.poll(60000):
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                return 125
            if events:
                break
        return child.wait()
    finally:
        if child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            child.wait()
        os.close(pidfd)


if __name__ == "__main__":
    raise SystemExit(main())
