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
    ).toBe("disk_floor");
  });

  test("reports measured usage separately from the physical free-space floor", () => {
    expect(checkProvisionCapacity({
      currentQuotaBytes: 2 * 1024 ** 3,
      newQuotaBytes: 2 * 1024 ** 3,
      currentSizeBytes: 9 * 1024 ** 3,
      totalQuotaBytes: 10 * 1024 ** 3,
      freeDiskBytes: 20 * 1024 ** 3,
      freeDiskFloorBytes: 1 * 1024 ** 3,
    })).toBe("measured_usage");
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
