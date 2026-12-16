import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactStore, type ArtifactDescriptor, type ArtifactStore } from "@manyforge/artifacts";
import { DeploymentStore, hashPreviewId, openStorage, PreviewStore, type Storage } from "@manyforge/storage";
import { createPreviewAccessToken, createPreviewGateway, parsePreviewHost, type PreviewGateway } from "./index";
import { CACHE_MAX_ARTIFACTS, CACHE_MAX_ENTRIES } from "./gateway";
import { parseServePath } from "./path";

const enc = new TextEncoder();
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const SECRET = new Uint8Array(32).fill(7);
const BASE = "example.com";
const limits = { maxEntries: 50, maxTotalBytes: 100_000, maxFileBytes: 50_000, maxPathBytes: 200 };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255, 254, 0]);

const SITE: Record<string, string | Uint8Array> = {
  "index.html": "<h1>home</h1>",
  "about/index.html": "<h1>about</h1>",
  "docs.html": "<h1>docs</h1>",
  "404.html": "<h1>custom 404</h1>",
  "_astro/app.abc123.css": "body{}",
  "_astro/app.abc123.js": "console.log(1)",
  "robots.txt": "User-agent: *",
  "logo.png": PNG,
  "data.weird": "bin",
  "NOEXT": "no extension",
  "a b.txt": "spaced",
  "PIC.PNG": PNG,
};

let workDir: string;
let root: string;
let artifacts: ArtifactStore;
let storage: Storage;
let previews: PreviewStore;
let projectId: string;
let now: number;
let gateway: PreviewGateway;

beforeEach(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-gateway-")));
  root = join(workDir, "root");
  await mkdir(root, { mode: 0o700 });
  await chmod(root, 0o700);
  artifacts = await openArtifactStore({ root, limits });
  storage = openStorage(":memory:");
  now = 1_700_000_000_000;
  previews = new PreviewStore(storage.db, { clock: () => now });
  projectId = new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
  gateway = makeGateway();
});
afterEach(async () => {
  storage.close();
  await rm(workDir, { recursive: true, force: true });
});

function makeGateway(secret: Uint8Array = SECRET): PreviewGateway {
  return createPreviewGateway({ baseDomain: BASE, secret, previews, artifacts, now: () => now });
}

async function publish(site: Record<string, string | Uint8Array> = SITE, ttlMs = 600_000) {
  const bytes = (v: string | Uint8Array) => (typeof v === "string" ? enc.encode(v) : v);
  const entries = Object.entries(site).map(([path, body]) => ({
    path,
    size: bytes(body).length,
    sha256: sha(bytes(body)),
  }));
  const { artifact } = await artifacts.commit({
    projectId,
    manifest: { version: 1, entries },
    files: Object.entries(site).map(([path, body]) => ({ path, chunks: bytes(body).length ? [bytes(body)] : [] })),
  });
  const created = previews.create({ projectId, digest: artifact.digest, ttlMs });
  if (!created.ok) throw new Error("preview creation failed");
  return { artifact, previewId: created.previewId, expiresAt: created.expiresAt };
}

const hostOf = (id: string) => `${id}.preview.${BASE}`;
const urlOf = (id: string, path = "/") => `https://${hostOf(id)}${path}`;

function token(id: string, expiresAt = now + 60_000, secret = SECRET) {
  return createPreviewAccessToken({ secret, previewId: id, expiresAt });
}

/** Simulates a server that hands over the request target exactly as sent. */
function raw(url: string, init?: RequestInit): Request {
  const request = new Request("https://placeholder.invalid/", init);
  Object.defineProperty(request, "url", { value: url });
  return request;
}

async function cookieFor(id: string, expiresAt?: number): Promise<string> {
  const res = await gateway.fetch(new Request(urlOf(id, `/?mf_token=${token(id, expiresAt)}`)));
  expect(res.status).toBe(303);
  const set = res.headers.get("set-cookie");
  if (!set) throw new Error("no cookie");
  return (set.split(";")[0] as string).trim();
}

async function authedGet(id: string, path: string, init: RequestInit = {}, cookie?: string) {
  const c = cookie ?? (await cookieFor(id));
  return gateway.fetch(
    new Request(urlOf(id, path), { ...init, headers: { ...(init.headers as object), cookie: c } }),
  );
}

