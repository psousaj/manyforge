/**
 * Opt-in KVM suite of the gateway proxy (#14 block 5): the real production and preview gateways, behind a real
 * `Bun.serve`, in front of the real supervisor, real BoxLite microVMs, SQLite and the filesystem artifact store.
 * Nothing is mocked. Run it after `bun packages/hosting/fixtures/build.ts`:
 *
 *   MANYFORGE_HOSTING_KVM_DIR=<absolute work dir> HOME=<work>/home XDG_DATA_HOME=<work>/home/.local/share bun run test:gateway
 *
 * At most two VMs of 256 MiB (the adapter's limits enforce it); writes only below its work dir. Measurements go to
 * stdout as `RESULT {...}` lines and to `<work>/results.jsonl`.
 */
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { projectSiteLabel } from "@manyforge/gateway";
import { Controller, here, record, sleep, until, work } from "./support";

const fixtures = join(here, "..", "..", "fixtures", "out");
for (const name of ["elysia-v1", "elysia-v2", "astro-bundled"]) {
  if (!existsSync(join(fixtures, name))) throw new Error(`fixture ${name} is missing: run bun packages/hosting/fixtures/build.ts`);
}

let c: Controller;
beforeAll(async () => {
  await rm(work, { recursive: true, force: true });
  await mkdir(join(work, "home", ".local", "share"), { recursive: true });
  await mkdir(join(work, "tmp"), { recursive: true });
  c = await Controller.start("gateway");
});
afterAll(async () => {
  await c?.shutdown();
});

