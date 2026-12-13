// M0 OVH validation helpers (diagnostic experiment, NOT production code; never imported by ManyForge).
import { readdirSync, readFileSync } from "node:fs";

export const GUEST_IMAGE =
  process.env.MF_M0_IMAGE ?? "alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f";

export const HOME_DIR = process.env.MF_M0_HOME ?? "/srv/manyforge-m0/boxlite-home";

export const now = (): number => performance.now();
export const ms = (t0: number): number => Math.round(performance.now() - t0);

export type ProcInfo = { pid: number; ppid: number; comm: string; rssKb: number; cmd: string };

/** Scan /proc for processes whose cmdline mentions any needle (home dir, boxlite, libkrun...). */
export function scanProcs(needles: string[]): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d);
    if (pid === process.pid) continue;
    try {
      const cmd = readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim();
      const argv0 = cmd.split(" ")[0] ?? "";
      if (!needles.some((n) => argv0.includes(n))) continue;
      const status = readFileSync(`/proc/${d}/status`, "utf8");
      const rss = /VmRSS:\s+(\d+)/.exec(status);
      const ppid = /PPid:\s+(\d+)/.exec(status);
      const comm = /Name:\s+(\S+)/.exec(status);
      out.push({
        pid,
        ppid: ppid ? Number(ppid[1]) : -1,
        comm: comm ? comm[1]! : "?",
        rssKb: rss ? Number(rss[1]) : 0,
        cmd: cmd.slice(0, 300),
      });
    } catch {
      // process vanished
    }
  }
  return out;
}

export function memAvailableMiB(): number {
  const m = /MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"));
  return m ? Math.round(Number(m[1]) / 1024) : -1;
}

export function log(o: Record<string, unknown>): void {
  console.log(JSON.stringify(o));
}

export const sleep = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n));
