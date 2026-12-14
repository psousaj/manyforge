import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createAuthCrypto } from "@manyforge/auth-service";
import { createSecretBox, contextAad } from "@manyforge/secrets";
import { APP_DATABASE_HKDF_INFO, CryptoError, appDatabasePasswordColumn, createAppDatabaseCrypto } from "./crypto";

const ID = "prj_0123abcd-4567-4890-8bcd-ef0123456789";
const OTHER = "prj_0123abcd-4567-4890-8bcd-ef0123456780";

describe("app database password sealing", () => {
  const key = randomBytes(32);
  const crypto = createAppDatabaseCrypto({ masterKey: key });

  test("round-trips, in the persisted envelope format", () => {
    const sealed = crypto.seal("s3cr3t-s3cr3t-s3cr3t", { projectId: ID, scope: "production" });
    expect(sealed).toMatch(/^mfe1\.1\.[A-Za-z0-9_-]{34,}$/);
    expect(sealed).not.toContain("s3cr3t");
    expect(crypto.open(sealed, { projectId: ID, scope: "production", keyVersion: 1 })).toBe("s3cr3t-s3cr3t-s3cr3t");
  });

  test("a ciphertext opens only for its own project, scope and key version", () => {
    const sealed = crypto.seal("p".repeat(40), { projectId: ID, scope: "production" });
    expect(() => crypto.open(sealed, { projectId: OTHER, scope: "production", keyVersion: 1 })).toThrow(CryptoError);
    expect(() => crypto.open(sealed, { projectId: ID, scope: "preview", keyVersion: 1 })).toThrow(CryptoError);
    expect(() => crypto.open(sealed, { projectId: ID, scope: "production", keyVersion: 2 })).toThrow(CryptoError);
  });

  test("a wrong master key cannot open it, and neither can the keys of the other kinds of secret", () => {
    const sealed = crypto.seal("p".repeat(40), { projectId: ID, scope: "production" });
    expect(() => createAppDatabaseCrypto({ masterKey: randomBytes(32) }).open(sealed, { projectId: ID, scope: "production", keyVersion: 1 })).toThrow(CryptoError);
    // Same master key, the other HKDF infos: a value sealed for auth or for an environment variable never opens as an app database password.
    const aad = contextAad({ projectId: ID, column: appDatabasePasswordColumn("production"), keyVersion: 1 });
    for (const info of ["mf-auth-v1", "mf-env-v1"]) {
      const foreign = createSecretBox({ masterKey: key, info }).seal("p".repeat(40), aad);
      expect(() => crypto.open(foreign, { projectId: ID, scope: "production", keyVersion: 1 })).toThrow(CryptoError);
    }
    const auth = createAuthCrypto({ masterKey: key }).seal("p".repeat(40), { projectId: ID, column: appDatabasePasswordColumn("production") });
    expect(() => crypto.open(auth, { projectId: ID, scope: "production", keyVersion: 1 })).toThrow(CryptoError);
  });

  test("the info is fixed forever and the column names the scope", () => {
    expect(APP_DATABASE_HKDF_INFO).toBe("mf-appdb-v1");
    expect(appDatabasePasswordColumn("production")).toBe("project_app_databases.password_enc:production");
    expect(appDatabasePasswordColumn("preview")).toBe("project_app_databases.password_enc:preview");
    // A value sealed by hand with exactly that info and context opens (the format is the shared box's).
    const aad = contextAad({ projectId: ID, column: "project_app_databases.password_enc:production", keyVersion: 1 });
    const byHand = createSecretBox({ masterKey: key, info: "mf-appdb-v1" }).seal("x".repeat(30), aad);
    expect(crypto.open(byHand, { projectId: ID, scope: "production", keyVersion: 1 })).toBe("x".repeat(30));
  });

  test("a key version is carried by the envelope", () => {
    const v2 = createAppDatabaseCrypto({ masterKey: key, keyVersion: 2 });
    const sealed = v2.seal("p".repeat(40), { projectId: ID, scope: "preview" });
    expect(sealed.startsWith("mfe1.2.")).toBe(true);
    expect(v2.keyVersion).toBe(2);
    expect(() => crypto.open(sealed, { projectId: ID, scope: "preview", keyVersion: 2 })).toThrow(CryptoError);
  });

  test("a short master key is refused", () => {
    expect(() => createAppDatabaseCrypto({ masterKey: randomBytes(16) })).toThrow(CryptoError);
  });
});
