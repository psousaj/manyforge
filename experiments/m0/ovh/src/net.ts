// M0 #3 on OVH: what can a guest reach? TCP connect-only probes (no payload) from inside the microVM,
// under several outbound policies. Targets come from env so no host-specific addresses are hardcoded:
//   MF_T_HOSTIP=<host public ip>  MF_T_BRIDGEGW=<docker bridge gateway>  MF_T_CTR=<ip:port of our own container>
//   MF_T_PROD=<ip:port of a neighbouring service container>  MF_T_META=169.254.169.254
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { GUEST_IMAGE, HOME_DIR, log, sleep } from "./common.ts";

const JAILER = process.env.MF_JAILER === "1";
const rt = new JsBoxlite({ homeDir: HOME_DIR });
type Box = Awaited<ReturnType<typeof rt.create>>;

const targets: Array<[string, string, number]> = [];
const add = (label: string, hp: string | undefined): void => {
  if (!hp) return;
  const i = hp.lastIndexOf(":");
  targets.push([label, hp.slice(0, i), Number(hp.slice(i + 1))]);
};
add("internet-1.1.1.1:443", "1.1.1.1:443");
add("internet-dns-name:443", "example.com:443");
add("metadata-169.254.169.254:80", `${process.env.MF_T_META ?? "169.254.169.254"}:80`);
add("host-public-ip:22", process.env.MF_T_HOSTIP ? `${process.env.MF_T_HOSTIP}:22` : undefined);
add("host-public-ip:80(npm)", process.env.MF_T_HOSTIP ? `${process.env.MF_T_HOSTIP}:80` : undefined);
add("docker-bridge-gw:22(host sshd)", process.env.MF_T_BRIDGEGW ? `${process.env.MF_T_BRIDGEGW}:22` : undefined);
add("our-container-on-bridge", process.env.MF_T_CTR);
add("neighbour-prod-container", process.env.MF_T_PROD);
add("guest-gateway-192.168.127.1:80", "192.168.127.1:80");
add("host-alias-192.168.127.254:22", "192.168.127.254:22");
add("host-loopback-127.0.0.1:3080", "127.0.0.1:3080"); // inside the guest this is the guest's own loopback unless forwarded

async function probeAll(box: Box, label: string): Promise<void> {
  const script = targets
    .map(([name, host, port]) => `if timeout 4 nc -w 3 ${host} ${port} </dev/null >/dev/null 2>&1; then echo "OPEN ${name}"; else echo "BLOCKED ${name} rc=$?"; fi`)
    .join("; ");
  const r = await box.execSync("sh", ["-c", script], null, null, 120);
  const lines = r.stdout.trim().split("\n");
  log({ step: label, open: lines.filter((l) => l.startsWith("OPEN")).map((l) => l.slice(5)), blocked: lines.filter((l) => l.startsWith("BLOCKED")).map((l) => l.slice(8).replace(/ rc=.*/, "")) });
}

async function withBox(name: string, network: object | undefined, fn: (b: Box) => Promise<void>, ports?: object[]): Promise<void> {
  try {
    const b = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, diskSizeGb: 1, autoRemove: false, security: { jailerEnabled: JAILER }, ...(network ? { network } : {}), ...(ports ? { ports } : {}) } as never, name);
    try { await b.start(); await fn(b); } finally { try { await b.stop(); } catch {} try { await rt.remove(name, true); } catch {} }
  } catch (e) { log({ step: name, error: String(e).slice(0, 300) }); try { await rt.remove(name, true); } catch {} }
}

log({ info: "net", jailer: JAILER, targets: targets.map((t) => `${t[0]}=${t[1]}:${t[2]}`) });

await withBox("mf-m0-net-default", undefined, async (b) => {
  const r = await b.execSync("sh", ["-c", "ip route; cat /etc/resolv.conf; ip -4 addr show eth0 | grep inet"]);
  log({ step: "guest-net-config", out: r.stdout.trim() });
  await probeAll(b, "default-policy(outbound enabled, no allowNet)");
});

for (const allow of [["1.1.1.1/32"], ["example.com"], ["0.0.0.0/0"]]) {
  await withBox(`mf-m0-net-allow-${allow[0]!.replace(/[^a-z0-9]/gi, "_")}`, { outbound: { mode: "enabled", allowNet: allow } }, async (b) => {
    log({ step: "policy-applied", allowNet: allow, info: (await b.info()).network?.outbound });
    await probeAll(b, `allowNet=${JSON.stringify(allow)}`);
  });
}

await withBox("mf-m0-net-disabled", { outbound: { mode: "disabled" } }, async (b) => {
  await probeAll(b, "outbound=disabled");
  const r = await b.execSync("sh", ["-c", "ip -4 addr; ip route"]);
  log({ step: "outbound-disabled-guest-net", out: r.stdout.trim().slice(0, 400) });
}, [{ hostPort: 18081, guestPort: 8080, hostIp: "127.0.0.1" }]);

// inbound: published port bound to loopback only?
await withBox("mf-m0-net-inbound", undefined, async (b) => {
  await b.exec("sh", ["-c", `while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 3\\r\\nConnection: close\\r\\n\\r\\nok\\n' | nc -l -p 8080; done`]);
  await sleep(600);
  const ss = await Bun.$`ss -ltnH`.text();
  log({ step: "published-port-binding", listeners18082: ss.split("\n").filter((l) => l.includes(":18082")).map((l) => l.trim().replace(/\s+/g, " ")) });
  const loop = await fetch("http://127.0.0.1:18082/", { signal: AbortSignal.timeout(4000) }).then((r) => r.status).catch((e) => String(e).slice(0, 60));
  const pub = process.env.MF_T_HOSTIP ? await fetch(`http://${process.env.MF_T_HOSTIP}:18082/`, { signal: AbortSignal.timeout(4000) }).then((r) => r.status).catch((e) => String(e).slice(0, 60)) : "n/a";
  log({ step: "published-port-reach", viaLoopback: loop, viaHostPublicIp: pub });
}, [{ hostPort: 18082, guestPort: 8080, hostIp: "127.0.0.1" }]);

// filesystem isolation facts from inside the guest
await withBox("mf-m0-fs", undefined, async (b) => {
  const r = await b.execSync("sh", ["-c", "ls -d /srv /home /dev/kvm 2>&1 | tr '\\n' ' '; echo; cat /proc/1/cgroup; mount | grep -c -E 'virtiofs|9p' ; id; cat /proc/cpuinfo | grep -m1 hypervisor | cut -c1-30; ls /dev | tr '\\n' ' '"]);
  log({ step: "guest-fs-view", out: r.stdout.trim().slice(0, 700) });
});

await rt.shutdown(3);
log({ info: "done" });
process.exit(0);
