import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const manifest = (await Bun.file(join(root, "package.json")).json()) as Record<string, unknown>;

describe("package manifest", () => {
  test("is the public @manyforge/auth package at 0.1.0", () => {
    expect(manifest.name).toBe("@manyforge/auth");
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe("module");
  });

  test("exposes only the browser client and ./server, as built ESM with declarations", () => {
    expect(manifest.exports).toEqual({
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./server": { types: "./dist/server.d.ts", default: "./dist/server.js" },
      "./package.json": "./package.json",
    });
  });

  test("publishes an allowlist that excludes sources and tests", () => {
    expect(manifest.files).toEqual(["dist"]);
  });

  test("ships better-auth pinned exactly and no workspace dependency at runtime", () => {
    expect(manifest.dependencies).toEqual({ "better-auth": "1.7.30" });
    for (const field of ["peerDependencies", "optionalDependencies"]) expect(manifest[field]).toBeUndefined();
  });

  test("builds before packing", () => {
    const scripts = manifest.scripts as Record<string, string>;
    expect(scripts.prepack).toBe("bun run build");
    expect(scripts.build).toContain("tsc -p tsconfig.build.json");
  });
});
