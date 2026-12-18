import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCaddyfile } from "./caddyfile";
import { ConfigError, loadConfig } from "./config";
import { startServer } from "./server";
import { ARTIFACT_UPLOAD_CONTENT_TYPE, encodeArtifactUpload } from "./upload-format";

const COMMON = {
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: "forge.example.com.br",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "3080",
};
const FLAT = { ...COMMON, MANYFORGE_HOST_LAYOUT: "flat", MANYFORGE_BASE_DOMAIN: "example.com.br" };
const NESTED = {
  ...COMMON,
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
};

function problems(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("expected loadConfig to throw");
}

describe("MANYFORGE_HOST_LAYOUT=flat", () => {
  test("one shared base domain feeds both the site and the preview base", () => {
    const config = loadConfig(FLAT);
    expect(config).toMatchObject({
      hostLayout: "flat",
      managementHost: "forge.example.com.br",
      previewBaseDomain: "example.com.br",
      siteBaseDomain: "example.com.br",
    });
  });

  test("the base domain is required, and the two nested domains are refused", () => {
    const without: Record<string, string | undefined> = { ...FLAT };
    delete without.MANYFORGE_BASE_DOMAIN;
    expect(problems(without)).toContain("MANYFORGE_BASE_DOMAIN is required");
    expect(problems({ ...FLAT, MANYFORGE_BASE_DOMAIN: "" })).toContain("MANYFORGE_BASE_DOMAIN is required");
    for (const name of ["MANYFORGE_PREVIEW_BASE_DOMAIN", "MANYFORGE_SITE_BASE_DOMAIN"]) {
      expect(problems({ ...FLAT, [name]: "x.example.com.br" })).toContain(
        `${name} must not be set when MANYFORGE_HOST_LAYOUT is "flat" (use MANYFORGE_BASE_DOMAIN)`,
      );
    }
  });

  test("the management host must be one ordinary label under the base", () => {
    for (const host of [
      "example.com.br",
      "a.b.example.com.br",
      "forge.example.org",
      "prj-00000000-0000-4000-8000-000000000000.example.com.br",
      "prj-x.example.com.br",
      "pv-x.example.com.br",
      "PV-x.example.com.br",
    ]) {
      const found = problems({ ...FLAT, MANYFORGE_MANAGEMENT_HOST: host });
      expect(
        found.some((p) => p.startsWith("management host is not valid for the flat host layout")),
        host,
      ).toBe(true);
    }
    expect(loadConfig({ ...FLAT, MANYFORGE_MANAGEMENT_HOST: "Forge.Example.Com.Br" }).managementHost).toBe(
      "forge.example.com.br",
    );
  });

  test("a bad base domain is reported once, without echoing it", () => {
    const found = problems({ ...FLAT, MANYFORGE_BASE_DOMAIN: "https://x.example" });
    expect(found).toContain(
      'MANYFORGE_BASE_DOMAIN must be a DNS name (labels of a-z, 0-9, "-"; no scheme, port, trailing dot or IP)',
    );
    expect(found.join("\n")).not.toContain("https://x.example");
  });

  test("the layout value must be exactly nested or flat", () => {
    for (const value of ["Flat", "flat ", "single", "FLAT", "1"]) {
      expect(problems({ ...FLAT, MANYFORGE_HOST_LAYOUT: value })).toContain(
        'MANYFORGE_HOST_LAYOUT must be "nested" or "flat"',
      );
    }
  });
});

