import { describe, expect, test } from "bun:test";
import { contextAad, createSecretBox } from "./box";

/**
 * Values sealed by the auth-service's own implementation before it was moved onto this package (captured
 * from that code with a fixed master key). The refactor must keep the stored format byte-compatible: these
 * envelopes decrypt here with info "mf-auth-v1" and the AAD `projectId|column|keyVersion`.
 */
const MASTER = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
const PROJECT = "prj_11111111-1111-4111-8111-111111111111";

describe("ciphertext sealed by the pre-refactor auth-service code", () => {
  const box = createSecretBox({ masterKey: MASTER, info: "mf-auth-v1" });

  test("opens, including non-ASCII and empty values", () => {
    const sealed = "mfe1.1.ve7v8Yc64ZW_hB1i__49VvpbzPooMyFW-o5NwRM77mEbw_HiR8IJDnse2ZhLSvst7EzL1WgN-Zawdg";
    expect(box.open(sealed, contextAad({ projectId: PROJECT, column: "project_auth.secret_enc", keyVersion: 1 }), 1)).toBe("legacy secret value ação ✓");
    const empty = "mfe1.1.F_VhzwHxUD3zpNYbcmityPxtJKp7apCEs4r78w";
    expect(box.open(empty, contextAad({ projectId: PROJECT, column: "project_auth_providers.client_secret_enc:google", keyVersion: 1 }), 1)).toBe("");
  });

  test("still fails under another project, column or the env info string", () => {
    const sealed = "mfe1.1.ve7v8Yc64ZW_hB1i__49VvpbzPooMyFW-o5NwRM77mEbw_HiR8IJDnse2ZhLSvst7EzL1WgN-Zawdg";
    const aad = (over: object) => contextAad({ projectId: PROJECT, column: "project_auth.secret_enc", keyVersion: 1, ...over });
    expect(() => box.open(sealed, aad({ projectId: "prj_22222222-2222-4222-8222-222222222222" }), 1)).toThrow();
    expect(() => box.open(sealed, aad({ column: "project_auth.role_password_enc" }), 1)).toThrow();
    expect(() => createSecretBox({ masterKey: MASTER, info: "mf-env-v1" }).open(sealed, aad({}), 1)).toThrow();
  });
});
