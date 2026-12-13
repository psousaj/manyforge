import { describe, expect, test } from "bun:test";
import { isCustomHostname, validateCustomHostname } from "./index";

// The platform's own names: sites under one base, previews under another, the management host, the CNAME target.
const RESERVED = ["sites.forge.example", "forge-previews.example", "manage.forge.example", "pinheirodev.com.br"];
const check = (input: unknown) => validateCustomHostname(input, { reserved: RESERVED });

describe("validateCustomHostname: accepted names", () => {
  test.each([
    ["www.cliente.com.br", "www.cliente.com.br"],
    ["cliente.com.br", "cliente.com.br"],
    ["a.io", "a.io"],
    ["WWW.Cliente.COM.br", "www.cliente.com.br"],
    ["loja-1.exemplo.io", "loja-1.exemplo.io"],
    ["xn--maanas-pta.example.org", "xn--maanas-pta.example.org"],
    ["1.2.3.example.com", "1.2.3.example.com"],
    ["a".repeat(63) + ".example.com", "a".repeat(63) + ".example.com"],
  ])("%s", (input, expected) => {
    expect(check(input)).toEqual({ ok: true, hostname: expected });
    expect(isCustomHostname(expected)).toBe(true);
  });

  test("a name of exactly 253 characters is accepted, 254 is not", () => {
    const exactly253 = `${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(61)}`;
    expect(exactly253.length).toBe(253);
    expect(check(exactly253)).toEqual({ ok: true, hostname: exactly253 });
    const tooLong = `${exactly253}e`; // the last label is 62 characters, but the name is 254
    expect(tooLong.length).toBe(254);
    expect(check(tooLong)).toEqual({ ok: false, reason: "invalid_hostname" });
  });
});

describe("validateCustomHostname: invalid names", () => {
  test.each([
    ["not a string", 42],
    ["undefined", undefined],
    ["empty", ""],
    ["one label", "localhost"],
    ["a label alone", "cliente"],
    ["trailing dot", "www.cliente.com.br."],
    ["leading dot", ".cliente.com.br"],
    ["double dot", "www..cliente.com.br"],
    ["port", "www.cliente.com.br:443"],
    ["port, only digits", "cliente.com.br:8080"],
    ["wildcard", "*.cliente.com.br"],
    ["wildcard label", "w*.cliente.com.br"],
    ["IPv4 literal", "192.168.0.1"],
    ["IPv4 literal, decimal-ish", "1.2.3.4"],
    ["IPv6 literal", "[::1]"],
    ["IPv6 bare", "::1"],
    ["numeric top label", "cliente.123"],
    ["underscore", "_dmarc.cliente.com.br"],
    ["underscore inside", "my_site.cliente.com.br"],
    ["space", "www cliente.com.br"],
    ["tab", "www.cliente.com.br\t"],
    ["newline", "www.cliente.com.br\n"],
    ["NUL", "www.cliente.com.br\u0000"],
    ["scheme", "https://www.cliente.com.br"],
    ["path", "www.cliente.com.br/x"],
    ["query", "www.cliente.com.br?x=1"],
    ["userinfo", "user@www.cliente.com.br"],
    ["unicode letters (use punycode)", "mañanas.example.org"],
    ["unicode dot", "cliente。com.br"],
    ["fullwidth", "ｃｌｉｅｎｔｅ.com.br"],
    ["leading hyphen", "-a.cliente.com.br"],
    ["trailing hyphen", "a-.cliente.com.br"],
    ["hyphens at 3-4 without xn", "ab--c.cliente.com.br"],
    ["bare xn-- prefix", "xn--.cliente.com.br"],
    ["label over 63", `${"a".repeat(64)}.com`],
    ["name over 253", `${"a.".repeat(127)}com`],
    ["fewer than 4 characters", "a.b"],
  ])("%s", (_name, input) => {
    expect(check(input)).toEqual({ ok: false, reason: "invalid_hostname" });
    expect(typeof input === "string" && isCustomHostname(input)).toBe(false);
  });
});

describe("validateCustomHostname: names the platform owns", () => {
  test.each([
    ["a reserved name itself", "sites.forge.example"],
    ["under a reserved name", "evil.sites.forge.example"],
    ["a project site host", "prj-11111111-2222-4333-8444-555555555555.sites.forge.example"],
    ["under the preview domain", "x.preview.forge-previews.example"],
    ["the management host", "manage.forge.example"],
    ["under the management host", "api.manage.forge.example"],
    ["an ancestor of the sites base", "forge.example"],
    ["the zone itself", "pinheirodev.com.br"],
    ["a subdomain of the zone", "www.pinheirodev.com.br"],
    ["a public-suffix-like ancestor of the zone", "com.br"],
    ["case does not matter", "SITES.Forge.Example"],
  ])("%s", (_name, input) => {
    expect(check(input)).toEqual({ ok: false, reason: "reserved_hostname" });
  });

  test("an unrelated name that merely ends in the same letters is fine", () => {
    expect(check("notpinheirodev.com.br")).toEqual({ ok: true, hostname: "notpinheirodev.com.br" });
    expect(check("xsites.forge.example.org")).toEqual({ ok: true, hostname: "xsites.forge.example.org" });
  });

  test("with nothing reserved only the syntax is checked", () => {
    expect(validateCustomHostname("com.br", { reserved: [] })).toEqual({ ok: true, hostname: "com.br" });
  });

  test("an invalid name is reported as invalid before reserved", () => {
    expect(check("sites.forge.example.")).toEqual({ ok: false, reason: "invalid_hostname" });
  });
});
