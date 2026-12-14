import { describe, expect, test } from "bun:test";
import {
  ACCESS_CODE_LENGTH,
  generateAccessCode,
  generateShortPreviewId,
  isAccessCode,
  isPreviewId,
  previewSlugProblem,
  SHORT_PREVIEW_ID_LENGTH,
} from "./preview-id";

describe("preview id and slug primitives", () => {
  test("short ids are 12 lowercase [a-z0-9] characters, unique and uniformly alphabet", () => {
    const seen = new Set<string>();
    const chars = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const id = generateShortPreviewId();
      expect(id).toMatch(/^[a-z0-9]{12}$/);
      expect(id.length).toBe(SHORT_PREVIEW_ID_LENGTH);
      for (const c of id) chars.add(c);
      seen.add(id);
    }
    expect(seen.size).toBe(2000); // no collision across 2000 draws
    expect(chars.size).toBe(36); // every alphabet symbol is reachable (uniform rejection sampling)
  });

  test("access codes are 10 lowercase [a-z0-9] characters", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const code = generateAccessCode();
      expect(code).toMatch(/^[a-z0-9]{10}$/);
      expect(code.length).toBe(ACCESS_CODE_LENGTH);
      seen.add(code);
    }
    expect(seen.size).toBe(1000);
    expect(isAccessCode(generateAccessCode())).toBe(true);
    expect(isAccessCode("a".repeat(10))).toBe(true);
    expect(isAccessCode("A".repeat(10))).toBe(false);
    expect(isAccessCode("a".repeat(9))).toBe(false);
    expect(isAccessCode("a".repeat(11))).toBe(false);
    expect(isAccessCode("a-b-c-d-e-f")).toBe(false);
  });

  test("isPreviewId accepts legacy 32-hex, 12-char short ids and slugs, and rejects everything else", () => {
    for (const good of ["a".repeat(32), "0123456789ab", "loja-do-ze", "a", "x".repeat(40)]) {
      expect(isPreviewId(good)).toBe(true);
    }
    for (const bad of [
      "",
      "A".repeat(32),
      "a--b",
      "-abc",
      "abc-",
      "a".repeat(41),
      "loja_do_ze",
      "UPPER",
      "has space",
      "a.b",
      "xn--a",
      null,
      undefined,
      42,
    ]) {
      expect(isPreviewId(bad)).toBe(false);
    }
  });

  test("previewSlugProblem: format, reserved and guessable are told apart", () => {
    expect(previewSlugProblem("loja-do-ze")).toBeUndefined();
    expect(previewSlugProblem("a")).toBeUndefined();
    expect(previewSlugProblem("x".repeat(40))).toBeUndefined();
    expect(previewSlugProblem("a-b")).toBeUndefined();

    // format
    for (const bad of ["", "UPPER", "a--b", "-abc", "abc-", "a_b", "a b", "a".repeat(41), "x".repeat(41)]) {
      expect(previewSlugProblem(bad)).toBe("format");
    }
    // reserved
    for (const name of ["www", "api", "app", "admin", "forge", "mail", "docs", "static", "cdn", "prj-abc", "prjfoo"]) {
      expect(previewSlugProblem(name)).toBe("reserved");
    }
    // guessable: exactly 12 [a-z0-9], because that is the generated short-id shape
    expect(previewSlugProblem("0123456789ab")).toBe("guessable");
    expect(previewSlugProblem("abcdefghijkl")).toBe("guessable");
    expect(previewSlugProblem("a".repeat(32))).toBeUndefined();
    expect(previewSlugProblem("0123456789abcdef0123456789abcdef")).toBeUndefined();
    // a 12-char slug with a hyphen is fine, as is a different length of plain alnum
    expect(previewSlugProblem("0123456789a-b")).toBeUndefined();
    expect(previewSlugProblem("0123456789abc")).toBeUndefined();
    expect(previewSlugProblem("0123456789a")).toBeUndefined();
    expect(previewSlugProblem("a".repeat(31))).toBeUndefined();
  });
});