const siteHost = (projectId: string) => `${projectSiteLabel(projectId)}.sites.kvm.test`;
const viaGateway = (host: string, path: string, init: RequestInit & { timeoutMs?: number } = {}) => {
  const { timeoutMs, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("Host", host);
  return fetch(`http://127.0.0.1:${c.gatewayPort}${path}`, { redirect: "manual", ...rest, headers, signal: AbortSignal.timeout(timeoutMs ?? 20_000) });
};

async function previewAccess(previewId: string, expiresAt: number) {
  const { token, previewHost } = await c.call("mintToken", { previewId, expiresAt });
  const exchange = await viaGateway(previewHost, `/?mf_token=${token}`);
  expect(exchange.status).toBe(303);
  const cookie = (exchange.headers.get("set-cookie") ?? "").split(";")[0] as string;
  expect(cookie.startsWith("__Host-mf_preview=")).toBe(true);
  return { host: previewHost as string, cookie };
}

type Echo = { method: string; headers: Record<string, string>; body: string };
const SPOOF = {
  "x-forwarded-for": "6.6.6.6",
  "x-forwarded-host": "evil.example",
  "x-forwarded-proto": "http",
  "x-real-ip": "6.6.6.6",
  forwarded: "for=6.6.6.6",
  "cf-connecting-ip": "6.6.6.6",
  "x-manyforge-client-ip": "6.6.6.6",
  connection: "keep-alive, x-hop-secret",
  "x-hop-secret": "gone",
  authorization: "Bearer tenant-visible",
  "x-app-header": "kept",
};

function expectProxiedHeaders(echo: Echo, host: string) {
  const h = echo.headers;
  expect(h.host).toBe(host);
  expect(h["x-forwarded-host"]).toBe(host);
  expect(h["x-forwarded-proto"]).toBe("https");
  expect(h["x-forwarded-for"]).toBe("127.0.0.1"); // the connection's peer; the client's own claim is replaced
  for (const name of ["x-real-ip", "forwarded", "cf-connecting-ip", "x-manyforge-client-ip", "x-hop-secret"]) expect([name, h[name]]).toEqual([name, undefined]);
  expect(h.authorization).toBe("Bearer tenant-visible");
  expect(h["x-app-header"]).toBe("kept");
}

describe("Elysia through the real gateways", () => {
  let project = "";
  let v1 = "";
  let v2 = "";
  let previewId = "";
  let previewExpires = 0;

  test("a dynamic preview: token, cookie, then every method proxied to the microVM; headers rebuilt; streaming; cookies filtered", async () => {
    project = (await c.call("project")).id;
    v1 = (await c.call("upload", { projectId: project, dir: join(fixtures, "elysia-v1") })).digest;
    v2 = (await c.call("upload", { projectId: project, dir: join(fixtures, "elysia-v2") })).digest;
    await c.call("envSet", { projectId: project, scopes: ["preview"], set: { FIXTURE_GREETING: "hello-preview" } });
    await c.call("envSet", { projectId: project, scopes: ["production"], set: { FIXTURE_GREETING: "hello-production" } });
    const approved = await c.call("approve", { projectId: project, digest: v1 });
    previewId = approved.previewId;
    previewExpires = approved.expiresAt;
    await c.call("approve", { projectId: project, digest: v2 });
    await c.call("previewCreated", { previewId, projectId: project, digest: v1, expiresAt: previewExpires });

    const started = Date.now();
    const { host, cookie } = await previewAccess(previewId, previewExpires);
    // Until the instance is ready the gateway answers 503 + Retry-After, never a hang.
    const first = await until("preview ready through the gateway", async () => {
      const response = await viaGateway(host, "/", { headers: { cookie } });
      if (response.status === 503) {
        expect(response.headers.get("retry-after")).toBe("5");
        await response.arrayBuffer();
        return undefined;
      }
      return response;
    }, 180_000, 250);
    const coldMs = Date.now() - started;
    expect(first.status).toBe(200);
    expect(first.headers.get("x-robots-tag")).toBe("noindex");
    expect(await first.json()).toMatchObject({ marker: "v1", env: "hello-preview" });

    // all the allowed methods, with bodies, and the headers the app actually saw
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await viaGateway(host, "/__echo?x=1", { method, body: `payload-${method}`, headers: { cookie: `${cookie}; theme=dark`, "content-type": "text/plain", ...SPOOF } });
      expect([method, response.status]).toEqual([method, 200]);
      const echo = (await response.json()) as Echo;
      expect(echo.method).toBe(method);
      expect(echo.body).toBe(`payload-${method}`);
      expectProxiedHeaders(echo, host);
      expect(echo.headers.cookie).toBe("theme=dark"); // the preview access cookie never reaches the app
    }
    const options = await viaGateway(host, "/__echo", { method: "OPTIONS", headers: { cookie } });
    expect(((await options.json()) as Echo).method).toBe("OPTIONS");
    const head = await viaGateway(host, "/", { method: "HEAD", headers: { cookie } });
    expect([head.status, (await head.arrayBuffer()).byteLength]).toEqual([200, 0]);

    // Upgrade is refused before the app is asked
    const upgrade = await viaGateway(host, "/__echo", { headers: { cookie, upgrade: "websocket", connection: "Upgrade" } });
    expect([upgrade.status, await upgrade.text()]).toEqual([501, "websocket_unsupported"]);

    // the app's own Set-Cookie passes; the gateway's cookies and a platform-reserved name cannot be set by the tenant
    const cookies = await viaGateway(host, "/__cookies", { headers: { cookie } });
    const set = cookies.headers.getSetCookie();
    expect(set.some((line) => line.startsWith("app=1"))).toBe(true);
    expect(set.some((line) => line.startsWith("__Host-mf_preview") || line.startsWith("__Secure-mf_auth"))).toBe(false);

    // streaming: the first event arrives long before the response ends (3 ticks, 400 ms apart)
    const sse = await viaGateway(host, "/__sse", { headers: { cookie } });
    expect(sse.headers.get("content-type")).toBe("text/event-stream");
    const reader = (sse.body as ReadableStream<Uint8Array>).getReader();
    const t0 = performance.now();
    const firstChunk = await reader.read();
    const firstMs = performance.now() - t0;
    let text = new TextDecoder().decode(firstChunk.value);
    for (let r = await reader.read(); !r.done; r = await reader.read()) text += new TextDecoder().decode(r.value);
    const totalMs = performance.now() - t0;
    expect(text).toBe("data: tick-0\n\ndata: tick-1\n\ndata: tick-2\n\n");
    expect(firstMs).toBeLessThan(300);
    expect(totalMs).toBeGreaterThan(800);

    // without the cookie (or token) the preview is an empty 404, before the instance is ever asked
    expect((await viaGateway(host, "/")).status).toBe(404);
    record("gateway-preview-elysia", { coldMs, sseFirstChunkMs: Math.round(firstMs), sseTotalMs: Math.round(totalMs), setCookieSeen: set.length });
  });

  test("production: publish through the gateway, methods, reserved paths, env", async () => {
    const outcome = await c.call("publish", { projectId: project, digest: v1, expectedCurrentDigest: null });
    expect(outcome).toMatchObject({ ok: true, changed: true });
    const host = siteHost(project);
    const home = await viaGateway(host, "/");
    expect(home.status).toBe(200);
    expect(await home.json()).toMatchObject({ marker: "v1", env: "hello-production" });
    expect(home.headers.get("x-robots-tag")).toBeNull(); // noindex is for previews only
    const post = await viaGateway(host, "/__echo", { method: "POST", body: "site-post", headers: SPOOF });
    const echo = (await post.json()) as Echo;
    expect(echo.body).toBe("site-post");
    expectProxiedHeaders(echo, host);
    // reserved: platform paths never reach the app
    for (const path of ["/.manyforge/runtime.json", "/api/auth/get-session", "/api/auth"]) {
      const response = await viaGateway(host, path);
      expect([path, response.status]).toEqual([path, 404]);
      expect(await response.text()).not.toContain("health");
    }
    // the request body cap (10 MiB): a body that really is larger is refused with 413 and never reaches the app
    const big = await viaGateway(host, "/__echo", { method: "POST", body: new Uint8Array(11 * 1024 * 1024), timeoutMs: 60_000 });
    expect(big.status).toBe(413);
    await big.arrayBuffer();
    // ...and a streamed body (no Content-Length) is cut off at the cap: a 413, or the connection closed under the upload
    let chunks = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { if (chunks++ < 12) controller.enqueue(new Uint8Array(1024 * 1024)); else controller.close(); } });
    const streamed = await viaGateway(host, "/__echo", { method: "POST", body: stream, duplex: "half", timeoutMs: 60_000 } as RequestInit).then(
      async (response) => (await response.arrayBuffer(), response.status),
      () => "connection closed",
    );
    expect([413, "connection closed"]).toContain(streamed);
    const under = await viaGateway(host, "/__echo", { method: "POST", body: new Uint8Array(1024 * 1024).fill(97), timeoutMs: 60_000 });
    expect([under.status, ((await under.json()) as Echo).body.length]).toEqual([200, 1024 * 1024]); // a body under the cap still goes through
    record("gateway-request-cap", { declaredOverCap: 413, streamedOverCap: streamed });
    // the preview and the production site answer for themselves: the site never answers for a preview host
    const { host: previewHost } = await previewAccess(previewId, previewExpires).catch(() => ({ host: "" }));
    expect(previewHost).not.toBe(host);
    record("gateway-production-elysia", { ok: true });
  });

  test("publish v2 under load through the gateway: 0 failed requests, v1 then v2 and never back", async () => {
    const host = siteHost(project);
    const seen: Array<{ status: number; marker: string | null }> = [];
    let stop = false;
    const loopDone = (async () => {
      while (!stop) {
        try {
          const response = await viaGateway(host, "/", { timeoutMs: 10_000 });
          const body = response.status === 200 ? ((await response.json()) as { marker?: string }) : undefined;
          if (body === undefined) await response.arrayBuffer();
          seen.push({ status: response.status, marker: body?.marker ?? null });
        } catch {
          seen.push({ status: 0, marker: null });
        }
        await sleep(25);
      }
    })();
    await sleep(1000);
    const t = Date.now();
    const outcome = await c.call("publish", { projectId: project, digest: v2, expectedCurrentDigest: v1 });
    const rolloutMs = Date.now() - t;
    await sleep(1500);
    stop = true;
    await loopDone;
    expect(outcome).toMatchObject({ ok: true, changed: true });
    const markers: string[] = [];
    for (const s of seen) if (s.marker !== null && markers.at(-1) !== s.marker) markers.push(s.marker);
    record("gateway-switch-under-load", { rolloutMs, requests: seen.length, failed: seen.filter((s) => s.status !== 200).length, markers });
    expect(seen.filter((s) => s.status !== 200)).toEqual([]);
    expect(markers).toEqual(["v1", "v2"]);
  });

  test("isolation: a guest cannot reach the ManyForge listener, the host's public IP, the bridge gateway or another VM's published port", async () => {
    // a second VM: a preview of v2 beside the production instance
    const approved = await c.call("approve", { projectId: project, digest: v2 });
    const other = approved.previewId as string;
    await c.call("previewCreated", { previewId: other, projectId: project, digest: v2, expiresAt: approved.expiresAt });
    await until("second VM ready", async () => ((await c.call("route", { target: { kind: "preview", previewId: other } })).ok ? true : undefined), 180_000, 250);
    const prodRoute = await c.call("route", { target: { kind: "site", projectId: project } });
    const prevRoute = await c.call("route", { target: { kind: "preview", previewId: other } });
    expect(prodRoute.endpoint.port).not.toBe(prevRoute.endpoint.port);

    const fromProduction = await c.call("guestProbe", { target: { kind: "site", projectId: project }, otherPorts: [prevRoute.endpoint.port], extra: [["127.0.0.1", 3000]] });
    const fromPreview = await c.call("guestProbe", { target: { kind: "preview", previewId: other }, otherPorts: [prodRoute.endpoint.port], extra: [["127.0.0.1", 3000]] });
    for (const [label, result] of [["production guest", fromProduction], ["preview guest", fromPreview]] as const) {
      record(`isolation-none-${label.split(" ")[0]}`, { ...result, probed: Object.keys(result.verdicts).length });
      expect(result.shellCode).toBe(0);
      expect(result.verdicts["127.0.0.1:3000"]).toBe("OPEN"); // positive control: the guest's own app answers, so a BLOCKED below is a real verdict
      for (const [target, verdict] of Object.entries(result.verdicts)) if (target !== "127.0.0.1:3000") expect([label, target, verdict]).toEqual([label, target, "BLOCKED"]);
      expect(Object.keys(result.verdicts).length).toBeGreaterThan(10);
      expect(result.listenerConnections).toBe(0); // ground truth from the host: nothing connected
    }

    // the same with the one policy that gives a guest a network card: public internet only
    await c.call("deletePreview", { previewId: other });
    await c.call("setEgress", { projectId: project, egress: "public_internet" });
    const egress = await c.call("approve", { projectId: project, digest: v2 });
    await c.call("previewCreated", { previewId: egress.previewId, projectId: project, digest: v2, expiresAt: egress.expiresAt });
    await until("egress VM ready", async () => ((await c.call("route", { target: { kind: "preview", previewId: egress.previewId } })).ok ? true : undefined), 180_000, 250);
    const prodNow = await c.call("route", { target: { kind: "site", projectId: project } });
    const open = await c.call("guestProbe", { target: { kind: "preview", previewId: egress.previewId }, otherPorts: [prodNow.endpoint.port], extra: [["1.1.1.1", 443]] });
    record("isolation-public-internet", { ...open, probed: Object.keys(open.verdicts).length });
    expect(open.hasNic).not.toBe("0"); // it really has a NIC now
    expect(open.bridgeGateway).not.toBe("");
    expect(open.verdicts["1.1.1.1:443"]).toBe("OPEN"); // positive control: public egress works
    for (const [target, verdict] of Object.entries(open.verdicts)) if (target !== "1.1.1.1:443") expect([target, verdict]).toEqual([target, "BLOCKED"]);
    expect(open.listenerConnections).toBe(0);
    await c.call("deletePreview", { previewId: egress.previewId });
    await c.call("setEgress", { projectId: project, egress: "none" });
  });
});

