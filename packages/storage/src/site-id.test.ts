/** Site slug and short id shapes (migration 0031): normalization, the reserved names, and the column CHECKs against the API patterns. */
import { afterEach, describe, expect, test } from "bun:test";
import { openStorage, type Storage } from "./database";
import {
  SITE_SHORT_ID,
  SITE_SLUG,
  SITE_SLUG_RESERVED_BUILTIN,
  generateSiteShortId,
  isSiteShortId,
  normalizeSiteSlug,
  siteSlugProblem,
} from "./site-id";

const open: Storage[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

describe("generateSiteShortId", () => {
  test("is s- and 12 lowercase letters or digits, and does not repeat", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const id = generateSiteShortId();
      expect(id).toMatch(/^s-[a-z0-9]{12}$/);
      expect(isSiteShortId(id)).toBe(true);
      seen.add(id);
    }
    expect(seen.size).toBe(500);
  });

  test("isSiteShortId refuses anything else", () => {
    for (const value of ["", "s-", "s-abc", "S-abcdefghijkl", "s-abcdefghijk!", "s-abcdefghijklm", "x-abcdefghijkl", "abcdefghijkl", 12, null, undefined]) {
      expect(isSiteShortId(value), String(value)).toBe(false);
    }
  });
});

describe("normalizeSiteSlug", () => {
  test("accepts 1 to 40 letters, digits and single hyphens and folds ASCII upper case", () => {
    for (const value of ["a", "0", "meu-judoca", "a-b-c", "x".repeat(40), "9a9", "loja2"]) expect(normalizeSiteSlug(value)).toBe(value);
    expect(normalizeSiteSlug("Meu-Judoca")).toBe("meu-judoca");
    expect(normalizeSiteSlug("ABC")).toBe("abc");
  });

  test("refuses everything else", () => {
    const refused = ["", "-a", "a-", "-", "a--b", "a_b", "a b", "a.b", "a/b", "x".repeat(41), "é", "a\n", " a", "a ", "a\0", "K", "ａ"];
    for (const value of refused) expect(normalizeSiteSlug(value), JSON.stringify(value)).toBeUndefined();
    for (const value of [undefined, null, 7, {}, [], true]) expect(normalizeSiteSlug(value as never)).toBeUndefined();
  });
});

