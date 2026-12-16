import { createHmac, timingSafeEqual } from "node:crypto";
import { isPreviewId } from "@manyforge/storage";

/** Name of the host-only cookie a preview token is exchanged for. */
export const PREVIEW_COOKIE_NAME = "__Host-mf_preview";

// Canonical decimal expiry (no leading zeros) and a 43-character base64url MAC.
const VALUE = /^(t[12]|c[12])\.(0|[1-9][0-9]{0,14})\.([A-Za-z0-9_-]{43})$/;

export type AccessKind = "token" | "cookie";
export type PreviewAccessBinding = { readonly generationId: number; readonly projectId: string; readonly digest: string };
const PREFIX: Record<AccessKind, string> = { token: "t", cookie: "c" };

export function assertSecret(secret: unknown): Uint8Array {
  if (!(secret instanceof Uint8Array) || secret.byteLength < 32) {
    throw new TypeError("secret must be a Uint8Array of at least 32 bytes");
  }
  return new Uint8Array(secret);
}

function mac(secret: Uint8Array, kind: AccessKind, previewId: string, expiresAt: number, binding?: PreviewAccessBinding): Buffer {
  const message = binding === undefined
    ? `mf-preview-${kind}-v1\n${previewId}\n${expiresAt}`
    : `mf-preview-${kind}-v2\n${binding.generationId}\n${binding.projectId}\n${binding.digest}\n${previewId}\n${expiresAt}`;
  return createHmac("sha256", secret).update(message).digest();
}

export function signAccess(kind: AccessKind, secret: Uint8Array, previewId: string, expiresAt: number, binding?: PreviewAccessBinding): string {
  if (!isPreviewId(previewId)) throw new RangeError("previewId is not a valid preview id");
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0 || expiresAt > 999_999_999_999_999) {
    throw new RangeError("expiresAt must be epoch milliseconds");
  }
  const version = binding === undefined ? 1 : 2;
  return `${PREFIX[kind]}${version}.${expiresAt}.${mac(secret, kind, previewId, expiresAt, binding).toString("base64url")}`;
}

/** Returns the signed expiry (epoch ms) when the value is authentic for this preview and unexpired. */
export function verifyAccess(
  kind: AccessKind,
  secret: Uint8Array,
  previewId: string,
  value: string,
  now: number,
  binding?: PreviewAccessBinding,
  allowLegacy = true,
): number | undefined {
  const match = VALUE.exec(value);
  if (!match || !match[1]?.startsWith(PREFIX[kind])) return undefined;
  const version = match[1].slice(1);
  if ((version === "2" && binding === undefined) || (version === "1" && !allowLegacy)) return undefined;
  const expiresAt = Number(match[2]);
  const given = Buffer.from(match[3] as string, "base64url");
  // Only the canonical encoding verifies: the last base64url character carries two unused
  // bits, so several spellings would otherwise decode to the same MAC.
  if (given.toString("base64url") !== match[3]) return undefined;
  const expected = mac(secret, kind, previewId, expiresAt, version === "2" ? binding : undefined);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  return now < expiresAt ? expiresAt : undefined;
}

/**
 * Mints a time-limited access token for one preview. Append it as `?mf_token=<token>` to the
 * preview URL; the gateway exchanges it for a host-only cookie and redirects it away.
 * Treat the resulting URL as a credential until `expiresAt`.
 */
export function createPreviewAccessToken(args: {
  readonly secret: Uint8Array;
  readonly previewId: string;
  readonly binding?: PreviewAccessBinding;
  /** Epoch milliseconds; access is also never longer than the preview's own expiry. */
  readonly expiresAt: number;
}): string {
  return signAccess("token", assertSecret(args.secret), args.previewId, args.expiresAt, args.binding);
}
