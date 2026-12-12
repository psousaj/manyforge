import { InvalidProjectIdError, deriveProjectNames as deriveAuthNames } from "@manyforge/auth-service";

export { InvalidProjectIdError };

/** Schemas this package creates or adjusts (besides the project's own, which are not ours to name). */
export const PUBLIC_SCHEMA = "public";
export const AUTH_HELPER_SCHEMA = "auth";
export const PLATFORM_SCHEMA = "manyforge";

/**
 * Every identifier this package ever interpolates into SQL must match this before it is quoted:
 * the derived names, or one of the fixed schemas.
 */
const SAFE_IDENTIFIER = /^(?:mfd_[0-9a-f]{32}(?:_own|_app|_anon|_user|_rt)?|public|auth|manyforge)$/;

export type DataNames = {
  /** 32 lowercase hex characters: the project's uuid without dashes. */
  readonly hex: string;
  /** `mfd_<h>`, distinct from the auth database `mfa_<h>`. */
  readonly database: string;
  /** `mfd_<h>_own`, NOLOGIN, owns the database and the `auth` and `manyforge` schemas. */
  readonly ownerRole: string;
  /** `mfd_<h>_app`, LOGIN: applies the agent's migrations and owns what they create. */
  readonly appRole: string;
  /** `mfd_<h>_anon`, NOLOGIN: the request role of an unauthenticated visitor. */
  readonly anonRole: string;
  /** `mfd_<h>_user`, NOLOGIN: the request role of a signed-in user. */
  readonly userRole: string;
  /** `mfd_<h>_rt`, LOGIN: the authenticator a running data service connects as. */
  readonly runtimeRole: string;
};

/**
 * Derives the PostgreSQL names for a project from its canonical id (`prj_<uuid>`) and nothing else;
 * the id is validated by the same function ManyForge Auth uses, so both services agree on it.
 */
export function deriveDataNames(projectId: string): DataNames {
  const { hex } = deriveAuthNames(projectId);
  const database = `mfd_${hex}`;
  const names: DataNames = {
    hex,
    database,
    ownerRole: `${database}_own`,
    appRole: `${database}_app`,
    anonRole: `${database}_anon`,
    userRole: `${database}_user`,
    runtimeRole: `${database}_rt`,
  };
  for (const name of [
    names.database,
    names.ownerRole,
    names.appRole,
    names.anonRole,
    names.userRole,
    names.runtimeRole,
  ]) {
    assertSafeIdentifier(name);
  }
  return names;
}

export function assertSafeIdentifier(name: string): void {
  if (!SAFE_IDENTIFIER.test(name)) throw new RangeError("unsafe SQL identifier");
}

/** Double-quotes an identifier previously validated by {@link assertSafeIdentifier}. */
export function quoteIdentifier(name: string): string {
  assertSafeIdentifier(name);
  return `"${name}"`;
}
