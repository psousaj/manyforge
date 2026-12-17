import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StartupCleanupStore } from "./state";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("startup cleanup persistence", () => {
  test("retains a manifest containing only unresolved procfs process obligations", () => {
    const root = mkdtempSync(join(tmpdir(), "mf-cleanup-state-"));
    roots.push(root);
    mkdirSync(root, { recursive: true });
    const store = new StartupCleanupStore(root);
    store.save({
      sdkBoxIds: [],
      processes: [],
      uninspectableProcesses: [{ pid: 4_000_001, sdkBoxId: "Box000000001" }],
      unknown: false,
    });

    expect(existsSync(join(root, "startup-cleanup.json"))).toBe(true);
    expect(store.load().uninspectableProcesses).toEqual([{ pid: 4_000_001, sdkBoxId: "Box000000001" }]);
  });
});
