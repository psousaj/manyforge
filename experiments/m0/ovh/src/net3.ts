// M0 #3 follow-up 2: (1) Host-header spoof vs hostname allowNet (with positive control),
// (2) "deny all egress but keep inbound" via a dummy single-address allowlist + published port.
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { GUEST_IMAGE, HOME_DIR, log, sleep } from "./common.ts";
const JAILER = process.env.MF_JAILER === "1";
const rt = new JsBoxlite({ homeDir: HOME_DIR });
const hostIp = process.env.MF_T_HOSTIP!;
const ctr = process.env.MF_T_CTR!;
const mk = (name: string, network: object, ports?: object[]) => rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, diskSizeGb: 1, autoRemove: false, security: { jailerEnabled: JAILER }, network, ...(ports ? { ports } : {}) } as never, name);
const w = (url: string, host?: string): string => `wget -q -T 6 -O - ${host ? `--header='Host: ${host}'` : ""} ${url} 2>/dev/null | head -c 40 | tr -d '\\n' | grep -q . && echo "RESPONSE ${url} host=${host ?? "-"}" || echo "NONE ${url} host=${host ?? "-"}"`;

let b = await mk("mf-m0-net3-a", { outbound: { mode: "enabled", allowNet: ["example.com"] } });
await b.start();
const r1 = await b.execSync("sh", ["-c", [w("http://example.com/"), w(`http://${ctr}/`, "example.com"), w(`http://${hostIp}/`, "example.com"), w(`http://${ctr}/`)].join("; ")], null, null, 90);
log({ step: "host-header-spoof(allowNet=[example.com])", out: r1.stdout.trim() });
await b.stop(); await rt.remove("mf-m0-net3-a", true);

const dummy = ["192.0.2.1/32"];
b = await mk("mf-m0-net3-b", { outbound: { mode: "enabled", allowNet: dummy } }, [{ hostPort: 18084, guestPort: 8080, hostIp: "127.0.0.1" }]);
await b.start();
await b.exec("sh", ["-c", `while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 3\\r\\nConnection: close\\r\\n\\r\\nok\\n' | nc -l -p 8080; done`]);
await sleep(600);
const res = await fetch("http://127.0.0.1:18084/", { signal: AbortSignal.timeout(4000) }).then(async (r) => `${r.status} ${(await r.text()).trim()}`).catch((e) => String(e).slice(0, 100));
const eg = await b.execSync("sh", ["-c", ["1.1.1.1 443", `${hostIp} 22`, ctr.replace(":", " "), "169.254.169.254 80"].map((t) => `if timeout 4 nc -w 3 ${t} </dev/null >/dev/null 2>&1; then echo OPEN ${t}; else echo BLOCKED ${t}; fi`).join("; ") + "; nslookup example.com 2>&1 | tail -2"], null, null, 60);
log({ step: "dummy-allowlist-keeps-inbound-denies-egress", inboundViaPublishedPort: res, egress: eg.stdout.trim() });
await b.stop(); await rt.remove("mf-m0-net3-b", true);
await rt.shutdown(3);
process.exit(0);
