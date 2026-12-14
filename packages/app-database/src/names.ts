import { InvalidProjectIdError, deriveProjectNames } from "@manyforge/auth-service";
import type { AppDatabaseScope } from "@manyforge/storage";

export { InvalidProjectIdError };

/**
 * Every identifier this package ever interpolates into SQL must match this before it is quoted: `mfp_<32 lowercase hex>` for production,
 * `mfp_<32 lowercase hex>_pv` for preview. The role of an app database carries the database's name.
 */
const SAFE_IDENTIFIER = /^mfp_[0-9a-f]{32}(?:_pv)?$/;

export type AppDatabaseNames = {
  /** 32 lowercase hex characters: the project's uuid without dashes. */
  readonly hex: string;
  readonly scope: AppDatabaseScope;
  /** `mfp_<h>` (production) or `mfp_<h>_pv` (preview). */
  readonly database: string;
  /** The same name: the tenant's login role, which owns the database. */
  readonly role: string;
};

/**
 * Derives the names of a project's app database for one scope from its canonical id (`prj_<uuid>`) and the scope, and from nothing else; the
 * id is validated by the function ManyForge Auth uses, so all services agree on it.
 */
export function deriveAppDatabaseNames(projectId: string, scope: AppDatabaseScope): AppDatabaseNames {
  if (scope !== "production" && scope !== "preview") throw new RangeError("scope must be production or preview");
  const { hex } = deriveProjectNames(projectId);
  const database = `mfp_${hex}${scope === "preview" ? "_pv" : ""}`;
  assertSafeAppIdentifier(database);
  return { hex, scope, database, role: database };
}

export function assertSafeAppIdentifier(name: string): void {
  if (!SAFE_IDENTIFIER.test(name)) throw new RangeError("unsafe SQL identifier");
}

/** Double-quotes an identifier previously validated by {@link assertSafeAppIdentifier}. */
export function quoteAppIdentifier(name: string): string {
  assertSafeAppIdentifier(name);
  return `"${name}"`;
}

/** True for a name this package could have derived (a cheap filter for catalog scans). */
export function isAppDatabaseName(name: string): boolean {
  return SAFE_IDENTIFIER.test(name);
}
