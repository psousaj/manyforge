import { networkInterfaces } from "node:os";

/**
 * IPv4 ranges that are never "public internet". Together with the host's own addresses this is the set a
 * guest must not reach: private (RFC 1918), shared/CGNAT, loopback, link-local (including the cloud metadata
 * address 169.254.169.254), protocol and benchmarking assignments, documentation ranges, multicast and the
 * reserved/broadcast block.
 */
export const NON_PUBLIC_IPV4_CIDRS: readonly string[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
];

/**
 * A non-routable TEST-NET-1 address used as a deliberate sink: an allowlist containing only this address
 * denies all egress while keeping published ports usable (M0: `outbound: disabled` also removes inbound).
 */
export const DENY_ALL_EGRESS_ALLOWLIST: readonly string[] = ["192.0.2.1/32"];

type Range = readonly [start: number, end: number];

const IPV4_OCTET = /^(?:0|[1-9][0-9]{0,2})$/;

export function parseIpv4(text: string): number | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!IPV4_OCTET.test(part) || Number(part) > 255) return undefined;
    value = value * 256 + Number(part);
  }
  return value;
}

export function formatIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
}

/** Parses `a.b.c.d` or `a.b.c.d/len` into an inclusive range, or `undefined` when malformed. */
export function parseIpv4Cidr(text: string): Range | undefined {
  const [address, length, ...rest] = text.split("/");
  if (rest.length > 0 || address === undefined) return undefined;
  const base = parseIpv4(address);
  if (base === undefined) return undefined;
  let bits = 32;
  if (length !== undefined) {
    if (!/^(?:0|[1-9][0-9]?)$/.test(length)) return undefined;
    bits = Number(length);
    if (bits > 32) return undefined;
  }
  const size = 2 ** (32 - bits);
  const start = Math.floor(base / size) * size;
  return [start, start + size - 1];
}

function mergeRanges(ranges: readonly Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function rangeToCidrs(start: number, end: number): string[] {
  const out: string[] = [];
  let cursor = start;
  while (cursor <= end) {
    // Largest aligned block starting at cursor that still fits in the range.
    let size = cursor === 0 ? 2 ** 32 : cursor & -cursor;
    if (size < 0) size = 2 ** 31;
    while (cursor + size - 1 > end) size /= 2;
    out.push(`${formatIpv4(cursor)}/${32 - Math.log2(size)}`);
    cursor += size;
  }
  return out;
}

/**
 * CIDR complement of `excluded` within the whole IPv4 space: every address that is in none of the excluded
 * ranges. This is the "public internet only" allowlist. Throws `RangeError` for a malformed entry
 * (operator configuration, never tenant input).
 */
export function ipv4Complement(excluded: readonly string[]): string[] {
  const ranges: Range[] = [];
  for (const entry of excluded) {
    const range = parseIpv4Cidr(entry);
    if (!range) throw new RangeError("invalid IPv4 address or CIDR in the excluded network list");
    ranges.push(range);
  }
  const merged = mergeRanges(ranges);
  const out: string[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) out.push(...rangeToCidrs(cursor, start - 1));
    cursor = end + 1;
  }
  if (cursor <= 2 ** 32 - 1) out.push(...rangeToCidrs(cursor, 2 ** 32 - 1));
  return out;
}

/** Every IPv4 address of every interface of this host (or container), loopback included. */
export function discoverHostAddresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const found = new Set<string>();
  for (const list of Object.values(interfaces)) {
    for (const entry of list ?? []) {
      if (entry.family === "IPv4" && parseIpv4(entry.address) !== undefined) found.add(entry.address);
    }
  }
  return [...found].sort();
}

/**
 * The allowlist for "public internet only": the complement of the non-public ranges and of every host
 * address (`hostAddresses` should hold the discovered addresses plus any the process cannot see, such as the
 * public address of a Docker host). The result only ever contains IPv4 CIDRs, so IPv6 destinations are
 * not allowed (IPv6 reachability was not validated in M0).
 */
export function publicInternetAllowlist(hostAddresses: readonly string[]): string[] {
  return ipv4Complement([...NON_PUBLIC_IPV4_CIDRS, ...hostAddresses.map((address) => `${address}/32`)]);
}

/**
 * gvproxy's virtual network inside every guest: its gateway and DNS (`.1`) and the `.254` alias of the host
 * (M0: `192.168.127.254:22` reached the host's sshd under the default policy). It is RFC 1918 space but never a
 * legitimate private destination, so an operator-chosen private address may not be inside it.
 */
export const GUEST_VIRTUAL_NETWORK_CIDR = "192.168.127.0/24";

/**
 * True when an operator-chosen private address must be refused: it is an address of this host or container
 * (`hostAddresses` holds the discovered ones plus the configured extras) or lies in the guest's virtual network.
 */
export function isForbiddenPrivateAddress(address: string, hostAddresses: readonly string[]): boolean {
  return allowlistContains([GUEST_VIRTUAL_NETWORK_CIDR, ...hostAddresses.map((host) => `${host}/32`)], address);
}

/** The single-host `allowNet` entries for operator-chosen private addresses (each already validated). */
export function privateAddressAllowNet(addresses: readonly string[]): string[] {
  return addresses.map((address) => `${address}/32`);
}

/** True when the address is allowed by the allowlist, using the same range semantics. */
export function allowlistContains(allowlist: readonly string[], address: string): boolean {
  const value = parseIpv4(address);
  if (value === undefined) return false;
  return allowlist.some((entry) => {
    const range = parseIpv4Cidr(entry);
    return range !== undefined && value >= range[0] && value <= range[1];
  });
}
