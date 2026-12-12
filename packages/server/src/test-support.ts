import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactStore, type ArtifactLimits, type ArtifactStore } from "@manyforge/artifacts";
import { projectSiteLabel } from "@manyforge/gateway";
import { openStorage, type Storage } from "@manyforge/storage";
import { createServer, type Server, type TuningOptions } from "./server";
import { ARTIFACT_UPLOAD_CONTENT_TYPE } from "./upload-format";

export const MGMT = "manage.forge.example";
export const PREVIEW_BASE = "forge-previews.example";
export const SITE_BASE = "forge-sites.example";
export const SECRET = new Uint8Array(32).fill(9);
export const NOW = 1_800_000_000_000;

export const enc = new TextEncoder();

export type Env = {
  readonly server: Server;
  readonly storage: Storage;
  readonly artifacts: ArtifactStore;
  readonly workDir: string;
  readonly storeRoot: string;
  readonly internalErrors: unknown[];
  readonly clock: { now: number };
  readonly adminToken: string;
  cleanup(): Promise<void>;
};

export async function setup(tuning: TuningOptions = {}): Promise<Env> {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-server-")));
  await chmod(workDir, 0o700);
  const storeRoot = join(workDir, "store");
  await mkdir(storeRoot, { mode: 0o700 });
  const limits: ArtifactLimits = tuning.limits ?? {
    maxEntries: 50,
    maxTotalBytes: 100_000,
    maxFileBytes: 50_000,
    maxPathBytes: 200,
  };
  const artifacts = await openArtifactStore({ root: storeRoot, limits });
  const storage = openStorage(":memory:");
  const clock = { now: NOW };
  const internalErrors: unknown[] = [];
  const server = createServer({
    config: { mode: "static-artifact-only", managementHost: MGMT, previewBaseDomain: PREVIEW_BASE, siteBaseDomain: SITE_BASE, previewSecret: SECRET },
    storage,
    artifacts,
    clock: () => clock.now,
    onInternalError: (error) => internalErrors.push(error),
    ...tuning,
    limits,
  });
  const adminToken = server.tokens.createAdminTokenIfNone() as string;
  return {
    server,
    storage,
    artifacts,
    workDir,
    storeRoot,
    internalErrors,
    clock,
    adminToken,
    cleanup: async () => {
      storage.close();
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

export type Reply = { status: number; headers: Headers; text: string; json: any };

export async function call(
  server: Server,
  host: string,
  path: string,
  init: RequestInit & { token?: string; duplex?: "half" } = {},
): Promise<Reply> {
  const { token, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
  const response = await server.fetch(new Request(`http://${host}${path}`, { ...rest, headers }));
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: response.status, headers: response.headers, text, json: parsed };
}

export const api = (server: Server, path: string, token: string | undefined, method = "GET", body?: unknown) =>
  call(server, MGMT, path, {
    method,
    ...(token !== undefined ? { token } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });

export function uploadInit(upload: { body: Uint8Array; contentLength: number }, token?: string): RequestInit & { token?: string } {
  return {
    method: "POST",
    body: upload.body,
    headers: { "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(upload.contentLength) },
    ...(token !== undefined ? { token } : {}),
  };
}

export const siteHost = (projectId: string) => `${projectSiteLabel(projectId)}.${SITE_BASE}`;

export async function createProject(env: Env): Promise<{ id: string; token: string }> {
  const created = await api(env.server, "/v1/projects", env.adminToken, "POST");
  if (created.status !== 201) throw new Error(`create project failed: ${created.text}`);
  return { id: created.json.id, token: created.json.token };
}
