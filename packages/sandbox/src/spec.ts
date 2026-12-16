import {
  SandboxError,
  type SandboxCapability,
  type SpecIssue,
  type SpecIssueReason,
} from "./errors";
import type { SandboxCapabilities, SandboxCreateSpec } from "./runtime";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const IMAGE_REFERENCE = /^[a-z0-9][a-z0-9._:/-]{0,254}@sha256:([0-9a-f]{64})$/;
const RESOURCE_FIELDS = ["cpuCount", "memoryMiB", "diskMiB", "maxLifetimeSeconds"] as const;
const MAX_MOUNT_PATH = 4096;
export const MAX_EXPOSED_PORTS = 16;

function isPositiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isIdentifier(value: unknown): boolean {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function isMountPath(value: unknown): boolean {
  if (typeof value !== "string" || value.length > MAX_MOUNT_PATH) return false;
  if (!value.startsWith("/") || value === "/" || value.endsWith("/")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return false;
  return value
    .slice(1)
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function isDestinationHost(value: unknown): boolean {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,252}$/.test(value);
}

/** At most this many `network.privateAddresses` per sandbox. */
export const MAX_PRIVATE_ADDRESSES = 4;

const IPV4_LITERAL = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/;

/** The four octets of a canonical dotted-quad IPv4 literal (no CIDR suffix, no leading zeros), or `undefined`. */
function ipv4Octets(value: unknown): readonly [number, number, number, number] | undefined {
  if (typeof value !== "string" || !IPV4_LITERAL.test(value)) return undefined;
  const octets = value.split(".").map(Number);
  if (octets.some((octet) => octet > 255)) return undefined;
  return octets as unknown as [number, number, number, number];
}

/** True for a canonical IPv4 literal inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16 (RFC 1918). */
export function isRfc1918Ipv4(value: unknown): boolean {
  const octets = ipv4Octets(value);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function validatePrivateAddresses(
  value: unknown,
  add: (field: string, reason: SpecIssueReason) => void,
): void {
  if (!Array.isArray(value) || value.length > MAX_PRIVATE_ADDRESSES) {
    add("network.privateAddresses", "invalid_network");
    return;
  }
  const seen = new Set<unknown>();
  value.forEach((address, index) => {
    if (!isRfc1918Ipv4(address)) {
      add(`network.privateAddresses[${index}]`, "invalid_destination");
    } else if (seen.has(address)) {
      add(`network.privateAddresses[${index}]`, "invalid_network");
    }
    seen.add(address);
  });
}

/**
 * Pure structural validation of the invariants documented for create specs.
 * It does not decide policy (which images, how large, which destinations).
 * Returns every issue found; field names never echo the offending value.
 */
export function validateSandboxSpec(spec: SandboxCreateSpec): readonly SpecIssue[] {
  const issues: SpecIssue[] = [];
  const add = (field: string, reason: SpecIssueReason): void => {
    issues.push({ field, reason });
  };

  if (spec.purpose !== "build" && spec.purpose !== "runtime") add("purpose", "invalid_purpose");
  if (!isIdentifier(spec.owner?.projectId)) add("owner.projectId", "invalid_identifier");
  if (!isIdentifier(spec.owner?.deploymentId)) add("owner.deploymentId", "invalid_identifier");

  const source = spec.source;
  if (source?.kind === "image") {
    if (typeof source.reference !== "string" || !IMAGE_REFERENCE.test(source.reference)) {
      add("source.reference", "invalid_digest");
    }
  } else if (source?.kind === "artifact") {
    if (!isIdentifier(source.artifactId)) add("source.artifactId", "invalid_identifier");
    if (typeof source.sha256 !== "string" || !SHA256_HEX.test(source.sha256)) {
      add("source.sha256", "invalid_digest");
    }
  } else {
    add("source", "invalid_source");
  }

  for (const field of RESOURCE_FIELDS) {
    if (!isPositiveInteger(spec.resources?.[field])) add(`resources.${field}`, "invalid_resource");
  }

  const network = spec.network;
  if (network?.mode === "allowlist") {
    if (!Array.isArray(network.destinations) || network.destinations.length === 0) {
      add("network.destinations", "invalid_network");
    } else {
      network.destinations.forEach((destination, index) => {
        if (!isDestinationHost(destination?.host)) {
          add(`network.destinations[${index}].host`, "invalid_destination");
        }
        const port = destination?.port;
        if (!isPositiveInteger(port) || (port as number) > 65535) {
          add(`network.destinations[${index}].port`, "invalid_destination");
        }
      });
    }
    if ((network as { privateAddresses?: unknown }).privateAddresses !== undefined) add("network.privateAddresses", "invalid_network");
  } else if (network?.mode !== "none" && network?.mode !== "public_internet") {
    add("network", "invalid_network");
  } else if (network.privateAddresses !== undefined) {
    validatePrivateAddresses(network.privateAddresses, add);
  }

  if (spec.ports !== undefined) {
    const ports: unknown = spec.ports;
    if (!Array.isArray(ports) || ports.length > MAX_EXPOSED_PORTS) {
      add("ports", "invalid_network");
    } else {
      const seen = new Set<unknown>();
      ports.forEach((port, index) => {
        if (!isPositiveInteger(port) || (port as number) > 65535 || seen.has(port)) {
          add(`ports[${index}]`, "invalid_network");
        }
        seen.add(port);
      });
    }
  }

  const seenPaths = new Set<string>();
  (Array.isArray(spec.volumes) ? spec.volumes : []).forEach((volume, index) => {
    if (!isIdentifier(volume?.projectId) || !isIdentifier(volume?.volumeId)) {
      add(`volumes[${index}]`, "invalid_volume");
    } else if (spec.owner && volume.projectId !== spec.owner.projectId) {
      // A volume is scoped to a project and may only be mounted for that project.
      add(`volumes[${index}].projectId`, "invalid_volume");
    }
    if (typeof volume?.readOnly !== "boolean") {
      add(`volumes[${index}].readOnly`, "invalid_volume");
    }
    if (!isMountPath(volume?.mountPath)) {
      add(`volumes[${index}].mountPath`, "invalid_mount_path");
    } else if (seenPaths.has(volume.mountPath)) {
      add(`volumes[${index}].mountPath`, "duplicate_mount_path");
    } else {
      seenPaths.add(volume.mountPath);
    }
  });
  if (!Array.isArray(spec.volumes)) add("volumes", "invalid_volume");

  return issues;
}

/** Throws `SandboxError("invalid_spec")` when the spec violates a documented invariant. */
export function assertValidSandboxSpec(spec: SandboxCreateSpec): void {
  const issues = validateSandboxSpec(spec);
  if (issues.length > 0) throw new SandboxError({ code: "invalid_spec", issues });
}

/** Capabilities an adapter must provide to honour this spec as declared. */
export function requiredCapabilities(spec: SandboxCreateSpec): readonly SandboxCapability[] {
  const required: SandboxCapability[] = [
    spec.network.mode === "none"
      ? "network_none"
      : spec.network.mode === "public_internet"
        ? "network_public_internet"
        : "network_allowlist",
  ];
  if (spec.network.mode !== "allowlist" && (spec.network.privateAddresses ?? []).length > 0) {
    required.push("network_private_address");
  }
  if (spec.volumes.length > 0) required.push("volumes");
  if ((spec.ports ?? []).length > 0) required.push("expose_port");
  return required;
}

/** Throws `SandboxError("unsupported_capability")` for the first missing capability. */
export function assertSupportedSpec(
  spec: SandboxCreateSpec,
  capabilities: SandboxCapabilities,
): void {
  for (const capability of requiredCapabilities(spec)) {
    if (!capabilities[capability]) {
      throw new SandboxError({ code: "unsupported_capability", capability });
    }
  }
}
