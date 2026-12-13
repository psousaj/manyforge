// M0 #4 on OVH: real workloads inside microVMs, reached from the host over a published port.
//   elysia      : Elysia 1.4.32 compiled with `bun build --compile --target=bun-linux-x64-musl` (single immutable binary)
//   astro-node  : Astro 7.5.1 + @astrojs/node 11.2.0 standalone, pruned dist+node_modules tarball, run with Node
//   astro-bun   : the same artifact run with a Bun 1.4.5 musl binary (`bun --no-install`)
// MF_PHASE=solo (default) runs each alone at 256 MiB; MF_PHASE=pair runs elysia+astro-node together at 512 MiB each.
import { readFileSync, readdirSync } from "node:fs";
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { HOME_DIR, log, memAvailableMiB, ms, now, sleep } from "./common.ts";

const IMAGE = process.env.MF_M0_WL_IMAGE ?? "node:22-alpine";
const ART = process.env.MF_ART ?? "/srv/manyforge-m0/artifacts";
const JAILER = process.env.MF_JAILER === "1";
// Egress policy used for workloads: public internet only (complement of private + host ranges) is built in net2.ts;
// here a dummy allowlist denies all egress while keeping inbound, which is what these workloads need.
const NET = { outbound: { mode: "enabled", allowNet: ["192.0.2.1/32"] } };
const rt = new JsBoxlite({ homeDir: HOME_DIR });
type Box = Awaited<ReturnType<typeof rt.create>>;

