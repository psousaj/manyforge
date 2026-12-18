import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "./server";
import {
  api,
  call,
  createProject,
  enc,
  MGMT,
  NOW,
  PREVIEW_BASE,
  setup,
  siteHost,
  SECRET,
  SITE_BASE,
  uploadInit,
  fakeAuthAdmin,
  type Env,
} from "./test-support";
import { ARTIFACT_UPLOAD_CONTENT_TYPE, encodeArtifactUpload } from "./upload-format";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255, 254, 0]);
const SITE_V1 = {
  "index.html": "<h1>version one</h1>",
  "about/index.html": "<h1>about one</h1>",
  "_astro/app.aaa111.css": "body{color:red}",
  "logo.png": PNG,
};
const SITE_V2 = { ...SITE_V1, "index.html": "<h1>version two</h1>" };
const UNKNOWN_PROJECT = "prj_00000000-0000-4000-8000-000000000000";
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
});

async function upload(projectId: string, token: string, files: Record<string, string | Uint8Array>) {
  const encoded = encodeArtifactUpload(files);
  const reply = await call(env.server, MGMT, `/v1/projects/${projectId}/artifacts`, uploadInit(encoded, token));
  return { reply, digest: encoded.digest };
}

async function preview(projectId: string, token: string, digest: string, ttlSeconds = 600) {
  const reply = await api(env.server, `/v1/projects/${projectId}/previews`, token, "POST", { digest, ttlSeconds });
  expect(reply.status).toBe(201);
  return reply.json as { previewId: string; url: string; accessUrl: string; expiresAt: string };
}

async function stagingEntries(): Promise<string[]> {
  return readdir(join(env.storeRoot, ".staging"));
}

describe("Auth PostgreSQL capacity gate", () => {
  test("enabled auth returns 503 until capacity is verified, then serves normally", async () => {
    const { createServer } = await import("./server");
    let capacity: "pending" | "insufficient" | "ok" = "ok";
    const authCalls: string[] = [];
    const authAdmin = fakeAuthAdmin(env.storage);
    const server = createServer({
      config: {
        mode: "static-artifact-only",
        managementHost: MGMT,
        previewBaseDomain: PREVIEW_BASE,
        siteBaseDomain: SITE_BASE,
        previewSecret: SECRET,
      },
      storage: env.storage,
      artifacts: env.artifacts,
      authCapacityState: () => capacity,
      authAdmin,
      auth: {
        handle: async (projectId) => {
          authCalls.push(projectId);
          const row = authAdmin.store.get(projectId);
          if (row === undefined || !row.enabled || row.state !== "ready") return new Response(null, { status: 404 });
          return new Response("auth-ready", { status: 200 });
        },
      },
    });
    const project = await createProject({ server, adminToken: env.adminToken });
    expect((await api(server, `/v1/projects/${project.id}/auth`, project.token, "PUT", { enabled: true })).status).toBe(200);

    for (const state of ["pending", "insufficient"] as const) {
      capacity = state;
      const response = await call(server, siteHost(project.id), "/api/auth/sign-in/email");
      expect(response.status).toBe(503);
      expect(response.text).toBe("");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(authCalls).toEqual([]);
    }
    const disabled = await createProject({ server, adminToken: env.adminToken });
    capacity = "pending";
    expect((await call(server, siteHost(disabled.id), "/api/auth/sign-in/email")).status).toBe(404);

    capacity = "ok";
    const response = await call(server, siteHost(project.id), "/api/auth/sign-in/email");
    expect(response.status).toBe(200);
    expect(response.text).toBe("auth-ready");
    expect(authCalls).toEqual([disabled.id, project.id]);
  });

  test("foreground auth provisioning cannot bypass pending PostgreSQL capacity", async () => {
    const { createServer } = await import("./server");
    let capacity: "pending" | "insufficient" | "ok" = "pending";
    const authAdmin = fakeAuthAdmin(env.storage);
    const server = createServer({
      config: {
        mode: "static-artifact-only",
        managementHost: MGMT,
        previewBaseDomain: PREVIEW_BASE,
        siteBaseDomain: SITE_BASE,
        previewSecret: SECRET,
      },
      storage: env.storage,
      artifacts: env.artifacts,
      authCapacityState: () => capacity,
      authAdmin,
    });
    const project = await createProject({ server, adminToken: env.adminToken });

    const unavailable = await api(server, `/v1/projects/${project.id}/auth`, project.token, "PUT", { enabled: true });
    expect(unavailable.status).toBe(503);
    expect(unavailable.json.error.code).toBe("auth_unavailable");
    expect(authAdmin.provisionCalls).toEqual([]);
    expect(authAdmin.store.get(project.id)).toBeUndefined();

    capacity = "ok";
    const ready = await api(server, `/v1/projects/${project.id}/auth`, project.token, "PUT", { enabled: true });
    expect(ready.status).toBe(200);
    expect(authAdmin.provisionCalls).toEqual([project.id]);
  });

  test("an unavailable re-enable leaves an existing disabled project disabled, while disable stays available", async () => {
    const { createServer } = await import("./server");
    let capacity: "pending" | "insufficient" | "ok" = "ok";
    const authAdmin = fakeAuthAdmin(env.storage);
    const server = createServer({
      config: {
        mode: "static-artifact-only",
        managementHost: MGMT,
        previewBaseDomain: PREVIEW_BASE,
        siteBaseDomain: SITE_BASE,
        previewSecret: SECRET,
      },
      storage: env.storage,
      artifacts: env.artifacts,
      authCapacityState: () => capacity,
      authAdmin,
    });
    const project = await createProject({ server, adminToken: env.adminToken });
    expect((await api(server, `/v1/projects/${project.id}/auth`, project.token, "PUT", { enabled: true })).status).toBe(200);
    expect((await api(server, `/v1/projects/${project.id}/auth`, project.token, "PUT", { enabled: false })).status).toBe(200);
    const callsBeforeUnavailableEnable = [...authAdmin.provisionCalls];

    capacity = "insufficient";
    const refused = await api(server, `/v1/projects/${project.id}/auth`, project.token, "PUT", { enabled: true });
    expect(refused.status).toBe(503);
    expect(refused.json.error.code).toBe("auth_unavailable");
    expect(authAdmin.store.get(project.id)?.enabled).toBe(false);
    expect(authAdmin.provisionCalls).toEqual(callsBeforeUnavailableEnable);

    const disabled = await api(server, `/v1/projects/${project.id}/auth`, project.token, "PUT", { enabled: false });
    expect(disabled.status).toBe(200);
    expect(authAdmin.store.get(project.id)?.enabled).toBe(false);
  });
});

