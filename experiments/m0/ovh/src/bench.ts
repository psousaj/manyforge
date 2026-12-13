// M0 #3 on OVH: boot time, idle RSS/PSS, 2 concurrent microVMs and resource-limit enforcement.
// Hard limits of this experiment: <= 2 microVMs at once, <= 512 MiB RAM and 1 vCPU each.
import { readFileSync, readdirSync } from "node:fs";
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { GUEST_IMAGE, HOME_DIR, log, memAvailableMiB, ms, now, sleep } from "./common.ts";

const JAILER = process.env.MF_JAILER === "1";
const rt = new JsBoxlite({ homeDir: HOME_DIR });
type Box = Awaited<ReturnType<typeof rt.create>>;
const mk = (name: string, memoryMib: number, cpus = 1, diskSizeGb = 1): Promise<Box> =>
  rt.create({ image: GUEST_IMAGE, cpus, memoryMib, diskSizeGb, autoRemove: false, security: { jailerEnabled: JAILER } }, name);

/** All PIDs of one VM: the process tree below the pid BoxLite reports (bwrap -> bwrap -> shim, or just the shim). */
function tree(root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = readFileSync(`/proc/${d}/stat`, "utf8");
      const ppid = Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]);
      kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]);
    } catch {}
  }
  const out: number[] = [];
  const walk = (p: number): void => { out.push(p); for (const c of kids.get(p) ?? []) walk(c); };
  walk(root);
  return out;
}
const field = (pid: number, f: string, file = "status"): number => {
  try { const m = new RegExp(`${f}:\\s+(\\d+)`).exec(readFileSync(`/proc/${pid}/${file}`, "utf8")); return m ? Number(m[1]) : 0; } catch { return 0; }
};
function memOf(rootPid: number): { rssMiB: number; pssMiB: number; procs: number } {
  const pids = tree(rootPid);
  const rss = pids.reduce((a, p) => a + field(p, "VmRSS"), 0);
  const pss = pids.reduce((a, p) => a + field(p, "Pss", "smaps_rollup"), 0);
  return { rssMiB: +(rss / 1024).toFixed(1), pssMiB: +(pss / 1024).toFixed(1), procs: pids.length };
}
function cpuTicks(rootPid: number): number {
  return tree(rootPid).reduce((a, p) => {
    try { const st = readFileSync(`/proc/${p}/stat`, "utf8"); const f = st.slice(st.lastIndexOf(")") + 2).split(" "); return a + Number(f[11]) + Number(f[12]); } catch { return a; }
  }, 0);
}
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const pidOf = async (b: Box): Promise<number> => (await b.info()).state.pid as number;

async function teardown(...boxes: Array<[string, Box]>): Promise<void> {
  for (const [name, b] of boxes) { try { await b.stop(); } catch {} try { await rt.remove(name, true); } catch {} }
}

const phase = process.env.MF_PHASE ?? "boot";
log({ info: "bench", phase, jailer: JAILER, memAvailMiB: memAvailableMiB(), cpuModel: /model name\s*:\s*(.*)/.exec(readFileSync("/proc/cpuinfo", "utf8"))?.[1] });

if (phase === "boot") {
  // 1) sequential warm boots (image already cached): create+start+first exec
  const rows: Array<{ create: number; start: number; firstExec: number; total: number; guestBoot?: number }> = [];
  for (let i = 0; i < 5; i++) {
    const name = `mf-m0-boot-${i}`;
    const t0 = now();
    const b = await mk(name, 256);
    const tc = ms(t0);
    const t1 = now();
    await b.start();
    const ts = ms(t1);
    const t2 = now();
    await b.execSync("true");
    const te = ms(t2);
    const m = await b.metrics();
    rows.push({ create: tc, start: ts, firstExec: te, total: ms(t0), guestBoot: m.guestBootDurationMs });
    await teardown([name, b]);
  }
  log({ step: "warm-boot-256MiB-1cpu", runs: rows, medianTotalMs: median(rows.map((r) => r.total)), minTotalMs: Math.min(...rows.map((r) => r.total)), maxTotalMs: Math.max(...rows.map((r) => r.total)) });

  // 2) idle RSS/PSS for several sizes
  for (const mem of [128, 256, 512]) {
    const name = `mf-m0-idle-${mem}`;
    const base = memAvailableMiB();
    const b = await mk(name, mem);
    await b.start();
    await b.execSync("true");
    await sleep(8000);
    const pid = await pidOf(b);
    const g = await b.execSync("sh", ["-c", "grep -E 'MemTotal|MemAvailable' /proc/meminfo | tr -s ' ' | tr '\\n' ' '"]);
    log({ step: `idle-${mem}MiB`, ...memOf(pid), hostMemAvailDeltaMiB: base - memAvailableMiB(), guestMem: g.stdout.trim() });
    await teardown([name, b]);
  }

  // 3) two concurrent 512 MiB / 1 vCPU VMs (the hard cap of this experiment)
  const base = memAvailableMiB();
  const t0 = now();
  const bs = await Promise.all([mk("mf-m0-c1", 512), mk("mf-m0-c2", 512)]);
  await Promise.all(bs.map((b) => b.start()));
  const tBoth = ms(t0);
  await Promise.all(bs.map((b) => b.execSync("true")));
  await sleep(8000);
  const mems = await Promise.all(bs.map(async (b) => memOf(await pidOf(b))));
  log({ step: "two-concurrent-512MiB", bothReadyMs: tBoth, perVm: mems, hostMemAvailDeltaMiB: base - memAvailableMiB(), memAvailNowMiB: memAvailableMiB() });
  await teardown(["mf-m0-c1", bs[0]!], ["mf-m0-c2", bs[1]!]);
}

