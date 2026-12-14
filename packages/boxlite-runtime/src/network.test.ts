import { describe, expect, test } from "bun:test";
import {
  DENY_ALL_EGRESS_ALLOWLIST,
  GUEST_VIRTUAL_NETWORK_CIDR,
  NON_PUBLIC_IPV4_CIDRS,
  allowlistContains,
  discoverHostAddresses,
  formatIpv4,
  ipv4Complement,
  isForbiddenPrivateAddress,
  parseIpv4,
  parseIpv4Cidr,
  privateAddressAllowNet,
  publicInternetAllowlist,
} from "./network";

/** Independent reference: membership by brute comparison against the excluded ranges. */
function inExcluded(address: number, excluded: readonly string[]): boolean {
  return excluded.some((entry) => {
    const range = parseIpv4Cidr(entry) as readonly [number, number];
    return address >= range[0] && address <= range[1];
  });
}

describe("ipv4 parsing", () => {
  test("round-trips and rejects malformed input", () => {
    expect(formatIpv4(parseIpv4("203.0.113.7") as number)).toBe("203.0.113.7");
    expect(parseIpv4("255.255.255.255")).toBe(2 ** 32 - 1);
    for (const bad of ["1.2.3", "1.2.3.4.5", "256.0.0.1", "01.2.3.4", "a.b.c.d", "", "1.2.3.-4"]) {
      expect(parseIpv4(bad)).toBeUndefined();
    }
    expect(parseIpv4Cidr("10.0.0.0/8")).toEqual([167772160, 184549375]);
    expect(parseIpv4Cidr("10.1.2.3/8")).toEqual([167772160, 184549375]);
    for (const bad of ["10.0.0.0/33", "10.0.0.0/-1", "10.0.0.0/08", "10.0.0.0/1/2", "x/8"]) {
      expect(parseIpv4Cidr(bad)).toBeUndefined();
    }
  });
});

describe("ipv4Complement", () => {
  test("is the exact complement: every address is in exactly one of excluded or allowed", () => {
    const excluded = [...NON_PUBLIC_IPV4_CIDRS, "203.0.114.5/32", "8.8.8.8/32"];
    const allow = ipv4Complement(excluded);
    const samples = new Set<number>();
    // Boundaries of every excluded range and its neighbours, plus pseudo-random addresses.
    for (const entry of excluded) {
      const [start, end] = parseIpv4Cidr(entry) as readonly [number, number];
      for (const base of [start, end]) for (const delta of [-1, 0, 1]) samples.add(Math.min(2 ** 32 - 1, Math.max(0, base + delta)));
    }
    let seed = 12345;
    for (let i = 0; i < 20000; i += 1) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      samples.add(seed);
    }
    samples.add(0).add(2 ** 32 - 1);
    for (const sample of samples) {
      expect(allowlistContains(allow, formatIpv4(sample))).toBe(!inExcluded(sample, excluded));
    }
  });

  test("produces valid, non-overlapping, canonical CIDRs", () => {
    const allow = ipv4Complement(["10.0.0.0/8", "192.168.0.0/16"]);
    let previousEnd = -1;
    for (const entry of allow) {
      const range = parseIpv4Cidr(entry) as readonly [number, number];
      expect(range[0]).toBeGreaterThan(previousEnd);
      expect(formatIpv4(range[0])).toBe(entry.split("/")[0] as string);
      previousEnd = range[1];
    }
    expect(previousEnd).toBe(2 ** 32 - 1);
  });

  test("handles empty, full and overlapping exclusions", () => {
    expect(ipv4Complement([])).toEqual(["0.0.0.0/0"]);
    expect(ipv4Complement(["0.0.0.0/0"])).toEqual([]);
    expect(ipv4Complement(["10.0.0.0/8", "10.1.0.0/16", "10.0.0.0/8"])).toEqual(ipv4Complement(["10.0.0.0/8"]));
    expect(ipv4Complement(["0.0.0.0/1", "128.0.0.0/1"])).toEqual([]);
  });

  test("rejects a malformed entry with a RangeError that does not echo it", () => {
    expect(() => ipv4Complement(["not-an-ip"])).toThrow(RangeError);
    try {
      ipv4Complement(["secret-host.internal"]);
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-host");
    }
  });
});