describe("agent journey", () => {
  test("project -> upload -> preview -> publish -> second release -> rollback", async () => {
    // 1. admin creates a project and receives a project token once.
    const created = await api(env.server, "/v1/projects", env.adminToken, "POST");
    expect(created.status).toBe(201);
    const { id, token } = created.json as { id: string; token: string };
    expect(id).toMatch(/^prj_[0-9a-f-]{36}$/);
    expect(token).toMatch(/^mfk_[A-Za-z0-9_-]{43}$/);
    expect(created.json.siteUrl).toBe(`https://${created.json.siteShortId}.${SITE_BASE}/`);
    expect(created.json.siteShortId).toMatch(/^s-[a-z0-9]{12}$/);
    expect(created.json.siteSlug).toBeNull();
    expect(created.json.siteUrls).toEqual([`https://${created.json.siteShortId}.${SITE_BASE}/`, `https://${siteHost(id)}/`]);
    expect(created.headers.get("cache-control")).toBe("no-store");
    // The plaintext token is not in the database.
    expect(JSON.stringify(env.storage.sqlite.query("SELECT * FROM api_tokens").all())).not.toContain(token);

    // 2. the project token uploads an artifact; a repeat is idempotent.
    const first = await upload(id, token, SITE_V1);
    expect(first.reply.status).toBe(201);
    expect(first.reply.json).toEqual({
      digest: first.digest,
      created: true,
      fileCount: 4,
      totalBytes: Object.values(SITE_V1).reduce((n, v) => n + (typeof v === "string" ? enc.encode(v).length : v.length), 0),
      runtime: null,
    });
    const again = await upload(id, token, SITE_V1);
    expect(again.reply.status).toBe(200);
    expect(again.reply.json.created).toBe(false);
    expect(await stagingEntries()).toEqual([]);

    // 3. preview, then fetch it through the preview host with the access token.
    const p1 = await preview(id, token, first.digest);
    expect(p1.url).toBe(`https://${p1.previewId}.preview.${PREVIEW_BASE}/`);
    expect(p1.expiresAt).toBe(new Date(NOW + 600_000).toISOString());
    const accessUrl = new URL(p1.accessUrl);
    const previewHost = accessUrl.host;
    expect(previewHost).toBe(`${p1.previewId}.preview.${PREVIEW_BASE}`);
    const exchange = await call(env.server, previewHost, `${accessUrl.pathname}${accessUrl.search}`);
    expect(exchange.status).toBe(303);
    expect(exchange.headers.get("location")).toBe("/");
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    const viaPreview = await call(env.server, previewHost, "/", { headers: { cookie } });
    expect(viaPreview.status).toBe(200);
    expect(viaPreview.text).toBe("<h1>version one</h1>");
    // Without the cookie or token the preview is indistinguishable from a missing one.
    expect((await call(env.server, previewHost, "/")).status).toBe(404);

    // 4. publish exactly that digest; production serves the same bytes.
    expect((await call(env.server, siteHost(id), "/")).status).toBe(404);
    const published = await api(env.server, `/v1/projects/${id}/publish`, token, "POST", {
      digest: first.digest,
      expectedCurrentDigest: null,
    });
    expect(published.status).toBe(200);
    expect(published.json).toMatchObject({ digest: first.digest, seq: 1, changed: true, siteUrl: created.json.siteUrl });
    const live1 = await call(env.server, siteHost(id), "/");
    expect(live1.status).toBe(200);
    expect(live1.text).toBe(viaPreview.text);
    const css = await call(env.server, siteHost(id), "/_astro/app.aaa111.css");
    expect(css.text).toBe("body{color:red}");
    expect(css.headers.get("set-cookie")).toBeNull();

    // 5. second artifact: upload, preview, publish with the right expectation.
    const second = await upload(id, token, SITE_V2);
    expect(second.reply.status).toBe(201);
    expect(second.digest).not.toBe(first.digest);
    await preview(id, token, second.digest);
    const published2 = await api(env.server, `/v1/projects/${id}/publish`, token, "POST", {
      digest: second.digest,
      expectedCurrentDigest: first.digest,
    });
    expect(published2.status).toBe(200);
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>version two</h1>");
    // Unchanged files are byte-identical across releases.
    expect((await call(env.server, siteHost(id), "/about/")).text).toBe("<h1>about one</h1>");

    // 6. rollback restores the first release without re-uploading anything.
    const rolled = await api(env.server, `/v1/projects/${id}/rollback`, token, "POST", {
      toDigest: first.digest,
      expectedCurrentDigest: second.digest,
    });
    expect(rolled.status).toBe(200);
    expect(rolled.json).toMatchObject({ digest: first.digest, seq: 3, changed: true });
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>version one</h1>");

    // 7. releases shows the current pointer and newest-first history.
    const releases = await api(env.server, `/v1/projects/${id}/releases`, token);
    expect(releases.status).toBe(200);
    expect(releases.json.current).toEqual({ digest: first.digest, seq: 3, at: new Date(NOW).toISOString() });
    expect(releases.json.history.map((h: any) => [h.seq, h.action, h.digest, h.previousDigest])).toEqual([
      [3, "rollback", first.digest, second.digest],
      [2, "publish", second.digest, first.digest],
      [1, "publish", first.digest, null],
    ]);
    const page = await api(env.server, `/v1/projects/${id}/releases?limit=1&beforeSeq=3`, token);
    expect(page.json.history.map((h: any) => h.seq)).toEqual([2]);
    expect((await api(env.server, `/v1/projects/${id}/releases?limit=0`, token)).status).toBe(400);
  });

  test("an admin token can operate on any existing project", async () => {
    const { id, token } = await createProject(env);
    const { reply, digest } = await upload(id, env.adminToken, SITE_V1);
    expect(reply.status).toBe(201);
    expect((await api(env.server, `/v1/projects/${id}/releases`, env.adminToken)).status).toBe(200);
    expect((await api(env.server, `/v1/projects/${UNKNOWN_PROJECT}/releases`, env.adminToken)).status).toBe(404);
    expect(digest).toHaveLength(64);
    void token;
  });

  test("deleting a preview ends access and un-approves an unpublished digest", async () => {
    const { id, token } = await createProject(env);
    const { digest } = await upload(id, token, SITE_V1);
    const p = await preview(id, token, digest);
    const u = new URL(p.accessUrl);
    const gone = await api(env.server, `/v1/projects/${id}/previews/${p.previewId}`, token, "DELETE");
    expect(gone.status).toBe(204);
    expect(gone.text).toBe("");
    expect((await call(env.server, u.host, `${u.pathname}${u.search}`)).status).toBe(404);
    expect((await api(env.server, `/v1/projects/${id}/previews/${p.previewId}`, token, "DELETE")).status).toBe(404);
    const publish = await api(env.server, `/v1/projects/${id}/publish`, token, "POST", {
      digest,
      expectedCurrentDigest: null,
    });
    expect(publish.status).toBe(409);
    expect(publish.json.error.code).toBe("digest_not_publishable");
  });

  test("preview expiry follows the clock", async () => {
    const { id, token } = await createProject(env);
    const { digest } = await upload(id, token, SITE_V1);
    const p = await preview(id, token, digest, 60);
    const u = new URL(p.accessUrl);
    expect((await call(env.server, u.host, `${u.pathname}${u.search}`)).status).toBe(303);
    env.clock.now += 61_000;
    expect((await call(env.server, u.host, `${u.pathname}${u.search}`)).status).toBe(404);
  });
});

