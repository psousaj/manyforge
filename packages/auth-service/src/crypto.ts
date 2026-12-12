import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/** Versioned envelope prefix. `mfe1.<keyVersion>.<base64url(nonce || ciphertext || tag)>` */
const ENVELOPE = /^mfe1\.([1-9][0-9]{0,8})\.([A-Za-z0-9_-]{34,})$/;
const HKDF_INFO = "mf-auth-v1";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
export const MIN_KEY_BYTES = 32;

export class CryptoError extends Error {
  override readonly name = "CryptoError";
}

/** Which stored value is being protected. Bound into the AAD so ciphertexts cannot be swapped. */
export type SealContext = {
  readonly projectId: string;
  /** Column (plus a discriminator such as the provider) holding the value, e.g. `secret_enc`. */
  readonly column: string;
  readonly keyVersion: number;
};

export type AuthCrypto = {
  /** The key version new values are sealed with. */
  readonly keyVersion: number;
  seal(plaintext: string, context: Omit<SealContext, "keyVersion">): string;
  open(envelope: string, context: SealContext): string;
};

function aad(context: SealContext): Buffer {
  // projectId|column|key_version. Neither the id nor the column may contain the separator.
  if (context.projectId.includes("|") || context.column.includes("|")) {
    throw new CryptoError("context fields must not contain '|'");
  }
  return Buffer.from(`${context.projectId}|${context.column}|${context.keyVersion}`, "utf8");
}

/**
 * AES-256-GCM sealing for secrets kept in the control-plane database. The data key is
 * `HKDF-SHA256(masterKey, info = "mf-auth-v1")`; each value gets a fresh random 96-bit nonce and
 * authenticates `projectId|column|keyVersion` as additional data, so a ciphertext copied to another
 * project, column or key version fails to open. Failures never carry plaintext or key material.
 */
export function createAuthCrypto(options: { readonly masterKey: Uint8Array; readonly keyVersion?: number }): AuthCrypto {
  if (options.masterKey.byteLength < MIN_KEY_BYTES) {
    throw new CryptoError(`master key must be at least ${MIN_KEY_BYTES} bytes`);
  }
  const keyVersion = options.keyVersion ?? 1;
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1 || keyVersion > 999_999_999) {
    throw new CryptoError("keyVersion must be a positive integer");
  }
  const dataKey = Buffer.from(hkdfSync("sha256", options.masterKey, Buffer.alloc(0), HKDF_INFO, 32));

  return {
    keyVersion,
    seal(plaintext, context) {
      const full: SealContext = { ...context, keyVersion };
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv("aes-256-gcm", dataKey, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(aad(full));
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const packed = Buffer.concat([nonce, body, cipher.getAuthTag()]);
      return `mfe1.${keyVersion}.${packed.toString("base64url")}`;
    },
    open(envelope, context) {
      const match = ENVELOPE.exec(envelope);
      if (match === null) throw new CryptoError("malformed envelope");
      const embedded = Number(match[1]);
      if (embedded !== context.keyVersion || embedded !== keyVersion) {
        throw new CryptoError("envelope key version is not available");
      }
      const packed = Buffer.from(match[2] as string, "base64url");
      if (packed.byteLength < NONCE_BYTES + TAG_BYTES) throw new CryptoError("malformed envelope");
      const nonce = packed.subarray(0, NONCE_BYTES);
      const tag = packed.subarray(packed.byteLength - TAG_BYTES);
      const body = packed.subarray(NONCE_BYTES, packed.byteLength - TAG_BYTES);
      try {
        const decipher = createDecipheriv("aes-256-gcm", dataKey, nonce, { authTagLength: TAG_BYTES });
        decipher.setAAD(aad(context));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
      } catch {
        // Wrong key, wrong context or tampering are deliberately indistinguishable.
        throw new CryptoError("decryption failed");
      }
    },
  };
}
