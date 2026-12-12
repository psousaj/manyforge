import { describe, expect, test } from "bun:test";
import { InvalidProjectIdError, assertSafeIdentifier, deriveProjectNames, quoteIdentifier } from "./names";

const ID = "prj_0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const HEX = "0a1b2c3d4e5f4a6b8c7d9e0f1a2b3c4d";

describe("deriveProjectNames", () => {
  test("derives database and role names only from the canonical id", () => {
    expect(deriveProjectNames(ID)).toEqual({
      hex: HEX,
      database: `mfa_${HEX}`,
      ownerRole: `mfa_${HEX}_own`,
      runtimeRole: `mfa_${HEX}_rt`,
    });
  });

  test("rejects anything that is not exactly prj_<lowercase uuid>", () => {
    for (const bad of [
      "",
      "p1",
      ID.toUpperCase(),
      ID.replace("prj_", "prj-"),
      `${ID} `,
      ` ${ID}`,
      `${ID}\n`,
      `${ID}"; DROP DATABASE x; --`,
      ID.replaceAll("-", ""),
      `prj_${HEX}`,
      ID.slice(0, -1),
      `${ID}0`,
      "dep_0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      "prj_0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4g",
      "prj_0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\u0000",
    ]) {
      expect(() => deriveProjectNames(bad)).toThrow(InvalidProjectIdError);
    }
    expect(() => deriveProjectNames(undefined as unknown as string)).toThrow(InvalidProjectIdError);
  });

  test("identifiers are validated before quoting", () => {
    expect(quoteIdentifier(`mfa_${HEX}_rt`)).toBe(`"mfa_${HEX}_rt"`);
    expect(quoteIdentifier("auth")).toBe('"auth"');
    for (const bad of ['a"b', "postgres", `mfa_${HEX}x`, `mfa_${HEX.toUpperCase()}`, 'auth"; DROP', ""]) {
      expect(() => assertSafeIdentifier(bad)).toThrow(RangeError);
      expect(() => quoteIdentifier(bad)).toThrow(RangeError);
    }
  });
});