describe("revoking approval", () => {
  test("an expired preview can still be deleted, and its digest is then not publishable", async () => {
    const { id, token } = await createProject(env);
    const { digest } = await upload(id, token, SITE_V1);
    const p = await preview(id, token, digest, 60);
    env.clock.now += 61_000;
    // Expired: the URL is dead, but the preview still counts as approval of the digest.
    const u = new URL(p.accessUrl);
    expect((await call(env.server, u.host, `${u.pathname}${u.search}`)).status).toBe(404);
    const gone = await api(env.server, `/v1/projects/${id}/previews/${p.previewId}`, token, "DELETE");
    expect(gone.status).toBe(204);
    const publish = await api(env.server, `/v1/projects/${id}/publish`, token, "POST", {
      digest,
      expectedCurrentDigest: null,
    });
    expect(publish.status).toBe(409);
    expect(publish.json.error.code).toBe("digest_not_publishable");
    // Deleting twice is a 404, like any unknown preview.
    expect((await api(env.server, `/v1/projects/${id}/previews/${p.previewId}`, token, "DELETE")).status).toBe(404);
  });

  test("deleting a preview under the wrong project is a 404 and leaves the preview alive", async () => {
    const a = await createProject(env);
    const b = await createProject(env);
    const { digest } = await upload(a.id, a.token, SITE_V1);
    const p = await preview(a.id, a.token, digest);
    const u = new URL(p.accessUrl);
    // B's token on A's path, and an admin token naming the wrong project in the path.
    for (const [path, token] of [
      [`/v1/projects/${a.id}/previews/${p.previewId}`, b.token],
      [`/v1/projects/${b.id}/previews/${p.previewId}`, b.token],
      [`/v1/projects/${b.id}/previews/${p.previewId}`, env.adminToken],
    ] as const) {
      const reply = await api(env.server, path, token, "DELETE");
      expect(reply.status).toBe(404);
    }
    expect((await call(env.server, u.host, `${u.pathname}${u.search}`)).status).toBe(303);
    expect((await api(env.server, `/v1/projects/${a.id}/previews/${p.previewId}`, a.token, "DELETE")).status).toBe(204);
  });

  test("project B cannot use project A's artifact digest", async () => {
    const a = await createProject(env);
    const b = await createProject(env);
    const { digest } = await upload(a.id, a.token, SITE_V1);
    for (const [tail, body] of [
      ["previews", { digest, ttlSeconds: 60 }],
      ["publish", { digest, expectedCurrentDigest: null }],
      ["rollback", { toDigest: digest, expectedCurrentDigest: null }],
    ] as const) {
      const reply = await api(env.server, `/v1/projects/${b.id}/${tail}`, b.token, "POST", body);
      expect(reply.status).toBe(404);
      expect(reply.json.error.code).toBe("artifact_not_found");
    }
    expect((await api(env.server, `/v1/projects/${b.id}/releases`, b.token)).json.current).toBeNull();
  });
});

describe("disabled mode", () => {
  test("keeps serving, rollback and listing, and refuses new artifacts, previews and publishes", async () => {
    const { id, token } = await createProject(env);
    const v1 = await upload(id, token, SITE_V1);
    const v2 = await upload(id, token, SITE_V2);
    const p1 = await preview(id, token, v1.digest);
    await preview(id, token, v2.digest);
    for (const [digest, expected] of [
      [v1.digest, null],
      [v2.digest, v1.digest],
    ] as const) {
      const published = await api(env.server, `/v1/projects/${id}/publish`, token, "POST", {
        digest,
        expectedCurrentDigest: expected,
      });
      expect(published.status).toBe(200);
    }

    // Same database and artifact store, started in the disabled mode.
    const disabled = createServer({
      config: {
        mode: "disabled",
        managementHost: MGMT,
        previewBaseDomain: PREVIEW_BASE,
        siteBaseDomain: SITE_BASE,
        previewSecret: SECRET,
      },
      storage: env.storage,
      artifacts: env.artifacts,
      clock: () => env.clock.now,
      onInternalError: (error) => env.internalErrors.push(error),
      limits: { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 },
    });

    // Gateways keep serving: production and the still-valid preview.
    expect((await call(disabled, siteHost(id), "/")).text).toBe("<h1>version two</h1>");
    const u = new URL(p1.accessUrl);
    const exchange = await call(disabled, u.host, `${u.pathname}${u.search}`);
    expect(exchange.status).toBe(303);
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    expect((await call(disabled, u.host, "/", { headers: { cookie } })).text).toBe("<h1>version one</h1>");

    // New artifacts, previews and publishes are refused with a typed 503, after authentication.
    const encoded = encodeArtifactUpload({ "index.html": "<h1>new</h1>" });
    const refused = [
      await call(disabled, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded, token)),
      await api(disabled, `/v1/projects/${id}/previews`, token, "POST", { digest: v1.digest, ttlSeconds: 60 }),
      await api(disabled, `/v1/projects/${id}/publish`, token, "POST", {
        digest: v1.digest,
        expectedCurrentDigest: v2.digest,
      }),
    ];
    for (const reply of refused) {
      expect(reply.status).toBe(503);
      expect(reply.json.error.code).toBe("static_mode_disabled");
    }
    expect((await call(disabled, MGMT, `/v1/projects/${id}/artifacts`, uploadInit(encoded))).status).toBe(401);
    expect(await env.artifacts.lookup(id, encoded.digest)).toBeUndefined();
    expect((await api(disabled, `/v1/projects/${id}/releases`, token)).json.current.digest).toBe(v2.digest);

    // Rollback, listing and preview deletion keep working; pointers and history are untouched.
    const rolled = await api(disabled, `/v1/projects/${id}/rollback`, token, "POST", {
      toDigest: v1.digest,
      expectedCurrentDigest: v2.digest,
    });
    expect(rolled.status).toBe(200);
    expect((await call(disabled, siteHost(id), "/")).text).toBe("<h1>version one</h1>");
    const listing = await api(disabled, `/v1/projects/${id}/releases`, token);
    expect(listing.json.history.map((h: any) => h.action)).toEqual(["rollback", "publish", "publish"]);
    expect((await api(disabled, `/v1/projects/${id}/previews/${p1.previewId}`, token, "DELETE")).status).toBe(204);
  });
});

