import { describe, expect, it } from "vitest";
import {
  addDomainSchema,
  authProviderSchema,
  confirmTextSchema,
  createPreviewSchema,
  createProjectSchema,
  databaseQuotaSchema,
  envSetSchema,
  loginSchema,
  projectSettingsSchema,
  publishSchema,
} from "./schemas";
import { zodForm } from "./typed-schema";

const D = "ab".repeat(32);

describe("project forms", () => {
  it("create: empty name and group send nothing; values are trimmed", () => {
    expect(createProjectSchema.parse({ name: "", group: "" })).toEqual({});
    expect(createProjectSchema.parse({ name: "  Loja do Zé ", group: " clinicare " })).toEqual({ name: "Loja do Zé", group: "clinicare" });
  });

  it.each(["Clinicare", "-a", "a-", "a_b", "x".repeat(41)])("refuses group %j", (group) => {
    expect(createProjectSchema.safeParse({ name: "", group }).success).toBe(false);
  });

  it("names: at most 64 code points, no control or line-separator characters", () => {
    expect(createProjectSchema.safeParse({ name: "é".repeat(64), group: "" }).success).toBe(true);
    expect(createProjectSchema.safeParse({ name: "😀".repeat(64), group: "" }).success).toBe(true);
    expect(createProjectSchema.safeParse({ name: "x".repeat(65), group: "" }).success).toBe(false);
    expect(createProjectSchema.safeParse({ name: "a\nb", group: "" }).success).toBe(false);
    expect(createProjectSchema.safeParse({ name: "a\u2028b", group: "" }).success).toBe(false);
    expect(createProjectSchema.safeParse({ name: "a\u200bb", group: "" }).success).toBe(false);
  });

  it("settings: empty clears (null)", () => {
    expect(projectSettingsSchema.parse({ name: "", group: "" })).toEqual({ name: null, group: null, slug: null });
    expect(projectSettingsSchema.parse({ name: "Site", group: "g-1", slug: "site" })).toEqual({ name: "Site", group: "g-1", slug: "site" });
  });
});

describe("login", () => {
  it("needs a password", () => {
    expect(loginSchema.safeParse({ password: "" }).success).toBe(false);
    expect(loginSchema.parse({ password: "x" })).toEqual({ password: "x" });
  });
});

describe("preview and publish", () => {
  it("converts hours to seconds, lowercases the digest and drops an empty slug", () => {
    expect(createPreviewSchema.parse({ digest: ` ${D.toUpperCase()} `, ttlHours: "24", slug: "" })).toEqual({ digest: D, ttlSeconds: 86_400 });
    expect(createPreviewSchema.parse({ digest: D, ttlHours: 1, slug: "loja-do-ze" })).toEqual({ digest: D, ttlSeconds: 3600, slug: "loja-do-ze" });
  });

  it.each([
    [{ digest: "abc", ttlHours: 1, slug: "" }],
    [{ digest: D, ttlHours: 0, slug: "" }],
    [{ digest: D, ttlHours: 169, slug: "" }],
    [{ digest: D, ttlHours: 1.5, slug: "" }],
    [{ digest: D, ttlHours: "", slug: "" }],
    [{ digest: D, ttlHours: 1, slug: "Loja" }],
    [{ digest: D, ttlHours: 1, slug: "a--b" }],
  ])("refuses %j", (input) => {
    expect(createPreviewSchema.safeParse(input).success).toBe(false);
  });

  it("publish defaults to not direct", () => {
    expect(publishSchema.parse({ digest: D })).toEqual({ digest: D, direct: false });
  });
});

