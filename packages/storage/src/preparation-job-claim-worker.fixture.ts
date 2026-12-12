import { parentPort, workerData } from "node:worker_threads";
import { openStorage } from "./database";
import { PreparationJobStore } from "./preparation-job-store";

/** Test-only worker: claims jobs from a shared database file until none are queued. */
const { path, leaseMs } = workerData as { path: string; leaseMs: number };
const storage = openStorage(path);
try {
  const store = new PreparationJobStore(storage.db);
  const claimed: string[] = [];
  for (;;) {
    const result = store.claimNext({ leaseMs });
    if (!result) break;
    claimed.push(result.job.deploymentId);
  }
  parentPort?.postMessage(claimed);
} finally {
  storage.close();
}
