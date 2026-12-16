import { describe, expect, test } from "bun:test";
import { checkProvisionCapacity } from "./capacity";

describe("app database capacity", () => {
  test("refuses a new database when free space is below the configured floor", () => {
    expect(
      checkProvisionCapacity({
        currentQuotaBytes: 0,
        newQuotaBytes: 1024 ** 3,
        freeDiskBytes: 3 * 1024 ** 3 - 1,
        freeDiskFloorBytes: 3 * 1024 ** 3,
      }),
    ).toBe("disk");
  });

  test("allows creation at the exact free-space floor", () => {
    expect(
      checkProvisionCapacity({
        currentQuotaBytes: 0,
        newQuotaBytes: 1024 ** 3,
        freeDiskBytes: 3 * 1024 ** 3,
        freeDiskFloorBytes: 3 * 1024 ** 3,
      }),
    ).toBeUndefined();
  });
});
