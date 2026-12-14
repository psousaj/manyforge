import { parentPort, workerData } from "node:worker_threads";
import { openStorage } from "./database";
import { PreviewStore } from "./preview-store";

/**
 * Test-only worker: waits at a two-party barrier, then attempts to create a preview with one slug
 * against a shared database file through its own connection. A busy error is reported, not thrown.
 */
const { path, projectId, digest, slug, ttlMs, barrier } = workerData as {
  path: string;
  projectId: string;
  digest: string;
  slug: string;
  ttlMs: number;
  barrier: SharedArrayBuffer;
};
const storage = openStorage(path);
try {
  const store = new PreviewStore(storage.db);
  const gate = new Int32Array(barrier);
  if (Atomics.add(gate, 0, 1) + 1 === 2) {
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
  } else {
    Atomics.wait(gate, 1, 0, 10_000);
  }
  try {
    const result = store.create({ projectId, digest, slug, ttlMs });
    parentPort?.postMessage({ kind: "result", result });
  } catch (error) {
    if (!/locked|busy/i.test(String(error))) throw error;
    parentPort?.postMessage({ kind: "busy", message: String(error) });
  }
} finally {
  storage.close();
}