describe("publicInternetAllowlist", () => {
  const hostPublicIp = "51.210.7.9";
  const allow = publicInternetAllowlist(["10.0.0.5", "172.17.0.1", hostPublicIp]);

  test("allows public addresses", () => {
    for (const address of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "51.210.7.8", "51.210.7.10", "100.63.255.255", "100.128.0.0"]) {
      expect(allowlistContains(allow, address)).toBe(true);
    }
  });

  test("never allows private, loopback, link-local, CGNAT, metadata, multicast, reserved or host addresses", () => {
    const denied = [
      "0.0.0.0", "10.0.0.1", "10.255.255.255", "127.0.0.1", "127.255.255.255",
      "169.254.169.254", "169.254.0.1", "172.16.0.1", "172.17.0.1", "172.31.255.255",
      "192.168.0.1", "192.168.127.254", "192.168.127.1", "100.64.0.1", "100.100.100.200", "100.127.255.255",
      "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1",
      "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", hostPublicIp,
    ];
    for (const address of denied) expect(allowlistContains(allow, address)).toBe(false);
  });

  test("excludes the deny-all sink so the two policies cannot be confused", () => {
    expect(DENY_ALL_EGRESS_ALLOWLIST).toEqual(["192.0.2.1/32"]);
    expect(allowlistContains(allow, "192.0.2.1")).toBe(false);
  });

  test("stays small enough for a box option", () => {
    expect(allow.length).toBeLessThan(150);
  });
});

describe("private destinations", () => {
  test("maps each address to a single-host entry", () => {
    expect(privateAddressAllowNet(["10.250.47.2", "172.20.0.5"])).toEqual(["10.250.47.2/32", "172.20.0.5/32"]);
    expect(privateAddressAllowNet([])).toEqual([]);
  });

  test("forbids host addresses and the whole guest virtual network, nothing else", () => {
    const host = ["10.250.47.3", "172.17.0.2"];
    for (const forbidden of ["10.250.47.3", "172.17.0.2", "192.168.127.1", "192.168.127.2", "192.168.127.254"]) {
      expect(isForbiddenPrivateAddress(forbidden, host)).toBe(true);
    }
    for (const fine of ["10.250.47.2", "10.250.47.4", "172.17.0.3", "192.168.126.254", "192.168.128.1"]) {
      expect(isForbiddenPrivateAddress(fine, host)).toBe(false);
    }
    expect(GUEST_VIRTUAL_NETWORK_CIDR).toBe("192.168.127.0/24");
  });

  test("a private /32 never overlaps the public complement, so the two lists compose without gaps or leaks", () => {
    const allow = [...publicInternetAllowlist(["10.250.47.3"]), ...privateAddressAllowNet(["10.250.47.2"])];
    expect(allowlistContains(allow, "10.250.47.2")).toBe(true);
    for (const blocked of ["10.250.47.1", "10.250.47.3", "10.250.47.4"]) expect(allowlistContains(allow, blocked)).toBe(false);
  });
});

describe("discoverHostAddresses", () => {
  test("collects IPv4 addresses of every interface and ignores IPv6", () => {
    const found = discoverHostAddresses({
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "", mac: "", cidr: null }],
      eth0: [
        { address: "51.210.7.9", family: "IPv4", internal: false, netmask: "", mac: "", cidr: null },
        { address: "fe80::1", family: "IPv6", internal: false, netmask: "", mac: "", cidr: null, scopeid: 0 },
      ],
      docker0: undefined,
    } as never);
    expect(found).toEqual(["127.0.0.1", "51.210.7.9"]);
  });

  test("reads this machine without throwing", () => {
    expect(Array.isArray(discoverHostAddresses())).toBe(true);
  });
});