describe("host parsing", () => {
  const id = "0123456789abcdef0123456789abcdef";
  test("accepts a legacy 32-hex id, a 12-char short id and a slug, case-insensitively, port stripped", () => {
    expect(parsePreviewHost(`${id}.preview.example.com`, BASE)).toBe(id);
    expect(parsePreviewHost(`${id.toUpperCase()}.PREVIEW.Example.COM`, BASE)).toBe(id);
    expect(parsePreviewHost(`${id}.preview.example.com:8443`, BASE)).toBe(id);
    expect(parsePreviewHost(`${id}.preview.example.com:80`, BASE)).toBe(id);
    expect(parsePreviewHost("k3m9x2q7ht5w.preview.example.com", BASE)).toBe("k3m9x2q7ht5w");
    expect(parsePreviewHost("loja-do-ze.preview.example.com", BASE)).toBe("loja-do-ze");
    expect(parsePreviewHost("a.preview.example.com", BASE)).toBe("a");
    expect(parsePreviewHost(`${id.slice(1)}.preview.example.com`, BASE)).toBe(id.slice(1)); // any slug-shaped length
  });

  test("rejects everything else", () => {
    const bad = [
      "",
      "example.com",
      "preview.example.com",
      `.preview.example.com`,
      `${id}.example.com`,
      `${id}.preview.example.org`,
      `x.${id}.preview.example.com`,
      `${id}.x.preview.example.com`,
      `${id}.preview.example.com.`,
      `${id}.preview.example.com.evil.test`,
      `${id}.preview.example.com:99999`,
      `${id}.preview.example.com:`,
      `${id}.preview.example.com:80:80`,
      `user@${id}.preview.example.com`,
      `${id}.preview.example.com@evil.test`,
      `${id}_.preview.example.com`,
      `[::1]:8080`,
      `${id}.preview.example.com\u0000`,
      `${id}。preview.example.com`,
      `xn--${id}.preview.example.com`,
      `${id}%2epreview.example.com`,
      `${id}.preview.example.com/`,
      `-abc.preview.example.com`, // leading hyphen
      `abc-.preview.example.com`, // trailing hyphen
      `a--b.preview.example.com`, // double hyphen
      `${"a".repeat(41)}.preview.example.com`, // longer than a slug
      `a.b.preview.example.com`, // an extra label, not a slug
    ];
    for (const host of bad) expect(parsePreviewHost(host, BASE)).toBeUndefined();
  });

  test("gateway answers 404 with no body or detail for bad hosts, even for non-GET", async () => {
    const { previewId } = await publish();
    for (const url of [
      `https://example.com/`,
      `https://preview.example.com/`,
      `https://${previewId}.example.com/`,
      `https://x.${previewId}.preview.example.com/`,
      `https://${previewId}.preview.example.com.evil.test/`,
      `https://${"a".repeat(41)}.preview.example.com/`,
      `https://a--b.preview.example.com/`,
    ]) {
      for (const method of ["GET", "POST"]) {
        const res = await gateway.fetch(new Request(url, { method }));
        expect(res.status).toBe(404);
        expect(await res.text()).toBe("");
      }
    }
    expect((await gateway.fetch(raw(`https://u@${hostOf(previewId)}/`))).status).toBe(404);
    expect((await gateway.fetch(raw("not a url"))).status).toBe(404);
  });

  test("rejects an invalid base domain or secret in configuration", () => {
    for (const baseDomain of ["", "a..b", "http://example.com", "example.com:8080", "example.com.", "-a.com", "a b.com"]) {
      expect(() => createPreviewGateway({ baseDomain, secret: SECRET, previews, artifacts })).toThrow(TypeError);
    }
    for (const secret of [new Uint8Array(31), "x".repeat(40) as unknown as Uint8Array]) {
      expect(() => createPreviewGateway({ baseDomain: BASE, secret, previews, artifacts })).toThrow(TypeError);
    }
  });
});

describe("expiry and deletion", () => {
  test("serves until the preview expires, then 404 even with a valid cookie and token", async () => {
    const { previewId } = await publish(SITE, 60_000);
    const cookie = await cookieFor(previewId, now + 3_600_000);
    expect((await authedGet(previewId, "/", {}, cookie)).status).toBe(200);
    now += 59_999;
    expect((await authedGet(previewId, "/", {}, cookie)).status).toBe(200);
    now += 1;
    const expired = await authedGet(previewId, "/", {}, cookie);
    expect(expired.status).toBe(404);
    expect(await expired.text()).toBe("");
    // Indistinguishable from a preview that never existed.
    const unknown = await gateway.fetch(new Request(urlOf("cd".repeat(16))));
    expect([...expired.headers]).toEqual([...unknown.headers]);
    const viaToken = await gateway.fetch(new Request(urlOf(previewId, `/?mf_token=${token(previewId, now + 1000)}`)));
    expect(viaToken.status).toBe(404);
  });

  test("a deleted preview is 404 immediately", async () => {
    const { previewId } = await publish();
    const cookie = await cookieFor(previewId);
    expect(previews.delete(previewId)).toBe(true);
    expect((await authedGet(previewId, "/", {}, cookie)).status).toBe(404);
  });

  test("a well-formed unknown preview is 404 with or without credentials", async () => {
    const id = "ab".repeat(16);
    const withToken = await gateway.fetch(new Request(urlOf(id, `/?mf_token=${token(id)}`)));
    expect(withToken.status).toBe(404);
    expect((await gateway.fetch(new Request(urlOf(id)))).status).toBe(404);
  });

  test("a preview whose artifact is gone from the store is 404", async () => {
    const { previewId, artifact } = await publish();
    await rm(join(root, "artifacts", projectId, artifact.digest), { recursive: true });
    expect((await authedGet(previewId, "/")).status).toBe(404);
  });
});

