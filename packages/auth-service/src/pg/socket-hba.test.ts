import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PRODUCTION_GATE_ADDRESS, TEST_ADMIN_ROLE_PATTERN, TEST_SUPERUSER, overlayHba } from "./socket-hba";

const production = readFileSync(join(import.meta.dir, "../../../../deploy/postgres/pg_hba.conf"), "utf8");
const rules = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"))
    .map((line) => line.trim().split(/\s+/));

describe("overlayHba", () => {
  const overlaid = overlayHba(production, { clientSubnet: "172.17.0.0/16" });

  test("keeps every production rule in order, with the gate's address replaced by the client network", () => {
    const original = rules(production);
    const withoutTest = rules(overlaid).filter((rule) => rule[2] !== TEST_SUPERUSER && rule[2] !== TEST_ADMIN_ROLE_PATTERN);
    expect(withoutTest).toHaveLength(original.length);
    withoutTest.forEach((rule, index) => {
      const before = original[index] as string[];
      expect(rule.map((field) => (field === "172.17.0.0/16" ? PRODUCTION_GATE_ADDRESS : field))).toEqual(before);
    });
    // The replacement really happened (the original address is gone from the active rules).
    expect(rules(overlaid).some((rule) => rule.includes(PRODUCTION_GATE_ADDRESS))).toBe(false);
  });

  test("adds only the two test lines, before the final rejects", () => {
    const all = rules(overlaid);
    const added = all.filter((rule) => rule[2] === TEST_SUPERUSER || rule[2] === TEST_ADMIN_ROLE_PATTERN);
    expect(added).toEqual([
      ["local", "all", TEST_ADMIN_ROLE_PATTERN, "scram-sha-256"],
      ["host", "all", TEST_SUPERUSER, "172.17.0.0/16", "scram-sha-256"],
    ]);
    expect(all.at(-2)).toEqual(["local", "all", "all", "reject"]);
    expect(all.at(-1)).toEqual(["host", "all", "all", "all", "reject"]);
    for (const rule of added) expect(all.indexOf(rule)).toBeLessThan(all.length - 2);
  });

  test("the throwaway-role pattern matches the names the tests create and nothing a tenant could use", () => {
    const re = new RegExp(TEST_ADMIN_ROLE_PATTERN.slice(1));
    for (const name of ["mf_adm_0a1b2c3d", "mf_aadm_0a1b2c3d", "mf_bypass_0a1b2c3d", "mf_nocr_0a1b2c3d", "mf_tadm_0a1b2c3d"]) expect(re.test(name)).toBe(true);
    for (const name of ["mf_admin", "mfp_0a1b2c3d", "mf_adm_0a1b2c3", "mf_adm_0a1b2c3dd", "postgres", "mf_stranger_0a1b2c3d"]) expect(re.test(name)).toBe(false);
  });

  test("refuses a file without exactly one gate address, a missing final reject or a bad subnet", () => {
    expect(() => overlayHba("local all all reject\n", { clientSubnet: "172.17.0.0/16" })).toThrow(/exactly once/);
    expect(() => overlayHba(`host sameuser x ${PRODUCTION_GATE_ADDRESS} scram\nhost y z ${PRODUCTION_GATE_ADDRESS} scram\nlocal all all reject\n`, { clientSubnet: "172.17.0.0/16" })).toThrow(/exactly once/);
    expect(() => overlayHba(`host sameuser x ${PRODUCTION_GATE_ADDRESS} scram\n`, { clientSubnet: "172.17.0.0/16" })).toThrow(/final/);
    expect(() => overlayHba(production, { clientSubnet: "not-a-subnet" })).toThrow(RangeError);
    expect(() => overlayHba(production, { clientSubnet: "0.0.0.0/0; trust" })).toThrow(RangeError);
  });
});
