/**
 * Child "controller" for the SIGKILL reconciliation test: it opens the adapter, starts two owned sandboxes,
 * prints their ids and waits to be killed. (The SDK keeps its lock on a home for the life of a process, so a
 * foreign box is planted by `foreign.ts` in an earlier process.)
 */
import { BoxliteSandboxRuntime } from "../runtime";
import { IMAGE, LIMITS, paths } from "./support";

const { home, state } = paths();

const runtime = await BoxliteSandboxRuntime.open({ homeDir: home, stateDir: state, jailerEnabled: false, limits: LIMITS });
const resources = { cpuCount: 1, memoryMiB: 256, diskMiB: 1024, maxLifetimeSeconds: 600 };
const common = { purpose: "runtime", source: { kind: "image", reference: IMAGE }, resources, network: { mode: "none" }, volumes: [] } as const;
const kept = await runtime.create({ ...common, owner: { projectId: "proj_it", deploymentId: "dep_kept" } });
const gone = await runtime.create({ ...common, owner: { projectId: "proj_it", deploymentId: "dep_gone" } });
await runtime.start(kept.id);
await runtime.start(gone.id);
console.log(JSON.stringify({ kept: kept.id, gone: gone.id }));
await new Promise(() => setTimeout(() => undefined, 600_000));
