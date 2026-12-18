import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { call, FLAT_BASE, FLAT_MGMT, setup, type Env } from "@manyforge/server/test-support";
import { createClient, type ReleaseChange } from "./index";
import { inProcessFetch, makeTree, type TempTree } from "./test-support";

// The SDK builds no URLs of its own: `siteUrl` and the preview `url`/`accessUrl` are whatever the
// server returns, so against a flat-layout server they are the flat single-label hosts.
let env: Env;
let tree: (TempTree & { dist: string }) | undefined;
beforeEach(async () => {
  env = await setup({ layout: "flat" });
});
afterEach(async () => {
  expect(env.internalErrors).toEqual([]);
  await env.cleanup();
  await tree?.cleanup();
});

describe("SDK against a flat-layout server", () => {
  test("siteUrl, preview url and accessUrl use the flat form, and the flow works end to end", async () => {
    const baseUrl = `https://${FLAT_MGMT}`;
    const fetcher = inProcessFetch(env);
    const admin = createClient({ baseUrl, token: env.adminToken, fetch: fetcher });
    const created = await admin.createProject();
    expect(created.siteUrl).toBe(`https://${created.siteShortId}.${FLAT_BASE}/`);
    expect(created.siteUrls).toContain(`https://prj-${created.id.slice(4)}.${FLAT_BASE}/`);

    const agent = createClient({ baseUrl, token: created.token, fetch: fetcher });
    tree = await makeTree({ "index.html": "<h1>sdk flat</h1>" });
    const uploaded = await agent.uploadArtifactFromDirectory(created.id, tree.dist);
    const preview = await agent.createPreview(created.id, uploaded.digest, 600);
    expect(preview.url).toBe(`https://pv-${preview.previewId}.${FLAT_BASE}/`);
    const access = new URL(preview.accessUrl);
    expect(access.host).toBe(`pv-${preview.previewId}.${FLAT_BASE}`);

    const exchange = await call(env.server, access.host, `${access.pathname}${access.search}`);
    const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
    expect((await call(env.server, access.host, "/", { headers: { cookie } })).text).toBe("<h1>sdk flat</h1>");

    const published = (await agent.publish(created.id, uploaded.digest, null)) as ReleaseChange; // a static project never answers 202
    expect(published.siteUrl).toBe(created.siteUrl as string);
    expect((await call(env.server, new URL(published.siteUrl as string).host, "/")).text).toBe("<h1>sdk flat</h1>");
  });
});
