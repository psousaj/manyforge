import { describe, expect, test } from "bun:test";
import { InvalidProjectIdError, assertSafeIdentifier, deriveDataNames, quoteIdentifier } from "./names";

const ID = "prj_0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const HEX = "0a1b2c3d4e5f4a6b8c7d9e0f1a2b3c4d";

describe("deriveDataNames", () => {
  test("derives the database and the five roles only from the canonical id", () => {
    expect(deriveDataNames(ID)).toEqual({
      hex: HEX,
      database: `mfd_${HEX}`,
      ownerRole: `mfd_${HEX}_own`,
      appRole: `mfd_${HEX}_app`,
      anonRole: `mfd_${HEX}_anon`,
      userRole: `mfd_${HEX}_user`,
      runtimeRole: `mfd_${HEX}_rt`,
    });
  });

  test("is distinct from the auth names for the same project", () => {
    const names = deriveDataNames(ID);
    for (const value of Object.values(names)) expect(value.startsWith("mfa_")).toBe(false);
  });

  test("rejects anything that is not exactly prj_<lowercase uuid>", () => {
    for (const bad of [
      "",
      "p1",
      ID.toUpperCase(),
      ID.replace("prj_", "prj-"),
      ` ${ID}`,
      `${ID}\n`,
      `${ID}"; DROP DATABASE x; --`,
      ID.replaceAll("-", ""),
      `prj_${HEX}`,
      ID.slice(0, -1),
      `${ID}0`,
      "prj_0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4g",
      `${ID}\u0000`,
    ]) {
      expect(() => deriveDataNames(bad)).toThrow(InvalidProjectIdError);
    }
    expect(() => deriveDataNames(undefined as unknown as string)).toThrow(InvalidProjectIdError);
  });

  test("identifiers are validated before quoting", () => {
    for (const ok of [`mfd_${HEX}`, `mfd_${HEX}_own`, `mfd_${HEX}_app`, `mfd_${HEX}_anon`, `mfd_${HEX}_user`, `mfd_${HEX}_rt`, "public", "auth", "manyforge"]) {
      expect(quoteIdentifier(ok)).toBe(`"${ok}"`);
    }
    for (const bad of [
      'a"b',
      "postgres",
      `mfa_${HEX}`, // the auth database is not ours to quote here
      `mfd_${HEX}x`,
      `mfd_${HEX}_admin`,
      `mfd_${HEX.toUpperCase()}`,
      `mfd_${HEX.slice(1)}`,
      'auth"; DROP',
      "pg_catalog",
      "",
    ]) {
      expect(() => assertSafeIdentifier(bad)).toThrow(RangeError);
      expect(() => quoteIdentifier(bad)).toThrow(RangeError);
    }
  });
});
