import { DEFAULT_TOTAL_QUOTA_BYTES } from "./limits";

/**
 * Why a new database is refused at creation (ADR 0014): the configured quotas would exceed the total (`total`), or the
 * measured data-volume usage already leaves no room for the new quota (`disk`). Both answer `409 app_database_capacity`.
 */
export type AppDatabaseCapacityRefusal = "total" | "disk";

export type AppDatabaseCapacityInput = {
  /** The quotas of the live databases, summed (the store's `totals().quotaBytes`). */
  readonly currentQuotaBytes: number;
  /** The quota the new database would take (the provisioner's default). */
  readonly newQuotaBytes: number;
  /** The sizes last measured of the live databases, summed (`totals().sizeBytes`); omit to skip the disk check. */
  readonly currentSizeBytes?: number;
  /** The total the server may hand out; defaults to {@link DEFAULT_TOTAL_QUOTA_BYTES}. */
  readonly totalQuotaBytes?: number;
  /** Current free bytes on the data volume, when available. */
  readonly freeDiskBytes?: number;
  /** The configured minimum free-space floor for the data volume. */
  readonly freeDiskFloorBytes?: number;
};

/**
 * The capacity gate for a new database. The `total` check is deterministic (configured quotas only); the `disk` check is
 * the data-volume free-space floor: the sizes last measured by the quota watcher plus the new quota must still fit the
 * total. An empty result means the database may be created.
 */
export function checkProvisionCapacity(input: AppDatabaseCapacityInput): AppDatabaseCapacityRefusal | undefined {
  if (!Number.isSafeInteger(input.currentQuotaBytes) || input.currentQuotaBytes < 0) {
    throw new RangeError("currentQuotaBytes must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(input.newQuotaBytes) || input.newQuotaBytes < 1024 * 1024) {
    throw new RangeError("newQuotaBytes must be an integer of at least 1 MiB");
  }
  const total = input.totalQuotaBytes ?? DEFAULT_TOTAL_QUOTA_BYTES;
  if (input.currentQuotaBytes + input.newQuotaBytes > total) return "total";
  if (input.currentSizeBytes !== undefined && input.currentSizeBytes + input.newQuotaBytes > total) return "disk";
  if (input.freeDiskBytes !== undefined || input.freeDiskFloorBytes !== undefined) {
    if (
      !Number.isSafeInteger(input.freeDiskBytes) ||
      (input.freeDiskBytes as number) < 0 ||
      !Number.isSafeInteger(input.freeDiskFloorBytes) ||
      (input.freeDiskFloorBytes as number) < 0
    ) {
      throw new RangeError("freeDiskBytes and freeDiskFloorBytes must be non-negative safe integers");
    }
    if ((input.freeDiskBytes as number) < (input.freeDiskFloorBytes as number)) return "disk";
  }
  return undefined;
}
