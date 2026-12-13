import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Bytes actually allocated on disk (st_blocks) below a directory, without following symlinks. BoxLite's
 * disks are sparse, so apparent size would overstate the use. Bounded by `maxEntries` so a hostile tree
 * cannot stall the process.
 */
export function allocatedBytes(directory: string, maxEntries = 200_000): number | undefined {
  let total = 0;
  let seen = 0;
  const stack = [directory];
  try {
    lstatSync(directory);
  } catch {
    return undefined;
  }
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > maxEntries) return total;
      const path = join(current, entry);
      try {
        const stat = lstatSync(path);
        total += stat.blocks * 512;
        if (stat.isDirectory()) stack.push(path);
      } catch {
        // vanished while scanning
      }
    }
  }
  return total;
}
