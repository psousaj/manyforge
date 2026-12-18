import { describe, expect, it } from "vitest";
import { envListSchema } from "@/api/schemas";
import { editPatch, type EnvVariable, formSetEntries, scopeVariables, secretMap, showFieldError, supportsSecretFlag } from "./env";

const scope = (extra: Record<string, unknown>) => ({ scope: "production", revision: 3, updatedAt: null, names: ["API_KEY", "PUBLIC_URL", "DATABASE_URL"], managed: ["DATABASE_URL"], ...extra });

describe("env list parsing", () => {
  it("accepts the secret flag and tolerates servers that do not send it", () => {
    const withFlag = envListSchema.parse({
      scopes: [scope({ variables: [{ name: "API_KEY", secret: true }, { name: "PUBLIC_URL", secret: false, value: "https://x" }] })],
    });
    expect(withFlag.scopes[0]?.variables?.[1]).toEqual({ name: "PUBLIC_URL", secret: false, value: "https://x" });
    const legacy = envListSchema.parse({ scopes: [scope({})] });
    expect(legacy.scopes[0]?.variables).toBeUndefined();
    expect(supportsSecretFlag(withFlag.scopes)).toBe(true);
    expect(supportsSecretFlag(legacy.scopes)).toBe(false);
    expect(supportsSecretFlag([])).toBe(false);
    expect(envListSchema.safeParse({ scopes: [scope({ variables: [{ name: "A" }] })] }).success).toBe(false);
  });

  it("rows: managed first, values only for non-secret variables, everything secret on a legacy server", () => {
    const parsed = envListSchema.parse({
      scopes: [scope({ variables: [{ name: "API_KEY", secret: true }, { name: "PUBLIC_URL", secret: false, value: "https://x" }] })],
    });
    expect(scopeVariables(parsed.scopes[0]!)).toEqual([
      { name: "DATABASE_URL", secret: true, value: null, managed: true },
      { name: "API_KEY", secret: true, value: null, managed: false },
      { name: "PUBLIC_URL", secret: false, value: "https://x", managed: false },
    ]);
    const legacy = envListSchema.parse({ scopes: [scope({})] });
    expect(scopeVariables(legacy.scopes[0]!).every((v) => v.secret && v.value === null)).toBe(true);
  });
});

const secretVar: EnvVariable = { name: "API_KEY", secret: true, value: null, managed: false };
const plainVar: EnvVariable = { name: "PUBLIC_URL", secret: false, value: "https://a", managed: false };

describe("inline edit patch", () => {
  it("secret variable: empty keeps it; a typed value replaces it as secret", () => {
    expect(editPatch(secretVar, { value: "", secret: true }, true)).toEqual({ ok: false, reason: "unchanged" });
    expect(editPatch(secretVar, { value: "s3", secret: true }, true)).toMatchObject({ ok: true, patch: { set: { API_KEY: { value: "s3", secret: true } } } });
  });

  it("secret -> not secret needs the value typed", () => {
    expect(editPatch(secretVar, { value: "", secret: false }, true)).toEqual({ ok: false, reason: "value_required" });
    expect(editPatch(secretVar, { value: "v", secret: false }, true)).toMatchObject({ ok: true, patch: { set: { API_KEY: { value: "v", secret: false } } } });
  });

  it("non-secret variable: value change, or marking secret without touching the value", () => {
    expect(editPatch(plainVar, { value: "https://a", secret: false }, true)).toEqual({ ok: false, reason: "unchanged" });
    expect(editPatch(plainVar, { value: "https://b", secret: false }, true)).toMatchObject({ patch: { set: { PUBLIC_URL: { value: "https://b", secret: false } } } });
    expect(editPatch(plainVar, { value: "https://a", secret: true }, true)).toMatchObject({ patch: { secret: { PUBLIC_URL: true } } });
    expect(editPatch(plainVar, { value: "https://b", secret: true }, true)).toMatchObject({ patch: { set: { PUBLIC_URL: { value: "https://b", secret: true } } } });
  });

  it("a server without the flag gets a plain string, and an empty field changes nothing", () => {
    expect(editPatch(secretVar, { value: "", secret: true }, false)).toEqual({ ok: false, reason: "unchanged" });
    expect(editPatch(secretVar, { value: "x", secret: false }, false)).toMatchObject({ patch: { set: { API_KEY: "x" } } });
  });
});

describe("form and bulk helpers", () => {
  it("set entries use the object form only when the server knows the flag", () => {
    const rows = [{ name: "A", value: "1", secret: true }, { name: "B", value: "2", secret: false }];
    expect(formSetEntries(rows, true)).toEqual({ A: { value: "1", secret: true }, B: { value: "2", secret: false } });
    expect(formSetEntries(rows, false)).toEqual({ A: "1", B: "2" });
  });

  it("marks only selected, non-secret, non-managed variables", () => {
    const vars: EnvVariable[] = [secretVar, plainVar, { name: "DATABASE_URL", secret: true, value: null, managed: true }];
    expect(secretMap(vars, ["API_KEY", "PUBLIC_URL", "DATABASE_URL"])).toEqual({ PUBLIC_URL: true });
    expect(secretMap(vars, [])).toEqual({});
  });

  it("an untouched row shows no error until it is left or the form is submitted", () => {
    const path = "rows[0].name";
    expect(showFieldError(path, { touched: new Set(), submitted: false })).toBe(false);
    expect(showFieldError(path, { touched: new Set([path]), submitted: false })).toBe(true);
    expect(showFieldError(path, { touched: new Set(), submitted: true })).toBe(true);
  });
});