describe("forwarded headers", () => {
  test("X-Forwarded-Host and X-Forwarded-Proto never influence routing or generated URLs", async () => {
    // A forwarded management host does not reach the API from an unknown host.
    const spoofed = await call(env.server, "attacker.example", "/v1/projects", {
      method: "POST",
      token: env.adminToken,
      headers: { "x-forwarded-host": MGMT, "x-forwarded-proto": "https" },
    });
    expect(spoofed.status).toBe(404);
    expect(spoofed.text).toBe("");

    // The real host still decides, and URLs come from configuration, not from the headers.
    const headers = { "x-forwarded-host": "attacker.example", "x-forwarded-proto": "http" };
    const created = await call(env.server, MGMT, "/v1/projects", { method: "POST", token: env.adminToken, headers });
    expect(created.status).toBe(201);
    const { id, token } = created.json as { id: string; token: string };
    expect(created.json.siteUrl).toBe(`https://${created.json.siteShortId}.${SITE_BASE}/`);
    expect(created.json.siteShortId).toMatch(/^s-[a-z0-9]{12}$/);
    expect(created.json.siteSlug).toBeNull();
    expect(created.json.siteUrls).toEqual([`https://${created.json.siteShortId}.${SITE_BASE}/`, `https://${siteHost(id)}/`]);
    const encoded = encodeArtifactUpload(SITE_V1);
    const up = await call(env.server, MGMT, `/v1/projects/${id}/artifacts`, {
      ...uploadInit(encoded, token),
      headers: {
        "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE,
        "content-length": String(encoded.contentLength),
        ...headers,
      },
    });
    expect(up.status).toBe(201);
    const pv = await call(env.server, MGMT, `/v1/projects/${id}/previews`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ digest: encoded.digest, ttlSeconds: 60 }),
    });
    expect(pv.json.url).toBe(`https://${pv.json.previewId}.preview.${PREVIEW_BASE}/`);
    expect(pv.json.accessUrl.startsWith(pv.json.url)).toBe(true);

    // A forwarded site or preview host does not route on the management host or vice versa.
    const onMgmt = await call(env.server, MGMT, "/", { headers: { "x-forwarded-host": siteHost(id) } });
    expect(onMgmt.json.error.code).toBe("not_found");
    const onSite = await call(env.server, siteHost(id), "/v1/projects", {
      method: "POST",
      token: env.adminToken,
      headers: { "x-forwarded-host": MGMT },
    });
    expect(onSite.status).toBe(405);
  });
});

describe("auth paths without ManyForge Auth", () => {
  test("/api/auth/* is an empty 404 on site and preview hosts even when the artifact has files there", async () => {
    const { id, token } = await createProject(env);
    const files = { "index.html": "<h1>home</h1>", "api/auth/sign-in/email": "ARTIFACT", "api/auth/get-session": "ARTIFACT" };
    const { digest } = await upload(id, token, files);
    const p = await preview(id, token, digest);
    const published = await api(env.server, `/v1/projects/${id}/publish`, token, "POST", { digest, expectedCurrentDigest: null });
    expect(published.status).toBe(200);

    for (const path of ["/api/auth/sign-in/email", "/api/auth/get-session", "/api/auth/mf/config", "/api/auth"]) {
      for (const method of ["GET", "POST"]) {
        const live = await call(env.server, siteHost(id), path, { method });
        expect(live.status).toBe(404);
        expect(live.text).toBe("");
      }
    }
    const accessUrl = new URL(p.accessUrl);
    const exchange = await call(env.server, accessUrl.host, `${accessUrl.pathname}${accessUrl.search}`);
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    const viaPreview = await call(env.server, accessUrl.host, "/api/auth/get-session", { headers: { cookie } });
    expect(viaPreview.status).toBe(404);
    expect(viaPreview.text).toBe("");
    // The rest of the site is unaffected.
    expect((await call(env.server, siteHost(id), "/")).text).toBe("<h1>home</h1>");
    // The management host has no such routes either.
    expect((await call(env.server, MGMT, "/api/auth/get-session")).json.error.code).toBe("not_found");
  });
});

