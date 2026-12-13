/**
 * Shared setup for the opt-in KVM suite (`bun run test:boxlite`). Everything here talks to the real SDK:
 * nothing is mocked, and when a mandatory capability is missing the suite fails instead of skipping.
 */
import { closeSync, constants, mkdirSync, openSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { BoxliteSandboxRuntime, type BoxliteRuntimeLimits, type BoxliteRuntimeOptions } from "../runtime";
import { NON_PUBLIC_IPV4_CIDRS, allowlistContains } from "../network";

/** `oven/bun:1.4.5-alpine` index digest resolved on 2026-12-13; Bun, busybox nc/tar and an alpine userland. */
export const DEFAULT_IMAGE = "oven/bun@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b";
export const IMAGE = process.env.MANYFORGE_BOXLITE_TEST_IMAGE ?? DEFAULT_IMAGE;

/** The M0 budget: at most 2 VMs, 512 MiB and 1 vCPU each, 1 GiB disk each. */
export const LIMITS: BoxliteRuntimeLimits = {
  maxSandboxes: 2,
  maxTotalMemoryMiB: 1024,
  maxCpuCount: 1,
  maxMemoryMiB: 512,
  maxDiskMiB: 1024,
  maxLifetimeSeconds: 600,
  maxExecOutputBytes: 1024 * 1024,
  maxTransferBytes: 64 * 1024 * 1024,
};

export function assertKvm(): void {
  try {
    closeSync(openSync("/dev/kvm", constants.O_RDWR));
  } catch (error) {
    throw new Error(
      `/dev/kvm is not usable (${(error as NodeJS.ErrnoException).code}). The BoxLite suite needs hardware virtualisation ` +
        "and the invoking user in the kvm group; it never falls back to host execution. See docs/runtime-interface.md.",
    );
  }
}

export function workDir(): string {
  const dir = process.env.MANYFORGE_BOXLITE_TEST_DIR;
  if (!dir || !dir.startsWith("/")) {
    throw new Error("set MANYFORGE_BOXLITE_TEST_DIR to an absolute, disposable work directory");
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function paths(): { readonly home: string; readonly state: string; readonly scratch: string } {
  const root = workDir();
  const scratch = join(root, "scratch");
  mkdirSync(scratch, { recursive: true });
  return { home: join(root, "boxlite-home"), state: join(root, "state"), scratch };
}

/** IPv4 address of this host that is public, and the docker bridge gateway (both must be unreachable from guests). */
export function hostAddresses(): { readonly publicIp: string; readonly dockerGateway: string | undefined } {
  const all: string[] = [];
  let dockerGateway: string | undefined;
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family !== "IPv4") continue;
      all.push(entry.address);
      if (name === "docker0") dockerGateway = entry.address;
    }
  }
  const publicIp =
    process.env.MANYFORGE_BOXLITE_TEST_HOST_PUBLIC_IP ??
    all.find((address) => !allowlistContains([...NON_PUBLIC_IPV4_CIDRS], address));
  if (!publicIp) {
    throw new Error("this host has no public IPv4 address; set MANYFORGE_BOXLITE_TEST_HOST_PUBLIC_IP to its public address");
  }
  return { publicIp, dockerGateway: process.env.MANYFORGE_BOXLITE_TEST_DOCKER_GATEWAY ?? dockerGateway };
}

export type ServeOutputEvent = { readonly sandboxId: string; readonly port: number; readonly stream: "stdout" | "stderr"; readonly text: string; readonly at: number };
export type ServeExitEvent = { readonly sandboxId: string; readonly port: number; readonly exitCode: number | null; readonly at: number };

/** Everything the adapter's serve hooks delivered to this process, with arrival times (ms since epoch). */
export const serveOutput: ServeOutputEvent[] = [];
export const serveExits: ServeExitEvent[] = [];
export const serveHooks = {
  onServeOutput: (sandboxId: string, port: number, stream: "stdout" | "stderr", text: string): void => {
    serveOutput.push({ sandboxId, port, stream, text, at: Date.now() });
  },
  onServeExit: (sandboxId: string, port: number, exitCode: number | null): void => {
    serveExits.push({ sandboxId, port, exitCode, at: Date.now() });
  },
};

export function openRuntime(overrides: Partial<BoxliteRuntimeOptions> = {}): Promise<BoxliteSandboxRuntime> {
  const { home, state } = paths();
  // Inside a container the host's public address is not visible on any interface: pass it explicitly.
  const hostPublicIp = process.env.MANYFORGE_BOXLITE_TEST_HOST_PUBLIC_IP;
  return BoxliteSandboxRuntime.open({
    homeDir: home,
    stateDir: state,
    jailerEnabled: false, // Docker mode: the jailer cannot start in a container (M0 section 3)
    limits: LIMITS,
    ...(hostPublicIp ? { extraExcludedAddresses: [hostPublicIp] } : {}),
    onDiagnostic: (diagnostic, code) => console.error(`[boxlite diagnostic] ${code}: ${diagnostic}`),
    ...overrides,
  });
}

export const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** Sockets in LISTEN state on a TCP port, as `addressHex:port` pairs from /proc/net/tcp. */
export function listeners(port: number): string[] {
  const found: string[] = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of content.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      const local = fields[1];
      if (!local || fields[3] !== "0A") continue;
      const [address, hexPort] = local.split(":");
      if (address !== undefined && Number.parseInt(hexPort ?? "", 16) === port) found.push(`${address}:${port}`);
    }
  }
  return found;
}
