import { CryptoError, MIN_KEY_BYTES, contextAad, createSecretBox } from "@manyforge/secrets";

export { CryptoError, MIN_KEY_BYTES };

/** HKDF info of ManyForge Auth's data key. Fixed forever: stored ciphertext depends on it (`mf-auth-v1`). */
const AUTH_HKDF_INFO = "mf-auth-v1";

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

/**
 * AES-256-GCM sealing for secrets kept in the control-plane database, on the shared `@manyforge/secrets` box
 * with the HKDF info fixed to `mf-auth-v1`, so values sealed before that package existed still open. Each value
 * authenticates `projectId|column|keyVersion` as additional data, so a ciphertext copied to another project,
 * column or key version fails to open. Failures never carry plaintext or key material.
 */
export function createAuthCrypto(options: { readonly masterKey: Uint8Array; readonly keyVersion?: number }): AuthCrypto {
  const box = createSecretBox({
    masterKey: options.masterKey,
    info: AUTH_HKDF_INFO,
    ...(options.keyVersion !== undefined ? { keyVersion: options.keyVersion } : {}),
  });
  return {
    keyVersion: box.keyVersion,
    seal: (plaintext, context) => box.seal(plaintext, contextAad({ ...context, keyVersion: box.keyVersion })),
    open: (envelope, context) => box.open(envelope, contextAad(context), context.keyVersion),
  };
}
