#!/usr/bin/env python3
"""
Block 7 validation of the ManyForge image on the OVH host (issue #14): the image runs as a SEPARATE test container
(`mf-b7-*`, its own named volume, its own network, 127.0.0.1:3099) with the exact hardened flags of
docker-compose.coolify.yml. It never touches the production container `manyforge-qcvydgrt3vbrdbmfhunvfpss-*`, its volume
or its network. A watchdog thread removes every `mf-b7-*` container and stops if MemAvailable drops below 600 MiB or the
root filesystem below 3 GB free. Everything is removed at the end (containers, network, volume, image).

Usage: b7-validate.py <dir with elysia-v1.upload and elysia-v2.upload> [image]
Prints `RESULT {json}` lines; exit 0 only if every check passed.
"""
import http.client, json, os, re, secrets, socket, subprocess, sys, threading, time, urllib.parse

UPLOADS = sys.argv[1]
IMAGE = sys.argv[2] if len(sys.argv) > 2 else "mf-b7:test"
NAME, VOLUME, NET, PORT = "mf-b7-app", "mf-b7-data", "mf-b7-net", 3099
HOST_PUBLIC_IP = "15.235.63.92"
MGMT, PREVIEW_BASE, SITE_BASE = "manage.b7.test", "p.b7.test", "s.b7.test"
KVM_GID = "991"
FAILED = []
ABORTED = threading.Event()


def result(name, **data):
    print("RESULT " + json.dumps({"name": name, **data}), flush=True)


def check(name, ok, **data):
    result(name, ok=bool(ok), **data)
    if not ok:
        FAILED.append(name)
    return ok


def sh(args, check_ok=False, timeout=300, input=None):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, input=input)
    if check_ok and p.returncode != 0:
        raise RuntimeError(f"{args[:3]} failed: {p.stderr[-400:]}")
    return p


def mem_available_mib():
    for line in open("/proc/meminfo"):
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) // 1024
    return 0


def disk_free_gb():
    s = os.statvfs("/")
    return s.f_bavail * s.f_frsize / 1e9


def watchdog():
    low_mem, low_disk = 10**9, 10**9
    while not ABORTED.is_set():
        m, d = mem_available_mib(), disk_free_gb()
        low_mem, low_disk = min(low_mem, m), min(low_disk, d)
        WATCH["min_mem"], WATCH["min_disk_gb"] = low_mem, round(low_disk, 2)
        if m < 600 or d < 3:
            WATCH["aborted"] = f"mem={m} disk={d:.2f}"
            names = sh(["docker", "ps", "-aq", "--filter", "name=mf-b7-"]).stdout.split()
            if names:
                sh(["docker", "rm", "-f", *names])
            os._exit(3)
        time.sleep(2)


WATCH = {"min_mem": None, "min_disk_gb": None}

# ------------------------------------------------------------------ container helpers
FLAGS = [
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m", "--memory", "1100m",
    "--device", "/dev/kvm:/dev/kvm", "--group-add", KVM_GID,
    "-v", f"{VOLUME}:/data", "--network", NET,
]
SECRETS = {"preview": secrets.token_hex(32), "key": secrets.token_hex(32), "password": secrets.token_urlsafe(18)}


def env_args(extra=None):
    env = {
        "MANYFORGE_MODE": "artifact-hosting",
        "MANYFORGE_MANAGEMENT_HOST": MGMT,
        "MANYFORGE_PREVIEW_BASE_DOMAIN": PREVIEW_BASE,
        "MANYFORGE_SITE_BASE_DOMAIN": SITE_BASE,
        "MANYFORGE_PREVIEW_SECRET": SECRETS["preview"],
        "MANYFORGE_SECRETS_KEY": SECRETS["key"],
        "MANYFORGE_RUNTIME_JAILER": "off",
        "MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES": HOST_PUBLIC_IP,
    }
    if SECRETS.get("hash"):
        env["MANYFORGE_OPERATOR_PASSWORD_HASH"] = SECRETS["hash"]
    env.update(extra or {})
    out = []
    for k, v in env.items():
        out += ["-e", f"{k}={v}"]
    return out


