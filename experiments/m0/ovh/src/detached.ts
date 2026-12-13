// M0 #1: detached VM survives its creator; a new process reattaches, execs, stops and removes it.
// MF_PHASE=create  -> create+start a detached box, print its id, then die abruptly (SIGKILL self).
// MF_PHASE=attach  -> new runtime in a new process: list, get, exec, stop, remove, leftover scan.
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { GUEST_IMAGE, HOME_DIR, log, scanProcs } from "./common.ts";

const phase = process.env.MF_PHASE ?? "create";
const NAME = "mf-m0-detached";
const rt = new JsBoxlite({ homeDir: HOME_DIR });

if (phase === "create") {
  const box = await rt.create(
    { image: GUEST_IMAGE, cpus: 1, memoryMib: 128, diskSizeGb: 1, detach: true, autoRemove: false, security: { jailerEnabled: process.env.MF_JAILER === "1" } },
    NAME,
  );
  await box.start();
  await box.execSync("sh", ["-c", "echo persisted > /root/marker"]);
  log({ phase, id: box.id, info: (await box.info()).state, creatorPid: process.pid });
  // abrupt death of the controlling process: no shutdown(), no stop().
  process.kill(process.pid, "SIGKILL");
} else if (phase === "attach") {
  const procsBefore = scanProcs(["bwrap", "boxlite-shim", "libkrun"]).map((p) => ({ pid: p.pid, comm: p.comm, rssKb: p.rssKb }));
  log({ phase, procsBefore });
  const infos = await rt.listInfo();
  log({ phase, list: infos.map((i) => ({ id: i.id, name: i.name, state: i.state })) });
  const box = await rt.get(NAME);
  if (!box) {
    log({ phase, error: "box not found" });
    process.exit(1);
  }
  try {
    const r = await box.execSync("cat", ["/root/marker"]);
    log({ phase, execAfterReattach: r.stdout.trim(), exit: r.exitCode });
  } catch (e) {
    log({ phase, execErr: String(e).slice(0, 300) });
  }
  await box.stop();
  log({ phase, afterStop: (await box.info()).state });
  await rt.remove(NAME, true);
  await rt.shutdown(3);
  const left = scanProcs(["bwrap", "boxlite-shim", "libkrun"]);
  log({ phase, leftover: left.length });
  process.exit(left.length === 0 ? 0 : 1);
} else if (phase === "hold") {
  // long-lived controller: one running box, then sleep until signalled (container restart/cleanup tests)
  const box = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, diskSizeGb: 1, autoRemove: false, security: { jailerEnabled: process.env.MF_JAILER === "1" } }, "mf-m0-hold");
  await box.start();
  log({ phase, id: box.id, state: (await box.info()).state, pid: process.pid });
  await new Promise<void>((resolve) => {
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { log({ phase, signal: sig }); resolve(); });
    setTimeout(resolve, 600_000);
  });
  if (process.env.MF_GRACEFUL === "1") { await box.stop(); await rt.remove("mf-m0-hold", true); await rt.shutdown(3); log({ phase, graceful: "done" }); }
  process.exit(0);
} else if (phase === "same") {
  // detached box, stopped by the very process that created it (control for the reattach leak)
  const box = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, diskSizeGb: 1, detach: true, autoRemove: false, security: { jailerEnabled: process.env.MF_JAILER === "1" } }, NAME);
  await box.start();
  await box.stop();
  await rt.remove(NAME, true);
  await rt.shutdown(3);
  const left = scanProcs(["bwrap", "boxlite-shim", "libkrun"]);
  log({ phase, leftover: left.length, procs: left.map((p) => p.cmd.slice(0, 100)) });
  process.exit(left.length === 0 ? 0 : 1);
} else if (phase === "adopt-dead") {
  // lists whatever is registered (e.g. a box whose VM died) and reports its state, without touching it.
  log({ phase, list: (await rt.listInfo()).map((i) => ({ id: i.id, name: i.name, state: i.state })) });
  await rt.shutdown(3);
}
