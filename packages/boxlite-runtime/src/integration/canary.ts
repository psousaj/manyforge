/**
 * Child "controller" for the canary-secret test. It reads a canary value from stdin (never from its environment,
 * which the SDK could pass on), runs a sandbox whose `exec` and `serve` receive it as an environment variable,
 * reports through stdout like a real controller logging serve output, and exits cleanly on request. The parent
 * then proves the value appears in no file of the BoxLite home and in none of this process's output.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BoxliteSandboxRuntime } from "../runtime";
import { IMAGE, LIMITS } from "./support";

const home = process.env.MANYFORGE_CANARY_HOME as string;
const state = process.env.MANYFORGE_CANARY_STATE as string;
const scratch = process.env.MANYFORGE_CANARY_SCRATCH as string;

const lines: string[] = [];
let waiter: ((line: string) => void) | undefined;
let pending = "";
process.stdin.on("data", (chunk: Buffer) => {
  pending += chunk.toString("utf8");
  for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
    const line = pending.slice(0, at);
    pending = pending.slice(at + 1);
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(line);
    } else lines.push(line);
  }
});
const readLine = (): Promise<string> =>
  new Promise((resolve) => {
    const queued = lines.shift();
    if (queued !== undefined) resolve(queued);
    else waiter = resolve;
  });

const canary = await readLine();
const control = await readLine(); // a different value written to the guest disk on purpose: the parent's scan must find it
const emit = (value: unknown): void => {
  console.log(JSON.stringify(value));
};

const runtime = await BoxliteSandboxRuntime.open({
  homeDir: home,
  stateDir: state,
  jailerEnabled: false,
  limits: LIMITS,
  onDiagnostic: (diagnostic, code) => console.error(`[boxlite diagnostic] ${code}: ${diagnostic}`),
  // A controller that logs what the workload prints: the workload must not print the secret.
  onServeOutput: (_id, _port, stream, text) => emit({ serve: stream, text }),
  onServeExit: (_id, _port, exitCode) => emit({ exit: exitCode }),
});
const resources = { cpuCount: 1, memoryMiB: 256, diskMiB: 1024, maxLifetimeSeconds: 600 };
const created = await runtime.create({
  purpose: "runtime",
  owner: { projectId: "proj_canary", deploymentId: "dep_canary" },
  source: { kind: "image", reference: IMAGE },
  resources,
  network: { mode: "none" },
  ports: [3000],
  volumes: [],
});
try {
  await runtime.start(created.id);
  const server = [
    "const secret = process.env.CANARY_SECRET ?? '';",
    "Bun.serve({ hostname: '0.0.0.0', port: Number(process.env.PORT), fetch: () => Response.json({ length: secret.length }) });",
    "console.log('server up; canary length', secret.length);",
  ].join("\n");
  mkdirSync(scratch, { recursive: true });
  const serverPath = join(scratch, "canary-server.ts");
  writeFileSync(serverPath, server);
  const bytes = Buffer.from(server);
  await runtime.deliverArtifact(
    created.id,
    [{ path: "server.ts", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), open: () => Bun.file(serverPath).stream() }],
    { limits: { maxEntries: 10, maxTotalBytes: 1 << 20, maxPathBytes: 256 } },
  );
  await runtime.exec(created.id, ["sh", "-c", 'printf "%s" "$0" > /root/control.txt && sync', control], { timeoutMs: 30_000, maxOutputBytes: 4096 });
  const execResult = await runtime.exec(created.id, ["sh", "-c", 'echo "${#CANARY_SECRET}"'], {
    timeoutMs: 30_000,
    maxOutputBytes: 4096,
    env: { CANARY_SECRET: canary },
  });
  const endpoint = await runtime.serve(created.id, {
    argv: ["bun", "--no-install", "/app/server.ts"],
    port: 3000,
    readyTimeoutMs: 60_000,
    env: { PORT: "3000", CANARY_SECRET: canary },
    cwd: "/app",
  });
  emit({ ready: true, endpoint, execLength: new TextDecoder().decode(execResult.stdout).trim() });
  await readLine(); // the parent asks us to finish after scanning the live state
} finally {
  await runtime.destroy(created.id).catch((error: unknown) => console.error(`destroy failed: ${String(error)}`));
}
await runtime.close();
emit({ done: true });
process.exit(0);
