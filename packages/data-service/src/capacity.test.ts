import { describe, expect, test } from "bun:test";
import { MAX_INSTANCES, MIN_AVAILABLE_CONNECTIONS, POOL_MAX } from "@manyforge/auth-service";
import {
  APP_CONNECTION_LIMIT,
  DATA_ADDITIONAL_CONNECTIONS,
  DATA_ADMIN_CONNECTIONS,
  DATA_MAX_POOLS,
  DATA_MIGRATION_CONNECTIONS,
  DATA_OPERATOR_HEADROOM,
  DATA_RUNTIME_CONNECTIONS,
  DataCapacityError,
  MIN_AVAILABLE_CONNECTIONS_WITH_DATA,
  RT_CONNECTION_LIMIT,
  requiredMaxConnectionsWithData,
} from "./capacity";

describe("connection requirement with Data", () => {
  test("is derived from its parts", () => {
    expect(MIN_AVAILABLE_CONNECTIONS).toBe(85); // auth's own requirement, unchanged
    expect(DATA_RUNTIME_CONNECTIONS).toBe(DATA_MAX_POOLS * RT_CONNECTION_LIMIT);
    expect(DATA_RUNTIME_CONNECTIONS).toBe(72);
    expect(DATA_ADMIN_CONNECTIONS).toBe(2);
    expect(DATA_MIGRATION_CONNECTIONS).toBe(APP_CONNECTION_LIMIT);
    expect(DATA_MIGRATION_CONNECTIONS).toBe(2);
    expect(DATA_ADDITIONAL_CONNECTIONS).toBe(72 + 2 + 2 + DATA_OPERATOR_HEADROOM);
    expect(MIN_AVAILABLE_CONNECTIONS_WITH_DATA).toBe(MIN_AVAILABLE_CONNECTIONS + DATA_ADDITIONAL_CONNECTIONS);
    expect(MIN_AVAILABLE_CONNECTIONS_WITH_DATA).toBe(166);
  });

  test("the data pool cap matches the auth instance cap, so the two halves stay symmetric", () => {
    expect(DATA_MAX_POOLS).toBe(MAX_INSTANCES);
    expect(RT_CONNECTION_LIMIT).toBe(POOL_MAX);
  });

  test("adds the server's reservations to get max_connections", () => {
    expect(requiredMaxConnectionsWithData({ superuserReserved: 3, reserved: 0 })).toBe(169); // PostgreSQL defaults
    expect(requiredMaxConnectionsWithData({ superuserReserved: 10, reserved: 5 })).toBe(181);
  });

  test("the error names every part of the number and no connection detail", () => {
    const error = new DataCapacityError(
      { maxConnections: 100, superuserReserved: 3, reserved: 0, available: 97 },
      MIN_AVAILABLE_CONNECTIONS_WITH_DATA,
    );
    expect(error.message).toContain("97 ordinary connections");
    expect(error.message).toContain("at least 166");
    expect(error.message).toContain("auth 85 + data 81");
    expect(error.message).toContain("72 runtime, 2 admin, 2 migration, 5 headroom");
  });
});
