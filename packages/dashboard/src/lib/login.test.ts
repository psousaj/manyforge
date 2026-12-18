import { describe, expect, it } from "vitest";
import { ApiError } from "@/api";
import { safeRedirect } from "./redirect";
import { loginFailureMessage } from "./login";

const err = (status: number, code = "x", retryAfterSeconds: number | null = null) =>
  new ApiError({ status, code, message: code, retryAfterSeconds });

describe("login failure messages", () => {
  it("wrong password", () => expect(loginFailureMessage(err(401))).toBe("Senha incorreta."));
  it("lockout on 429 and 423", () => {
    expect(loginFailureMessage(err(429))).toContain("bloqueado");
    expect(loginFailureMessage(err(423, "locked", 900))).toContain("15 min");
  });
  it("login disabled (404)", () => expect(loginFailureMessage(err(404))).toContain("desativado"));
  it("other failures show the code", () => expect(loginFailureMessage(err(0, "network_error"))).toContain("network_error"));
});

describe("return path after login", () => {
  it("keeps in-app paths only", () => {
    expect(safeRedirect("/projetos/prj_1/env?x=1")).toBe("/projetos/prj_1/env?x=1");
    expect(safeRedirect("//evil.example")).toBe("/");
    expect(safeRedirect("/\\evil.example")).toBe("/");
    expect(safeRedirect("https://evil.example")).toBe("/");
    expect(safeRedirect(undefined)).toBe("/");
    expect(safeRedirect(["/a"])).toBe("/");
  });
});
