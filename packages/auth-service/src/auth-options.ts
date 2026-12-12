import type { BetterAuthOptions } from "better-auth";
import type { Dialect } from "kysely";

/** Schema (namespace) inside each project database that holds Better Auth's tables. */
export const AUTH_SCHEMA = "auth";

/**
 * The part of the Better Auth configuration that determines the database schema. Provisioning
 * migrates with exactly this, and the runtime instance (a later block) must extend it without
 * changing the schema-relevant parts, so migrations and runtime cannot disagree.
 *
 * Email/password is on and sign-up stays open (ADR 0008 owner decisions). Better Auth is an
 * internal engine: projects never see or configure these options.
 */
export function schemaOptions(dialect: Dialect): BetterAuthOptions {
  return {
    database: { dialect, type: "postgres", schemaName: AUTH_SCHEMA },
    emailAndPassword: { enabled: true },
    logger: { level: "error" },
  };
}
