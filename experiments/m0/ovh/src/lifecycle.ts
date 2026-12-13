// M0 #1 on OVH: full BoxLite lifecycle via the native SDK under Bun.
// create -> start -> exec -> copyIn/copyOut -> port publish -> inspect -> stop -> remove -> leftover scan.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { GUEST_IMAGE, HOME_DIR, log, memAvailableMiB, ms, now, scanProcs, sleep } from "./common.ts";

const steps: Array<Record<string, unknown>> = [];
async function step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const t0 = now();
  try {
    const v = await fn();
    const rec = { step: name, ok: true, ms: ms(t0), detail: v === undefined ? undefined : v };
    steps.push(rec);
    log(rec);
    return v;
  } catch (e) {
    const err = e as Error;
    const rec = { step: name, ok: false, ms: ms(t0), error: String(err?.message ?? e).slice(0, 800) };
    steps.push(rec);
    log(rec);
    return undefined;
  }
}

mkdirSync(HOME_DIR, { recursive: true });
log({ info: "start", bun: Bun.version, home: HOME_DIR, image: GUEST_IMAGE, memAvailMiB: memAvailableMiB(), compiled: !!process.env.MF_COMPILED });

const rt = new JsBoxlite({ homeDir: HOME_DIR });
const guestPort = 8080;

let box: Awaited<ReturnType<typeof rt.create>> | undefined;
await step("create", async () => {
  const b = await rt.create(
    {
      image: GUEST_IMAGE,
      cpus: 1,
      memoryMib: 256,
      diskSizeGb: 1,
      autoRemove: false,
      security: { jailerEnabled: process.env.MF_JAILER === "1" },
      ports: [{ hostPort: 18080, guestPort, protocol: "tcp" }],
    },
    "mf-m0-lifecycle",
  );
  box = b;
  return { id: b.id };
});

if (box) {
  const bx = box;
  await step("start", async () => {
    await bx.start();
    return (await bx.info()).state;
  });
  await step("procs-after-start", async () => scanProcs([HOME_DIR, "boxlite"]).map((p) => ({ pid: p.pid, comm: p.comm, rssKb: p.rssKb, cmd: p.cmd.slice(0, 160) })));
  await step("exec-uname", async () => {
    const r = await bx.execSync("uname", ["-a"]);
    return { exit: r.exitCode, out: r.stdout.trim() };
  });
  await step("exec-resources", async () => {
    const r = await bx.execSync("sh", ["-c", "nproc; grep MemTotal /proc/meminfo; df -h / | tail -1; id"]);
    return { exit: r.exitCode, out: r.stdout.trim() };
  });
  await step("exec-nonzero-exit", async () => {
    const r = await bx.execSync("sh", ["-c", "echo err >&2; exit 7"]);
    return { exit: r.exitCode, stderr: r.stderr.trim() };
  });
  await step("exec-timeout", async () => {
    const t0 = now();
    try {
      const r = await bx.execSync("sleep", ["30"], null, null, 2);
      return { exit: r.exitCode, err: r.errorMessage, ms: ms(t0) };
    } catch (e) {
      return { threw: String((e as Error).message).slice(0, 200), ms: ms(t0) };
    }
  });
  const dir = mkdtempSync(join(tmpdir(), "mf-m0-"));
  await step("copyIn", async () => {
    writeFileSync(join(dir, "in.txt"), "hello from host\n");
    await bx.copyIn(join(dir, "in.txt"), "/root/in.txt");
    const r = await bx.execSync("cat", ["/root/in.txt"]);
    return r.stdout.trim();
  });
  await step("copyOut", async () => {
    await bx.execSync("sh", ["-c", "echo from-guest > /root/out.txt"]);
    await bx.copyOut("/root/out.txt", join(dir, "out.txt"));
    return readFileSync(join(dir, "out.txt"), "utf8").trim();
  });
  await step("serve-and-forward", async () => {
    // tiny HTTP responder in the guest (alpine busybox has no httpd applet): nc loop kept as a live exec
    const ex = await bx.exec("sh", ["-c", `while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 9\\r\\nConnection: close\\r\\n\\r\\nguest-ok\\n' | nc -l -p ${guestPort}; done`]);
    void ex;
    await sleep(500);
    const t0 = now();
    const res = await fetch(`http://127.0.0.1:18080/`, { signal: AbortSignal.timeout(5000) });
    return { status: res.status, body: (await res.text()).trim(), ms: ms(t0), info: (await bx.info()).network };
  });
  await step("metrics", async () => bx.metrics());
  await step("info", async () => {
    const i = await bx.info();
    return { state: i.state, cpus: i.cpus, mem: i.memoryMib, image: i.image };
  });
  await step("stop", async () => {
    await bx.stop();
    return (await bx.info()).state;
  });
  await step("remove", async () => {
    await rt.remove("mf-m0-lifecycle", true);
    return await rt.getInfo("mf-m0-lifecycle");
  });
}

await step("runtime-shutdown", async () => {
  await rt.shutdown(5);
});
await sleep(1000);
const left = scanProcs([HOME_DIR, "boxlite"]);
log({ info: "leftover-procs", count: left.length, procs: left.map((p) => ({ pid: p.pid, comm: p.comm, cmd: p.cmd.slice(0, 200) })) });
log({ info: "home-tree", entries: existsSync(HOME_DIR) ? readdirSync(HOME_DIR) : [] });
const failed = steps.filter((s) => !s.ok).length;
log({ info: "done", failed, memAvailMiB: memAvailableMiB() });
process.exit(failed === 0 && left.length === 0 ? 0 : 1);
