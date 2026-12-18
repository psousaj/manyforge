/**
 * Production site host labels (migration 0031).
 *
 * A project's production site is served at `<label>.<siteBaseDomain>`, where the label is any one of:
 *
 * - the operator-chosen **site slug** (for example `meu-judoca`), when the project has one;
 * - the **site short id** `s-<12 characters over [a-z0-9]>`, minted for every project at creation (or backfilled by the migration),
 *   unique and never changed: the default host of a project without a slug;
 * - the **legacy** `prj-<uuid>` label (see `projectSiteLabel` in `@manyforge/gateway`), kept so addresses already handed out still work.
 *
 * The three shapes are disjoint by construction: a slug may not start with `s-`, `prj-` or `pv-` (the flat layout's preview prefix),
 * may not look like a generated preview id (12 characters over `[a-z0-9]`, or 32 hex characters), and may not be a platform name
 * (a built-in list, the management host's first label and the operator's `MANYFORGE_SITE_RESERVED_LABELS`).
 */
import { generateShortPreviewId } from "./preview-id";

/** Label prefix of a generated site short id. */
export const SITE_SHORT_ID_PREFIX = "s-";
/** The shape of a site short id: `s-` and 12 characters over `[a-z0-9]`. Migration 0031 repeats it. */
export const SITE_SHORT_ID = /^s-[a-z0-9]{12}$/;

/** The longest site slug. Migration 0031 repeats the bound. */
export const SITE_SLUG_MAX_LENGTH = 40;
/** The shape of a site slug: 1 to 40 lowercase letters, digits and hyphens, none leading or trailing (and no `--`, checked separately). */
export const SITE_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Slug names that belong to the platform and are never accepted (on top of the operator's own list). */
export const SITE_SLUG_RESERVED_BUILTIN: ReadonlySet<string> = new Set([
  "www",
  "api",
  "admin",
  "mail",
  "forge",
  "dashboard",
  "docs",
  "mcp",
  "auth",
  "data",
  "preview",
  "status",
]);

/** Label prefixes of the other surfaces a slug must never be able to impersonate: sites (legacy and short id) and flat-layout previews. */
const RESERVED_PREFIXES = ["s-", "prj-", "pv-"] as const;
const GENERATED_PREVIEW_SHAPES = [/^[a-z0-9]{12}$/, /^[0-9a-f]{32}$/] as const;

/** Why a slug was refused: not slug-shaped (`format`) or a name the platform keeps for itself (`reserved`). */
export type SiteSlugProblem = "format" | "reserved";

/** A freshly minted site short id, `s-` and 12 random characters over `[a-z0-9]` (about 62 bits). */
export function generateSiteShortId(): string {
  return `${SITE_SHORT_ID_PREFIX}${generateShortPreviewId()}`;
}

/** True when `value` is a well-formed site short id. */
export function isSiteShortId(value: unknown): value is string {
  return typeof value === "string" && SITE_SHORT_ID.test(value);
}

/**
 * The stored form of a site slug: ASCII upper case folded to lower case (hostnames are case-insensitive, so `Meu-Judoca` is the same
 * name as `meu-judoca`), or `undefined` when `value` is not slug-shaped (not a string, empty, over 40 characters, a character outside
 * letters, digits and hyphens, a leading, trailing or doubled hyphen). Only `A-Z` is folded: `String.prototype.toLowerCase` would turn
 * a non-ASCII look-alike such as the Kelvin sign into `k`, which is a different name.
 */
export function normalizeSiteSlug(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > SITE_SLUG_MAX_LENGTH) return undefined;
  const lower = value.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return SITE_SLUG.test(lower) && !lower.includes("--") ? lower : undefined;
}

/**
 * Why `value` may not be a site slug, or `undefined` when it is acceptable. `reservedLabels` is the operator's own list plus the
 * management host's first label; the caller lowercases it. Order: a value that is not slug-shaped is `format` even when it names a
 * reserved word.
 */
export function siteSlugProblem(value: unknown, reservedLabels: ReadonlySet<string> = new Set()): SiteSlugProblem | undefined {
  const slug = normalizeSiteSlug(value);
  if (slug === undefined) return "format";
  if (SITE_SLUG_RESERVED_BUILTIN.has(slug) || reservedLabels.has(slug)) return "reserved";
  if (RESERVED_PREFIXES.some((prefix) => slug.startsWith(prefix))) return "reserved";
  if (GENERATED_PREVIEW_SHAPES.some((shape) => shape.test(slug))) return "reserved";
  return undefined;
}

/** Why a site slug could not be stored. `taken`: another live project holds it. */
export type SiteSlugErrorCode = "invalid" | "reserved" | "taken";

export class SiteSlugError extends Error {
  override readonly name = "SiteSlugError";
  constructor(readonly code: SiteSlugErrorCode) {
    super(
      code === "invalid"
        ? "site slug is not valid"
        : code === "reserved"
          ? "site slug is reserved for the platform"
          : "site slug is held by another project",
    );
  }
}
