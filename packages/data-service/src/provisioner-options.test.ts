import { describe, expect, test } from "bun:test";
import { DataProvisioner, type DataProvisionerOptions } from "./provisioner";

/** Never connects: the pool is lazy and closed right away. Stores and crypto are not reached by construction. */
function construct(extra: Partial<DataProvisionerOptions>): DataProvisioner {
  return new DataProvisioner({
    config: { databaseUrl: "postgres://admin:unused@127.0.0.1:1/postgres" },
    store: {} as never,
    authStore: {} as never,
    crypto: {} as never,
    ...extra,
  });
}

describe("DataProvisioner lockWaitMs (the maintenance-database wait bound)", () => {
  test("accepts the default and any finite number of milliseconds of zero or more", async () => {
    for (const lockWaitMs of [undefined, 0, 1, 400, 60_000, 0.5, 3_600_000]) {
      const provisioner = construct(lockWaitMs === undefined ? {} : { lockWaitMs });
      await provisioner.close();
    }
  });

  test("refuses NaN, infinities, negatives and non-numbers, naming the option and never the value", () => {
    for (const lockWaitMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.001, "60000"]) {
      let thrown: unknown;
      try {
        construct({ lockWaitMs: lockWaitMs as never });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RangeError);
      expect((thrown as Error).message).toContain("lockWaitMs");
      expect((thrown as Error).message).not.toContain(String(lockWaitMs));
    }
  });
});