describe("authentication and authorization", () => {
  const routes = (id: string, previewId = "0".repeat(32)): [string, string][] => [
    ["POST", "/v1/projects"],
    ["POST", `/v1/projects/${id}/artifacts`],
    ["POST", `/v1/projects/${id}/previews`],
    ["DELETE", `/v1/projects/${id}/previews/${previewId}`],
    ["POST", `/v1/projects/${id}/publish`],
    ["POST", `/v1/projects/${id}/rollback`],
    ["GET", `/v1/projects/${id}/releases`],
    ["POST", `/v1/projects/${id}/sources`],
  ];

  test("a missing, malformed or unknown token is 401 on every route, even for unknown projects", async () => {
    const { id } = await createProject(env);
    const bad = [undefined, "", "mfk_short", `mfk_${"A".repeat(43)}`, "Basic abc"];
    for (const [method, path] of [...routes(id), ...routes(UNKNOWN_PROJECT)]) {
      for (const token of bad) {
        const headers: Record<string, string> = {};
        if (token === "Basic abc") headers.authorization = token;
        const reply = await call(env.server, MGMT, path, {
          method,
          headers,
          ...(token !== undefined && token !== "Basic abc" ? { token } : {}),
        });
        expect(reply.status).toBe(401);
        expect(reply.json.error.code).toBe("unauthorized");
        expect(reply.headers.get("www-authenticate")).toContain("Bearer");
      }
    }
  });

  test("a project token cannot touch another project; foreign and unknown are indistinguishable", async () => {
    const a = await createProject(env);
    const b = await createProject(env);
    const artifactA = await upload(a.id, a.token, SITE_V1);
    const p = await preview(a.id, a.token, artifactA.digest);
    const body = { digest: artifactA.digest, expectedCurrentDigest: null, toDigest: artifactA.digest, ttlSeconds: 60 };
    const attempts: [string, string, unknown?][] = [
      ["GET", "releases"],
      ["POST", "previews", { digest: artifactA.digest, ttlSeconds: 60 }],
      ["DELETE", `previews/${p.previewId}`],
      ["POST", "publish", { digest: artifactA.digest, expectedCurrentDigest: null }],
      ["POST", "publish", { digest: artifactA.digest, expectedCurrentDigest: null, direct: true }],
      ["POST", "rollback", { toDigest: artifactA.digest, expectedCurrentDigest: null }],
      ["POST", "sources"],
    ];
    void body;
    for (const [method, tail, payload] of attempts) {
      const foreign = await api(env.server, `/v1/projects/${a.id}/${tail}`, b.token, method, payload);
      const unknown = await api(env.server, `/v1/projects/${UNKNOWN_PROJECT}/${tail}`, b.token, method, payload);
      expect(foreign.status).toBe(404);
      expect(foreign.text).toBe(unknown.text);
      expect(foreign.json.error.code).toBe("project_not_found");
    }
    const encoded = encodeArtifactUpload(SITE_V2);
    const foreignUpload = await call(env.server, MGMT, `/v1/projects/${a.id}/artifacts`, uploadInit(encoded, b.token));
    const unknownUpload = await call(env.server, MGMT, `/v1/projects/${UNKNOWN_PROJECT}/artifacts`, uploadInit(encoded, b.token));
    expect(foreignUpload.status).toBe(404);
    expect(foreignUpload.text).toBe(unknownUpload.text);
    // Nothing leaked into the foreign project: A has no second artifact and no release.
    expect((await api(env.server, `/v1/projects/${a.id}/releases`, a.token)).json.current).toBeNull();
    expect(
      (await api(env.server, `/v1/projects/${a.id}/publish`, a.token, "POST", { digest: encoded.digest, expectedCurrentDigest: null })).status,
    ).toBe(404);
    expect(
      (await api(env.server, `/v1/projects/${a.id}/publish`, a.token, "POST", { digest: encoded.digest, expectedCurrentDigest: null, direct: true })).status,
    ).toBe(404);
    expect((await api(env.server, `/v1/projects/${a.id}/releases`, a.token)).json.current).toBeNull();
    // Malformed ids are the same 404.
    expect((await api(env.server, `/v1/projects/${"x".repeat(80)}/releases`, b.token)).status).toBe(404);
  });

  test("only an admin token may create projects", async () => {
    const { token } = await createProject(env);
    const reply = await api(env.server, "/v1/projects", token, "POST");
    expect(reply.status).toBe(403);
    expect(reply.json.error.code).toBe("forbidden");
  });

  test("a revoked token stops working", async () => {
    const { id, token } = await createProject(env);
    env.storage.sqlite.query("UPDATE api_tokens SET revoked_at = ? WHERE project_id = ?").run(NOW, id);
    expect((await api(env.server, `/v1/projects/${id}/releases`, token)).status).toBe(401);
  });
});

