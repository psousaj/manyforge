import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactStore, type ArtifactStore } from "@manyforge/artifacts";
import { DeploymentStore, openStorage, PreviewStore, ReleaseStore, type Storage } from "@manyforge/storage";
import {
  canonicalIp,
  classifyAuthPath,
  createPreviewAccessToken,
  createPreviewGateway,
  createProductionGateway,
  MAX_AUTH_BODY_BYTES,
  projectSiteLabel,
  selectClientIp,
  type AuthRoutes,
  type PeerInfo,
  type PreviewGateway,
  type ProductionGateway,
} from "./index";

const enc = new TextEncoder();
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const SECRET = new Uint8Array(32).fill(7);
const PREVIEW_BASE = "previews.example.com";
const SITE_BASE = "sites.example.com";
const limits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };
const NOW = 1_700_000_000_000;

type Call = { projectId: string; url: string; method: string; headers: Headers; body: string; surface: string | undefined };

let workDir: string;
let artifacts: ArtifactStore;
let storage: Storage;
let previews: PreviewStore;
let releases: ReleaseStore;
let projectId: string;
let calls: Call[];
let reply: () => Response;
let preview: PreviewGateway;
let site: ProductionGateway;
let previewOff: PreviewGateway;
let siteOff: ProductionGateway;

const spy: AuthRoutes = {
  async handle(id, request, options) {
    calls.push({
      projectId: id,
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: await request.text(),
      surface: options?.surface,
    });
    return reply();
  },
};
const peerAt = (address: string | undefined): PeerInfo => ({
  requestIP: () => (address === undefined ? null : { address }),
});

beforeEach(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-auth-route-")));
  const root = join(workDir, "root");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  artifacts = await openArtifactStore({ root, limits });
  storage = openStorage(":memory:");
  previews = new PreviewStore(storage.db, { clock: () => NOW });
  releases = new ReleaseStore(storage.db);
  projectId = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  calls = [];
  reply = () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  const trustedProxies = new Set(["10.0.0.1", "10.0.0.2"]);
  preview = createPreviewGateway({
    baseDomain: PREVIEW_BASE,
    secret: SECRET,
    previews,
    artifacts,
    now: () => NOW,
    auth: spy,
    trustedProxies,
  });
  site = createProductionGateway({ siteBaseDomain: SITE_BASE, releases, artifacts, auth: spy, trustedProxies });
  previewOff = createPreviewGateway({ baseDomain: PREVIEW_BASE, secret: SECRET, previews, artifacts, now: () => NOW });
  siteOff = createProductionGateway({ siteBaseDomain: SITE_BASE, releases, artifacts });
});
afterEach(async () => {
  storage.close();
  await rm(workDir, { recursive: true, force: true });
});

const siteHost = () => `${projectSiteLabel(projectId)}.${SITE_BASE}`;

/** Simulates a server that hands over the request target exactly as sent. */
function raw(url: string, init?: RequestInit): Request {
  const request = new Request("https://placeholder.invalid/", init);
  Object.defineProperty(request, "url", { value: url });
  return request;
}

async function commitArtifact(files: Record<string, string>): Promise<string> {
  const entries = Object.entries(files).map(([path, body]) => ({ path, size: enc.encode(body).length, sha256: sha(body) }));
  const { artifact } = await artifacts.commit({
    projectId,
    manifest: { version: 1, entries },
    files: Object.entries(files).map(([path, body]) => ({ path, chunks: [enc.encode(body)] })),
  });
  return artifact.digest;
}

/** A preview of the project and the host-only cookie it is entered with. */
async function openPreview(files: Record<string, string> = { "index.html": "<h1>x</h1>" }) {
  const digest = await commitArtifact(files);
  const created = previews.create({ projectId, digest, ttlMs: 600_000 });
  if (!created.ok) throw new Error("preview failed");
  const id = created.previewId;
  const exchange = await preview.fetch(
    new Request(`https://${id}.preview.${PREVIEW_BASE}/?mf_token=${createPreviewAccessToken({ secret: SECRET, previewId: id, expiresAt: NOW + 60_000 })}`),
  );
  const cookie = ((exchange.headers.get("set-cookie") as string).split(";")[0] as string).trim();
  return { id, host: `${id}.preview.${PREVIEW_BASE}`, cookie };
}

