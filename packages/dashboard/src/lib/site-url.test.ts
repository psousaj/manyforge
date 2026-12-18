import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { createdProjectSchema, projectPageSchema, projectPatchedSchema } from "@/api/schemas";
import SiteAddresses from "@/components/SiteAddresses.vue";
import SiteSlugField from "@/components/SiteSlugField.vue";
import { createProjectSchema, projectSettingsSchema } from "@/forms/schemas";
import { displayUrl, otherSiteUrls, shortIdSiteUrl, siteBaseOf, slugSiteUrl } from "./site-url";

const SLUG_URL = "https://meu-judoca.sites.example/";
const SHORT_URL = "https://s-k3j9x0a7b2cd.sites.example/";
const LEGACY_URL = "https://prj-6f1c0e8a-0000-4000-8000-000000000000.sites.example/";

describe("site host fields in API answers", () => {
  it("reads slug, short id and every address", () => {
    const page = projectPageSchema.parse({
      projects: [{ id: "p1", siteUrl: SLUG_URL, siteSlug: "meu-judoca", siteShortId: "s-k3j9x0a7b2cd", siteUrls: [SLUG_URL, SHORT_URL, LEGACY_URL], live: null }],
      nextCursor: null,
    });
    expect(page.projects[0]).toMatchObject({ siteUrl: SLUG_URL, siteSlug: "meu-judoca", siteShortId: "s-k3j9x0a7b2cd", siteUrls: [SLUG_URL, SHORT_URL, LEGACY_URL] });
  });

  it("tolerates a server from before site slugs: null slug and short id, no other addresses", () => {
    const page = projectPageSchema.parse({ projects: [{ id: "p1", siteUrl: LEGACY_URL }], nextCursor: null });
    expect(page.projects[0]).toMatchObject({ siteSlug: null, siteShortId: null, siteUrls: [] });
    const created = createdProjectSchema.parse({ id: "p1", token: "t", createdAt: "2026-12-18T00:00:00Z", siteUrl: LEGACY_URL });
    expect(created.siteUrls).toEqual([]);
    expect(projectPatchedSchema.parse({ id: "p1", group: null, name: null })).toMatchObject({ siteUrl: null, siteSlug: null, siteUrls: [] });
  });

  it("a cleared slug is null; a wrong type is refused", () => {
    expect(projectPatchedSchema.parse({ id: "p1", siteUrl: SHORT_URL, siteSlug: null, siteShortId: "s-k3j9x0a7b2cd", siteUrls: [SHORT_URL] }).siteSlug).toBeNull();
    expect(projectPatchedSchema.safeParse({ id: "p1", siteSlug: 3 }).success).toBe(false);
    expect(projectPatchedSchema.safeParse({ id: "p1", siteUrls: "x" }).success).toBe(false);
  });
});

describe("site slug in the forms", () => {
  const settings = (slug: string) => projectSettingsSchema.safeParse({ name: "", group: "", slug });

  it("accepts 1 to 40 lowercase letters, digits and single inner hyphens; folds upper case and trims", () => {
    expect(settings("meu-judoca")).toMatchObject({ success: true, data: { slug: "meu-judoca" } });
    expect(settings("  Meu-Judoca ")).toMatchObject({ success: true, data: { slug: "meu-judoca" } });
    expect(settings("a")).toMatchObject({ success: true, data: { slug: "a" } });
    expect(settings("a".repeat(40)).success).toBe(true);
    expect(settings("loja2-centro-3").success).toBe(true);
  });

  it("refuses the rest with a message", () => {
    for (const bad of ["a".repeat(41), "-loja", "loja-", "lo--ja", "loja_zé", "loja.x", "lo ja", "zé"]) {
      const result = settings(bad);
      expect(result.success, bad).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(["slug"]);
    }
  });

  it("empty clears it in settings (null) and is omitted at creation", () => {
    expect(settings("")).toMatchObject({ success: true, data: { slug: null } });
    expect(createProjectSchema.parse({ name: "", group: "", slug: "" })).toEqual({});
    expect(createProjectSchema.parse({ name: "Loja", group: "", slug: "Loja-Ze" })).toEqual({ name: "Loja", slug: "loja-ze" });
  });
});