describe("uploads", () => {
  let project: { id: string; token: string };
  beforeEach(async () => {
    project = await createProject(env);
  });
  const url = () => `/v1/projects/${project.id}/artifacts`;

  function framed(manifest: unknown, files: Uint8Array[], extra = 0) {
    const json = enc.encode(JSON.stringify(manifest));
    const total = files.reduce((n, f) => n + f.length, 0);
    const body = new Uint8Array(4 + json.length + total + extra);
    new DataView(body.buffer).setUint32(0, json.length, false);
    body.set(json, 4);
    let at = 4 + json.length;
    for (const f of files) {
      body.set(f, at);
      at += f.length;
    }
    return body;
  }
  const entry = (path: string, data: Uint8Array) => ({ path, size: data.length, sha256: sha(data) });
  const send = (body: Uint8Array | ReadableStream<Uint8Array>, contentLength: number, extra: Record<string, string> = {}) =>
    call(env.server, MGMT, url(), {
      method: "POST",
      token: project.token,
      body: body,
      headers: { "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(contentLength), ...extra },
      duplex: "half",
    });
  const files = [enc.encode("<h1>a</h1>"), enc.encode("hello")];
  const paths = ["a.html", "b.txt"];
  const goodManifest = () => ({ version: 1, entries: paths.map((p, i) => entry(p, files[i] as Uint8Array)) });

  test("accepts a hand-framed upload and a zero-byte file", async () => {
    const empty = new Uint8Array(0);
    const manifest = { version: 1, entries: [entry("a.html", files[0] as Uint8Array), entry("empty.txt", empty)] };
    const body = framed(manifest, [files[0] as Uint8Array, empty]);
    expect((await send(body, body.length)).status).toBe(201);
  });

  test("rejects a digest mismatch and leaves nothing behind", async () => {
    const manifest = goodManifest();
    manifest.entries[1] = { ...(manifest.entries[1] as any), sha256: sha("something else") };
    const body = framed(manifest, files);
    const reply = await send(body, body.length);
    expect(reply.status).toBe(422);
    expect(reply.json.error).toMatchObject({ code: "artifact_invalid", details: { reason: "digest-mismatch" } });
    expect(await stagingEntries()).toEqual([]);
    expect(await readdir(join(env.storeRoot, "artifacts"))).toEqual([]);
  });

  test("rejects invalid manifests: traversal, duplicates, unknown version, bad JSON, empty", async () => {
    const data = files[0] as Uint8Array;
    const cases: [unknown, string][] = [
      [{ version: 1, entries: [entry("../etc/passwd", data)] }, "invalid-path"],
      [{ version: 1, entries: [entry("a", data), entry("a", data)] }, "duplicate-path"],
      [{ version: 2, entries: [entry("a", data)] }, "unsupported-version"],
      [{ version: 1, entries: [] }, "empty-manifest"],
    ];
    for (const [manifest, reason] of cases) {
      const body = framed(manifest, [data]);
      const reply = await send(body, body.length);
      expect(reply.status).toBe(422);
      expect(reply.json.error).toMatchObject({ code: "invalid_manifest", details: { reason } });
    }
    const junk = enc.encode("{not json");
    const bad = new Uint8Array(4 + junk.length);
    new DataView(bad.buffer).setUint32(0, junk.length, false);
    bad.set(junk, 4);
    expect((await send(bad, bad.length)).json.error.code).toBe("invalid_json");
    const zeroLength = new Uint8Array([0, 0, 0, 0, 1]);
    expect((await send(zeroLength, 5)).json.error.code).toBe("invalid_upload");
    expect(await stagingEntries()).toEqual([]);
  });

  test("enforces size limits before reading the body", async () => {
    // The declared length alone exceeds the transport cap: refused without touching the stream.
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const huge = await send(stream, env.server.maxRequestBodyBytes + 1);
    expect(huge.status).toBe(413);
    expect(huge.json.error.code).toBe("payload_too_large");
    expect(pulled).toBe(false);

    // A manifest whose declared total exceeds the admission limit.
    const big = encodeArtifactUpload({ "big.bin": new Uint8Array(100_001) });
    const reply = await call(env.server, MGMT, url(), uploadInit(big, project.token));
    expect(reply.status).toBe(413);
    expect(reply.json.error).toMatchObject({ code: "artifact_too_large", details: { reason: "file-too-large" } });
    const total = encodeArtifactUpload({
      a: new Uint8Array(40_000),
      b: new Uint8Array(40_000).fill(1),
      c: new Uint8Array(40_000).fill(2),
    });
    const totalReply = await call(env.server, MGMT, url(), uploadInit(total, project.token));
    expect(totalReply.json.error.details.reason).toBe("total-too-large");
    const many = encodeArtifactUpload(Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`f${i}`, "x"])));
    expect((await call(env.server, MGMT, url(), uploadInit(many, project.token))).json.error.details.reason).toBe(
      "too-many-entries",
    );
  });

  test("requires the exact Content-Type and a consistent Content-Length", async () => {
    const body = framed(goodManifest(), files);
    const wrongType = await call(env.server, MGMT, url(), {
      method: "POST",
      token: project.token,
      body: body,
      headers: { "content-type": "application/zip", "content-length": String(body.length) },
    });
    expect(wrongType.status).toBe(415);
    const noLength = await call(env.server, MGMT, url(), {
      method: "POST",
      token: project.token,
      body: new ReadableStream({ start: (c) => (c.enqueue(body), c.close()) }),
      headers: { "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE },
      duplex: "half",
    } as RequestInit);
    expect(noLength.status).toBe(411);
    // Declared length longer or shorter than the framed content.
    expect((await send(body, body.length + 3)).json.error.code).toBe("length_mismatch");
    expect((await send(body, body.length - 1)).json.error.code).toBe("length_mismatch");
    expect((await send(body, 0)).json.error.code).toBe("invalid_upload");
    expect((await send(body, body.length, { "content-length": "12abc" })).status).toBe(400);
  });

  test("rejects bytes beyond the declared files before anything is published", async () => {
    // Honest Content-Length, but the stream carries extra bytes: the store never publishes.
    const exact = framed(goodManifest(), files);
    const withExtra = framed(goodManifest(), files, 4);
    const reply = await send(
      new ReadableStream({ start: (c) => (c.enqueue(withExtra), c.close()) }),
      exact.length,
    );
    expect(reply.status).toBe(400);
    expect(reply.json.error.code).toBe("trailing_bytes");
    expect(await readdir(join(env.storeRoot, "artifacts"))).toEqual([]);
    expect(await stagingEntries()).toEqual([]);
    // The file-not-in-manifest case cannot be expressed in this framing: files are positional.
  });

  test("rejects a body that ends before the declared content", async () => {
    const body = framed(goodManifest(), files);
    const reply = await send(
      new ReadableStream({ start: (c) => (c.enqueue(body.subarray(0, body.length - 3)), c.close()) }),
      body.length,
    );
    expect(reply.status).toBe(400);
    expect(reply.json.error.code).toBe("truncated_body");
    expect(await stagingEntries()).toEqual([]);
  });

  test("a client disconnect is upload_aborted, and the slot and staging are released", async () => {
    await env.cleanup();
    env = await setup({ uploadTimeoutMs: 10_000, maxConcurrentUploadsPerProject: 1 });
    project = await createProject(env);
    const body = framed(goodManifest(), files);
    const stalled = () =>
      new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(body.subarray(0, body.length - 5)),
        pull: () => new Promise<void>(() => undefined),
      });
    const client = new AbortController();
    const first = call(env.server, MGMT, url(), {
      method: "POST",
      token: project.token,
      body: stalled(),
      signal: client.signal,
      headers: { "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, "content-length": String(body.length) },
      duplex: "half",
    });
    await Bun.sleep(40);
    expect((await send(body, body.length)).status).toBe(429);
    const started = Date.now();
    client.abort();
    const aborted = await first;
    expect(Date.now() - started).toBeLessThan(2000); // not the 10 s deadline
    expect(aborted.status).toBe(400);
    expect(aborted.json.error.code).toBe("upload_aborted");
    expect(await stagingEntries()).toEqual([]);
    // The slot is free again, including after other failing uploads on this project.
    const bad = goodManifest();
    bad.entries[0] = { ...(bad.entries[0] as any), sha256: sha("x") };
    const badBody = framed(bad, files);
    for (let i = 0; i < 3; i++) expect((await send(badBody, badBody.length)).status).toBe(422);
    expect((await send(body, body.length)).status).toBe(201);
  });

  test("an upload that stops sending expires, frees its slot and cleans staging", async () => {
    await env.cleanup();
    env = await setup({ uploadTimeoutMs: 150, maxConcurrentUploadsPerProject: 1 });
    project = await createProject(env);
    const body = framed(goodManifest(), files);
    const stalled = () =>
      new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(body.subarray(0, body.length - 5)),
        pull: () => new Promise<void>(() => undefined),
      });
    const first = send(stalled(), body.length);
    await Bun.sleep(40);
    // The slot is held while the first upload is in flight.
    const second = await send(body, body.length);
    expect(second.status).toBe(429);
    expect(second.json.error.code).toBe("too_many_uploads");
    expect(second.headers.get("retry-after")).toBe("5");
    // A different project is not affected by this project's limit.
    const other = await createProject(env);
    const otherUpload = encodeArtifactUpload(SITE_V1);
    expect((await call(env.server, MGMT, `/v1/projects/${other.id}/artifacts`, uploadInit(otherUpload, other.token))).status).toBe(201);

    const expired = await first;
    expect(expired.status).toBe(408);
    expect(expired.json.error.code).toBe("upload_timeout");
    expect(await stagingEntries()).toEqual([]);
    // The slot is free again.
    expect((await send(body, body.length)).status).toBe(201);
  });
});

