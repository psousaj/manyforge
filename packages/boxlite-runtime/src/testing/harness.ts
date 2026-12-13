/** TEST HELPERS ONLY. Shared setup for unit tests; never imported by production code. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxCreateSpec } from "@manyforge/sandbox";
import { BoxliteSandboxRuntime, type BoxliteRuntimeLimits, type BoxliteRuntimeOptions } from "../runtime";
import { FakeBoxlite } from "./fake-sdk";

export const IMAGE = `registry.example/base/runtime@sha256:${"a".repeat(64)}`;

export const LIMITS: BoxliteRuntimeLimits = {
  maxSandboxes: 3,
  maxTotalMemoryMiB: 1024,
  maxCpuCount: 2,
  maxMemoryMiB: 512,
  maxDiskMiB: 3072,
  maxLifetimeSeconds: 3600,
  maxExecOutputBytes: 1024 * 1024,
  maxTransferBytes: 16 * 1024 * 1024,
};

export function spec(overrides: Partial<SandboxCreateSpec> = {}): SandboxCreateSpec {
  return {
    purpose: "runtime",
    owner: { projectId: "proj_1", deploymentId: "dep_1" },
    source: { kind: "image", reference: IMAGE },
    resources: { cpuCount: 1, memoryMiB: 256, diskMiB: 1024, maxLifetimeSeconds: 600 },
    network: { mode: "none" },
    volumes: [],
    ...overrides,
  };
}

export type Harness = {
  readonly root: string;
  readonly homeDir: string;
  readonly stateDir: string;
  readonly fake: FakeBoxlite;
  readonly audit: string[];
  readonly diagnostics: string[];
  open(overrides?: Partial<BoxliteRuntimeOptions>): Promise<BoxliteSandboxRuntime>;
  cleanup(): void;
};

export function harness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "mf-boxlite-unit-"));
  const homeDir = join(root, "home");
  const stateDir = join(root, "state");
  mkdirSync(homeDir);
  const fake = new FakeBoxlite();
  const audit: string[] = [];
  const diagnostics: string[] = [];
  return {
    root,
    homeDir,
    stateDir,
    fake,
    audit,
    diagnostics,
    open: (overrides = {}) =>
      BoxliteSandboxRuntime.open({
        homeDir,
        stateDir,
        jailerEnabled: false,
        limits: LIMITS,
        sdk: fake.sdk(),
        cgroupDirs: [],
        socketDirs: [],
        extraExcludedAddresses: ["203.0.113.77"],
        onAudit: (event) => audit.push(`${event.action}:${event.subject}`),
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
        ...overrides,
      }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