if (phase === "limits" || phase === "mem") {
  // CPU: 1 vCPU guest, 2 busy loops for 6 s -> host CPU seconds consumed by the VM process tree
  if (phase === "limits") {
    const name = "mf-m0-cpu";
    const b = await mk(name, 256, 1);
    await b.start();
    const pid = await pidOf(b);
    const hz = 100;
    const t0 = cpuTicks(pid);
    const w0 = now();
    const r = await b.execSync("sh", ["-c", "nproc; for i in 1 2; do (while :; do :; done) & done; sleep 6; kill $(jobs -p) 2>/dev/null; wait 2>/dev/null; echo done"], null, null, 30);
    const wall = ms(w0) / 1000;
    const used = (cpuTicks(pid) - t0) / hz;
    log({ step: "cpu-1vcpu-2busy-loops", guestNproc: r.stdout.split("\n")[0], wallS: wall, hostCpuS: used, hostCpuPct: Math.round((used / wall) * 100) });
    await teardown([name, b]);
  }
  // fractional CPU: cpus 0.5
  if (phase === "limits") {
    const name = "mf-m0-cpu-half";
    try {
      const b = await mk(name, 256, 0.5);
      await b.start();
      const pid = await pidOf(b);
      const t0 = cpuTicks(pid);
      const w0 = now();
      const r = await b.execSync("sh", ["-c", "nproc; for i in 1 2; do (while :; do :; done) & done; sleep 6; kill $(jobs -p) 2>/dev/null; wait 2>/dev/null; echo done"], null, null, 30);
      const wall = ms(w0) / 1000;
      const used = (cpuTicks(pid) - t0) / 100;
      log({ step: "cpu-0.5vcpu-2busy-loops", guestNproc: r.stdout.split("\n")[0], wallS: wall, hostCpuS: used, hostCpuPct: Math.round((used / wall) * 100) });
      await teardown([name, b]);
    } catch (e) { log({ step: "cpu-0.5vcpu", error: String(e).slice(0, 200) }); try { await rt.remove(name, true); } catch {} }
  }
  // Memory: 256 MiB guest; a guest process buffers ~600 MB in one sed pattern space -> guest OOM killer, host RSS stays bounded
  {
    const name = "mf-m0-mem";
    const b = await mk(name, 256);
    await b.start();
    const pid = await pidOf(b);
    const before = memOf(pid);
    let peakRss = before.rssMiB;
    let stop = false;
    const sampler = (async () => { while (!stop) { peakRss = Math.max(peakRss, memOf(pid).rssMiB); await sleep(100); } })();
    const r = await b.execSync("sh", ["-c", "head -c 600000000 /dev/zero | tr '\\0' a | sed 's/a/b/' | wc -c; echo pipeline-rc=$?; dmesg | grep -i -E 'out of memory|oom-kill|killed process' | tail -3"], null, null, 90);
    stop = true; await sampler;
    log({ step: "memory-limit-256MiB-guest-oom", beforeRssMiB: before.rssMiB, peakHostRssMiB: peakRss, afterRssMiB: memOf(pid).rssMiB, guestOut: (r.stdout + r.stderr).trim().slice(0, 500), guestExit: r.exitCode, vmStillRunning: (await b.info()).state.running });
    await teardown([name, b]);
  }
  // Disk: diskSizeGb 1 -> write 1.5 GB -> expect ENOSPC in the guest; report host-side growth
  if (phase === "limits") {
    const name = "mf-m0-disk";
    const b = await mk(name, 256, 1, 1);
    await b.start();
    const r = await b.execSync("sh", ["-c", "df -m / | tail -1; dd if=/dev/zero of=/root/fill bs=1M count=1500 2>&1 | tail -2; df -m / | tail -1; rm -f /root/fill"], null, null, 120);
    log({ step: "disk-limit-1GB", out: r.stdout.trim().slice(0, 600) });
    await teardown([name, b]);
  }
}

await rt.shutdown(3);
log({ info: "done", phase, memAvailMiB: memAvailableMiB() });
process.exit(0);