describe("Astro SSR through the real gateways", () => {
  test("preview, then a real publish, served by the proxy", async () => {
    const project = (await c.call("project")).id;
    const digest = (await c.call("upload", { projectId: project, dir: join(fixtures, "astro-bundled") })).digest;
    const approved = await c.call("approve", { projectId: project, digest });
    await c.call("previewCreated", { previewId: approved.previewId, projectId: project, digest, expiresAt: approved.expiresAt });
    const { host, cookie } = await previewAccess(approved.previewId, approved.expiresAt);
    const page = await until("astro preview ready", async () => {
      const response = await viaGateway(host, "/", { headers: { cookie } });
      if (response.status === 503) return void (await response.arrayBuffer());
      return response;
    }, 180_000, 250);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Hosting fixture");
    expect(html).toContain("astro-bundled");
    const post = await viaGateway(host, "/api/echo", { method: "POST", body: "astro-body", headers: { cookie, "content-type": "text/plain", ...SPOOF } });
    expect(post.status).toBe(200);
    const echo = (await post.json()) as Echo;
    expect(echo.body).toBe("astro-body");
    expectProxiedHeaders(echo, host);
    await c.call("deletePreview", { previewId: approved.previewId });

    await c.call("approve", { projectId: project, digest });
    const t = Date.now();
    expect(await c.call("publish", { projectId: project, digest, expectedCurrentDigest: null })).toMatchObject({ ok: true, changed: true });
    const publishMs = Date.now() - t;
    const site = await viaGateway(siteHost(project), "/");
    expect(site.status).toBe(200);
    expect(await site.text()).toContain("astro-bundled");
    const siteEcho = await viaGateway(siteHost(project), "/api/echo", { method: "PUT", body: "site-put", headers: SPOOF });
    expect(((await siteEcho.json()) as Echo).body).toBe("site-put");
    record("gateway-astro", { publishMs });
  });
});