describe("the nested layout is unchanged", () => {
  test("it is the default, and the three domains are still required", () => {
    expect(loadConfig(NESTED)).toMatchObject({
      hostLayout: "nested",
      managementHost: "manage.forge.example",
      previewBaseDomain: "forge-previews.example",
      siteBaseDomain: "forge-sites.example",
    });
    expect(loadConfig({ ...NESTED, MANYFORGE_HOST_LAYOUT: "nested" }).hostLayout).toBe("nested");
    for (const name of ["MANYFORGE_PREVIEW_BASE_DOMAIN", "MANYFORGE_SITE_BASE_DOMAIN"]) {
      const env: Record<string, string | undefined> = { ...NESTED };
      delete env[name];
      expect(problems(env)).toContain(`${name} is required`);
    }
  });

  test("MANYFORGE_BASE_DOMAIN is refused without the flat layout", () => {
    expect(problems({ ...NESTED, MANYFORGE_BASE_DOMAIN: "example.com.br" })).toContain(
      'MANYFORGE_BASE_DOMAIN must not be set unless MANYFORGE_HOST_LAYOUT is "flat"',
    );
  });

  test("the overlap guards still reject overlapping nested layouts, and the flat shape is not accepted in nested mode", () => {
    // The very layout the flat mode exists for is refused unless it is asked for explicitly.
    const base = "example.com.br";
    const overlapping = {
      ...COMMON,
      MANYFORGE_MANAGEMENT_HOST: `forge.${base}`,
      MANYFORGE_PREVIEW_BASE_DOMAIN: base,
      MANYFORGE_SITE_BASE_DOMAIN: base,
    };
    const found = problems(overlapping);
    expect(found.some((p) => p.startsWith("management host and preview base domain overlap"))).toBe(true);
    expect(found.some((p) => p.startsWith("site base domain overlaps another domain"))).toBe(true);
    for (const site of ["sites.forge-previews.example", "forge-previews.example", "forge.example"]) {
      expect(problems({ ...NESTED, MANYFORGE_MANAGEMENT_HOST: "forge.example", MANYFORGE_SITE_BASE_DOMAIN: site }).length).toBeGreaterThan(0);
    }
  });
});

describe("flat layout over a real socket (env -> loadConfig -> startServer)", () => {
  test("serves the management API, a preview and a published site on flat hosts", async () => {
    const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "manyforge-flat-start-")));
    await chmod(dataRoot, 0o700);
    const printed: string[] = [];
    const running = await startServer(
      { ...loadConfig({ ...FLAT, MANYFORGE_DATA_ROOT: dataRoot }), listenPort: 0 },
      { print: (text) => printed.push(text) },
    );
    try {
      const origin = `http://127.0.0.1:${running.port}`;
      const via = (host: string, path: string, init: RequestInit = {}) =>
        fetch(`${origin}${path}`, { ...init, redirect: "manual", headers: { ...(init.headers as object), host } });
      const adminToken = /mfk_[A-Za-z0-9_-]{43}/.exec(printed[0] as string)?.[0] as string;
      const mgmt = { authorization: `Bearer ${adminToken}` };

      // The nested-mode management host is unknown here; the flat one works.
      expect((await via("manage.forge.example", "/v1/projects", { method: "POST", headers: mgmt })).status).toBe(404);
      const created = await via("forge.example.com.br", "/v1/projects", { method: "POST", headers: mgmt });
      expect(created.status).toBe(201);
      const project = (await created.json()) as { id: string; siteUrl: string; siteShortId: string };
      expect(project.siteUrl).toBe(`https://${project.siteShortId}.example.com.br/`);

      const encoded = encodeArtifactUpload({ "index.html": "<h1>flat over http</h1>" });
      const up = await via("forge.example.com.br", `/v1/projects/${project.id}/artifacts`, {
        method: "POST",
        body: encoded.body,
        headers: { ...mgmt, "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE },
      });
      expect(up.status).toBe(201);
      const json = { ...mgmt, "content-type": "application/json" };
      const pv = await via("forge.example.com.br", `/v1/projects/${project.id}/previews`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ digest: encoded.digest, ttlSeconds: 60 }),
      });
      const access = new URL(((await pv.json()) as { accessUrl: string }).accessUrl);
      expect(access.host).toMatch(/^pv-[a-z0-9]{12}\.example\.com\.br$/);
      const exchange = await via(access.host, `${access.pathname}${access.search}`);
      expect(exchange.status).toBe(303);
      const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
      expect(await (await via(access.host, "/", { headers: { cookie } })).text()).toBe("<h1>flat over http</h1>");

      const pub = await via("forge.example.com.br", `/v1/projects/${project.id}/publish`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ digest: encoded.digest, expectedCurrentDigest: null }),
      });
      expect(pub.status).toBe(200);
      expect(await (await via(new URL(project.siteUrl).host, "/")).text()).toBe("<h1>flat over http</h1>");
      expect((await via("other.example.com.br", "/")).status).toBe(404);
    } finally {
      await running.stop();
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
});

