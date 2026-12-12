import { describe, expect, test } from "bun:test";
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { SCRAM_VERIFIER_SHAPE, scramSha256Verifier } from "./scram";

describe("scramSha256Verifier", () => {
  test("has PostgreSQL's stored format", () => {
    const verifier = scramSha256Verifier("a-generated-password-1234");
    expect(verifier).toMatch(SCRAM_VERIFIER_SHAPE);
    expect(verifier.startsWith("SCRAM-SHA-256$4096:")).toBe(true);
    expect(verifier).not.toContain("a-generated-password-1234");
  });

  test("is salted: the same password yields different verifiers", () => {
    expect(scramSha256Verifier("a-generated-password-1234")).not.toBe(scramSha256Verifier("a-generated-password-1234"));
  });

  test("matches an independent RFC 5802 computation for a fixed salt", () => {
    const salt = Buffer.from("0123456789abcdef");
    const password = "pencil-pencil-pencil";
    const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
    const clientKey = createHmac("sha256", salted).update("Client Key").digest();
    const stored = createHash("sha256").update(clientKey).digest("base64");
    const server = createHmac("sha256", salted).update("Server Key").digest("base64");
    expect(scramSha256Verifier(password, { salt })).toBe(`SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored}:${server}`);
  });

  test("rejects passwords outside the printable-ASCII window and tiny salts", () => {
    for (const bad of ["short", "has a space in it.....", "naïve-password-with-accent", "x".repeat(257), ""]) {
      expect(() => scramSha256Verifier(bad)).toThrow(RangeError);
    }
    expect(() => scramSha256Verifier("a-generated-password-1234", { salt: new Uint8Array(4) })).toThrow(RangeError);
  });
});