describe("environment", () => {
  const row = (name: string, value = "v") => ({ name, value });

  it("accepts valid names and values", () => {
    expect(envSetSchema.parse({ scope: "both", rows: [row("API_KEY"), row("_X1")], apply: true }).rows).toHaveLength(2);
  });

  it.each(["api_key", "1ABC", "PORT", "NODE_OPTIONS", "MANYFORGE_X", "BUN_ENV", "A-B"])("refuses name %j", (name) => {
    expect(envSetSchema.safeParse({ scope: "preview", rows: [row(name)], apply: false }).success).toBe(false);
  });

  it("refuses repeated names, NUL, oversized values and an empty list", () => {
    expect(envSetSchema.safeParse({ scope: "preview", rows: [row("A"), row("A")], apply: false }).success).toBe(false);
    expect(envSetSchema.safeParse({ scope: "preview", rows: [row("A", "a\u0000b")], apply: false }).success).toBe(false);
    expect(envSetSchema.safeParse({ scope: "preview", rows: [row("A", "é".repeat(16 * 1024 + 1))], apply: false }).success).toBe(false);
    expect(envSetSchema.safeParse({ scope: "preview", rows: [], apply: false }).success).toBe(false);
  });
});

describe("domains, auth, database, confirmation", () => {
  it("normalises a hostname and refuses invalid ones", () => {
    expect(addDomainSchema.parse({ hostname: " WWW.Loja.com.br " })).toEqual({ hostname: "www.loja.com.br", primary: false });
    for (const hostname of ["localhost", "loja", "*.loja.com", "loja.com.", "-a.com", "a_b.com", "1.2.3.4:80"]) {
      expect(addDomainSchema.safeParse({ hostname }).success, hostname).toBe(false);
    }
  });

  it("checks provider credentials without echoing them", () => {
    expect(authProviderSchema.parse({ provider: "github", clientId: "abc", clientSecret: "s3cr3t" })).toEqual({
      provider: "github",
      clientId: "abc",
      clientSecret: "s3cr3t",
      enabled: true,
    });
    const result = authProviderSchema.safeParse({ provider: "google", clientId: "abc", clientSecret: "has space" });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues.map((i) => i.message))).not.toContain("has space");
    expect(authProviderSchema.safeParse({ provider: "gitlab", clientId: "a", clientSecret: "b" }).success).toBe(false);
  });

  it("converts the quota to bytes", () => {
    expect(databaseQuotaSchema.parse({ quotaMiB: "2048" })).toEqual({ quotaBytes: 2048 * 1024 * 1024 });
    expect(databaseQuotaSchema.safeParse({ quotaMiB: 0 }).success).toBe(false);
  });

  it("typed confirmation must match exactly", () => {
    const schema = confirmTextSchema("prj_123");
    expect(schema.safeParse({ confirm: "prj_123" }).success).toBe(true);
    expect(schema.safeParse({ confirm: "prj_123 " }).success).toBe(false);
  });
});

describe("VeeValidate adapter", () => {
  it("returns the transformed value on success", async () => {
    const result = await zodForm(createPreviewSchema).parse({ digest: D, ttlHours: 2, slug: "" });
    expect(result).toEqual({ value: { digest: D, ttlSeconds: 7200 }, errors: [] });
  });

  it("groups errors by path in VeeValidate's notation", async () => {
    const result = await zodForm(envSetSchema).parse({ scope: "preview", rows: [{ name: "bad", value: "" }, { name: "OK", value: "" }], apply: false });
    expect(result.value).toBeUndefined();
    expect(result.errors.map((e) => e.path)).toEqual(["rows[0].name"]);
    expect(result.errors[0]!.errors.length).toBeGreaterThan(0);
  });
});

describe("bulk and secret additions", () => {
  it("bulk group: a slug, or empty to clear (null)", async () => {
    const { bulkGroupSchema } = await import("./schemas");
    expect(bulkGroupSchema.parse({ group: " clinicare " })).toEqual({ group: "clinicare" });
    expect(bulkGroupSchema.parse({ group: "" })).toEqual({ group: null });
    expect(bulkGroupSchema.safeParse({ group: "Clinica" }).success).toBe(false);
  });

  it("env rows are secret unless said otherwise", () => {
    const parsed = envSetSchema.parse({ scope: "preview", rows: [{ name: "A", value: "1" }, { name: "B", value: "2", secret: false }], apply: false });
    expect(parsed.rows.map((r) => r.secret)).toEqual([true, false]);
  });
});
