import { describe, expect, test } from "bun:test";
// A read-only import of the BoxLite integration suite's default image: the catalog and that suite must name
// the same pinned image, or the image the suite validates is not the one tenants would run (ADR 0012).
import { DEFAULT_IMAGE } from "../../boxlite-runtime/src/integration/support";
import { RUNTIME_CATALOG } from "./runtime-descriptor";

describe("the runtime catalog and the BoxLite validation image", () => {
  test("bun-1.4.5 is exactly the image the BoxLite integration suite validates", () => {
    expect(RUNTIME_CATALOG["bun-1.4.5"]?.image).toBe(DEFAULT_IMAGE);
  });

  test("the pinned image is an immutable digest reference, never a tag", () => {
    for (const entry of Object.values(RUNTIME_CATALOG)) expect(entry.image).toMatch(/^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/);
  });
});
