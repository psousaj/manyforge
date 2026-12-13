/**
 * Child process for the reconciliation test: opens the home once (this is the recovery after a crash), prints
 * what reconciliation did and the surviving sandboxes, then exits cleanly.
 */
import { openRuntime } from "./support";

const gone = process.env.MANYFORGE_TEST_GONE_DEPLOYMENT;
const runtime = await openRuntime({ isOwnerLive: (owner) => owner.deploymentId !== gone });
const survivors = (await runtime.list()).map((info) => ({ id: info.id, state: info.state }));
console.log(JSON.stringify({ report: runtime.reconciliation, survivors }));
await runtime.close();
process.exit(0);
