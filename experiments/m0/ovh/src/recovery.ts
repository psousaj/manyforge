// M0 #1: recovery after the controlling process was SIGKILLed mid-run (box DB record + dirs left behind).
import { JsBoxlite } from "@boxlite-ai/boxlite";
import { HOME_DIR, log, scanProcs } from "./common.ts";
const rt = new JsBoxlite({ homeDir: HOME_DIR });
const list = await rt.listInfo();
log({ step: "listInfo", boxes: list.map((b) => ({ id: b.id, name: b.name, state: b.state })) });
log({ step: "procs", procs: scanProcs([HOME_DIR]).map((p) => ({ pid: p.pid, comm: p.comm })) });
for (const b of list) {
  const box = await rt.get(b.id);
  if (!box) continue;
  try { await box.stop(); log({ step: "stop", id: b.id, ok: true }); } catch (e) { log({ step: "stop", id: b.id, err: String(e).slice(0, 200) }); }
  try { await rt.remove(b.id, true); log({ step: "remove", id: b.id, ok: true }); } catch (e) { log({ step: "remove", id: b.id, err: String(e).slice(0, 200) }); }
}
log({ step: "after", boxes: (await rt.listInfo()).length });
await rt.shutdown(3);
process.exit(0);