describe("MANYFORGE_SITE_RESERVED_LABELS", () => {
  test("is empty by default, and a comma-separated list is trimmed, lowercased and de-duplicated", () => {
    expect(loadConfig(FLAT).siteReservedLabels).toEqual([]);
    expect(loadConfig({ ...FLAT, MANYFORGE_SITE_RESERVED_LABELS: "" }).siteReservedLabels).toEqual([]);
    expect(loadConfig({ ...FLAT, MANYFORGE_SITE_RESERVED_LABELS: "memory" }).siteReservedLabels).toEqual(["memory"]);
    expect(loadConfig({ ...FLAT, MANYFORGE_SITE_RESERVED_LABELS: " Memory , www,api,memory " }).siteReservedLabels).toEqual(["memory", "www", "api"]);
    expect(loadConfig({ ...NESTED, MANYFORGE_SITE_RESERVED_LABELS: "ops" }).siteReservedLabels).toEqual(["ops"]);
  });

  test("a malformed list is one problem that names the variable and never echoes the value", () => {
    for (const value of ["a,,b", ",", "a b", "a.b", "-a", "a-", "ü", "a_b", "x".repeat(64), Array.from({ length: 201 }, (_, i) => `l${i}`).join(",")]) {
      const found = problems({ ...FLAT, MANYFORGE_SITE_RESERVED_LABELS: value });
      expect(found.filter((p) => p.includes("MANYFORGE_SITE_RESERVED_LABELS")), value.slice(0, 20)).toHaveLength(1);
    }
    expect(problems({ ...FLAT, MANYFORGE_SITE_RESERVED_LABELS: "a b" }).join(" ")).not.toContain("a b");
  });

  test("reaches the running server: a listed label is refused as a slug, an unlisted one is accepted", async () => {
    const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "manyforge-reserved-start-")));
    await chmod(dataRoot, 0o700);
    const printed: string[] = [];
    const running = await startServer(
      { ...loadConfig({ ...FLAT, MANYFORGE_DATA_ROOT: dataRoot, MANYFORGE_SITE_RESERVED_LABELS: "memory,www" }), listenPort: 0 },
      { print: (text) => printed.push(text) },
    );
    try {
      const adminToken = /mfk_[A-Za-z0-9_-]{43}/.exec(printed[0] as string)?.[0] as string;
      const create = (slug: string) =>
        fetch(`http://127.0.0.1:${running.port}/v1/projects`, {
          method: "POST",
          redirect: "manual",
          headers: { host: "forge.example.com.br", authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
          body: JSON.stringify({ slug }),
        });
      for (const slug of ["memory", "Memory", "forge"]) {
        const reply = await create(slug);
        expect([slug, reply.status, ((await reply.json()) as { error: { code: string } }).error.code]).toEqual([slug, 422, "site_slug_reserved"]);
      }
      const ok = await create("meu-judoca");
      expect(ok.status).toBe(201);
      const project = (await ok.json()) as { siteUrl: string; siteSlug: string };
      expect([project.siteSlug, project.siteUrl]).toEqual(["meu-judoca", "https://meu-judoca.example.com.br/"]);
    } finally {
      await running.stop();
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
});

describe("the generated Caddyfile follows the layout", () => {
  const tls = { askPort: 3081, ca: "internal" as const, httpPort: 80, httpsPort: 443 };

  test("flat: the management host and one wildcard under the base, no preview wildcard", () => {
    const out = generateCaddyfile({ ...loadConfig(FLAT), tls });
    expect(out).toContain("@managed host forge.example.com.br *.example.com.br\n");
    expect(out).not.toContain(".preview.");
  });

  test("nested: unchanged", () => {
    const out = generateCaddyfile({ ...loadConfig(NESTED), tls });
    expect(out).toContain("@managed host manage.forge.example *.preview.forge-previews.example *.forge-sites.example\n");
  });
});