describe("path reservation", () => {
  test("only /api/auth and /api/auth/... are reserved", () => {
    for (const path of ["/api/auth", "/api/auth/", "/api/auth/sign-in/email", "/api/auth/get-session", "/api/auth/mf/config"]) {
      expect(classifyAuthPath(path)).toBe("auth");
    }
    for (const path of ["/", "/api", "/api/", "/api/authx", "/api/auth-x/y", "/api/authentic", "/Api/Auth", "/x/api/auth", "/api/data/auth"]) {
      expect(classifyAuthPath(path)).toBe("none");
    }
  });

  test("encoded slashes, dot segments, empty segments and encoded spellings of the prefix are invalid", () => {
    for (const path of [
      "/api/auth/%2F",
      "/api/auth/a%2fb",
      "/api/auth/a%5Cb",
      "/api/auth/%00",
      "/api/auth/..",
      "/api/auth/../x",
      "/api/auth/%2e%2e/x",
      "/api/auth/./x",
      "/api/auth//x",
      "/api/auth/a\\b",
      "/api/%61uth/sign-in",
      "/%61pi/auth/x",
      "/api/auth%2Fx".replace("%2F", "%2f"),
    ]) {
      // `/api/auth%2fx` is not the prefix `/api/auth/` and is rejected by the ordinary path parser later.
      const kind = classifyAuthPath(path);
      expect(kind === "invalid" || kind === "none").toBe(true);
    }
    for (const path of ["/api/auth/%2F", "/api/auth/../x", "/api/auth/%2e%2e/x", "/api/auth//x", "/api/%61uth/sign-in", "/%61pi/auth/x"]) {
      expect(classifyAuthPath(path)).toBe("invalid");
    }
  });

  test("on a site host: an invalid reserved path is 400, /api/authx still reaches the artifact", async () => {
    const digest = await commitArtifact({ "index.html": "<h1>x</h1>", "api/authx": "plain", "api/auth/sign-in": "ARTIFACT" });
    previews.create({ projectId, digest, ttlMs: 600_000 });
    releases.publish({ projectId, digest, expectedCurrentDigest: null });
    for (const path of ["/api/auth/%2F", "/api/auth/..", "/api/auth/%2e%2e/x"]) {
      const res = await site.fetch(raw(`https://${siteHost()}${path}`));
      expect(res.status).toBe(400);
    }
    const authx = await site.fetch(new Request(`https://${siteHost()}/api/authx`));
    expect(authx.status).toBe(200);
    expect(await authx.text()).toBe("plain");
    expect(calls).toHaveLength(0);
  });
});

describe("auth off", () => {
  test("site host: an empty 404 even when the artifact contains the file", async () => {
    const digest = await commitArtifact({ "index.html": "<h1>x</h1>", "api/auth/sign-in/email": "ARTIFACT", "api/auth.html": "ARTIFACT" });
    previews.create({ projectId, digest, ttlMs: 600_000 });
    releases.publish({ projectId, digest, expectedCurrentDigest: null });
    for (const path of ["/api/auth", "/api/auth/", "/api/auth/sign-in/email", "/api/auth/anything"]) {
      for (const method of ["GET", "POST"]) {
        const res = await siteOff.fetch(new Request(`https://${siteHost()}${path}`, { method }));
        expect(res.status).toBe(404);
        expect(await res.text()).toBe("");
      }
    }
  });

  test("preview host: an empty 404 even with a valid cookie and a matching artifact file", async () => {
    const { host, cookie } = await openPreview({ "index.html": "<h1>x</h1>", "api/auth/sign-in/email": "ARTIFACT" });
    const res = await previewOff.fetch(new Request(`https://${host}/api/auth/sign-in/email`, { headers: { cookie } }));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  });
});

