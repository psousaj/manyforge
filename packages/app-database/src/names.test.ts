import { describe, expect, test } from "bun:test";
import { InvalidProjectIdError, assertSafeAppIdentifier, deriveAppDatabaseNames, isAppDatabaseName, quoteAppIdentifier } from "./names";

const ID = "prj_0123abcd-4567-4890-8bcd-ef0123456789";
const HEX = "0123abcd456748908bcdef0123456789";

describe("deriveAppDatabaseNames", () => {
  test("production is mfp_<h>, preview is mfp_<h>_pv, and the role carries the database's name", () => {
    expect(deriveAppDatabaseNames(ID, "production")).toEqual({ hex: HEX, scope: "production", database: `mfp_${HEX}`, role: `mfp_${HEX}` });
    expect(deriveAppDatabaseNames(ID, "preview")).toEqual({ hex: HEX, scope: "preview", database: `mfp_${HEX}_pv`, role: `mfp_${HEX}_pv` });
  });

  test("anything but a canonical project id is refused, so no other input reaches an identifier", () => {
    for (const bad of ["", "prj_x", ID.toUpperCase(), `${ID} `, `${ID}"; DROP DATABASE x; --`, "prj_0123abcd-4567-4890-8bcd-ef012345678", HEX, `prj_${HEX}`]) {
      expect(() => deriveAppDatabaseNames(bad, "production")).toThrow(InvalidProjectIdError);
    }
    expect(() => deriveAppDatabaseNames(null as never, "production")).toThrow(InvalidProjectIdError);
  });

  test("a scope other than production or preview is refused", () => {
    for (const scope of ["", "prod", "Production", "preview ", undefined, null]) {
      expect(() => deriveAppDatabaseNames(ID, scope as never)).toThrow(RangeError);
    }
  });
});

describe("identifiers", () => {
  test("only the derived shapes pass the safety check", () => {
    for (const ok of [`mfp_${HEX}`, `mfp_${HEX}_pv`]) {
      expect(() => assertSafeAppIdentifier(ok)).not.toThrow();
      expect(quoteAppIdentifier(ok)).toBe(`"${ok}"`);
      expect(isAppDatabaseName(ok)).toBe(true);
    }
    for (const bad of [`mfa_${HEX}`, `mfd_${HEX}`, `mfp_${HEX}_rt`, `mfp_${HEX}_PV`, `mfp_${HEX.toUpperCase()}`, `mfp_${HEX.slice(1)}`, `mfp_${HEX}x`, `mfp_${HEX}"`, `"mfp_${HEX}"`, "postgres", "mf_admin", "public", "", `mfp_${HEX}\n`]) {
      expect(() => assertSafeAppIdentifier(bad)).toThrow(RangeError);
      expect(() => quoteAppIdentifier(bad)).toThrow(RangeError);
      expect(isAppDatabaseName(bad)).toBe(false);
    }
  });
});
