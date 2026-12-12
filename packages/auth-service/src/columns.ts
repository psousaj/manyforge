import type { AuthProvider } from "@manyforge/storage";

/**
 * Column labels bound into each ciphertext's AAD (see crypto.ts). A value only opens under the
 * label it was sealed with, so secrets cannot be swapped between columns or providers.
 */
export const ROLE_PASSWORD_COLUMN = "project_auth.role_password_enc";
export const SECRET_COLUMN = "project_auth.secret_enc";

/** OAuth client secret of one provider, e.g. `project_auth_providers.client_secret_enc:google`. */
export function providerSecretColumn(provider: AuthProvider): string {
  return `project_auth_providers.client_secret_enc:${provider}`;
}