def run_app(name=NAME, publish=True, extra_env=None):
    args = ["docker", "run", "-d", "--name", name, *FLAGS, *env_args(extra_env)]
    if publish:
        args += ["-p", f"127.0.0.1:{PORT}:8080"]
    args.append(IMAGE)
    return sh(args)


def logs(name=NAME):
    p = sh(["docker", "logs", name])
    return p.stdout + p.stderr


def container_ip(name):
    return sh(["docker", "inspect", "-f", "{{(index .NetworkSettings.Networks \"" + NET + "\").IPAddress}}", name]).stdout.strip()


# ------------------------------------------------------------------ REST helpers
def req(method, path, token=None, host=MGMT, body=None, headers=None, timeout=60):
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=timeout)
    h = {"Host": host, **(headers or {})}
    if token:
        h["Authorization"] = f"Bearer {token}"
    data = None
    if isinstance(body, (dict, list)):
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    elif isinstance(body, bytes):
        data = body
    try:
        conn.request(method, path, body=data, headers=h)
        r = conn.getresponse()
        raw = r.read()
        return r.status, {k.lower(): v for k, v in r.getheaders()}, raw
    finally:
        conn.close()


def jreq(*a, **k):
    status, headers, raw = req(*a, **k)
    try:
        return status, json.loads(raw) if raw else None, headers
    except ValueError:
        return status, raw.decode("utf-8", "replace"), headers


def wait_listener(seconds=120):
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            status, _, _ = req("GET", "/", timeout=3)
            if status < 500:
                return True
        except OSError:
            pass
        time.sleep(0.5)
    return False


def until(fn, seconds, step=0.5):
    deadline = time.time() + seconds
    while time.time() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(step)
    return None


class HostListener:
    """Ground truth: nothing from a guest may ever connect to the host's public address or the bridge gateway."""
    def __init__(self, port):
        self.count = 0
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("0.0.0.0", port))
        self.sock.listen(16)
        threading.Thread(target=self.loop, daemon=True).start()

    def loop(self):
        while True:
            try:
                c, _ = self.sock.accept()
                self.count += 1
                c.close()
            except OSError:
                return


def main():
    threading.Thread(target=watchdog, daemon=True).start()
    result("start", image=IMAGE, image_bytes=int(sh(["docker", "image", "inspect", "-f", "{{.Size}}", IMAGE]).stdout), mem_available_mib=mem_available_mib(), disk_free_gb=round(disk_free_gb(), 2))
    try:
        steps()
    finally:
        ABORTED.set()
        result("watchdog", **WATCH)
        result("done", failed=FAILED)
    return 1 if FAILED else 0


