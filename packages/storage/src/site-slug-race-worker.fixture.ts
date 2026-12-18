import { parentPort, workerData } from "node:worker_threads";
import { openStorage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { SiteSlugError } from "./site-id";

/**
 * Test-only worker: waits at a two-party barrier, then sets one site slug on its own project against a shared database file through
 * its own connection. A busy error is reported, not thrown.
 */
const { path, projectId, slug, barrier } = workerData as { path: string; projectId: string; slug: string; barrier: SharedArrayBuffer };
const storage = openStorage(path);
try {
  const store = new DeploymentStore(storage.db);
  const gate = new Int32Array(barrier);
  if (Atomics.add(gate, 0, 1) + 1 === 2) {
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
  } else {
    Atomics.wait(gate, 1, 0, 10_000);
  }
  try {
    parentPort?.postMessage({ kind: "result", ok: store.setSiteSlug(projectId, slug) });
  } catch (error) {
    if (error instanceof SiteSlugError) parentPort?.postMessage({ kind: "result", ok: false, code: error.code });
    else if (/locked|busy/i.test(String(error))) parentPort?.postMessage({ kind: "busy", message: String(error) });
    else throw error;
  }
} finally {
  storage.close();
}
