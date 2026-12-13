import { describe, expect, test } from "bun:test";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { CryptoError, MIN_KEY_BYTES, contextAad, createSecretBox, parseHexKey } from "./box";

const key = () => randomBytes(32);
const AAD = "prj_x|env.production.NAME.r1|1";

describe("createSecretBox", () => {
  test("round-trips, with a versioned, non-deterministic envelope that hides the plaintext", () => {
    const box = createSecretBox({ masterKey: key(), info: "test-v1" });
    const a = box.seal("correct horse battery staple", AAD);
    const b = box.seal("correct horse battery staple", AAD);
    expect(a).toMatch(/^mfe1\.1\.[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain("correct");
    expect(box.open(a, AAD, 1)).toBe("correct horse battery staple");
  });

  test("round-trips empty, non-ASCII and large plaintext", () => {
    const box = createSecretBox({ masterKey: key(), info: "test-v1" });
    for (const text of ["", "ação ✓ 🔑", "x".repeat(32 * 1024)]) expect(box.open(box.seal(text, AAD), AAD, 1)).toBe(text);
  });

  test("the info string separates derived keys: same master key, different info does not open", () => {
    const master = key();
    const auth = createSecretBox({ masterKey: master, info: "mf-auth-v1" });
    const env = createSecretBox({ masterKey: master, info: "mf-env-v1" });
    const sealed = env.seal("v", AAD);
    expect(() => auth.open(sealed, AAD, 1)).toThrow("decryption failed");
    expect(env.open(sealed, AAD, 1)).toBe("v");
    // and the same info interoperates
    expect(createSecretBox({ masterKey: master, info: "mf-env-v1" }).open(sealed, AAD, 1)).toBe("v");
  });

  test("a different AAD, key, key version, tampering or malformed input fail with one generic error", () => {
    const box = createSecretBox({ masterKey: key(), info: "test-v1" });
    const sealed = box.seal("s3cret", AAD);
    expect(() => box.open(sealed, "other|aad|1", 1)).toThrow("decryption failed");
    expect(() => createSecretBox({ masterKey: key(), info: "test-v1" }).open(sealed, AAD, 1)).toThrow("decryption failed");
    const body = sealed.split(".")[2] as string;
    const flipped = `${body.slice(0, -2)}${body.endsWith("AA") ? "BB" : "AA"}`;
    expect(() => box.open(`mfe1.1.${flipped}`, AAD, 1)).toThrow(CryptoError);
    for (const bad of ["", "mfe1.1.", "mfe2.1.AAAA", "mfe1.0.AAAA", `mfe1.1.${"A".repeat(10)}`, "plain"]) {
      expect(() => box.open(bad, AAD, 1)).toThrow(CryptoError);
    }
  });

  test("a key version the box does not hold is rejected", () => {
    const v1 = createSecretBox({ masterKey: key(), info: "test-v1" });
    const v2 = createSecretBox({ masterKey: key(), info: "test-v1", keyVersion: 2 });
    expect(() => v2.open(v1.seal("x", AAD), AAD, 1)).toThrow(CryptoError);
    expect(v2.seal("x", AAD)).toMatch(/^mfe1\.2\./);
    expect(() => v2.open(v2.seal("x", AAD), AAD, 1)).toThrow(CryptoError); // caller expects another version
  });

  test("rejects short keys, a missing info string and bad key versions", () => {
    expect(() => createSecretBox({ masterKey: randomBytes(MIN_KEY_BYTES - 1), info: "i" })).toThrow(CryptoError);
    expect(() => createSecretBox({ masterKey: key(), info: "" })).toThrow(CryptoError);
    for (const keyVersion of [0, -1, 1.5, 1_000_000_000]) {
      expect(() => createSecretBox({ masterKey: key(), info: "i", keyVersion })).toThrow(CryptoError);
    }
  });

  test("errors never carry the plaintext or the key", () => {
    const master = key();
    const box = createSecretBox({ masterKey: master, info: "i" });
    try {
      createSecretBox({ masterKey: key(), info: "i" }).open(box.seal("top-secret-value", AAD), AAD, 1);
      throw new Error("expected failure");
    } catch (error) {
      const text = JSON.stringify({ m: (error as Error).message, s: (error as Error).stack });
      expect(text).not.toContain("top-secret-value");
      expect(text).not.toContain(master.toString("hex"));
    }
  });

  test("the format is AES-256-GCM with a 12-byte nonce and key HKDF-SHA256(master, salt empty, info)", () => {
    const master = key();
    const box = createSecretBox({ masterKey: master, info: "pin-v1" });
    const [, version, packedText] = box.seal("pinned", AAD).split(".") as [string, string, string];
    expect(version).toBe("1");
    const packed = Buffer.from(packedText, "base64url");
    const nonce = packed.subarray(0, 12);
    const dataKey = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "pin-v1", 32));
    const cipher = createCipheriv("aes-256-gcm", dataKey, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(AAD, "utf8"));
    const expected = Buffer.concat([nonce, cipher.update("pinned", "utf8"), cipher.final(), cipher.getAuthTag()]);
    expect(packed.equals(expected)).toBe(true);
  });
});

describe("contextAad", () => {
  test("joins projectId, column and key version, and refuses the separator inside a field", () => {
    expect(contextAad({ projectId: "p", column: "c", keyVersion: 3 })).toBe("p|c|3");
    expect(() => contextAad({ projectId: "a|b", column: "c", keyVersion: 1 })).toThrow(CryptoError);
    expect(() => contextAad({ projectId: "a", column: "b|1", keyVersion: 1 })).toThrow(CryptoError);
  });
});

describe("parseHexKey", () => {
  test("accepts at least 32 bytes of hex, and refuses everything else without echoing it", () => {
    const hex = "ab".repeat(32);
    expect(parseHexKey(hex)).toEqual(new Uint8Array(Buffer.from(hex, "hex")));
    expect(parseHexKey("AB".repeat(40))?.byteLength).toBe(40);
    for (const bad of ["", "ab".repeat(31), `${"ab".repeat(32)}a`, "zz".repeat(32), "ab".repeat(600), " " + "ab".repeat(32)]) {
      expect(parseHexKey(bad)).toBeUndefined();
    }
  });
});