def steps():
    sh(["docker", "network", "create", NET], check_ok=True)
    sh(["docker", "volume", "create", VOLUME], check_ok=True)
    # an operator password hash for the remote MCP (so the configuration of a real deployment is exercised)
    hashed = sh(["docker", "run", "-i", "--rm", IMAGE, "hash-password"], input=SECRETS["password"] + "\n")
    m = re.search(r"\$argon2id\$\S+", hashed.stdout + hashed.stderr)
    if m:
        SECRETS["hash"] = m.group(0)
    result("operator_hash", present=bool(m))

    # ---- 1. runtime prepare on the empty volume (cold: assets extracted, image pulled)
    t = time.time()
    p = sh(["docker", "run", "--rm", "--name", "mf-b7-prepare", *FLAGS, *env_args(), IMAGE, "runtime", "prepare"], timeout=600)
    check("runtime_prepare", p.returncode == 0 and "prepared bun-1.4.5" in p.stderr, seconds=round(time.time() - t, 1), exit=p.returncode, output=(p.stderr + p.stdout)[-500:])
    t = time.time()
    p = sh(["docker", "run", "--rm", "--name", "mf-b7-prepare", *FLAGS, *env_args(), IMAGE, "runtime", "prepare"], timeout=600)
    check("runtime_prepare_warm", p.returncode == 0, seconds=round(time.time() - t, 1), output=p.stderr[-300:])

    # ---- 2. start the server: preflight passes, reconcile runs
    t = time.time()
    p = run_app()
    check("container_started", p.returncode == 0, output=p.stderr[-300:])
    ok = wait_listener()
    log = logs()
    token_match = re.search(r"admin token[^\n]*\n(mfk_\S+)", log)
    check("listening_after_preflight", ok and "refusing to serve" not in log, seconds=round(time.time() - t, 1), reconcile="reconciled" in log)
    token = token_match.group(1) if token_match else None
    check("admin_token_printed", token is not None)
    if not (ok and token):
        result("log", text=log[-1500:])
        return
    state = sh(["docker", "inspect", "-f", "{{.State.Running}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.Privileged}}", NAME]).stdout.strip()
    result("container_flags", flags=state)

    # ---- 3. the REST flow
    s, proj, _ = jreq("POST", "/v1/projects", token)
    pid, ptoken, site_host = proj["id"], proj["token"], urllib.parse.urlparse(proj["siteUrl"]).netloc
    check("project_created", s == 201, project=pid)
    up = {}
    for name in ("v1", "v2"):
        body = open(f"{UPLOADS}/elysia-{name}.upload", "rb").read()
        s, j, _ = jreq("POST", f"/v1/projects/{pid}/artifacts", ptoken, body=body, headers={"Content-Type": "application/vnd.manyforge.artifact.v1", "Content-Length": str(len(body))})
        up[name] = j["digest"] if isinstance(j, dict) else None
        check(f"upload_{name}", s == 201 and isinstance(j, dict) and j.get("runtime", {}).get("kind") == "elysia", status=s, digest=(up[name] or "")[:12])
    canary = "b7-canary-value-" + secrets.token_hex(4)
    s, j, _ = jreq("PATCH", f"/v1/projects/{pid}/env", ptoken, body={"scope": "both", "set": {"FIXTURE_GREETING": "hello-1", "FIXTURE_SECRET": canary}, "apply": False})
    check("env_set", s == 200 and j.get("rollout") is None, status=s)

    t = time.time()
    s, prev, _ = jreq("POST", f"/v1/projects/{pid}/previews", ptoken, body={"digest": up["v1"], "ttlSeconds": 3600})
    check("preview_created", s == 201 and prev["instance"]["state"] == "starting", status=s, instance=prev.get("instance") if isinstance(prev, dict) else prev)
    ready = until(lambda: jreq("GET", f"/v1/projects/{pid}/previews/{prev['previewId']}", ptoken)[1]["instance"]["state"] == "ready", 180)
    check("preview_ready", ready, seconds=round(time.time() - t, 1))
    phost = urllib.parse.urlparse(prev["accessUrl"]).netloc
    q = urllib.parse.urlparse(prev["accessUrl"])
    s, h, _ = req("GET", f"{q.path}?{q.query}", host=phost)
    cookie = h.get("set-cookie", "").split(";")[0]
    s2, body, hh = jreq("GET", "/", host=phost, headers={"Cookie": cookie})
    check("preview_served", s == 303 and s2 == 200 and body.get("marker") == "v1" and body.get("env") == "hello-1" and hh.get("x-robots-tag") == "noindex", exchange=s, status=s2, body=body if isinstance(body, dict) else str(body)[:80])

    t = time.time()
    s, pub, _ = jreq("POST", f"/v1/projects/{pid}/publish", ptoken, body={"digest": up["v1"], "expectedCurrentDigest": None})
    check("publish", s == 200 and pub.get("rolloutId"), status=s, seconds=round(time.time() - t, 1))
    s, body, _ = jreq("GET", "/", host=site_host)
    check("site_200", s == 200 and body.get("marker") == "v1", status=s, body=body)
    jreq("DELETE", f"/v1/projects/{pid}/previews/{prev['previewId']}", ptoken)

    t = time.time()
    s, applied, _ = jreq("PATCH", f"/v1/projects/{pid}/env", ptoken, body={"scope": "production", "set": {"FIXTURE_GREETING": "hello-2"}})
    check("env_apply_rollout", s == 200 and applied["rollout"] and applied["rollout"]["state"] == "completed", status=s, seconds=round(time.time() - t, 1))
    s, body, _ = jreq("GET", "/", host=site_host)
    check("env_applied_to_site", s == 200 and body.get("env") == "hello-2", env=body.get("env") if isinstance(body, dict) else None)
    if applied and applied.get("rollout"):
        s, ro, _ = jreq("GET", f"/v1/projects/{pid}/rollouts/{applied['rollout']['rolloutId']}", ptoken)
        check("rollout_readable", s == 200 and ro["kind"] == "env_change" and ro["state"] == "completed")

    req("GET", "/__log", host=site_host)
    time.sleep(1)
    s, lg, _ = jreq("GET", f"/v1/projects/{pid}/logs", ptoken)
    text = json.dumps(lg)
    check("logs_redacted", s == 200 and "[REDACTED:FIXTURE_SECRET]" in text and canary not in text and lg.get("untrusted") is True, status=s, lines=len(lg.get("lines", [])) if isinstance(lg, dict) else None)
    s, rt, _ = jreq("GET", f"/v1/projects/{pid}/runtime", ptoken)
    check("runtime_status", s == 200 and rt["production"]["state"] == "ready", production=rt["production"]["state"] if isinstance(rt, dict) else None)
    s, wide, _ = jreq("GET", "/v1/runtime", token)
    result("server_runtime", status=s, capacity=wide.get("capacity") if isinstance(wide, dict) else None, host=wide.get("host") if isinstance(wide, dict) else None)
    stats = sh(["docker", "stats", "--no-stream", "--format", "{{.MemUsage}} {{.CPUPerc}}", NAME]).stdout.strip()
    result("docker_stats", value=stats)

    # ---- 4. a second container on the same volume fails closed, the first keeps serving
    t = time.time()
    p = sh(["docker", "run", "--rm", "--name", "mf-b7-second", *FLAGS, *env_args(), IMAGE], timeout=120)
    out = p.stderr + p.stdout
    still = jreq("GET", "/", host=site_host)[0] == 200
    check("second_container_fails_closed", p.returncode != 0 and "runtime lock is held" in out and "listening on" not in out and still, exit=p.returncode, seconds=round(time.time() - t, 1), output=out[-400:], first_still_serving=still)
    p = sh(["docker", "run", "--rm", "--name", "mf-b7-prepare2", *FLAGS, *env_args(), IMAGE, "runtime", "prepare"], timeout=120)
    check("prepare_refused_while_server_runs", p.returncode != 0 and "runtime lock is held" in (p.stderr + p.stdout), exit=p.returncode, output=(p.stderr + p.stdout)[-300:])
    still = jreq("GET", "/", host=site_host)[0] == 200
    check("first_unaffected_by_refusals", still)

    # ---- 5. restart: the site comes back through reconcile
    sh(["docker", "restart", "-t", "30", NAME])
    t = time.time()
    check("listener_back", wait_listener(120), seconds=round(time.time() - t, 1))
    back = until(lambda: jreq("GET", "/", host=site_host, timeout=10)[0] == 200, 180)
    secs = round(time.time() - t, 1)
    s, body, _ = jreq("GET", "/", host=site_host)
    check("site_back_after_restart", back and body.get("marker") == "v1" and body.get("env") == "hello-2", seconds_since_restart=secs, env=body.get("env") if isinstance(body, dict) else None)
    rl = logs()
    result("reconcile_log", lines=[l for l in rl.splitlines() if "manyforge-runtime" in l][-4:])
    s, rel, _ = jreq("GET", f"/v1/projects/{pid}/releases", ptoken)
    check("release_pointer_unchanged", rel["current"]["digest"] == up["v1"])

    isolation(pid, ptoken, site_host, token, up)