describe("previews, publish and rollback errors", () => {
  let project: { id: string; token: string };
  let digestA: string;
  let digestB: string;
  beforeEach(async () => {
    project = await createProject(env);
    digestA = (await upload(project.id, project.token, SITE_V1)).digest;
    digestB = (await upload(project.id, project.token, SITE_V2)).digest;
  });
  const post = (tail: string, body: unknown) => api(env.server, `/v1/projects/${project.id}/${tail}`, project.token, "POST", body);

  test("preview request validation", async () => {
    expect((await post("previews", { digest: digestA, ttlSeconds: 0 })).status).toBe(400);
    expect((await post("previews", { digest: digestA, ttlSeconds: 604_801 })).status).toBe(400);
    expect((await post("previews", { digest: digestA, ttlSeconds: 1.5 })).status).toBe(400);
    expect((await post("previews", { digest: digestA })).status).toBe(400);
    expect((await post("previews", { digest: "abc", ttlSeconds: 60 })).status).toBe(400);
    expect((await post("previews", { digest: digestA, ttlSeconds: 60, extra: 1 })).status).toBe(400);
    expect((await post("previews", [])).status).toBe(400);
    const missing = await post("previews", { digest: "0".repeat(64), ttlSeconds: 60 });
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe("artifact_not_found");
    const notJson = await call(env.server, MGMT, `/v1/projects/${project.id}/previews`, {
      method: "POST",
      token: project.token,
      body: "{",
      headers: { "content-type": "application/json" },
    });
    expect(notJson.json.error.code).toBe("invalid_json");
    const wrongType = await call(env.server, MGMT, `/v1/projects/${project.id}/previews`, {
      method: "POST",
      token: project.token,
      body: "{}",
      headers: { "content-type": "text/plain" },
    });
    expect(wrongType.status).toBe(415);
    for (const bad of ["12abc", "-1", "1e3", "0x10", "1.5"]) {
      const reply = await call(env.server, MGMT, `/v1/projects/${project.id}/previews`, {
        method: "POST",
        token: project.token,
        body: JSON.stringify({ digest: digestA, ttlSeconds: 60 }),
        headers: { "content-type": "application/json", "content-length": bad },
      });
      expect(reply.status).toBe(400);
      expect(reply.json.error.code).toBe("invalid_request");
    }
    const nonNumeric = await call(env.server, MGMT, `/v1/projects/${project.id}/previews`, {
      method: "POST",
      token: project.token,
      body: "{}",
      headers: { "content-type": "application/json", "content-length": "12abc" },
    });
    expect(nonNumeric.status).toBe(400);
    expect(nonNumeric.json.error.code).toBe("invalid_request");
    const big = await call(env.server, MGMT, `/v1/projects/${project.id}/previews`, {
      method: "POST",
      token: project.token,
      body: JSON.stringify({ digest: digestA, ttlSeconds: 60, pad: "x".repeat(20_000) }),
      headers: { "content-type": "application/json" },
    });
    expect(big.status).toBe(413);
  });

  test("slug creation returns a reusable access link, reports slug errors, and revocation cuts off the link", async () => {
    const created = await post("previews", { digest: digestA, ttlSeconds: 60, slug: "loja-do-ze" });
    expect(created.status).toBe(201);
    expect(created.json.previewId).toBe("loja-do-ze");
    expect(created.json.url).toBe(`https://loja-do-ze.preview.${PREVIEW_BASE}/`);
    const access = new URL(created.json.accessUrl);
    expect(access.searchParams.get("k")).toMatch(/^[a-z0-9]{10}$/);
    expect((await call(env.server, access.host, access.pathname + access.search)).status).toBe(303);

    const taken = await post("previews", { digest: digestB, ttlSeconds: 60, slug: "loja-do-ze" });
    expect([taken.status, taken.json.error.code]).toEqual([409, "preview_slug_taken"]);
    for (const [slug, status, code] of [
      ["www", 422, "preview_slug_reserved"],
      ["prj-client", 422, "preview_slug_reserved"],
      ["abcdefghijkl", 422, "preview_slug_invalid"],
      ["a--b", 422, "preview_slug_invalid"],
    ] as const) {
      const invalid = await post("previews", { digest: digestB, ttlSeconds: 60, slug });
      expect([invalid.status, invalid.json.error.code]).toEqual([status, code]);
    }

    const revoked = await post(`previews/${created.json.previewId}/revoke-access`, {});
    expect([revoked.status, revoked.json]).toEqual([200, { previewId: "loja-do-ze", revoked: true }]);
    expect((await call(env.server, access.host, access.pathname + access.search)).status).toBe(404);
  });

  test("publishing a digest that was never previewed is refused; an unknown digest is 404", async () => {
    const never = await post("publish", { digest: digestA, expectedCurrentDigest: null });
    expect(never.status).toBe(409);
    expect(never.json.error.code).toBe("digest_not_publishable");
    const unknown = await post("publish", { digest: "1".repeat(64), expectedCurrentDigest: null });
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.code).toBe("artifact_not_found");
    expect((await api(env.server, `/v1/projects/${project.id}/releases`, project.token)).json.current).toBeNull();
  });

  test("direct: true publishes a digest that was never previewed, serves it, and marks the history entry", async () => {
    const reply = await post("publish", { digest: digestA, expectedCurrentDigest: null, direct: true });
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ digest: digestA, seq: 1, changed: true });
    const listing = await api(env.server, `/v1/projects/${project.id}/releases`, project.token);
    expect(listing.json.current.digest).toBe(digestA);
    expect(listing.json.history[0]).toMatchObject({ seq: 1, digest: digestA, action: "publish", source: "direct" });
    expect((await call(env.server, siteHost(project.id), "/")).text).toBe(SITE_V1["index.html"] as string);
    // A normal (previewed) publish afterwards is marked as such, and a rollback to the direct one is allowed.
    await preview(project.id, project.token, digestB);
    expect((await post("publish", { digest: digestB, expectedCurrentDigest: digestA })).status).toBe(200);
    expect((await post("rollback", { toDigest: digestA, expectedCurrentDigest: digestB })).status).toBe(200);
    const history = (await api(env.server, `/v1/projects/${project.id}/releases`, project.token)).json.history;
    expect(history.map((h: any) => [h.action, h.source])).toEqual([["rollback", "preview"], ["publish", "preview"], ["publish", "direct"]]);
  });

  test("direct: false and an omitted flag keep the default: a never previewed digest is 409 digest_not_publishable", async () => {
    for (const body of [{ digest: digestA, expectedCurrentDigest: null, direct: false }, { digest: digestA, expectedCurrentDigest: null }]) {
      const reply = await post("publish", body);
      expect(reply.status).toBe(409);
      expect(reply.json.error.code).toBe("digest_not_publishable");
    }
    expect((await api(env.server, `/v1/projects/${project.id}/releases`, project.token)).json.current).toBeNull();
  });

  test("direct must be a boolean", async () => {
    for (const direct of ["true", 1, null, {}]) {
      const reply = await post("publish", { digest: digestA, expectedCurrentDigest: null, direct });
      expect(reply.status).toBe(400);
      expect(reply.json.error.code).toBe("invalid_request");
    }
    // direct belongs to publish only: rollback keeps refusing unknown fields.
    expect((await post("rollback", { toDigest: digestA, expectedCurrentDigest: null, direct: true })).status).toBe(400);
  });

  test("direct does not widen anything else: unknown digest 404, stale expectation 409, a foreign project's artifact 404", async () => {
    const unknown = await post("publish", { digest: "1".repeat(64), expectedCurrentDigest: null, direct: true });
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.code).toBe("artifact_not_found");
    const stale = await post("publish", { digest: digestA, expectedCurrentDigest: digestB, direct: true });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe("stale_current");
    const other = await createProject(env);
    const foreign = await upload(other.id, other.token, { "index.html": "<h1>theirs</h1>" });
    const theirs = await post("publish", { digest: foreign.digest, expectedCurrentDigest: null, direct: true });
    expect(theirs.status).toBe(404);
    expect(theirs.json.error.code).toBe("artifact_not_found");
    expect((await api(env.server, `/v1/projects/${project.id}/releases`, project.token)).json.current).toBeNull();
    expect((await api(env.server, `/v1/projects/${other.id}/releases`, other.token)).json.current).toBeNull();
  });

  test("an admin token may publish directly; a missing token is 401", async () => {
    const admin = await api(env.server, `/v1/projects/${project.id}/publish`, env.adminToken, "POST", { digest: digestA, expectedCurrentDigest: null, direct: true });
    expect(admin.status).toBe(200);
    const anonymous = await call(env.server, MGMT, `/v1/projects/${project.id}/publish`, { method: "POST", body: JSON.stringify({ digest: digestB, expectedCurrentDigest: digestA, direct: true }), headers: { "content-type": "application/json" } });
    expect(anonymous.status).toBe(401);
  });

  test("expectedCurrentDigest is required and enforced", async () => {
    expect((await post("publish", { digest: digestA })).status).toBe(400);
    expect((await post("publish", { digest: digestA, expectedCurrentDigest: "nope" })).status).toBe(400);
    await preview(project.id, project.token, digestA);
    await preview(project.id, project.token, digestB);
    // Stale: nothing is live yet, but the caller believes B is.
    const stale = await post("publish", { digest: digestA, expectedCurrentDigest: digestB });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({ code: "stale_current", details: { current: null } });
    expect((await post("publish", { digest: digestA, expectedCurrentDigest: null })).status).toBe(200);
    const stale2 = await post("publish", { digest: digestB, expectedCurrentDigest: null });
    expect(stale2.status).toBe(409);
    expect(stale2.json.error.details.current).toBe(digestA);
    expect((await call(env.server, siteHost(project.id), "/")).text).toBe("<h1>version one</h1>");
    // A retried publish of what is already live succeeds without writing.
    const retry = await post("publish", { digest: digestA, expectedCurrentDigest: null });
    expect(retry.status).toBe(200);
    expect(retry.json.changed).toBe(false);
  });

  test("rollback needs a previously published digest and a fresh expectation", async () => {
    await preview(project.id, project.token, digestA);
    await preview(project.id, project.token, digestB);
    await post("publish", { digest: digestA, expectedCurrentDigest: null });
    const unpublished = await post("rollback", { toDigest: digestB, expectedCurrentDigest: digestA });
    expect(unpublished.status).toBe(409);
    expect(unpublished.json.error.code).toBe("digest_not_published");
    await post("publish", { digest: digestB, expectedCurrentDigest: digestA });
    const stale = await post("rollback", { toDigest: digestA, expectedCurrentDigest: digestA });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe("stale_current");
    const missing = await post("rollback", { toDigest: "2".repeat(64), expectedCurrentDigest: digestB });
    expect(missing.status).toBe(404);
    expect((await post("rollback", { toDigest: digestA, expectedCurrentDigest: digestB })).status).toBe(200);
  });

  test("the source-build endpoint answers 501 in static mode", async () => {
    const reply = await post("sources", {});
    expect(reply.status).toBe(501);
    expect(reply.json.error.code).toBe("unsupported_in_static_mode");
  });
});

