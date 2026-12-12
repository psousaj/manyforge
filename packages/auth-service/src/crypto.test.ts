import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { providerSecretColumn } from "./columns";
import { CryptoError, createAuthCrypto } from "./crypto";

const ctx = { projectId: "prj_11111111-1111-4111-8111-111111111111", column: "project_auth.secret_enc", keyVersion: 1 };
const key = () => randomBytes(32);

describe("AuthCrypto", () => {
  test("round-trips and produces a versioned, non-deterministic envelope", () => {
    const crypto = createAuthCrypto({ masterKey: key() });
    const a = crypto.seal("correct horse battery staple", ctx);
    const b = crypto.seal("correct horse battery staple", ctx);
    expect(a).toMatch(/^mfe1\.1\.[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain("correct");
    expect(crypto.open(a, ctx)).toBe("correct horse battery staple");
    expect(crypto.open(b, ctx)).toBe("correct horse battery staple");
  });

  test("round-trips empty and non-ASCII plaintext", () => {
    const crypto = createAuthCrypto({ masterKey: key() });
    for (const text of ["", "ação ✓ 🔑"]) expect(crypto.open(crypto.seal(text, ctx), ctx)).toBe(text);
  });

  test("an AAD swap across project, column or key version fails", () => {
    const crypto = createAuthCrypto({ masterKey: key() });
    const sealed = crypto.seal("s3cret", ctx);
    const other = { ...ctx, projectId: "prj_22222222-2222-4222-8222-222222222222" };
    expect(() => crypto.open(sealed, other)).toThrow(CryptoError);
    expect(() => crypto.open(sealed, { ...ctx, column: "project_auth.role_password_enc" })).toThrow(CryptoError);
    expect(() => crypto.open(sealed, { ...ctx, keyVersion: 2 })).toThrow(CryptoError);
  });

  test("provider secrets cannot be swapped between providers", () => {
    const crypto = createAuthCrypto({ masterKey: key() });
    const google = { ...ctx, column: providerSecretColumn("google") };
    const github = { ...ctx, column: providerSecretColumn("github") };
    expect(google.column).toBe("project_auth_providers.client_secret_enc:google");
    const sealed = crypto.seal("oauth-client-secret", { projectId: ctx.projectId, column: google.column });
    expect(crypto.open(sealed, google)).toBe("oauth-client-secret");
    expect(() => crypto.open(sealed, github)).toThrow(CryptoError);
  });

  test("a different master key, tampering and malformed input all fail with one generic error", () => {
    const crypto = createAuthCrypto({ masterKey: key() });
    const sealed = crypto.seal("s3cret", ctx);
    expect(() => createAuthCrypto({ masterKey: key() }).open(sealed, ctx)).toThrow("decryption failed");
    const body = sealed.split(".")[2] as string;
    const flipped = `${body.slice(0, -2)}${body.endsWith("AA") ? "BB" : "AA"}`;
    expect(() => crypto.open(`mfe1.1.${flipped}`, ctx)).toThrow(CryptoError);
    for (const bad of ["", "mfe1.1.", "mfe2.1.AAAA", "mfe1.0.AAAA", `mfe1.1.${"A".repeat(10)}`, "plain"]) {
      expect(() => crypto.open(bad, ctx)).toThrow(CryptoError);
    }
  });

  test("a key version the instance does not hold is rejected", () => {
    const v1 = createAuthCrypto({ masterKey: key() });
    const v2 = createAuthCrypto({ masterKey: key(), keyVersion: 2 });
    expect(() => v2.open(v1.seal("x", ctx), { ...ctx, keyVersion: 1 })).toThrow(CryptoError);
    expect(v2.seal("x", ctx)).toMatch(/^mfe1\.2\./);
  });

  test("rejects short keys and separator injection without leaking the plaintext", () => {
    expect(() => createAuthCrypto({ masterKey: randomBytes(31) })).toThrow(CryptoError);
    const crypto = createAuthCrypto({ masterKey: key() });
    expect(() => crypto.seal("x", { projectId: "a|b", column: "c" })).toThrow(CryptoError);
    expect(() => crypto.seal("x", { projectId: "a", column: "b|1" })).toThrow(CryptoError);
    try {
      createAuthCrypto({ masterKey: key() }).open(crypto.seal("top-secret-value", ctx), ctx);
    } catch (error) {
      expect((error as Error).message).not.toContain("top-secret-value");
    }
  });

  test("the data key derives from HKDF-SHA256 with info mf-auth-v1, so the master key itself never encrypts", () => {
    // Same master key => interoperable; different master key => not. (The derivation itself is
    // pinned by the PostgreSQL test that decrypts the stored password across provisioner instances.)
    const master = key();
    const one = createAuthCrypto({ masterKey: master });
    const two = createAuthCrypto({ masterKey: Buffer.from(master) });
    expect(two.open(one.seal("v", ctx), ctx)).toBe("v");
  });
});
