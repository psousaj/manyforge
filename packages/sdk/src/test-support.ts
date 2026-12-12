/** Test helpers (used by the SDK and MCP test suites): never imported by production code. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Env } from "@manyforge/server/test-support";
import type { FetchLike } from "./client";

/** The management origin of the in-process server (`https://` because the SDK refuses plain http off loopback). */
export const BASE_URL = "https://manage.forge.example";

/** A `fetch` that hands each request straight to the in-process server; records what it saw. */
export function inProcessFetch(env: Env): FetchLike & { readonly requests: { method: string; path: string }[] } {
  const requests: { method: string; path: string }[] = [];
  const fn = ((input: string, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({ method: request.method, path: new URL(request.url).pathname });
    const work = env.server.fetch(request);
    const signal = init?.signal;
    if (signal === undefined || signal === null) return work;
    // Like a real connection: a timeout or abort ends the caller's wait while the server carries on.
    work.catch(() => undefined);
    return Promise.race([
      work,
      new Promise<Response>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
  }) as FetchLike & { requests: { method: string; path: string }[] };
  fn.requests = requests;
  return fn;
}

export type TempTree = { readonly root: string; cleanup(): Promise<void> };

/** Creates a temp directory holding `files` (path -> text or bytes); returns it and a cleanup. */
export async function makeTree(files: Readonly<Record<string, string | Uint8Array>>): Promise<TempTree & { dist: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "manyforge-sdk-")));
  const dist = join(root, "dist");
  await mkdir(dist);
  for (const [path, content] of Object.entries(files)) {
    const abs = join(dist, path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  return { root, dist, cleanup: () => rm(root, { recursive: true, force: true }) };
}
