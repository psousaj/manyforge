// M0 #1: error handling of the native SDK for typical misuse. Each case must fail cleanly (typed error, no leaked VM).
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { GUEST_IMAGE, HOME_DIR, log, scanProcs } from "./common.ts";
const rt = new JsBoxlite({ homeDir: HOME_DIR });
const sec = { jailerEnabled: process.env.MF_JAILER === "1" };
async function t(name: string, fn: () => Promise<unknown>): Promise<void> {
  const t0 = performance.now();
  try { const v = await fn(); log({ case: name, ok: true, ms: Math.round(performance.now() - t0), v: v === undefined ? undefined : String(v).slice(0, 100) }); }
  catch (e) { const er = e as Error & { code?: string }; log({ case: name, threw: true, code: er.code, ms: Math.round(performance.now() - t0), message: String(er.message).slice(0, 220) }); }
}
await t("nonexistent-image", async () => { const b = await rt.create({ image: "docker.io/library/mf-m0-does-not-exist:nope", cpus: 1, memoryMib: 128, autoRemove: false, security: sec } as never, "mf-m0-err1"); await b.start(); });
await t("duplicate-name", async () => { const a = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, autoRemove: false, security: sec } as never, "mf-m0-err2"); void a; await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, autoRemove: false, security: sec } as never, "mf-m0-err2"); });
await t("memory-too-small(8MiB)", async () => { const b = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 8, autoRemove: false, security: sec } as never, "mf-m0-err3"); await b.start(); return (await b.execSync("true")).exitCode; });
await t("cpus-out-of-range(0.01)", async () => { await rt.create({ image: GUEST_IMAGE, cpus: 0.01, memoryMib: 128, autoRemove: false, security: sec } as never, "mf-m0-err4"); });
await t("exec-in-never-started", async () => { const b = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, autoRemove: false, security: sec } as never, "mf-m0-err5"); await b.execSync("true"); });
await t("exec-missing-binary", async () => { const b = await rt.create({ image: GUEST_IMAGE, cpus: 1, memoryMib: 128, autoRemove: false, security: sec } as never, "mf-m0-err6"); await b.start(); const r = await b.execSync("/no/such/binary"); return `exit=${r.exitCode} err=${r.errorMessage ?? r.stderr}`; });
await t("get-unknown-box", async () => String(await rt.get("mf-m0-nope")));
await t("remove-unknown-box", async () => { await rt.remove("mf-m0-nope", true); });
for (const b of await rt.listInfo()) { try { await rt.remove(b.id, true); } catch {} }
await rt.shutdown(3);
log({ leftover: scanProcs(["bwrap", "boxlite-shim", "libkrun"]).length, boxesLeft: (await new JsBoxlite({ homeDir: HOME_DIR }).listInfo()).length });
process.exit(0);
