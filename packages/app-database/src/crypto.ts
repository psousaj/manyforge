import { CryptoError, contextAad, createSecretBox } from "@manyforge/secrets";
import type { AppDatabaseScope } from "@manyforge/storage";

export { CryptoError };

/** HKDF info of the key that protects app database passwords. Fixed forever: stored ciphertext depends on it (`mf-appdb-v1`). */
export const APP_DATABASE_HKDF_INFO = "mf-appdb-v1";

/** The label bound into the AAD of one scope's password: a value only opens under the project, scope and column it was sealed for. */
export function appDatabasePasswordColumn(scope: AppDatabaseScope): string {
  return `project_app_databases.password_enc:${scope}`;
}

export type AppDatabaseSealContext = { readonly projectId: string; readonly scope: AppDatabaseScope };

export type AppDatabaseCrypto = {
  /** The key version new passwords are sealed with. */
  readonly keyVersion: number;
  seal(plaintext: string, context: AppDatabaseSealContext): string;
  open(envelope: string, context: AppDatabaseSealContext & { readonly keyVersion: number }): string;
};

/**
 * AES-256-GCM sealing of app database passwords on the shared `@manyforge/secrets` box, with the master key `MANYFORGE_SECRETS_KEY` and the
 * HKDF info `mf-appdb-v1` (so this key opens nothing sealed for environment values, `mf-env-v1`, or for ManyForge Auth, `mf-auth-v1`). Each value
 * authenticates `projectId|column|keyVersion`, the column carrying the scope, so a ciphertext moved to another project, scope or key version fails.
 */
export function createAppDatabaseCrypto(options: { readonly masterKey: Uint8Array; readonly keyVersion?: number }): AppDatabaseCrypto {
  const box = createSecretBox({
    masterKey: options.masterKey,
    info: APP_DATABASE_HKDF_INFO,
    ...(options.keyVersion !== undefined ? { keyVersion: options.keyVersion } : {}),
  });
  return {
    keyVersion: box.keyVersion,
    seal: (plaintext, context) =>
      box.seal(plaintext, contextAad({ projectId: context.projectId, column: appDatabasePasswordColumn(context.scope), keyVersion: box.keyVersion })),
    open: (envelope, context) =>
      box.open(envelope, contextAad({ projectId: context.projectId, column: appDatabasePasswordColumn(context.scope), keyVersion: context.keyVersion }), context.keyVersion),
  };
}