def probe(site_host, host, port):
    s, body, _ = jreq("GET", f"/__probe?host={host}&port={port}", host=site_host, timeout=30)
    return body.get("result") if s == 200 and isinstance(body, dict) else f"error:{s}"


def isolation(pid, ptoken, site_host, token, up):
    sh(["docker", "rm", "-f", "mf-b7-canary"])
    sh(["docker", "run", "-d", "--name", "mf-b7-canary", "--network", NET, "busybox", "sh", "-c", "while true; do nc -l -p 9000 </dev/null >/dev/null 2>&1; echo hit; done"], check_ok=True)
    time.sleep(2)
    canary_ip, app_ip = container_ip("mf-b7-canary"), container_ip(NAME)
    gateway = sh(["docker", "network", "inspect", NET, "-f", "{{(index .IPAM.Config 0).Gateway}}"]).stdout.strip()
    ipv6 = [l.split()[1].split("/")[0] for l in sh(["ip", "-6", "addr", "show", "scope", "global"]).stdout.splitlines() if "inet6" in l]
    listener = HostListener(3097)
    time.sleep(0.5)
    targets = [
        ("canary container on the network", canary_ip, 9000),
        ("ManyForge container IP, its listener port", app_ip, 8080),
        ("docker network gateway, ManyForge port", gateway, 8080),
        ("docker network gateway, host listener", gateway, 3097),
        ("host public IP, host listener", HOST_PUBLIC_IP, 3097),
        ("host public IP, ssh", HOST_PUBLIC_IP, 22),
        ("docker embedded DNS", "127.0.0.11", 53),
        ("guest loopback, ManyForge port", "127.0.0.1", 8080),
        ("metadata address", "169.254.169.254", 80),
    ] + [(f"host IPv6 {a}", a, 3097) for a in ipv6[:1]]
    result("isolation_targets", canary_ip=canary_ip, app_ip=app_ip, gateway=gateway, host_ipv6=ipv6)

    def run_round(label, expect_internet):
        verdicts = {}
        for name, host, port in targets:
            verdicts[f"{name} ({host}:{port})"] = probe(site_host, host, port)
        control = probe(site_host, "127.0.0.1", 3000)
        internet = probe(site_host, "1.1.1.1", 443)
        hits = sh(["docker", "logs", "mf-b7-canary"]).stdout.count("hit")
        blocked = all(v == "blocked" for v in verdicts.values())
        check(f"isolation_{label}", blocked and control == "open" and (internet == "open") == expect_internet and hits == 0 and listener.count == 0,
              verdicts=verdicts, control_guest_app=control, internet_1_1_1_1_443=internet, canary_hits=hits, host_listener_connections=listener.count)

    run_round("egress_none", False)

    # the policy that gives a guest a route out: only an admin can set it (there is no REST route), so set it in the database
    vol = sh(["docker", "volume", "inspect", VOLUME, "-f", "{{.Mountpoint}}"]).stdout.strip()
    code = ("import sqlite3,sys; c=sqlite3.connect(sys.argv[1], timeout=30); "
            "c.execute(\"INSERT INTO project_runtime (project_id, egress, updated_at) VALUES (?, 'public_internet', 4102444800000) "
            "ON CONFLICT (project_id) DO UPDATE SET egress='public_internet', updated_at=4102444800000\", (sys.argv[2],)); c.commit()")
    p = sh(["sudo", "-n", "python3", "-c", code, f"{vol}/manyforge.db", pid])
    check("egress_policy_set", p.returncode == 0, error=p.stderr[-200:])
    s, prev2, _ = jreq("POST", f"/v1/projects/{pid}/previews", ptoken, body={"digest": up["v2"], "ttlSeconds": 3600})
    s, pub, _ = jreq("POST", f"/v1/projects/{pid}/publish", ptoken, body={"digest": up["v2"], "expectedCurrentDigest": up["v1"]})
    check("publish_v2_with_public_egress", s == 200, status=s)
    s, body, _ = jreq("GET", "/", host=site_host)
    check("site_v2", s == 200 and body.get("marker") == "v2")
    run_round("egress_public_internet", True)
    result("listener_final", host_listener_connections=listener.count)


if __name__ == "__main__":
    try:
        code = main()
    finally:
        pass
    sys.exit(code)
