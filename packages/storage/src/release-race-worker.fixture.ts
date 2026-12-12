import { parentPort, workerData } from "node:worker_threads";
import { openStorage } from "./database";
import { ReleaseStore } from "./release-store";

/**
 * Test-only worker: waits at a two-party barrier, then attempts one publish or rollback against a
 * shared database file through its own connection. A busy error is reported, not thrown.
 */
const { path, op, projectId, digest, expected, barrier } = workerData as {
  path: string;
  op: "publish" | "rollback";
  projectId: string;
  digest: string;
  expected: string | null;
  barrier: SharedArrayBuffer;
};
const storage = openStorage(path);
try {
  const store = new ReleaseStore(storage.db);
  const gate = new Int32Array(barrier);
  if (Atomics.add(gate, 0, 1) + 1 === 2) {
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
  } else {
    Atomics.wait(gate, 1, 0, 10_000);
  }
  try {
    const result =
      op === "publish"
        ? store.publish({ projectId, digest, expectedCurrentDigest: expected })
        : store.rollback({ projectId, toDigest: digest, expectedCurrentDigest: expected });
    parentPort?.postMessage({ kind: "result", result });
  } catch (error) {
    if (!/locked|busy/i.test(String(error))) throw error;
    parentPort?.postMessage({ kind: "busy", message: String(error) });
  }
} finally {
  storage.close();
}
