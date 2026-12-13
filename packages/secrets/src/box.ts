import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * AES-256-GCM sealing of secrets kept in the control-plane database, shared by ManyForge Auth (info
 * `mf-auth-v1`) and per-project environment values (info `mf-env-v1`, ADR 0012).
 *
 * Envelope: `mfe1.<keyVersion>.<base64url(nonce || ciphertext || tag)>`. The data key is
 * `HKDF-SHA256(masterKey, salt = empty, info)`: the info string is a parameter so one master key can
 * serve several kinds of secret without any of them opening another's. Each value gets a fresh random
 * 96-bit nonce and authenticates the caller's AAD string, so a ciphertext copied anywhere its AAD does not
 * match fails to open. Failures never carry plaintext or key material. This format is persisted: do not
 * change it (the auth-service's stored values depend on it byte for byte).
 */
const ENVELOPE = /^mfe1\.([1-9][0-9]{0,8})\.([A-Za-z0-9_-]{34,})$/;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_KEY_VERSION = 999_999_999;
export const MIN_KEY_BYTES = 32;
const MAX_KEY_HEX_CHARS = 1024;

export class CryptoError extends Error {
  override readonly name = "CryptoError";
}

export type SecretBox = {
  /** The key version new values are sealed with. */
  readonly keyVersion: number;
  /** Seals `plaintext`, binding `aad`. */
  seal(plaintext: string, aad: string): string;
  /** Opens an envelope sealed with the same `aad`; `expectedKeyVersion` is the version the caller's stored row names. */
  open(envelope: string, aad: string, expectedKeyVersion: number): string;
};

/**
 * `projectId|column|keyVersion`. Neither the id nor the column may contain the separator, so two different
 * contexts can never produce the same string.
 */
export function contextAad(context: { readonly projectId: string; readonly column: string; readonly keyVersion: number }): string {
  if (context.projectId.includes("|") || context.column.includes("|")) {
    throw new CryptoError("context fields must not contain '|'");
  }
  return `${context.projectId}|${context.column}|${context.keyVersion}`;
}

/**
 * Parses a hex-encoded master key: at least {@link MIN_KEY_BYTES} bytes, an even number of hex digits, at most
 * 1024 characters. Returns `undefined` for anything else (callers report the variable's name, never the value).
 */
export function parseHexKey(hex: string): Uint8Array | undefined {
  if (
    !/^[0-9a-fA-F]+$/.test(hex) ||
    hex.length % 2 !== 0 ||
    hex.length < MIN_KEY_BYTES * 2 ||
    hex.length > MAX_KEY_HEX_CHARS
  ) {
    return undefined;
  }
  return new Uint8Array(Buffer.from(hex, "hex"));
}

export function createSecretBox(options: {
  readonly masterKey: Uint8Array;
  /** HKDF info string; fixes which kind of secret this box protects. */
  readonly info: string;
  readonly keyVersion?: number;
}): SecretBox {
  if (options.masterKey.byteLength < MIN_KEY_BYTES) {
    throw new CryptoError(`master key must be at least ${MIN_KEY_BYTES} bytes`);
  }
  if (typeof options.info !== "string" || options.info === "") throw new CryptoError("info must be a non-empty string");
  const keyVersion = options.keyVersion ?? 1;
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1 || keyVersion > MAX_KEY_VERSION) {
    throw new CryptoError("keyVersion must be a positive integer");
  }
  const dataKey = Buffer.from(hkdfSync("sha256", options.masterKey, Buffer.alloc(0), options.info, 32));

  return {
    keyVersion,
    seal(plaintext, aad) {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv("aes-256-gcm", dataKey, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(aad, "utf8"));
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const packed = Buffer.concat([nonce, body, cipher.getAuthTag()]);
      return `mfe1.${keyVersion}.${packed.toString("base64url")}`;
    },
    open(envelope, aad, expectedKeyVersion) {
      const match = ENVELOPE.exec(envelope);
      if (match === null) throw new CryptoError("malformed envelope");
      const embedded = Number(match[1]);
      if (embedded !== expectedKeyVersion || embedded !== keyVersion) {
        throw new CryptoError("envelope key version is not available");
      }
      const packed = Buffer.from(match[2] as string, "base64url");
      if (packed.byteLength < NONCE_BYTES + TAG_BYTES) throw new CryptoError("malformed envelope");
      const nonce = packed.subarray(0, NONCE_BYTES);
      const tag = packed.subarray(packed.byteLength - TAG_BYTES);
      const body = packed.subarray(NONCE_BYTES, packed.byteLength - TAG_BYTES);
      try {
        const decipher = createDecipheriv("aes-256-gcm", dataKey, nonce, { authTagLength: TAG_BYTES });
        decipher.setAAD(Buffer.from(aad, "utf8"));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
      } catch {
        // Wrong key, wrong context or tampering are deliberately indistinguishable.
        throw new CryptoError("decryption failed");
      }
    },
  };
}