describe("host routing", () => {
  test("unknown hosts and look-alikes are empty 404s", async () => {
    const { id } = await createProject(env);
    const hosts = [
      "example.com",
      `evil.${MGMT}`,
      `${MGMT}.evil.example`,
      `${MGMT}.`,
      `preview.${PREVIEW_BASE}`,
      `${"a".repeat(32)}.preview.${PREVIEW_BASE}.evil.example`,
      `x.${"a".repeat(32)}.preview.${PREVIEW_BASE}`,
      SITE_BASE,
      `prj-not-a-uuid.${SITE_BASE}`,
      `${siteHost(id)}.evil.example`,
      `sub.${siteHost(id)}`,
    ];
    for (const host of hosts) {
      const reply = await call(env.server, host, "/v1/projects", { method: "POST", token: env.adminToken });
      expect(reply.status).toBe(404);
      expect(reply.text).toBe("");
    }
  });

  test("the management API is reachable only on the management host", async () => {
    const { id, token } = await createProject(env);
    // Same request on site and preview hosts never reaches the API.
    const onSite = await call(env.server, siteHost(id), "/v1/projects", { method: "POST", token: env.adminToken });
    expect(onSite.status).toBe(405);
    expect(onSite.headers.get("allow")).toBe("GET, HEAD");
    const onPreview = await call(env.server, `${"b".repeat(32)}.preview.${PREVIEW_BASE}`, `/v1/projects/${id}/releases`, { token });
    expect(onPreview.status).toBe(404);
    expect(onPreview.text).toBe("");
    // The management host does not serve tenant content and sends JSON errors.
    const root = await call(env.server, MGMT, "/");
    expect(root.status).toBe(404);
    expect(root.json.error.code).toBe("not_found");
    // A port on the management host is accepted, case is ignored.
    expect((await api(env.server, `/v1/projects/${id}/releases`, token)).status).toBe(200);
    expect(
      (await call(env.server, `${MGMT.toUpperCase()}:8443`, `/v1/projects/${id}/releases`, { token })).status,
    ).toBe(200);
  });

  test("a project's site is served only on its own host", async () => {
    const a = await createProject(env);
    const b = await createProject(env);
    const { digest } = await upload(a.id, a.token, SITE_V1);
    await preview(a.id, a.token, digest);
    await api(env.server, `/v1/projects/${a.id}/publish`, a.token, "POST", { digest, expectedCurrentDigest: null });
    expect((await call(env.server, siteHost(a.id), "/")).status).toBe(200);
    expect((await call(env.server, siteHost(b.id), "/")).status).toBe(404);
  });
});
