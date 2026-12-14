/**
 * Preview id shapes (issue: short preview ids, optional slugs and short access codes).
 *
 * A preview is still addressed and stored by its opaque id: the id itself is never persisted, only
 * its SHA-256 (`previews.id_hash`). What changes is the *shape* of the id an agent may see:
 *
 * - a **legacy id**: 32 lowercase hex characters (what older builds minted; they keep working);
 * - a **short id**: 12 characters over `[a-z0-9]` (>= 60 bits of entropy), minted for new previews;
 * - a **slug**: an agent-chosen readable name (for example `loja-do-ze`), which *becomes* the id.
 *
 * Hostnames are case-insensitive, so every generated id is lowercase. The three shapes share one
 * host-label pattern: 1 to 40 lowercase letters, digits and hyphens, no leading or trailing hyphen
 * and no `--`. A slug may never be exactly 12 characters of `[a-z0-9]` (it would squat a future
 * random short id), which is why that shape is rejected for slugs and minted only by `create`.
 */
import { createHash, randomBytes } from "node:crypto";

/** Generated short ids: 12 characters over `[a-z0-9]`. */
export const SHORT_PREVIEW_ID_LENGTH = 12;
/** Access codes: 10 characters over `[a-z0-9]` (>= 50 bits of entropy). */
export const ACCESS_CODE_LENGTH = 10;
/** The shape of a valid access code (exactly 10 lowercase letters/digits). */
export const ACCESS_CODE = /^[a-z0-9]{10}$/;

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Legacy opaque ids (older builds); still served and still resolvable. */
export const LEGACY_PREVIEW_ID = /^[0-9a-f]{32}$/;

/** A freshly minted short id. */
export const SHORT_PREVIEW_ID = /^[a-z0-9]{12}$/;

/**
 * The shape of a slug: 1 to 40 lowercase letters, digits and hyphens, no leading or trailing hyphen.
 * It also covers the legacy and short ids (they are valid host labels too); the slug-specific
 * restrictions (reserved names, the 12-character random-id shape, `--`) are checked separately.
 */
export const PREVIEW_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Any id a preview host label may carry: a legacy id, a short id or a slug. */
export const PREVIEW_ID_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Slug names that belong to the platform and are never accepted. */
export const PREVIEW_SLUG_RESERVED: ReadonlySet<string> = new Set([
  "www",
  "api",
  "app",
  "admin",
  "forge",
  "mail",
  "docs",
  "static",
  "cdn",
]);

/** Why a slug was refused. */
export type SlugProblem = "format" | "reserved" | "guessable";

/** True when `value` is a well-formed preview id: a legacy id, a short id or a slug. */
export function isPreviewId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 40 && PREVIEW_ID_LABEL.test(value) && !value.includes("--");
}

/**
 * Why `value` may not be used as a slug, or `undefined` when it is an acceptable slug.
 * Order is deliberate: a value that is not slug-shaped at all is `format` (even if it names a
 * reserved word); `reserved` (a platform name or anything starting with `prj`) and `guessable`
 * are checked only for well-formed slugs. `guessable` covers the 12-character short-id shape only;
 * legacy 32-hex values remain valid slugs, and the live-id uniqueness check prevents actual collisions.
 */
export function previewSlugProblem(value: unknown): SlugProblem | undefined {
  if (typeof value !== "string" || value.length > 40 || !PREVIEW_SLUG.test(value) || value.includes("--")) {
    return "format";
  }
  if (PREVIEW_SLUG_RESERVED.has(value) || value.startsWith("prj")) return "reserved";
  if (SHORT_PREVIEW_ID.test(value)) return "guessable";
  return undefined;
}

/**
 * Uniform `length` characters over `[a-z0-9]` from crypto randomness. Rejection sampling avoids the
 * modulo bias of `byte % 36`; `length * 8` bytes are always more than the accepted draws need.
 */
function randomBase36(length: number): string {
  const bytes = randomBytes(length * 8);
  let id = "";
  let i = 0;
  while (id.length < length) {
    const byte = bytes[i] as number;
    i += 1;
    if (byte < 252) id += ID_ALPHABET[byte % 36];
  }
  return id;
}

/**
 * Mints a 12-character short id (>= 60 bits of entropy, 12 × log2(36) ≈ 62 bits), uniformly and
 * from crypto randomness. Hostnames are case-insensitive, so no mixed case.
 */
export function generateShortPreviewId(): string {
  return randomBase36(SHORT_PREVIEW_ID_LENGTH);
}

/** Mints a 10-character access code (>= 50 bits of entropy, 10 × log2(36) ≈ 51.7 bits). */
export function generateAccessCode(): string {
  return randomBase36(ACCESS_CODE_LENGTH);
}

/** True when `value` is a well-formed access code. */
export function isAccessCode(value: unknown): value is string {
  return typeof value === "string" && ACCESS_CODE.test(value);
}

/** SHA-256 hex of an access code, as stored. The plaintext code is never stored. */
export function hashAccessCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}
