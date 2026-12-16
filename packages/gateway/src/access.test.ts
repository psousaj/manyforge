import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { signAccess, verifyAccess } from "./access";

const SECRET = new Uint8Array(32).fill(7);
const EXPIRY = 1_800_000_060_000;

// Expected v1 values are computed here with node:crypto from the deployed v1 MAC input
// (`mf-preview-${kind}-v1\n${previewId}\n${expiresAt}`), independently of `signAccess`.
function deployedV1(kind: "token" | "cookie", previewId: string, expiresAt: number): string {
  const mac = createHmac("sha256", SECRET).update(`mf-preview-${kind}-v1\n${previewId}\n${expiresAt}`).digest("base64url");
  return `${kind === "token" ? "t1" : "c1"}.${expiresAt}.${mac}`;
}

const LEGACY_V1 = ["a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4", "ab12cd34ef56"].map((previewId) => ({
  previewId,
  token: deployedV1("token", previewId, EXPIRY),
  cookie: deployedV1("cookie", previewId, EXPIRY),
}));

describe("preview access compatibility", () => {
  test("deployed v1 token and cookie vectors remain valid for random legacy and short ids", () => {
    for (const fixture of LEGACY_V1) {
      expect(verifyAccess("token", SECRET, fixture.previewId, fixture.token, EXPIRY - 1)).toBe(EXPIRY);
      expect(verifyAccess("cookie", SECRET, fixture.previewId, fixture.cookie, EXPIRY - 1)).toBe(EXPIRY);
      expect(signAccess("token", SECRET, fixture.previewId, EXPIRY)).toBe(fixture.token);
      expect(signAccess("cookie", SECRET, fixture.previewId, EXPIRY)).toBe(fixture.cookie);
    }
  });

  test("deployed v1 credentials are not accepted for a slug generation", () => {
    const slug = "legacy-review";
    const binding = {
      generationId: 17,
      projectId: "prj_11111111-1111-4111-8111-111111111111",
      digest: "a".repeat(64),
    };
    const token = deployedV1("token", slug, EXPIRY);
    const cookie = deployedV1("cookie", slug, EXPIRY);
    expect(verifyAccess("token", SECRET, slug, token, EXPIRY - 1, binding, false)).toBeUndefined();
    expect(verifyAccess("cookie", SECRET, slug, cookie, EXPIRY - 1, binding, false)).toBeUndefined();
  });
});
