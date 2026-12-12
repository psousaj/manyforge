import { describe, expect, test } from "bun:test";
import { deriveDataNames } from "./names";
import { defaultPrivilegesSql, ledgerPolicySql, platformSetupSql } from "./sql";

const names = deriveDataNames("prj_0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d");

describe("platform SQL text", () => {
  test("never drops anything and never grants TRUNCATE, REFERENCES, TRIGGER or GRANT OPTION", () => {
    const all = [
      ...platformSetupSql(names),
      ...ledgerPolicySql(names, new Set()),
      ...ledgerPolicySql(names, new Set(["migrations_app_select", "migrations_app_insert"])),
      ...defaultPrivilegesSql(names),
    ].join("\n");
    expect(all).not.toMatch(/\bDROP\b/i);
    expect(all).not.toMatch(/TRUNCATE|REFERENCES|TRIGGER|MAINTAIN|GRANT OPTION|SECURITY DEFINER/i);
  });

  test("every role in it is one of this project's derived names", () => {
    const text = [...platformSetupSql(names), ...defaultPrivilegesSql(names)].join("\n");
    const roles = new Set([...text.matchAll(/"(mfd_[0-9a-f]{32}[a-z_]*)"/g)].map((m) => m[1]));
    expect(roles).toEqual(new Set([names.ownerRole, names.appRole, names.anonRole, names.userRole]));
  });

  test("the identity helpers read the two settings, qualified, and are SECURITY INVOKER and STABLE", () => {
    const text = platformSetupSql(names).join("\n");
    expect(text).toContain("current_setting('manyforge.uid', true)");
    expect(text).toContain("current_setting('manyforge.role', true)");
    expect(text.match(/SECURITY INVOKER/g)).toHaveLength(3); // uid, role, apply
    expect(text.match(/\bSTABLE\b/g)).toHaveLength(2);
  });

  test("ledger policies are created when missing and altered when present", () => {
    expect(ledgerPolicySql(names, new Set()).every((s) => s.startsWith("CREATE POLICY"))).toBe(true);
    expect(
      ledgerPolicySql(names, new Set(["migrations_app_select", "migrations_app_insert"])).every((s) =>
        s.startsWith("ALTER POLICY"),
      ),
    ).toBe(true);
  });
});
