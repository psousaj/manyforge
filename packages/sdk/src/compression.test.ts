import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { DEFAULT_ARTIFACT_LIMITS } from "@manyforge/artifacts";
import { setup, type Env } from "@manyforge/server/test-support";
import { createClient, ManyForgeApiError, ManyForgeClientError } from "./index";
import { BASE_URL, inProcessFetch, makeTree, type TempTree } from "./test-support";

const MIB = 1024 * 1024;
let env: Env;
let listener: ReturnType<typeof Bun.serve>;
let trees: TempTree[];
let sent: Array<{ encoding: string | null; length: string | null }>;

beforeEach(async () => {
  env = await setup({ limits: DEFAULT_ARTIFACT_LIMITS });
  trees = [];
  sent = [];
  listener = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: env.server.maxRequestBodyBytes,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/artifacts")) {
        sent.push({ encoding: request.headers.get("content-encoding"), length: request.headers.get("content-length") });
      }
      return env.server.fetch(new Request(`${BASE_URL}${url.pathname}${url.search}`, request));
    },
  });
});

afterEach(async () => {
  await listener.stop(true);
  await env.cleanup();
  await Promise.all(trees.map((t) => t.cleanup()));
});

const real = (token: string, options: { compressUploads?: boolean } = {}) =>
  createClient({ baseUrl: `http://127.0.0.1:${listener.port}`, token, ...options });
const project = () => createClient({ baseUrl: BASE_URL, token: env.adminToken, fetch: inProcessFetch(env) }).createProject();

describe("compressed uploads", () => {
  test("a body above 64 MiB goes gzipped over a real connection and commits the same artifact", async () => {
    // Half incompressible, half zeros: many chunks in both directions and a compressed length unlike the framed one.
    const tree = await makeTree({ "random.bin": randomBytes(40 * MIB), "zeros.bin": new Uint8Array(30 * MIB) });
    trees.push(tree);
    const { id, token } = await project();
    const zipped = await real(token).uploadArtifactFromDirectory(id, tree.dist);
    expect(zipped).toMatchObject({ created: true, fileCount: 2, totalBytes: 70 * MIB });
    const plain = await real(token, { compressUploads: false }).uploadArtifactFromDirectory(id, tree.dist);
    expect(plain).toMatchObject({ created: false, digest: zipped.digest });
    expect(sent[0]).toEqual({ encoding: "gzip", length: null });
    expect(sent[1]?.encoding).toBeNull();
    expect(Number(sent[1]?.length)).toBeGreaterThan(70 * MIB);
    expect(env.internalErrors).toEqual([]);
  }, 120_000);

  test("a smaller body is sent as it is, with its Content-Length", async () => {
    const tree = await makeTree({ "index.html": "<h1>small</h1>" });
    trees.push(tree);
    const { id, token } = await project();
    await real(token).uploadArtifactFromDirectory(id, tree.dist);
    expect(sent).toEqual([{ encoding: null, length: expect.any(String) }]);
  });

  test("a changed file is still a typed error, and the source is closed when the server answers early", async () => {
    const size = 33 * MIB; // two of them pass 64 MiB, and each is within the per-file limit
    const sha256 = createHash("sha256").update(new Uint8Array(size)).digest("hex");
    const manifest = { version: 1 as const, entries: ["a.bin", "b.bin"].map((path) => ({ path, size, sha256 })) };
    let open = 0;
    const source = (fill: number) =>
      async function* () {
        open++;
        try {
          for (let at = 0; at < size; at += MIB) yield new Uint8Array(MIB).fill(fill);
        } finally {
          open--;
        }
      };
    const { id, token } = await project();
    const changed = await real(token)
      .uploadArtifact(id, manifest, source(1))
      .catch((error: unknown) => error);
    expect(changed).toBeInstanceOf(ManyForgeClientError);
    expect((changed as ManyForgeClientError).code).toBe("file_changed");
    expect(open).toBe(0);

    const refused = await real(`mfk_${"A".repeat(43)}`)
      .uploadArtifact(id, manifest, source(0))
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ManyForgeApiError);
    expect((refused as ManyForgeApiError).status).toBe(401);
    expect(open).toBe(0);
    env.internalErrors.length = 0; // a body the client abandons can surface on the in-process server
  }, 60_000);
});