describe("site host", () => {
  test("forwards to the project of the host; no published release is needed", async () => {
    const res = await site.fetch(new Request(`https://${siteHost()}/api/auth/get-session?x=1`), peerAt("203.0.113.9"));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      projectId,
      url: `https://${siteHost()}/api/auth/get-session?x=1`,
      method: "GET",
      surface: "site",
    });
  });

  test("methods other than GET and POST are 405 and never reach auth", async () => {
    for (const method of ["HEAD", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await site.fetch(new Request(`https://${siteHost()}/api/auth/get-session`, { method }));
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, POST");
    }
    expect(calls).toHaveLength(0);
  });

  test("a project-shaped host of another base domain is not routed", async () => {
    const res = await site.fetch(new Request(`https://${projectSiteLabel(projectId)}.other.example/api/auth/get-session`));
    expect(res.status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe("request rebuild", () => {
  test("strips forwarding headers and the preview cookie, keeps the auth cookie, sets the peer address", async () => {
    await site.fetch(
      new Request(`https://${siteHost()}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "a=1; __Host-mf_preview=SECRETVALUE; __Secure-mf_auth.session_token=tok; b=2",
          forwarded: "for=1.1.1.1;host=evil.example",
          "x-forwarded-for": "198.51.100.1",
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "http",
          "x-forwarded-port": "81",
          "x-real-ip": "198.51.100.2",
          "x-manyforge-client-ip": "198.51.100.3",
          "cf-connecting-ip": "198.51.100.4",
          "true-client-ip": "198.51.100.5",
          "x-original-url": "/evil",
          "x-http-method-override": "DELETE",
          authorization: "Bearer should-not-pass",
          origin: `https://${siteHost()}`,
          "user-agent": "ua/1",
        },
        body: '{"a":1}',
      }),
      peerAt("203.0.113.7"),
    );
    const call = calls[0] as Call;
    expect(call.url).toBe(`https://${siteHost()}/api/auth/sign-in/email`);
    expect(call.method).toBe("POST");
    expect(call.body).toBe('{"a":1}');
    const names = [...call.headers.keys()].sort();
    expect(names).toEqual(["content-type", "cookie", "origin", "user-agent", "x-manyforge-client-ip"].sort());
    expect(call.headers.get("x-manyforge-client-ip")).toBe("203.0.113.7");
    expect(call.headers.get("cookie")).toBe("a=1; __Secure-mf_auth.session_token=tok; b=2");
    expect(call.headers.get("cookie")).not.toContain("mf_preview");
  });

  test("a cookie header holding only the preview cookie is dropped entirely", async () => {
    await site.fetch(new Request(`https://${siteHost()}/api/auth/get-session`, { headers: { cookie: "__Host-mf_preview=x" } }));
    expect((calls[0] as Call).headers.has("cookie")).toBe(false);
  });

  test("without a peer no client address header is set (the auth service then uses its shared bucket)", async () => {
    await site.fetch(new Request(`https://${siteHost()}/api/auth/get-session`, { headers: { "x-manyforge-client-ip": "9.9.9.9" } }));
    expect((calls[0] as Call).headers.has("x-manyforge-client-ip")).toBe(false);
  });

  test("the URL is rebuilt from the validated authority and the raw path and query, https always", async () => {
    await site.fetch(raw(`http://${siteHost().toUpperCase()}:8443/api/auth/callback/google?code=a%20b&state=s`), peerAt("203.0.113.7"));
    expect((calls[0] as Call).url).toBe(`https://${siteHost()}:8443/api/auth/callback/google?code=a%20b&state=s`);
  });
});

describe("body handling", () => {
  const post = (body: string | null, headers: Record<string, string> = {}) =>
    site.fetch(
      new Request(`https://${siteHost()}/api/auth/sign-in/email`, { method: "POST", body, headers }),
      peerAt("203.0.113.7"),
    );

  test("exactly the cap passes, one byte more is 413 without reaching auth", async () => {
    expect((await post("x".repeat(MAX_AUTH_BODY_BYTES))).status).toBe(200);
    expect((calls[0] as Call).body).toHaveLength(MAX_AUTH_BODY_BYTES);
    calls.length = 0;
    expect((await post("x".repeat(MAX_AUTH_BODY_BYTES + 1))).status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  test("a streamed body over the cap with no Content-Length is 413", async () => {
    const chunk = new Uint8Array(4096).fill(97);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 6) return controller.close();
        sent++;
        controller.enqueue(chunk);
      },
    });
    const res = await site.fetch(
      new Request(`https://${siteHost()}/api/auth/sign-in/email`, { method: "POST", body: stream, duplex: "half" } as RequestInit),
      peerAt("203.0.113.7"),
    );
    expect(res.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  test("a declared length over the cap is refused before the body is read", async () => {
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const request = new Request(`https://${siteHost()}/api/auth/sign-in/email`, {
      method: "POST",
      body: stream,
      duplex: "half",
      headers: { "content-length": String(MAX_AUTH_BODY_BYTES + 1) },
    } as RequestInit);
    const res = await site.fetch(request, peerAt("203.0.113.7"));
    expect(res.status).toBe(413);
    expect(pulled).toBe(false);
  });

  test("a malformed Content-Length is 400", async () => {
    const res = await site.fetch(
      raw(`https://${siteHost()}/api/auth/sign-in/email`, { method: "POST", headers: { "content-length": "12abc" } }),
      peerAt("203.0.113.7"),
    );
    expect(res.status).toBe(400);
  });
});

describe("response filtering", () => {
  test("only __Secure-mf_auth.* cookies pass; no CORS; never cached; nosniff", async () => {
    reply = () => {
      const headers = new Headers({
        "content-type": "application/json",
        "cache-control": "public, max-age=999",
        "access-control-allow-origin": "*",
        "access-control-allow-credentials": "true",
        "x-content-type-options": "sniff",
        location: "https://provider.example/auth",
      });
      headers.append("set-cookie", "__Secure-mf_auth.session_token=a; Path=/; Secure; HttpOnly");
      headers.append("set-cookie", "__Host-mf_preview=evil; Path=/; Secure");
      headers.append("set-cookie", "other=1; Domain=sites.example.com");
      headers.append("set-cookie", "mf_auth.session_token=b; Path=/");
      headers.append("set-cookie", "__Secure-mf_auth.dont_remember=c; Path=/; Secure");
      return new Response("{}", { status: 200, headers });
    };
    const res = await site.fetch(new Request(`https://${siteHost()}/api/auth/sign-in/email`), peerAt("203.0.113.7"));
    expect(res.headers.getSetCookie().map((cookie) => cookie.split("=")[0])).toEqual([
      "__Secure-mf_auth.session_token",
      "__Secure-mf_auth.dont_remember",
    ]);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-robots-tag")).toBeNull();
    expect(res.headers.get("location")).toBe("https://provider.example/auth");
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  test("the status and body of the auth service pass through (including errors)", async () => {
    reply = () => new Response(JSON.stringify({ message: "nope" }), { status: 429, headers: { "x-retry-after": "3" } });
    const res = await site.fetch(new Request(`https://${siteHost()}/api/auth/sign-in/email`), peerAt("203.0.113.7"));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ message: "nope" });
    expect(res.headers.get("x-retry-after")).toBe("3");
  });
});

describe("preview host", () => {
  test("without the preview cookie: the existing empty 404, auth is never reached, no token exchange", async () => {
    const { id, host } = await openPreview();
    const none = await preview.fetch(new Request(`https://${host}/api/auth/get-session`));
    expect(none.status).toBe(404);
    expect(await none.text()).toBe("");
    // A valid token on an auth path is NOT exchanged for a cookie.
    const token = createPreviewAccessToken({ secret: SECRET, previewId: id, expiresAt: NOW + 60_000 });
    const withToken = await preview.fetch(new Request(`https://${host}/api/auth/get-session?mf_token=${token}`));
    expect(withToken.status).toBe(404);
    expect(withToken.headers.get("set-cookie")).toBeNull();
    // A cookie minted for another preview does not open this one.
    const other = await openPreview();
    const crossed = await preview.fetch(new Request(`https://${host}/api/auth/get-session`, { headers: { cookie: other.cookie } }));
    expect(crossed.status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  test("with the cookie: forwards for the preview's project and strips the preview cookie", async () => {
    const { host, cookie } = await openPreview();
    const res = await preview.fetch(
      new Request(`https://${host}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { cookie: `${cookie}; __Secure-mf_auth.session_token=t`, "content-type": "application/json" },
        body: "{}",
      }),
      peerAt("203.0.113.7"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const call = calls[0] as Call;
    expect(call.projectId).toBe(projectId);
    expect(call.surface).toBe("preview");
    expect(call.url).toBe(`https://${host}/api/auth/sign-in/email`);
    expect(call.headers.get("cookie")).toBe("__Secure-mf_auth.session_token=t");
  });

  test("an expired preview (cookie still signed) is a 404", async () => {
    const { host, cookie } = await openPreview();
    const late = createPreviewGateway({
      baseDomain: PREVIEW_BASE,
      secret: SECRET,
      previews: new PreviewStore(storage.db, { clock: () => NOW + 700_000 }),
      artifacts,
      now: () => NOW + 30_000, // the cookie itself is still valid, the preview is not
      auth: spy,
    });
    const res = await late.fetch(new Request(`https://${host}/api/auth/get-session`, { headers: { cookie } }));
    expect(res.status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  test("invalid reserved paths are 400 once authorised; 404 before", async () => {
    const { host, cookie } = await openPreview();
    expect((await preview.fetch(raw(`https://${host}/api/auth/%2F`))).status).toBe(404);
    expect((await preview.fetch(raw(`https://${host}/api/auth/%2F`, { headers: { cookie } }))).status).toBe(400);
    expect((await preview.fetch(raw(`https://${host}/api/auth/..`, { headers: { cookie } }))).status).toBe(400);
  });

  test("methods other than GET and POST are 405 (after the cookie gate)", async () => {
    const { host, cookie } = await openPreview();
    expect((await preview.fetch(new Request(`https://${host}/api/auth/x`, { method: "PUT" }))).status).toBe(404);
    const res = await preview.fetch(new Request(`https://${host}/api/auth/x`, { method: "PUT", headers: { cookie } }));
    expect(res.status).toBe(405);
  });

  test("social sign-in, callbacks and the provider-token endpoints are site-only", async () => {
    const { host, cookie } = await openPreview();
    for (const path of [
      "/api/auth/sign-in/social",
      "/api/auth/callback/google",
      "/api/auth/callback",
      "/api/auth/link-social",
      "/api/auth/get-access-token",
      "/api/auth/refresh-token",
      "/api/auth/account-info",
      "/api/auth/list-accounts",
      "/api/auth/list-accounts/",
      "/api/auth/GET-ACCESS-TOKEN",
    ]) {
      const res = await preview.fetch(new Request(`https://${host}${path}`, { method: "POST", headers: { cookie } }));
      expect(res.status).toBe(404);
    }
    expect(calls).toHaveLength(0);
    for (const path of ["/api/auth/sign-in/email", "/api/auth/list-accounts-x", "/api/auth/get-session", "/api/auth/unlink-account"]) {
      const res = await preview.fetch(new Request(`https://${host}${path}`, { method: "POST", headers: { cookie } }));
      expect(res.status).toBe(200);
    }
    expect(calls).toHaveLength(4);
  });

  test("the same endpoints are reachable on the site host", async () => {
    for (const path of ["/api/auth/get-access-token", "/api/auth/refresh-token", "/api/auth/account-info", "/api/auth/list-accounts", "/api/auth/callback/github"]) {
      expect((await site.fetch(new Request(`https://${siteHost()}${path}`, { method: "POST" }))).status).toBe(200);
    }
    expect(calls).toHaveLength(5);
  });

  test("non-auth paths on a preview are unaffected (token exchange still works)", async () => {
    const { id, host } = await openPreview();
    const token = createPreviewAccessToken({ secret: SECRET, previewId: id, expiresAt: NOW + 60_000 });
    const res = await preview.fetch(new Request(`https://${host}/?mf_token=${token}`));
    expect(res.status).toBe(303);
    expect(calls).toHaveLength(0);
  });
});

describe("client address selection", () => {
  const trusted = new Set(["10.0.0.1", "10.0.0.2"]);

  test("an untrusted peer's forwarded chain is ignored", () => {
    expect(selectClientIp("203.0.113.7", "1.2.3.4", trusted)).toBe("203.0.113.7");
    expect(selectClientIp("203.0.113.7", "1.2.3.4, 10.0.0.1", trusted)).toBe("203.0.113.7");
  });

  test("a trusted peer: the rightmost entry that is not a trusted proxy", () => {
    expect(selectClientIp("10.0.0.1", "198.51.100.5", trusted)).toBe("198.51.100.5");
    // The client's own claim sits on the left of what the proxy appended.
    expect(selectClientIp("10.0.0.1", "6.6.6.6, 198.51.100.5", trusted)).toBe("198.51.100.5");
    expect(selectClientIp("10.0.0.1", "6.6.6.6, 198.51.100.5, 10.0.0.2", trusted)).toBe("198.51.100.5");
  });

  test("a trusted peer without a usable chain, or with a malformed entry, is the peer itself", () => {
    expect(selectClientIp("10.0.0.1", null, trusted)).toBe("10.0.0.1");
    expect(selectClientIp("10.0.0.1", "", trusted)).toBe("10.0.0.1");
    expect(selectClientIp("10.0.0.1", "10.0.0.2", trusted)).toBe("10.0.0.1");
    expect(selectClientIp("10.0.0.1", "1.2.3.4, garbage", trusted)).toBe("10.0.0.1");
    expect(selectClientIp("10.0.0.1", "1.2.3.4:80", trusted)).toBe("10.0.0.1");
  });

  test("IPv6 and IPv4-mapped forms compare canonically", () => {
    expect(canonicalIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(canonicalIp("2001:DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(canonicalIp("fe80::1%eth0")).toBeUndefined();
    expect(canonicalIp("not-an-ip")).toBeUndefined();
    expect(selectClientIp("::ffff:10.0.0.1", "2001:db8::5", trusted)).toBe("2001:db8::5");
    expect(selectClientIp(undefined, "1.2.3.4", trusted)).toBeUndefined();
  });

  test("end to end through the gateway: a spoofed X-Forwarded-For from an untrusted peer is ignored", async () => {
    await site.fetch(
      new Request(`https://${siteHost()}/api/auth/get-session`, { headers: { "x-forwarded-for": "1.2.3.4" } }),
      peerAt("203.0.113.7"),
    );
    await site.fetch(
      new Request(`https://${siteHost()}/api/auth/get-session`, { headers: { "x-forwarded-for": "6.6.6.6, 198.51.100.5" } }),
      peerAt("10.0.0.1"),
    );
    expect((calls[0] as Call).headers.get("x-manyforge-client-ip")).toBe("203.0.113.7");
    expect((calls[1] as Call).headers.get("x-manyforge-client-ip")).toBe("198.51.100.5");
  });
});
