import { describe, expect, test } from "bun:test";
import {
  SANDBOX_CAPABILITIES,
  SandboxError,
  assertSupportedSpec,
  assertValidSandboxSpec,
  formatSandboxError,
  isSandboxError,
  requiredCapabilities,
  validateSandboxSpec,
  type SandboxCapabilities,
  type SandboxCreateSpec,
  type SandboxErrorDetail,
} from "./index";

const digest = "a".repeat(64);

function validSpec(overrides: Partial<SandboxCreateSpec> = {}): SandboxCreateSpec {
  return {
    purpose: "build",
    owner: { projectId: "proj_1", deploymentId: "dep_1" },
    source: { kind: "image", reference: `registry.example/base/node@sha256:${digest}` },
    resources: { cpuCount: 2, memoryMiB: 1024, diskMiB: 2048, maxLifetimeSeconds: 600 },
    network: { mode: "none" },
    volumes: [],
    ...overrides,
  };
}

function fields(spec: SandboxCreateSpec): string[] {
  return validateSandboxSpec(spec).map((issue) => `${issue.field}:${issue.reason}`);
}

describe("validateSandboxSpec", () => {
  test("accepts a pinned image with explicit bounds", () => {
    expect(validateSandboxSpec(validSpec())).toEqual([]);
  });

  test("accepts an artifact selector pinned by sha256", () => {
    const spec = validSpec({ source: { kind: "artifact", artifactId: "art_1", sha256: digest } });
    expect(validateSandboxSpec(spec)).toEqual([]);
  });

  test("rejects mutable image tags and malformed digests", () => {
    for (const reference of ["node:22", "node:latest@sha256:abc", `node@sha256:${"A".repeat(64)}`, ""]) {
      expect(fields(validSpec({ source: { kind: "image", reference } }))).toEqual([
        "source.reference:invalid_digest",
      ]);
    }
    expect(
      fields(validSpec({ source: { kind: "artifact", artifactId: "../x", sha256: "short" } })),
    ).toEqual(["source.artifactId:invalid_identifier", "source.sha256:invalid_digest"]);
  });

  test("requires every resource bound to be a positive safe integer", () => {
    const bad = { cpuCount: 0, memoryMiB: 1.5, diskMiB: -1, maxLifetimeSeconds: Number.NaN };
    expect(fields(validSpec({ resources: bad }))).toEqual([
      "resources.cpuCount:invalid_resource",
      "resources.memoryMiB:invalid_resource",
      "resources.diskMiB:invalid_resource",
      "resources.maxLifetimeSeconds:invalid_resource",
    ]);
  });

  test("validates allowlist destinations and rejects an empty allowlist", () => {
    const ok = validSpec({
      network: { mode: "allowlist", destinations: [{ host: "registry.npmjs.org", port: 443 }] },
    });
    expect(validateSandboxSpec(ok)).toEqual([]);
    expect(fields(validSpec({ network: { mode: "allowlist", destinations: [] } }))).toEqual([
      "network.destinations:invalid_network",
    ]);
    expect(
      fields(
        validSpec({
          network: {
            mode: "allowlist",
            destinations: [
              { host: "bad host", port: 443 },
              { host: "ok.example", port: 70000 },
            ],
          },
        }),
      ),
    ).toEqual([
      "network.destinations[0].host:invalid_destination",
      "network.destinations[1].port:invalid_destination",
    ]);
  });

  test("accepts public internet egress and validates declared ports", () => {
    expect(validateSandboxSpec(validSpec({ network: { mode: "public_internet" } }))).toEqual([]);
    expect(validateSandboxSpec(validSpec({ ports: [80, 8080] }))).toEqual([]);
    expect(fields(validSpec({ ports: [0, 70000, 80, 80, 1.5] }))).toEqual([
      "ports[0]:invalid_network",
      "ports[1]:invalid_network",
      "ports[3]:invalid_network",
      "ports[4]:invalid_network",
    ]);
    expect(fields(validSpec({ ports: Array.from({ length: 17 }, (_, i) => i + 1) }))).toEqual([
      "ports:invalid_network",
    ]);
    expect(fields(validSpec({ network: { mode: "anything" } as never }))).toEqual([
      "network:invalid_network",
    ]);
  });

  test("scopes volumes to the owning project with safe, unique mount paths", () => {
    const mount = { projectId: "proj_1", volumeId: "vol_1", readOnly: false };
    expect(
      validateSandboxSpec(validSpec({ volumes: [{ ...mount, mountPath: "/data" }] })),
    ).toEqual([]);
    expect(
      fields(validSpec({ volumes: [{ ...mount, projectId: "proj_2", mountPath: "/data" }] })),
    ).toEqual(["volumes[0].projectId:invalid_volume"]);
    for (const mountPath of ["data", "/", "/a/../b", "/a//b", "/a/", "/a\\b", "/a\0b"]) {
      expect(fields(validSpec({ volumes: [{ ...mount, mountPath }] }))).toEqual([
        "volumes[0].mountPath:invalid_mount_path",
      ]);
    }
    expect(
      fields(
        validSpec({
          volumes: [
            { ...mount, mountPath: "/data" },
            { ...mount, volumeId: "vol_2", mountPath: "/data" },
          ],
        }),
      ),
    ).toEqual(["volumes[1].mountPath:duplicate_mount_path"]);
  });

  test("issues never echo the offending value", () => {
    const secret = "tenant-controlled/../secret";
    const spec = validSpec({ source: { kind: "image", reference: secret } });
    expect(JSON.stringify(validateSandboxSpec(spec))).not.toContain(secret);
    expect(() => assertValidSandboxSpec(spec)).toThrow(SandboxError);
    try {
      assertValidSandboxSpec(spec);
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });

  test("requires an explicit boolean mount mode", () => {
    const volume = { projectId: "proj_1", volumeId: "vol_1", mountPath: "/data" };
    const malformed = { ...volume, readOnly: "false" } as unknown as SandboxCreateSpec["volumes"][number];
    expect(fields(validSpec({ volumes: [malformed] }))).toEqual([
      "volumes[0].readOnly:invalid_volume",
    ]);
  });
});

describe("capabilities", () => {
  const none = Object.fromEntries(SANDBOX_CAPABILITIES.map((name) => [name, false])) as {
    -readonly [K in keyof SandboxCapabilities]: boolean;
  };

  test("derives the capabilities a spec needs", () => {
    expect(requiredCapabilities(validSpec())).toEqual(["network_none"]);
    expect(
      requiredCapabilities(
        validSpec({
          network: { mode: "allowlist", destinations: [{ host: "a.example", port: 443 }] },
          volumes: [{ projectId: "proj_1", volumeId: "v", mountPath: "/d", readOnly: true }],
        }),
      ),
    ).toEqual(["network_allowlist", "volumes"]);
  });

  test("derives capabilities for public internet egress and declared ports", () => {
    expect(
      requiredCapabilities(validSpec({ network: { mode: "public_internet" }, ports: [8080] })),
    ).toEqual(["network_public_internet", "expose_port"]);
    expect(requiredCapabilities(validSpec({ ports: [] }))).toEqual(["network_none"]);
  });

  test("fails explicitly instead of silently ignoring an unsupported capability", () => {
    try {
      assertSupportedSpec(validSpec(), none);
      throw new Error("expected rejection");
    } catch (error) {
      expect(isSandboxError(error)).toBe(true);
      expect((error as SandboxError).detail).toEqual({
        code: "unsupported_capability",
        capability: "network_none",
      });
    }
    expect(() => assertSupportedSpec(validSpec(), { ...none, network_none: true })).not.toThrow();
  });
});

describe("SandboxError", () => {
  const details: readonly SandboxErrorDetail[] = [
    { code: "unsupported_capability", capability: "exec" },
    { code: "invalid_spec", issues: [{ field: "network", reason: "invalid_network" }] },
    { code: "invalid_request", field: "sandboxPath", reason: "invalid_path" },
    { code: "capacity_exhausted" },
    { code: "timeout" },
    { code: "cancelled" },
    { code: "workload_exited", exitCode: 3 },
    { code: "unavailable_runtime" },
    { code: "conflict" },
    { code: "not_found" },
  ];

  test("formats every documented code and exposes it", () => {
    expect(new Set(details.map((detail) => detail.code)).size).toBe(10);
    for (const detail of details) {
      const error = new SandboxError(detail);
      expect(error.code).toBe(detail.code);
      expect(error.message).toBe(formatSandboxError(detail));
      expect(error.message.length).toBeGreaterThan(0);
    }
  });

  test("preserves the cause without copying it into the message", () => {
    const cause = new Error("host path /secret");
    const error = new SandboxError({ code: "unavailable_runtime" }, { cause });
    expect(error.cause).toBe(cause);
    expect(error.message).not.toContain("/secret");
  });
});
