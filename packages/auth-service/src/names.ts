/** Canonical project id, as issued by `DeploymentStore.createProject`: `prj_<lowercase uuid>`. */
const CANONICAL_PROJECT_ID = /^prj_([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/;
/** Every identifier this package ever interpolates into SQL must match this before it is quoted (the derived names, or the fixed `auth` schema). */
const SAFE_IDENTIFIER = /^(?:mfa_[0-9a-f]{32}(?:_own|_rt)?|auth)$/;

export type ProjectNames = {
  /** 32 lowercase hex characters: the project's uuid without dashes. */
  readonly hex: string;
  /** `mfa_<h>` */
  readonly database: string;
  /** `mfa_<h>_own`, NOLOGIN, owns the database and the `auth` schema. */
  readonly ownerRole: string;
  /** `mfa_<h>_rt`, the only role a running auth instance connects as. */
  readonly runtimeRole: string;
};

export class InvalidProjectIdError extends RangeError {
  override readonly name = "InvalidProjectIdError";
  constructor() {
    super("project id is not in the canonical prj_<uuid> form");
  }
}

/**
 * Derives the PostgreSQL names for a project from its canonical id and nothing else. Anything that
 * is not exactly `prj_` plus a lowercase dashed uuid is rejected, so no other input can reach an
 * identifier.
 */
export function deriveProjectNames(projectId: string): ProjectNames {
  const match = typeof projectId === "string" ? CANONICAL_PROJECT_ID.exec(projectId) : null;
  if (match === null) throw new InvalidProjectIdError();
  const hex = match.slice(1).join("");
  const names: ProjectNames = {
    hex,
    database: `mfa_${hex}`,
    ownerRole: `mfa_${hex}_own`,
    runtimeRole: `mfa_${hex}_rt`,
  };
  for (const name of [names.database, names.ownerRole, names.runtimeRole]) assertSafeIdentifier(name);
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
