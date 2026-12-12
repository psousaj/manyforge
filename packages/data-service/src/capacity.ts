import { AuthCapacityError, MIN_AVAILABLE_CONNECTIONS, verifyConnectionCapacity, type ConnectionCapacity } from "@manyforge/auth-service";

/** `CONNECTION LIMIT` of the authenticator role `_rt` (one pool per active project in Block 2). */
export const RT_CONNECTION_LIMIT = 3;
/** `CONNECTION LIMIT` of the migration role `_app`. */
export const APP_CONNECTION_LIMIT = 2;
/** Data pools the Block 2 query service may keep open at once (same cap as the auth instances). */
export const DATA_MAX_POOLS = 24;

/** Every data pool full: 24 x 3 = 72. */
export const DATA_RUNTIME_CONNECTIONS = DATA_MAX_POOLS * RT_CONNECTION_LIMIT;
/**
 * The data provisioner's own connections. It serialises runs, so at most one holds the lock session
 * (on the maintenance database) and one logs in to the project database to `SET ROLE` and set up.
 */
export const DATA_ADMIN_CONNECTIONS = 2;
/** The migration role's limit: a migration connection per project, never more than two. */
export const DATA_MIGRATION_CONNECTIONS = APP_CONNECTION_LIMIT;
/** Operator headroom for data on top of the headroom already inside the auth requirement. */
export const DATA_OPERATOR_HEADROOM = 5;

/** What ManyForge Data adds to the requirement ManyForge Auth already has: 72 + 2 + 2 + 5 = 81. */
export const DATA_ADDITIONAL_CONNECTIONS =
  DATA_RUNTIME_CONNECTIONS + DATA_ADMIN_CONNECTIONS + DATA_MIGRATION_CONNECTIONS + DATA_OPERATOR_HEADROOM;

/**
 * Connections ordinary roles must be able to open at once on a server running Auth and Data: auth's
 * own requirement (85: its instances, admin pool, owner-role connections and headroom) plus
 * {@link DATA_ADDITIONAL_CONNECTIONS}. 85 + 81 = 166.
 */
export const MIN_AVAILABLE_CONNECTIONS_WITH_DATA = MIN_AVAILABLE_CONNECTIONS + DATA_ADDITIONAL_CONNECTIONS;

/**
 * The `max_connections` that requires: the usable connections plus the two reservations an ordinary
 * role cannot use (`superuser_reserved_connections`, `reserved_connections`), both read from the server.
 */
export function requiredMaxConnectionsWithData(reserved: {
  readonly superuserReserved: number;
  readonly reserved: number;
}): number {
  return MIN_AVAILABLE_CONNECTIONS_WITH_DATA + reserved.superuserReserved + reserved.reserved;
}

export class DataCapacityError extends Error {
  override readonly name = "DataCapacityError";
  constructor(
    readonly capacity: ConnectionCapacity,
    readonly requiredAvailable: number,
  ) {
    super(
      `PostgreSQL allows ${capacity.available} ordinary connections (max_connections ${capacity.maxConnections} minus ` +
        `superuser_reserved_connections ${capacity.superuserReserved} and reserved_connections ${capacity.reserved}); ` +
        `ManyForge Auth plus ManyForge Data need at least ${requiredAvailable} ` +
        `(auth ${MIN_AVAILABLE_CONNECTIONS} + data ${DATA_ADDITIONAL_CONNECTIONS}: ` +
        `${DATA_RUNTIME_CONNECTIONS} runtime, ${DATA_ADMIN_CONNECTIONS} admin, ${DATA_MIGRATION_CONNECTIONS} migration, ${DATA_OPERATOR_HEADROOM} headroom)`,
    );
  }
}

/**
 * Startup check for a server with Data enabled: {@link MIN_AVAILABLE_CONNECTIONS_WITH_DATA} usable
 * connections. Throws {@link DataCapacityError} when too few; any other error (server unreachable,
 * ...) is the caller's to treat as it sees fit.
 */
export async function verifyDataConnectionCapacity(databaseUrl: string): Promise<ConnectionCapacity> {
  try {
    return await verifyConnectionCapacity(databaseUrl, MIN_AVAILABLE_CONNECTIONS_WITH_DATA);
  } catch (error) {
    if (error instanceof AuthCapacityError) throw new DataCapacityError(error.capacity, error.requiredAvailable);
    throw error;
  }
}
