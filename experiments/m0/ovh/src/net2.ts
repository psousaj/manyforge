// M0 #3 follow-up: (a) is a hostname allowNet an L7 filter? (b) can "public internet only" be expressed as a CIDR
// complement allowlist that excludes RFC1918/link-local/host IPs? (c) outbound disabled + inbound via tunnel.
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { GUEST_IMAGE, HOME_DIR, log, sleep } from "./common.ts";

const JAILER = process.env.MF_JAILER === "1";
const rt = new JsBoxlite({ homeDir: HOME_DIR });
type Box = Awaited<ReturnType<typeof rt.create>>;

// ---- CIDR complement ----
const ip2n = (s: string): bigint => s.split(".").reduce((a, o) => (a << 8n) + BigInt(o), 0n);
const n2ip = (n: bigint): string => [24n, 16n, 8n, 0n].map((sh) => ((n >> sh) & 255n).toString()).join(".");
function parse(c: string): [bigint, bigint] {
  const [ip, len = "32"] = c.split("/");
  const size = 1n << (32n - BigInt(len));
  const base = ip2n(ip!) & ~(size - 1n);
  return [base, base + size - 1n];
}
function complement(excludes: string[]): string[] {
  let ranges: Array<[bigint, bigint]> = [[0n, (1n << 32n) - 1n]];
  for (const ex of excludes.map(parse)) {
    const next: Array<[bigint, bigint]> = [];
    for (const [a, b] of ranges) {
      if (ex[1] < a || ex[0] > b) { next.push([a, b]); continue; }
      if (ex[0] > a) next.push([a, ex[0] - 1n]);
      if (ex[1] < b) next.push([ex[1] + 1n, b]);
    }
    ranges = next;
  }
  const out: string[] = [];
  for (let [a, b] of ranges) {
    while (a <= b) {
      let size = a === 0n ? 1n << 32n : a & -a;
      while (a + size - 1n > b) size >>= 1n;
      let bits = 0n; while ((1n << bits) < size) bits++;
      out.push(`${n2ip(a)}/${32n - bits}`);
      a += size;
    }
  }
  return out;
}
const PRIVATE = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/3"];

async function withBox(name: string, network: object | undefined, fn: (b: Box) => Promise<void>, ports?: object[]): Promise<void> {
  try {
    const b = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, diskSizeGb: 1, autoRemove: false, security: { jailerEnabled: JAILER }, ...(network ? { network } : {}), ...(ports ? { ports } : {}) } as never, name);
    try { await b.start(); await fn(b); } finally { try { await b.stop(); } catch {} try { await rt.remove(name, true); } catch {} }
  } catch (e) { log({ step: name, error: String(e).slice(0, 300) }); try { await rt.remove(name, true); } catch {} }
}
const sh = async (b: Box, cmd: string): Promise<string> => (await b.execSync("sh", ["-c", cmd], null, null, 90)).stdout.trim();
const conn = (host: string, port: number): string => `if timeout 4 nc -w 3 ${host} ${port} </dev/null >/dev/null 2>&1; then echo "OPEN ${host}:${port}"; else echo "BLOCKED ${host}:${port}"; fi`;

const hostIp = process.env.MF_T_HOSTIP!;
const ctr = process.env.MF_T_CTR!; // ip:port
const prod = process.env.MF_T_PROD!;

// (a) hostname allowNet semantics
await withBox("mf-m0-net2-host", { outbound: { mode: "enabled", allowNet: ["example.com"] } }, async (b) => {
  const out = await sh(b, [
    `wget -q -T 6 -O /dev/null http://example.com/ && echo "HTTP example.com: OK" || echo "HTTP example.com: FAIL"`,
    `wget -q -T 6 -O /dev/null --no-check-certificate https://example.com/ && echo "HTTPS example.com: OK" || echo "HTTPS example.com: FAIL"`,
    `wget -q -T 6 -O /dev/null http://${hostIp}/ && echo "HTTP host-public-ip:80 (npm): OK" || echo "HTTP host-public-ip:80: FAIL"`,
    `wget -q -T 6 -O /dev/null http://${ctr}/ && echo "HTTP our-container: OK" || echo "HTTP our-container: FAIL"`,
    `wget -q -T 6 -O /dev/null http://neverssl.com/ && echo "HTTP neverssl.com: OK" || echo "HTTP neverssl.com: FAIL"`,
  ].join("; "));
  log({ step: "hostname-allowNet-L7-semantics(allowNet=[example.com])", out });
});

// (b) public-internet-only via CIDR complement
const allow = complement([...PRIVATE, `${hostIp}/32`]);
log({ step: "complement-allowlist", entries: allow.length, sample: allow.slice(0, 6) });
await withBox("mf-m0-net2-pub", { outbound: { mode: "enabled", allowNet: allow } }, async (b) => {
  const info = (await b.info()).network?.outbound;
  const out = await sh(b, [conn("1.1.1.1", 443), conn("8.8.8.8", 53), conn("example.com", 443), conn(hostIp, 22), conn(hostIp, 80), conn("10.0.0.1", 22), conn(ctr.split(":")[0]!, Number(ctr.split(":")[1])), conn(prod.split(":")[0]!, Number(prod.split(":")[1])), conn("169.254.169.254", 80), conn("192.168.127.254", 22), conn("192.168.127.1", 53)].join("; "));
  log({ step: "public-only-complement-allowlist", applied: info?.allowNet.length, out });
});

// (c) outbound disabled: no egress; inbound through a one-shot tunnel instead of a published port
await withBox("mf-m0-net2-off", { outbound: { mode: "disabled" } }, async (b) => {
  const out = await sh(b, [conn("1.1.1.1", 443), conn("192.168.127.1", 53), `ip -4 addr show eth0 2>&1 | grep -c inet`].join("; "));
  log({ step: "outbound-disabled", out });
  await b.exec("sh", ["-c", `while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 3\\r\\nConnection: close\\r\\n\\r\\nok\\n' | nc -l -p 8080; done`]);
  await sleep(600);
  try {
    const t = await (b as unknown as { network: { tunnel(a: { host: string; port: number }, o?: object): Promise<{ forward(l: { host: string; port: number }): Promise<{ close(): Promise<void> }> }> } }).network.tunnel({ host: "127.0.0.1", port: 8080 } as never);
    const fwd = await t.forward({ host: "127.0.0.1", port: 18083 } as never);
    const res = await fetch("http://127.0.0.1:18083/", { signal: AbortSignal.timeout(4000) }).then(async (r) => `${r.status} ${(await r.text()).trim()}`).catch((e) => String(e).slice(0, 80));
    log({ step: "inbound-via-tunnel-with-outbound-disabled", result: res });
    await fwd.close();
  } catch (e) { log({ step: "tunnel", error: String(e).slice(0, 300) }); }
});

await rt.shutdown(3);
log({ info: "done" });
process.exit(0);