describe("address helpers", () => {
  it("derives the site base from the canonical URL and builds the address a slug would get", () => {
    expect(siteBaseOf(SHORT_URL)).toEqual({ protocol: "https:", base: "sites.example", port: "" });
    expect(siteBaseOf("not a url")).toBeNull();
    expect(siteBaseOf("https://localhost/")).toBeNull();
    expect(slugSiteUrl(SHORT_URL, "meu-judoca")).toBe(SLUG_URL);
    expect(slugSiteUrl("http://s-k3j9x0a7b2cd.sites.test:8080/", "x")).toBe("http://x.sites.test:8080/");
    expect(slugSiteUrl(null, "x")).toBeNull();
    expect(shortIdSiteUrl(SLUG_URL, "s-k3j9x0a7b2cd")).toBe(SHORT_URL);
    expect(shortIdSiteUrl(SLUG_URL, null)).toBeNull();
  });

  it("lists the other addresses in order, without the canonical one or repeats", () => {
    expect(otherSiteUrls(SLUG_URL, [SLUG_URL, SHORT_URL, LEGACY_URL, SHORT_URL])).toEqual([SHORT_URL, LEGACY_URL]);
    expect(otherSiteUrls(null, [SHORT_URL])).toEqual([SHORT_URL]);
    expect(displayUrl(SLUG_URL)).toBe("meu-judoca.sites.example");
  });
});

describe("SiteAddresses", () => {
  it("links the canonical address and folds the others", () => {
    const wrapper = mount(SiteAddresses, { props: { siteUrl: SLUG_URL, siteUrls: [SLUG_URL, SHORT_URL, LEGACY_URL] } });
    expect(wrapper.find(`a[href="${SLUG_URL}"]`).text()).toBe("meu-judoca.sites.example");
    expect(wrapper.find('[aria-label="Copiar endereço do site"]').exists()).toBe(true);
    expect(wrapper.find("summary").text()).toContain("outros endereços (2)");
    expect(wrapper.findAll("details li a").map((a) => a.attributes("href"))).toEqual([SHORT_URL, LEGACY_URL]);
  });

  it("no disclosure when there is nothing else; nothing at all without a URL", () => {
    expect(mount(SiteAddresses, { props: { siteUrl: SHORT_URL, siteUrls: [] } }).find("details").exists()).toBe(false);
    expect(mount(SiteAddresses, { props: { siteUrl: null, siteUrls: [] } }).html()).not.toContain("<a");
  });
});

describe("SiteSlugField", () => {
  const field = (modelValue: string, extra: Record<string, unknown> = {}) =>
    mount(SiteSlugField, { props: { id: "slug", modelValue, siteUrl: SHORT_URL, shortId: "s-k3j9x0a7b2cd", ...extra } });

  it("previews the resulting address, folded to lower case", () => {
    expect(field("Meu-Judoca").find("#slug-preview").text()).toContain("meu-judoca.sites.example");
  });

  it("empty shows the short-id address; an invalid value previews nothing", () => {
    expect(field("").find("#slug-preview").text()).toContain("s-k3j9x0a7b2cd.sites.example");
    expect(field("-x").find("#slug-preview").text()).toBe("");
  });

  it("the clear button empties the field and only shows with a value", async () => {
    const wrapper = field("meu-judoca");
    await wrapper.find('[aria-label="Limpar endereço do site"]').trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual([""]);
    expect(field("").find('[aria-label="Limpar endereço do site"]').exists()).toBe(false);
  });

  it("the placeholder, and the warning about Auth callbacks and old links when asked", () => {
    const plain = field("");
    expect(plain.find("input").attributes("placeholder")).toBe("meu-judoca");
    expect(plain.find("#slug-warning").exists()).toBe(false);
    const warned = field("x", { warnChange: true });
    expect(warned.find("#slug-warning").text()).toMatch(/URL de retorno do Auth.*Google.*GitHub.*endereço anterior/s);
    expect(warned.find("input").attributes("aria-describedby")).toContain("slug-warning");
  });
});