describe("access token and cookie", () => {
  test("no credentials: empty 404, for any path", async () => {
    const { previewId } = await publish();
    for (const path of ["/", "/about/", "/_astro/app.abc123.css", "/missing", "/../x", "/%2e%2e/x"]) {
      const res = await gateway.fetch(new Request(urlOf(previewId, path)));
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  test("a valid token is exchanged for a host-only cookie and stripped by redirect", async () => {
    const { previewId } = await publish();
    const res = await gateway.fetch(new Request(urlOf(previewId, `/about/?a=1&mf_token=${token(previewId)}&b=2`)));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/about/?a=1&b=2");
    expect(await res.text()).toBe("");
    const set = res.headers.get("set-cookie") as string;
    expect(set).toMatch(/^__Host-mf_preview=c2\.\d+\.[A-Za-z0-9_-]{43}; /);
    for (const attribute of ["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=60"]) {
      expect(set).toContain(attribute);
    }
    expect(set.toLowerCase()).not.toContain("domain=");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("location")).not.toContain("mf_token");

    const page = await authedGet(previewId, "/about/", {}, (set.split(";")[0] as string));
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("<h1>about</h1>");
  });

  test("redirect target is never protocol-relative or off-host", async () => {
    const { previewId } = await publish();
    const res = await gateway.fetch(raw(urlOf(previewId, `//evil.test/?mf_token=${token(previewId)}`)));
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  test("cookie lifetime is capped by the token and by the preview expiry", async () => {
    const { previewId } = await publish(SITE, 30_000);
    const longToken = await gateway.fetch(new Request(urlOf(previewId, `/?mf_token=${token(previewId, now + 3_600_000)}`)));
    expect(longToken.headers.get("set-cookie")).toContain("Max-Age=30;");
    const shortToken = await gateway.fetch(new Request(urlOf(previewId, `/?mf_token=${token(previewId, now + 5_000)}`)));
    expect(shortToken.headers.get("set-cookie")).toContain("Max-Age=5;");
    const cookie = (shortToken.headers.get("set-cookie") as string).split(";")[0] as string;
    now += 5_000;
    expect((await authedGet(previewId, "/", {}, cookie)).status).toBe(404);
  });

  test("rejects expired, forged, malformed, duplicate, cross-preview and wrong-secret tokens", async () => {
    const a = await publish();
    const b = await publish();
    const good = token(a.previewId);
    const [prefix, exp, mac] = good.split(".") as [string, string, string];
    const bogus = [
      token(a.previewId, now), // already expired
      token(a.previewId, now - 1),
      token(b.previewId), // minted for another preview
      token(a.previewId, now + 60_000, new Uint8Array(32).fill(8)),
      `${prefix}.${Number(exp) + 1}.${mac}`, // extended expiry
      `${prefix}.${exp}.${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`, // one MAC character changed
      `${prefix}.${exp}.${"A".repeat(43)}`,
      `${prefix}.${exp}`,
      `${exp}.${mac}`,
      "",
      "t1..",
      good.replace(".", "%2E"), // never percent-decoded
      `${good}x`,
    ];
    for (const value of bogus) {
      const res = await gateway.fetch(new Request(urlOf(a.previewId, `/?mf_token=${value}`)));
      expect(res.status).toBe(404);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    // Leading zeros in the expiry are not canonical, even though the number is the same.
    const padded = `${prefix}.0${exp}.${mac}`;
    expect((await gateway.fetch(new Request(urlOf(a.previewId, `/?mf_token=${padded}`)))).status).toBe(404);
    // Non-canonical base64url spellings of the same MAC bytes are rejected.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alias = `${mac.slice(0, -1)}${alphabet[alphabet.indexOf(mac.slice(-1)) ^ 1]}`;
    expect(Buffer.from(alias, "base64url")).toEqual(Buffer.from(mac, "base64url"));
    const aliased = await gateway.fetch(new Request(urlOf(a.previewId, `/?mf_token=${prefix}.${exp}.${alias}`)));
    expect(aliased.status).toBe(404);
    expect((await gateway.fetch(new Request(urlOf(a.previewId, `/?mf_token=${good}`)))).status).toBe(303);
    const dup = await gateway.fetch(new Request(urlOf(a.previewId, `/?mf_token=${good}&mf_token=${good}`)));
    expect(dup.status).toBe(404);
    const otherGateway = makeGateway(new Uint8Array(32).fill(9));
    const foreign = await otherGateway.fetch(new Request(urlOf(a.previewId, `/?mf_token=${good}`)));
    expect(foreign.status).toBe(404);
  });

  test("cookies are bound to their preview and to the cookie purpose", async () => {
    const a = await publish();
    const b = await publish();
    const cookieA = await cookieFor(a.previewId);
    const crossed = await gateway.fetch(
      new Request(urlOf(b.previewId, "/"), { headers: { cookie: cookieA } }),
    );
    expect(crossed.status).toBe(404);
    // A token is not accepted as a cookie value.
    const asCookie = await gateway.fetch(
      new Request(urlOf(a.previewId, "/"), { headers: { cookie: `__Host-mf_preview=${token(a.previewId)}` } }),
    );
    expect(asCookie.status).toBe(404);
    // Same value under another name is not a credential.
    const value = cookieA.split("=")[1];
    const renamed = await gateway.fetch(new Request(urlOf(a.previewId, "/"), { headers: { cookie: `mf=${value}` } }));
    expect(renamed.status).toBe(404);
    // Tampered cookie, and a valid cookie among junk, behave correctly.
    // (swap the first MAC character: the last one can be a no-op or a non-canonical alias)
    const dot = cookieA.lastIndexOf(".") + 1;
    const flipped = cookieA[dot] === "A" ? "B" : "A";
    const tampered = await gateway.fetch(
      new Request(urlOf(a.previewId, "/"), { headers: { cookie: `${cookieA.slice(0, dot)}${flipped}${cookieA.slice(dot + 1)}` } }),
    );
    expect(tampered.status).toBe(404);
    const mixed = await gateway.fetch(
      new Request(urlOf(a.previewId, "/"), { headers: { cookie: `x=1; __Host-mf_preview=bad; ${cookieA}` } }),
    );
    expect(mixed.status).toBe(200);
  });

  test("a bad token does not block a request that carries a valid cookie", async () => {
    const { previewId } = await publish();
    const cookie = await cookieFor(previewId);
    const res = await authedGet(previewId, "/?mf_token=garbage", {}, cookie);
    expect(res.status).toBe(200);
  });
});

describe("short access code (?k=)", () => {
  async function codeFor(id: string): Promise<string> {
    const code = previews.createAccessCode(id);
    if (!code) throw new Error("no access code");
    return code;
  }

  test("a valid code is exchanged for the cookie and stripped from the URL (no code in the Location)", async () => {
    const { previewId } = await publish();
    const code = await codeFor(previewId);
    const res = await gateway.fetch(new Request(urlOf(previewId, `/about/?a=1&k=${code}&b=2`)));
    expect(res.status).toBe(303);
    const location = res.headers.get("location");
    expect(location).toBe("/about/?a=1&b=2");
    expect(location).not.toContain(code);
    expect(location).not.toContain("k=");
    const set = res.headers.get("set-cookie") as string;
    expect(set).toMatch(/^__Host-mf_preview=c2\.\d+\.[A-Za-z0-9_-]{43}; /);
    expect(set.toLowerCase()).not.toContain("domain=");
    expect(set).toContain("HttpOnly");
    expect(set).toContain("Secure");
    // The cookie grants access to the content.
    const page = await authedGet(previewId, "/about/", {}, (set.split(";")[0] as string));
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("<h1>about</h1>");
    const duplicate = await authedGet(previewId, `/about/?k=${code}&k=${code}`, {}, (set.split(";")[0] as string));
    expect(duplicate.status).toBe(404);

    const head = await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`), { method: "HEAD" }));
    expect(head.status).toBe(303);
    expect(head.headers.get("set-cookie")).toMatch(/^__Host-mf_preview=c2\./);
  });

  test("a code is reusable until it expires, then it stops working", async () => {
    const { previewId } = await publish(SITE, 60_000);
    const code = await codeFor(previewId);
    const first = await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`)));
    expect(first.status).toBe(303);
    const second = await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`)));
    expect(second.status).toBe(303);
    now += 60_001;
    const expired = await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`)));
    expect(expired.status).toBe(404);
  });

  test("a wrong code is 404 and indistinguishable from an unknown preview, and a revoked code stops working", async () => {
    const { previewId } = await publish();
    const code = await codeFor(previewId);
    for (const bogus of ["0".repeat(10), "ABCDEFGHIJ", "short", ""]) {
      const res = await gateway.fetch(new Request(urlOf(previewId, `/?k=${bogus}`)));
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    const unknown = await gateway.fetch(new Request(urlOf("zzzzzzzzzzzz", "/?k=0000000000")));
    expect(unknown.status).toBe(404);
    // Revoke invalidates it immediately.
    expect((await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`)))).status).toBe(303);
    previews.revokeAccessCodes(previewId);
    const revoked = await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`)));
    expect(revoked.status).toBe(404);
  });

  test("deleting the preview invalidates its codes", async () => {
    const { previewId } = await publish();
    const code = await codeFor(previewId);
    expect(previews.delete(previewId)).toBe(true);
    expect((await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`)))).status).toBe(404);
  });

  test("failed attempts are rate-limited per client IP (and per preview)", async () => {
    const { previewId } = await publish();
    const code = "0".repeat(10); // always wrong
    for (let i = 0; i < 10; i++) {
      expect((await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`)))).status).toBe(404);
    }
    const limited = await gateway.fetch(new Request(urlOf(previewId, `/?k=${code}`)));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeDefined();
    expect(await limited.text()).toBe("");
    // A correct code still works: only failed attempts are rate-limited.
    const good = await codeFor(previewId);
    expect((await gateway.fetch(new Request(urlOf(previewId, `/?k=${good}`)))).status).toBe(303);
  });

  test("unresolved previews use the same unauthorized method response and failed-code accounting as live previews", async () => {
    const { previewId } = await publish();
    const missing = "zzzzzzzzzzzz";
    const liveMethod = await gateway.fetch(new Request(urlOf(previewId), { method: "POST" }));
    const missingMethod = await gateway.fetch(new Request(urlOf(missing), { method: "POST" }));
    expect([liveMethod.status, missingMethod.status]).toEqual([404, 404]);
    expect(await liveMethod.text()).toBe("");
    expect(await missingMethod.text()).toBe("");

    for (let i = 0; i < 10; i++) {
      expect((await gateway.fetch(new Request(urlOf(previewId, "/?k=0000000000")))).status).toBe(404);
    }
    // Unknown, expired, deleted and quarantined previews still count the same failed attempt per client.
    const missingCode = await gateway.fetch(new Request(urlOf(missing, "/?k=0000000000")));
    expect(missingCode.status).toBe(429);
    expect(missingCode.headers.get("retry-after")).toBeDefined();
    expect(await missingCode.text()).toBe("");

    gateway = makeGateway(); // fresh limiter window for the quarantined-identity comparison
    const quarantined = (await publish()).previewId;
    const resolve = previews.resolve.bind(previews);
    previews.resolve = (id: string) => id === quarantined ? undefined : resolve(id);
    try {
      expect((await gateway.fetch(new Request(urlOf(quarantined), { method: "POST" }))).status).toBe(404);
      for (let i = 0; i < 10; i++) {
        expect((await gateway.fetch(new Request(urlOf(previewId, "/?k=0000000000")))).status).toBe(404);
      }
      const quarantinedCode = await gateway.fetch(new Request(urlOf(quarantined, "/?k=0000000000")));
      expect(quarantinedCode.status).toBe(429);
      expect(quarantinedCode.headers.get("retry-after")).toBeDefined();
    } finally {
      previews.resolve = resolve;
    }
  });

  test("failed code attempts have identical throttling across live, missing, and quarantined hosts and paths", async () => {
    const { previewId: live } = await publish();
    const missing = "zzzzzzzzzzzz";
    const { previewId: quarantined } = await publish();
    const resolve = previews.resolve.bind(previews);
    previews.resolve = (id: string) => id === quarantined ? undefined : resolve(id);
    const attempts = [
      ["GET", "/"],
      ["HEAD", "/"],
      ["POST", "/"],
      ["GET", "/api/auth/session"],
      ["HEAD", "/api/auth/session"],
      ["POST", "/api/auth/session"],
      ["GET", "/api/%61uth/session"],
      ["HEAD", "/api/%61uth/session"],
      ["POST", "/api/%61uth/session"],
      ["GET", "/api/auth/%2Fsession"],
    ] as const;
    try {
      for (const id of [live, missing, quarantined]) {
        gateway = makeGateway();
        for (const [method, path] of attempts) {
          const request = new Request(urlOf(id, `${path}?k=0000000000`), { method });
          expect((await gateway.fetch(request)).status).toBe(404);
        }
        const exhausted = await gateway.fetch(new Request(urlOf(id, "/api/%61uth/session?k=0000000000"), { method: "HEAD" }));
        expect(exhausted.status).toBe(429);
        expect(exhausted.headers.get("retry-after")).toBeDefined();
        expect(await exhausted.text()).toBe("");
      }
    } finally {
      previews.resolve = resolve;
    }
  });

  test("a valid mf_token keeps working alongside the new ?k= mechanism", async () => {
    const { previewId } = await publish();
    expect((await gateway.fetch(new Request(urlOf(previewId, `/?mf_token=${token(previewId)}`)))).status).toBe(303);
  });

  test("an issued cookie from a deleted slug generation is rejected when the same project reuses the slug for identical bytes", async () => {
    const artifact = (await publish()).artifact;
    const oldPreview = previews.create({ projectId, digest: artifact.digest, ttlMs: 60_000, slug: "same-review" });
    if (!oldPreview.ok) throw new Error("old preview not created");
    const oldCode = previews.createAccessCode(oldPreview.previewId) as string;
    const exchanged = await gateway.fetch(new Request(urlOf(oldPreview.previewId, `/?k=${oldCode}`)));
    const oldCookie = exchanged.headers.get("set-cookie")?.split(";")[0];
    expect(exchanged.status).toBe(303);
    expect(oldCookie).toBeDefined();
    expect(previews.deleteForProject(projectId, oldPreview.previewId)).toBe(true);

    const replacement = previews.create({ projectId, digest: artifact.digest, ttlMs: 60_000, slug: oldPreview.previewId });
    expect(replacement).toMatchObject({ ok: true });
    const stale = await gateway.fetch(new Request(urlOf(oldPreview.previewId), { headers: { cookie: oldCookie as string } }));
    expect(stale.status).toBe(404);
  });

  test("a pre-generation legacy slug cookie is rejected, while legacy random-id tokens remain compatible", async () => {
    const artifact = (await publish()).artifact;
    const slug = previews.create({ projectId, digest: artifact.digest, ttlMs: 60_000, slug: "legacy-review" });
    if (!slug.ok) throw new Error("slug preview not created");
    const oldCookie = "__Host-mf_preview=c1.1800000060000.W49ch2e18vdkgUxNfDfu5ri8iL0RFt7OJU0JPtt1sfM";
    expect((await gateway.fetch(new Request(urlOf(slug.previewId), { headers: { cookie: oldCookie } }))).status).toBe(404);

    const legacy = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
    storage.sqlite.query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(hashPreviewId(legacy), projectId, artifact.digest, now, now + 60_000);
    const legacyCookie = "__Host-mf_preview=c1.1800000060000.k2GgRrCvIJFt18Fo4_DAseQjmZu22J0-Q_GhI8wmGOM";
    expect((await gateway.fetch(new Request(urlOf(legacy), { headers: { cookie: legacyCookie } }))).status).toBe(200);
  });
});

