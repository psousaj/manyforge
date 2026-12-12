/**
 * Column labels bound into each ciphertext's AAD (see auth-service crypto.ts). A value only opens
 * under the label it was sealed with, so the two passwords cannot be swapped, and neither can be
 * confused with an auth secret.
 */
export const APP_PASSWORD_COLUMN = "project_data.app_password_enc";
export const RT_PASSWORD_COLUMN = "project_data.rt_password_enc";
