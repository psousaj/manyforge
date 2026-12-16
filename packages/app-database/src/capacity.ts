import { DEFAULT_TOTAL_QUOTA_BYTES } from "./limits";

/**
 * Why reservation refuses a new database (ADR 0014): configured quota ceiling, aggregate measured-usage estimate,
 * or the physical data-volume free-space floor. All answer `409 app_database_capacity` with distinct reasons.
 */
export type AppDatabaseCapacityRefusal = "total" | "measured_usage" | "disk_floor";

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
 * The capacity gate for reserving a new database. Aggregate measured usage is an estimate against the configured quota
 * budget; the physical free-space floor is independent and is rechecked at allocation time. An empty result permits
 * reservation subject to that later allocation check.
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
  if (input.currentSizeBytes !== undefined && input.currentSizeBytes + input.newQuotaBytes > total) return "measured_usage";
  if (input.freeDiskBytes !== undefined || input.freeDiskFloorBytes !== undefined) {
    if (
      !Number.isSafeInteger(input.freeDiskBytes) ||
      (input.freeDiskBytes as number) < 0 ||
      !Number.isSafeInteger(input.freeDiskFloorBytes) ||
      (input.freeDiskFloorBytes as number) < 0
    ) {
      throw new RangeError("freeDiskBytes and freeDiskFloorBytes must be non-negative safe integers");
    }
    if ((input.freeDiskBytes as number) < (input.freeDiskFloorBytes as number)) return "disk_floor";
  }
  return undefined;
}