describe("legacy 32-hex previews", () => {
  test("a legacy 32-hex id still resolves and serves", async () => {
    const legacy = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
    // Insert a legacy-id preview directly (older builds minted these; the store no longer does).
    storage.sqlite
      .query("INSERT INTO previews (id_hash, project_id, digest, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(hashPreviewId(legacy), projectId, (await publish()).artifact.digest, now - 1000, now + 60_000);
    const viaToken = await gateway.fetch(new Request(urlOf(legacy, `/?mf_token=${token(legacy)}`)));
    expect(viaToken.status).toBe(303);
    const cookie = (viaToken.headers.get("set-cookie") as string).split(";")[0] as string;
    const page = await authedGet(legacy, "/", {}, cookie);
    expect(page.status).toBe(200);
  });
});

describe("path resolution", () => {
  test("maps /, directories and extension-less paths through the manifest", async () => {
    const { previewId } = await publish();
    const cookie = await cookieFor(previewId);
    const body = async (path: string) => {
      const res = await authedGet(previewId, path, {}, cookie);
      return [res.status, await res.text()] as const;
    };
    expect(await body("/")).toEqual([200, "<h1>home</h1>"]);
    expect(await body("/index.html")).toEqual([200, "<h1>home</h1>"]);
    expect(await body("/about/")).toEqual([200, "<h1>about</h1>"]);
    expect(await body("/about")).toEqual([200, "<h1>about</h1>"]);
    expect(await body("/about/index.html")).toEqual([200, "<h1>about</h1>"]);
    expect(await body("/docs")).toEqual([200, "<h1>docs</h1>"]);
    expect(await body("/docs.html")).toEqual([200, "<h1>docs</h1>"]);
    expect(await body("/docs/")).toEqual([404, "<h1>custom 404</h1>"]); // trailing slash maps only to dir/index.html
    expect(await body("/NOEXT")).toEqual([200, "no extension"]);
    expect(await body("/a%20b.txt")).toEqual([200, "spaced"]);
    expect(await body("/robots.txt?x=1")).toEqual([200, "User-agent: *"]);
    const rawSpace = await gateway.fetch(raw(urlOf(previewId, "/a b.txt"), { headers: { cookie } }));
    expect(rawSpace.status).toBe(400); // a raw space never reaches resolution
  });

  test("falls back to 404.html with status 404, else an empty 404", async () => {
    const { previewId } = await publish();
    const res = await authedGet(previewId, "/nope");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("<h1>custom 404</h1>");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const dotted = await authedGet(previewId, "/missing.html");
    expect(dotted.status).toBe(404);
    // Extensions are never rewritten to .html: `data.weird` exists, `data` does not map to it.
    expect((await authedGet(previewId, "/data")).status).toBe(404);

    const plain = await publish({ "index.html": "x" });
    const none = await authedGet(plain.previewId, "/nope");
    expect(none.status).toBe(404);
    expect(await none.text()).toBe("");
    expect(none.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("never serves a file that is on disk but not in the manifest", async () => {
    const { previewId, artifact } = await publish();
    await writeFile(join(artifact.serveDirectory, "extra.txt"), "secret extra");
    await writeFile(join(artifact.serveDirectory, "_astro", "extra.js"), "alert(1)");
    await writeFile(join(artifact.serveDirectory, "about", "hidden.html"), "hidden");
    await writeFile(join(root, "outside.txt"), "outside");
    const cookie = await cookieFor(previewId);
    for (const path of ["/extra.txt", "/extra", "/_astro/extra.js", "/about/hidden.html", "/about/hidden", "/manifest.json", "/outside.txt"]) {
      const res = await authedGet(previewId, path, {}, cookie);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("<h1>custom 404</h1>");
    }
    // `serve/` and the artifact directory are not addressable as paths either.
    for (const path of ["/serve/index.html", "/artifacts/x", "/.staging/x"]) {
      expect((await authedGet(previewId, path, {}, cookie)).status).toBe(404);
    }
  });

  test("rejects traversal and encoding attacks without touching the filesystem", async () => {
    const { previewId, artifact } = await publish();
    await writeFile(join(artifact.serveDirectory, "..", "manifest-secret.txt"), "top secret");
    const cookie = await cookieFor(previewId);
    const rejected = [
      "/../manifest.json",
      "/a/../index.html",
      "/./index.html",
      "/%2e%2e/manifest.json",
      "/%2E%2E/manifest.json",
      "/.%2e/manifest.json",
      "/about/%2e%2e/index.html",
      "/..%2fmanifest.json",
      "/..%2Fmanifest.json",
      "/about%2findex.html",
      "/about%2Findex.html",
      "/..%5cmanifest.json",
      "/about%5Cindex.html",
      "/about\\index.html",
      "/index.html%00",
      "/index%00.html",
      "/%00",
      "/%",
      "/%zz",
      "/%e0%a4%a",
      "/%ff",
      "//index.html",
      "/about//index.html",
      "/index.html\n",
      "/index.html\t",
      "/index.html\u007f",
      "/%0a",
    ];
    for (const path of rejected) {
      const res = await gateway.fetch(raw(urlOf(previewId, path), { headers: { cookie } }));
      expect([path, res.status]).toEqual([path, 400]);
      expect(await res.text()).toBe("");
    }
    // Double encoding is decoded exactly once, so it names a file that does not exist.
    for (const path of ["/%252e%252e/manifest.json", "/%252e%252e%252fmanifest.json", "/index%252ehtml"]) {
      const res = await authedGet(previewId, path, {}, cookie);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("<h1>custom 404</h1>");
    }
    // Through a normalizing client the dot segments collapse before reaching the gateway;
    // the result is still resolved against the manifest only.
    const collapsed = await authedGet(previewId, "/%2e%2e/%2e%2e/manifest-secret.txt", {}, cookie);
    expect(collapsed.status).toBe(404);
    expect(await collapsed.text()).toBe("<h1>custom 404</h1>");
  });

  test("path parser unit cases", () => {
    expect(parseServePath("/")).toEqual({ segments: [], trailingSlash: true });
    expect(parseServePath("/a/b/")).toEqual({ segments: ["a", "b"], trailingSlash: true });
    expect(parseServePath("/a/b")).toEqual({ segments: ["a", "b"], trailingSlash: false });
    expect(parseServePath("/caf%C3%A9")).toEqual({ segments: ["café"], trailingSlash: false });
    expect(parseServePath("/%252e")).toEqual({ segments: ["%2e"], trailingSlash: false });
    expect(parseServePath("")).toBeUndefined();
    expect(parseServePath("a")).toBeUndefined();
    expect(parseServePath("/a/./b")).toBeUndefined();
    expect(parseServePath("/a/../b")).toBeUndefined();
    expect(parseServePath("/a/%2e/b")).toBeUndefined();
  });

  test("only authorized requests receive 405 for methods other than GET and HEAD", async () => {
    const { previewId } = await publish();
    const cookie = await cookieFor(previewId);
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "TRACE"]) {
      const res = await gateway.fetch(new Request(urlOf(previewId, "/"), { method, headers: { cookie } }));
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(await res.text()).toBe("");
    }
    // An unauthenticated request does not disclose that the preview exists.
    const anon = await gateway.fetch(new Request(urlOf(previewId, "/"), { method: "POST" }));
    expect(anon.status).toBe(404);
    expect(await anon.text()).toBe("");
  });
});

describe("response headers and bodies", () => {
  test("content types, nosniff, etag and caching policy", async () => {
    const { previewId, artifact } = await publish();
    const cookie = await cookieFor(previewId);
    const expectations: Array<[string, string, string, string]> = [
      ["/", "text/html; charset=utf-8", "private, no-cache", "index.html"],
      ["/about/", "text/html; charset=utf-8", "private, no-cache", "about/index.html"],
      ["/_astro/app.abc123.css", "text/css; charset=utf-8", "private, max-age=31536000, immutable", "_astro/app.abc123.css"],
      ["/_astro/app.abc123.js", "text/javascript; charset=utf-8", "private, max-age=31536000, immutable", "_astro/app.abc123.js"],
      ["/robots.txt", "text/plain; charset=utf-8", "private, no-cache", "robots.txt"],
      ["/logo.png", "image/png", "private, no-cache", "logo.png"],
      ["/PIC.PNG", "image/png", "private, no-cache", "PIC.PNG"],
      ["/data.weird", "application/octet-stream", "private, no-cache", "data.weird"],
      ["/NOEXT", "application/octet-stream", "private, no-cache", "NOEXT"],
    ];
    for (const [path, type, cache, entryPath] of expectations) {
      const res = await authedGet(previewId, path, {}, cookie);
      expect([path, res.status]).toEqual([path, 200]);
      expect(res.headers.get("content-type")).toBe(type);
      expect(res.headers.get("cache-control")).toBe(cache);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-robots-tag")).toBe("noindex");
      const entry = artifact.manifest.entries.find((e) => e.path === entryPath);
      expect(res.headers.get("etag")).toBe(`"${entry?.sha256}"`);
      expect((await res.arrayBuffer()).byteLength).toBe(entry?.size as number);
    }
  });

  test("binary bodies are byte-exact", async () => {
    const { previewId } = await publish();
    const res = await authedGet(previewId, "/logo.png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  });

  test("conditional GET returns 304 without a body", async () => {
    const { previewId, artifact } = await publish();
    const cookie = await cookieFor(previewId);
    const etag = `"${artifact.manifest.entries.find((e) => e.path === "index.html")?.sha256}"`;
    const hit = await authedGet(previewId, "/", { headers: { "if-none-match": etag } }, cookie);
    expect(hit.status).toBe(304);
    expect(await hit.text()).toBe("");
    expect(hit.headers.get("etag")).toBe(etag);
    const miss = await authedGet(previewId, "/", { headers: { "if-none-match": '"other"' } }, cookie);
    expect(miss.status).toBe(200);
  });

  test("HEAD returns the GET headers and length with no body", async () => {
    const { previewId } = await publish();
    const cookie = await cookieFor(previewId);
    const get = await authedGet(previewId, "/about/", {}, cookie);
    const head = await authedGet(previewId, "/about/", { method: "HEAD" }, cookie);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("content-length")).toBe(String("<h1>about</h1>".length));
    for (const name of ["content-type", "etag", "cache-control", "x-content-type-options"]) {
      expect(head.headers.get(name)).toBe(get.headers.get(name));
    }
    const miss = await authedGet(previewId, "/nope", { method: "HEAD" }, cookie);
    expect(miss.status).toBe(404);
    expect(await miss.text()).toBe("");
    // HEAD without credentials is still 404.
    expect((await gateway.fetch(new Request(urlOf(previewId), { method: "HEAD" }))).status).toBe(404);
  });

  test("an empty file is served as an empty 200", async () => {
    const { previewId } = await publish({ "index.html": "", "x.txt": "x" });
    const res = await authedGet(previewId, "/");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });
});

describe("integrity", () => {
  test("a stored file replaced by a different size after caching fails closed and re-verifies", async () => {
    const { previewId, artifact } = await publish();
    const cookie = await cookieFor(previewId);
    expect((await authedGet(previewId, "/", {}, cookie)).status).toBe(200);
    await writeFile(join(artifact.serveDirectory, "index.html"), "tampered and longer");
    const res = await authedGet(previewId, "/", {}, cookie);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("");
    // Cache was evicted; the next request re-runs lookup, which reports corruption (500).
    expect((await authedGet(previewId, "/about/", {}, cookie)).status).toBe(500);
  });

  test("a stored file replaced by a symlink fails closed", async () => {
    const { previewId, artifact } = await publish();
    const cookie = await cookieFor(previewId);
    expect((await authedGet(previewId, "/robots.txt", {}, cookie)).status).toBe(200);
    await writeFile(join(root, "outside.txt"), "User-agent: *"); // same size as robots.txt
    await rm(join(artifact.serveDirectory, "robots.txt"));
    await symlink(join(root, "outside.txt"), join(artifact.serveDirectory, "robots.txt"));
    const res = await authedGet(previewId, "/robots.txt", {}, cookie);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("");
  });

  test("a tampered artifact is not served on first use", async () => {
    const { previewId, artifact } = await publish();
    await writeFile(join(artifact.serveDirectory, "docs.html"), "x");
    const res = await authedGet(previewId, "/");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("");
  });

  test("two previews of the same artifact share one verified lookup", async () => {
    const first = await publish();
    const created = previews.create({ projectId, digest: first.artifact.digest, ttlMs: 60_000 });
    if (!created.ok) throw new Error("create failed");
    let lookups = 0;
    const counting = createPreviewGateway({
      baseDomain: BASE,
      secret: SECRET,
      previews,
      artifacts: {
        lookup: (p, d) => {
          lookups++;
          return artifacts.lookup(p, d);
        },
        open: (descriptor, entry) => artifacts.open(descriptor, entry),
      },
      now: () => now,
    });
    for (const id of [first.previewId, created.previewId, first.previewId]) {
      const cookieRes = await counting.fetch(new Request(urlOf(id, `/?mf_token=${token(id)}`)));
      const cookie = (cookieRes.headers.get("set-cookie") as string).split(";")[0] as string;
      const res = await counting.fetch(new Request(urlOf(id, "/"), { headers: { cookie } }));
      expect(res.status).toBe(200);
    }
    expect(lookups).toBe(1);
  });
});

describe("management host separation", () => {
  const make = (managementHost: string) =>
    createPreviewGateway({ baseDomain: BASE, secret: SECRET, previews, artifacts, managementHost });

  test("rejects a management host that equals, sits under, or is an ancestor of the preview domain", () => {
    for (const host of [
      "example.com",
      "EXAMPLE.com",
      "preview.example.com",
      "app.example.com",
      "a.b.example.com",
      "x.preview.example.com",
      "com",
    ]) {
      expect(() => make(host)).toThrow(/managementHost/);
    }
    for (const bad of ["", "a..b", "https://admin.other.test", "admin.other.test:8080", "admin.other.test."]) {
      expect(() => make(bad)).toThrow(TypeError);
    }
  });

  test("accepts unrelated hosts, including look-alike suffixes, and the option is optional", () => {
    for (const host of ["admin.other.test", "example.org", "notexample.com", "preview.example.org", "xexample.com"]) {
      expect(() => make(host)).not.toThrow();
    }
    expect(() => createPreviewGateway({ baseDomain: BASE, secret: SECRET, previews, artifacts })).not.toThrow();
  });
});

describe("descriptor cache bounds", () => {
  type Manifest = ArtifactDescriptor["manifest"];
  const synthetic = (digest: string, entryCount = 1): ArtifactDescriptor => {
    const entries = Array.from({ length: entryCount }, (_, i) => ({
      path: `f${i}.txt`,
      size: 1,
      sha256: "0".repeat(64),
    }));
    const manifest: Manifest = { version: 1, entries, totalBytes: entryCount, digest };
    return Object.freeze({ projectId, digest, manifest, serveDirectory: join(workDir, "nowhere") });
  };
  const digestN = (n: number) => n.toString(16).padStart(64, "0");

  /**
   * Gateway over a fake lookup (a test double, tests only). `visit` creates a preview for a
   * digest, mints credentials through the real token-to-cookie exchange, then requests
   * `/nope`, which resolves to no manifest entry, so no file is ever touched.
   */
  function rigWithCookies(lookup: (digest: string) => Promise<ArtifactDescriptor | undefined>) {
    const calls: string[] = [];
    const gw = createPreviewGateway({
      baseDomain: BASE,
      secret: SECRET,
      previews,
      artifacts: {
        open: () => Promise.reject(new Error("a synthetic artifact has no files")),
        lookup: (_project, digest) => {
          calls.push(digest);
          return lookup(digest);
        },
      },
      now: () => now,
    });
    async function visit(digest: string): Promise<Response> {
      const created = previews.create({ projectId, digest, ttlMs: 600_000 });
      if (!created.ok) throw new Error("create failed");
      const exchange = await gw.fetch(new Request(urlOf(created.previewId, `/?mf_token=${token(created.previewId)}`)));
      const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
      return gw.fetch(new Request(urlOf(created.previewId, "/nope"), { headers: { cookie } }));
    }
    return { gw: { visit }, calls };
  }

  test("total cached manifest entries are bounded, not only the artifact count", async () => {
    const half = CACHE_MAX_ENTRIES / 2;
    const { gw, calls } = rigWithCookies((digest) => Promise.resolve(synthetic(digest, half)));
    const [a, b, c] = [digestN(1), digestN(2), digestN(3)];
    await gw.visit(a);
    await gw.visit(b);
    expect(calls).toEqual([a, b]);
    await gw.visit(b); // still cached: exactly at the bound
    expect(calls).toEqual([a, b]);
    await gw.visit(c); // pushes the total over the bound; the oldest (a) goes
    await gw.visit(b);
    expect(calls).toEqual([a, b, c]);
    await gw.visit(a);
    expect(calls).toEqual([a, b, c, a]);
    expect(CACHE_MAX_ENTRIES).toBeGreaterThanOrEqual(10_000); // one persisted-max artifact always fits
  });

  test("the artifact count is bounded too", async () => {
    const { gw, calls } = rigWithCookies((digest) => Promise.resolve(synthetic(digest)));
    for (let i = 0; i < CACHE_MAX_ARTIFACTS + 1; i++) await gw.visit(digestN(i));
    await gw.visit(digestN(CACHE_MAX_ARTIFACTS)); // newest is cached
    expect(calls).toHaveLength(CACHE_MAX_ARTIFACTS + 1);
    await gw.visit(digestN(0)); // oldest was evicted
    expect(calls).toHaveLength(CACHE_MAX_ARTIFACTS + 2);
  });

  test("a stale failing lookup cannot evict a newer slot for the same artifact", async () => {
    const first = Promise.withResolvers<ArtifactDescriptor | undefined>();
    const k = digestN(1000);
    let kCalls = 0;
    const { gw, calls } = rigWithCookies((digest) => {
      if (digest !== k) return Promise.resolve(synthetic(digest));
      return ++kCalls === 1 ? first.promise : Promise.resolve(synthetic(digest));
    });
    const pending = gw.visit(k); // first slot for k, still pending
    await Promise.resolve();
    for (let i = 0; i < CACHE_MAX_ARTIFACTS; i++) await gw.visit(digestN(i)); // pushes k's pending slot out
    expect((await gw.visit(k)).status).toBe(404); // second, newer slot for k
    expect(calls.filter((d) => d === k)).toHaveLength(2);
    first.reject(new Error("late failure"));
    expect((await pending).status).toBe(500);
    expect((await gw.visit(k)).status).toBe(404);
    expect(calls.filter((d) => d === k)).toHaveLength(2); // the newer slot survived
  });

  test("a late miss does not evict a newer slot either", async () => {
    const first = Promise.withResolvers<ArtifactDescriptor | undefined>();
    const k = digestN(2000);
    let kCalls = 0;
    const { gw, calls } = rigWithCookies((digest) => {
      if (digest !== k) return Promise.resolve(synthetic(digest));
      return ++kCalls === 1 ? first.promise : Promise.resolve(synthetic(digest));
    });
    const pending = gw.visit(k);
    await Promise.resolve();
    for (let i = 0; i < CACHE_MAX_ARTIFACTS; i++) await gw.visit(digestN(i));
    await gw.visit(k);
    first.resolve(undefined);
    expect((await pending).status).toBe(404);
    await gw.visit(k);
    expect(calls.filter((d) => d === k)).toHaveLength(2);
  });
});