describe("siteSlugProblem", () => {
  test("a well-formed free name has no problem", () => {
    for (const value of ["meu-judoca", "loja", "ze-da-silva", "a", "forge2", "api-docs", "wwww", "previews", "sites"]) {
      expect(siteSlugProblem(value), value).toBeUndefined();
    }
  });

  test("a value that is not slug-shaped is `format`, even when it looks reserved", () => {
    for (const value of ["", "-www", "WWW_", "a--b", "x".repeat(41), "s-", "pv--x"]) {
      // "s-" is format (trailing hyphen); the others are malformed as well
      expect(siteSlugProblem(value), JSON.stringify(value)).toBe("format");
    }
    expect(siteSlugProblem(5)).toBe("format");
  });

  test("the built-in platform names are reserved, in any case", () => {
    for (const name of ["www", "api", "admin", "mail", "forge", "dashboard", "docs", "mcp", "auth", "data", "preview", "status"]) {
      expect(SITE_SLUG_RESERVED_BUILTIN.has(name), name).toBe(true);
      expect(siteSlugProblem(name), name).toBe("reserved");
      expect(siteSlugProblem(name.toUpperCase()), name).toBe("reserved");
    }
  });

  test("the other site and preview label shapes are reserved: s-*, prj-*, pv-*", () => {
    for (const value of ["s-abc", "s-abcdefghijkl", "prj-abc", "prj-0b8c1a52-4d3e-4f6a-9a77-2f1c5e8d9b30", "pv-abc", "pv-loja"]) {
      expect(siteSlugProblem(value), value).toBe("reserved");
    }
    // not prefixes: the bare letters and look-alikes are fine
    for (const value of ["s", "prj", "pv", "sx-a", "prjx", "pvx-a", "pv2", "pvs"]) expect(siteSlugProblem(value), value).toBeUndefined();
  });

  test("generated id shapes are reserved: 12 characters over [a-z0-9] and 32 hex characters", () => {
    expect(siteSlugProblem("abcdefghijkl")).toBe("reserved");
    expect(siteSlugProblem("a1b2c3d4e5f6")).toBe("reserved");
    expect(siteSlugProblem("0123456789ab")).toBe("reserved");
    expect(siteSlugProblem("0123456789abcdef0123456789abcdef")).toBe("reserved");
    // 11 and 13 characters, or 12 with a hyphen, are ordinary names
    expect(siteSlugProblem("abcdefghijk")).toBeUndefined();
    expect(siteSlugProblem("abcdefghijklm")).toBeUndefined();
    expect(siteSlugProblem("abcdef-ghijk")).toBeUndefined();
    // a 32-character name that is not all hex is an ordinary name
    expect(siteSlugProblem("0123456789abcdef0123456789abcdeg")).toBeUndefined();
  });

  test("the operator's reserved labels (lowercase, as the store holds them) are refused in any case", () => {
    const reserved = new Set(["memory", "manage"]);
    expect(siteSlugProblem("memory", reserved)).toBe("reserved");
    expect(siteSlugProblem("Memory", reserved)).toBe("reserved");
    expect(siteSlugProblem("manage", reserved)).toBe("reserved");
    expect(siteSlugProblem("memory2", reserved)).toBeUndefined();
    expect(siteSlugProblem("memory")).toBeUndefined(); // no list, no problem
  });
});

describe("the migration's CHECKs equal the API patterns", () => {
  function setup() {
    const storage = openStorage(":memory:");
    open.push(storage);
    return storage;
  }

  test("site_slug", () => {
    const { sqlite } = setup();
    const accepted = ["a", "0", "meu-judoca", "a-b-c", "x".repeat(40), "9a9"];
    const refused = ["", "-a", "a-", "-", "a--b", "A", "Meu", "a_b", "a b", "a.b", "x".repeat(41), "é", "a\n", "a/b"];
    let i = 0;
    for (const value of accepted) {
      expect(SITE_SLUG.test(value) && !value.includes("--")).toBe(true);
      expect(() => sqlite.query("INSERT INTO projects (id, created_at, site_slug) VALUES (?, 'x', ?)").run(`ok${i++}`, value)).not.toThrow();
    }
    for (const value of refused) {
      expect(normalizeSiteSlug(value) === value).toBe(false);
      expect(() => sqlite.query("INSERT INTO projects (id, created_at, site_slug) VALUES (?, 'x', ?)").run(`bad${i++}`, value)).toThrow();
    }
  });

  test("site_short_id", () => {
    const { sqlite } = setup();
    const accepted = ["s-abcdefghijkl", "s-012345678901", "s-a1b2c3d4e5f6"];
    const refused = ["", "s-", "s-abc", "S-abcdefghijkl", "s-abcdefghijkL", "s-abcdefghijk-", "s-abcdefghijklm", "x-abcdefghijkl", "abcdefghijklmn", "s-abcdefghijk\n"];
    let i = 0;
    for (const value of accepted) {
      expect(SITE_SHORT_ID.test(value)).toBe(true);
      expect(() => sqlite.query("INSERT INTO projects (id, created_at, site_short_id) VALUES (?, 'x', ?)").run(`ok${i++}`, value)).not.toThrow();
    }
    for (const value of refused) {
      expect(SITE_SHORT_ID.test(value), JSON.stringify(value)).toBe(false);
      expect(() => sqlite.query("INSERT INTO projects (id, created_at, site_short_id) VALUES (?, 'x', ?)").run(`bad${i++}`, value)).toThrow();
    }
  });
});