function tree(root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try { const st = readFileSync(`/proc/${d}/stat`, "utf8"); const ppid = Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]); kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]); } catch {}
  }
  const out: number[] = []; const walk = (p: number): void => { out.push(p); for (const c of kids.get(p) ?? []) walk(c); }; walk(root); return out;
}
const fld = (pid: number, f: string, file = "status"): number => { try { const m = new RegExp(`${f}:\\s+(\\d+)`).exec(readFileSync(`/proc/${pid}/${file}`, "utf8")); return m ? Number(m[1]) : 0; } catch { return 0; } };
const hostMem = (root: number): { rssMiB: number; pssMiB: number } => { const p = tree(root); return { rssMiB: +(p.reduce((a, x) => a + fld(x, "VmRSS"), 0) / 1024).toFixed(1), pssMiB: +(p.reduce((a, x) => a + fld(x, "Pss", "smaps_rollup"), 0) / 1024).toFixed(1) }; };
const pct = (xs: number[], p: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;

type Spec = { name: string; mem: number; hostPort: number; guestPort: number; copies: Array<[string, string]>; setup: string; start: string; path: string; post?: boolean };
const SPECS: Record<string, Spec> = {
  elysia: { name: "mf-m0-wl-elysia", mem: 256, hostPort: 18300, guestPort: 3000, copies: [[`${ART}/elysia-musl`, "/app/elysia"]], setup: "mkdir -p /app && chmod +x /app/elysia", start: "cd /app && PORT=3000 exec /app/elysia", path: "/health", post: true },
  "astro-node": { name: "mf-m0-wl-astro-node", mem: 256, hostPort: 18321, guestPort: 4321, copies: [[`${ART}/astro-ssr.tar.gz`, "/app/a.tgz"]], setup: "mkdir -p /app/astro && tar -xzf /app/a.tgz -C /app/astro && rm /app/a.tgz", start: "cd /app/astro && HOST=0.0.0.0 PORT=4321 exec node dist/server/entry.mjs", path: "/api/health" },
  "astro-bun": { name: "mf-m0-wl-astro-bun", mem: 256, hostPort: 18322, guestPort: 4321, copies: [[`${ART}/astro-ssr.tar.gz`, "/app/a.tgz"], [`${ART}/bun-musl-bin`, "/app/bun"]], setup: "mkdir -p /app/astro && tar -xzf /app/a.tgz -C /app/astro && rm /app/a.tgz && chmod +x /app/bun", start: "cd /app/astro && HOST=0.0.0.0 PORT=4321 exec /app/bun --no-install dist/server/entry.mjs", path: "/api/health" },
};

type Running = { spec: Spec; box: Box; pid: number; execs: unknown[]; timings: Record<string, number> };

async function launch(spec: Spec, memOverride?: number): Promise<Running> {
  const timings: Record<string, number> = {};
  const t0 = now();
  const box = await rt.create({ image: IMAGE, cpus: 1, memoryMib: memOverride ?? spec.mem, diskSizeGb: 1, autoRemove: false, security: { jailerEnabled: JAILER }, network: NET, ports: [{ hostPort: spec.hostPort, guestPort: spec.guestPort, hostIp: "127.0.0.1" }] } as never, spec.name);
  timings.createMs = ms(t0);
  let t = now(); await box.start(); timings.bootMs = ms(t);
  t = now(); for (const [h, d] of spec.copies) await box.copyIn(h, d); timings.copyInMs = ms(t);
  t = now(); const s = await box.execSync("sh", ["-c", spec.setup], null, null, 60); timings.setupMs = ms(t);
  if (s.exitCode !== 0) throw new Error(`setup failed: ${s.stderr}`);
  const execs: unknown[] = [];
  const tStart = now();
  execs.push(await box.exec("sh", ["-c", `${spec.start} > /root/app.log 2>&1`]));
  let status = 0; let body = "";
  while (ms(tStart) < 30000) {
    try { const r = await fetch(`http://127.0.0.1:${spec.hostPort}${spec.path}`, { signal: AbortSignal.timeout(1500) }); status = r.status; body = await r.text(); if (status === 200) break; } catch {}
    await sleep(20);
  }
  timings.serverReadyMs = ms(tStart);
  timings.coldTotalMs = ms(t0);
  if (status !== 200) { const lg = await box.execSync("cat", ["/root/app.log"]); throw new Error(`no 200 (status ${status}); log: ${lg.stdout.slice(0, 400)}`); }
  const pid = (await box.info()).state.pid as number;
  return { spec, box, pid, execs, timings: { ...timings, firstBody: body.length } as Record<string, number> };
}

async function measure(r: Running): Promise<Record<string, unknown>> {
  const lat: number[] = [];
  for (let i = 0; i < 100; i++) { const t = now(); const res = await fetch(`http://127.0.0.1:${r.spec.hostPort}${r.spec.path}`); await res.text(); lat.push(now() - t); }
  let post: string | undefined;
  if (r.spec.post) { const res = await fetch(`http://127.0.0.1:${r.spec.hostPort}/echo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hi: "m0" }) }); post = `${res.status} ${(await res.text()).trim()}`; }
  let page: string | undefined;
  if (r.spec.path === "/api/health") { const res = await fetch(`http://127.0.0.1:${r.spec.hostPort}/`); page = `${res.status} ${(await res.text()).replace(/\s+/g, " ").slice(0, 140)}`; }
  const g = await r.box.execSync("sh", ["-c", "grep -E 'MemTotal|MemAvailable' /proc/meminfo | tr -s ' ' | tr '\\n' ' '; echo; ps -o rss,args | grep -E 'entry.mjs|elysia' | grep -v grep | head -2"], null, null, 30);
  await sleep(2000);
  return { latencyMs: { n: lat.length, median: +pct(lat, 0.5).toFixed(2), p95: +pct(lat, 0.95).toFixed(2), max: +Math.max(...lat).toFixed(2) }, hostVm: hostMem(r.pid), guest: g.stdout.trim(), post, page };
}

async function destroy(r: Running): Promise<void> {
  const t = now();
  try { await r.box.stop(); } catch (e) { log({ step: "destroy-stop-error", name: r.spec.name, error: String(e).slice(0, 200) }); }
  try { await rt.remove(r.spec.name, true); } catch (e) { log({ step: "destroy-remove-error", name: r.spec.name, error: String(e).slice(0, 200) }); }
  log({ step: "destroy", name: r.spec.name, ms: ms(t), remaining: (await rt.listInfo()).map((b) => b.name) });
}

const phase = process.env.MF_PHASE ?? "solo";
log({ info: "workload", phase, image: IMAGE, jailer: JAILER, memAvailMiB: memAvailableMiB() });
if (phase === "solo") {
  // first call pulls the image; reported separately, excluded from the cold timings below
  const tp = now(); const warm = await rt.create({ image: IMAGE, cpus: 1, memoryMib: 128, autoRemove: false, security: { jailerEnabled: JAILER } } as never, "mf-m0-wl-warmup"); await warm.start(); log({ step: "image-pull+first-boot", ms: ms(tp) }); await warm.stop(); await rt.remove("mf-m0-wl-warmup", true);
  for (const key of (process.env.MF_ONLY ?? "elysia,astro-node,astro-bun").split(",")) {
    const spec = SPECS[key]!;
    for (const run of [1, 2]) {
      const base = memAvailableMiB();
      try {
        const r = await launch(spec);
        const m = await measure(r);
        log({ step: `${key}-run${run}`, mem: spec.mem, timings: r.timings, ...m, hostMemAvailDeltaMiB: base - memAvailableMiB() });
        await destroy(r);
      } catch (e) { log({ step: `${key}-run${run}`, error: String(e).slice(0, 500) }); try { await rt.remove(spec.name, true); } catch {} }
    }
  }
} else if (phase === "pair") {
  const base = memAvailableMiB();
  const t0 = now();
  const rs = await Promise.all([launch(SPECS.elysia!, 512), launch(SPECS["astro-node"]!, 512)]);
  const both = ms(t0);
  const ms2 = await Promise.all(rs.map(measure));
  log({ step: "pair-elysia+astro-node-512MiB-each", bothReadyMs: both, runs: rs.map((r, i) => ({ name: r.spec.name, timings: r.timings, ...ms2[i] })), hostMemAvailDeltaMiB: base - memAvailableMiB(), memAvailNowMiB: memAvailableMiB() });
  for (const r of rs) await destroy(r);
}
await rt.shutdown(3);
log({ info: "done", memAvailMiB: memAvailableMiB() });
process.exit(0);
