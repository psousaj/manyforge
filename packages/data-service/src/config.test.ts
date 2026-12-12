import { describe, expect, test } from "bun:test";
import { DATA_ENV_NAMES, readDataEnabled } from "./config";

describe("readDataEnabled", () => {
  test("is off when unset or 0, on only for 1", () => {
    expect(readDataEnabled({})).toEqual({ enabled: false, problems: [] });
    expect(readDataEnabled({ MANYFORGE_DATA_ENABLED: "0" })).toEqual({ enabled: false, problems: [] });
    expect(readDataEnabled({ MANYFORGE_DATA_ENABLED: "1" })).toEqual({ enabled: true, problems: [] });
  });

  test("anything else is a problem that never echoes the value", () => {
    for (const bad of ["true", "yes", "", "01", "1 ", "secret-looking-value"]) {
      const result = readDataEnabled({ MANYFORGE_DATA_ENABLED: bad });
      expect(result.enabled).toBe(false);
      expect(result.problems).toHaveLength(1);
      if (bad !== "") expect(result.problems.join()).not.toContain(bad);
    }
  });

  test("the only setting is MANYFORGE_DATA_ENABLED", () => {
    expect(DATA_ENV_NAMES).toEqual(["MANYFORGE_DATA_ENABLED"]);
  });
});
