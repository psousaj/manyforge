import { describe, expect, test } from "bun:test";
import {
  assertFlatLayout,
  parsePreviewHost,
  parseSiteHost,
  previewHostname,
  projectSiteLabel,
} from "./index";

// The flat layout: every host is exactly one label under one shared base domain, because the only
// certificate in front of it (a single-level wildcard) covers nothing deeper.
const BASE = "example.com.br";
const MGMT = `forge.${BASE}`;
const HEX = "0123456789abcdef0123456789abcdef";
const UUID = "11111111-2222-4333-8444-555555555555";
const SITE_LABEL = `prj-${UUID}`;
const PREVIEW_LABEL = `pv-${HEX}`;

const preview = (authority: string) => parsePreviewHost(authority, BASE, "flat");
const site = (authority: string) => parseSiteHost(authority, BASE);

describe("flat layout: preview hosts", () => {
  test("pv-<id>.<base> accepts a legacy 32-hex id, a 12-char short id and a slug", () => {
    expect(preview(`${PREVIEW_LABEL}.${BASE}`)).toBe(HEX);
    expect(preview(`pv-k3m9x2q7ht5w.${BASE}`)).toBe("k3m9x2q7ht5w");
    expect(preview(`pv-loja-do-ze.${BASE}`)).toBe("loja-do-ze");
    expect(previewHostname(HEX, BASE, "flat")).toBe(`${PREVIEW_LABEL}.${BASE}`);
    expect(previewHostname("loja-do-ze", BASE, "flat")).toBe(`pv-loja-do-ze.${BASE}`);
    expect(previewHostname(HEX, BASE, "nested")).toBe(`${HEX}.preview.${BASE}`);
    expect(previewHostname(HEX, BASE)).toBe(`${HEX}.preview.${BASE}`);
    expect(() => previewHostname("a--b", BASE, "flat")).toThrow(TypeError);
    expect(() => previewHostname("-abc", BASE, "flat")).toThrow(TypeError);
  });

  test("case is ignored and one port is stripped", () => {
    expect(preview(`${PREVIEW_LABEL.toUpperCase()}.${BASE.toUpperCase()}`)).toBe(HEX);
    expect(preview(`${PREVIEW_LABEL}.${BASE}:8443`)).toBe(HEX);
    expect(preview(`pv-LOJA-DO-ZE.${BASE}`)).toBe("loja-do-ze");
  });

  test("everything else is undefined", () => {
    const bad = [
      BASE, // the base itself
      MGMT, // the management label
      `${HEX}.${BASE}`, // missing prefix
      `${HEX}.preview.${BASE}`, // the nested shape is not a flat preview
      `pv-.${BASE}`, // empty id
      `pv--x.${BASE}`, // leading hyphen
      `pv-a--b.${BASE}`, // double hyphen
      `pv-${"a".repeat(41)}.${BASE}`, // longer than a slug
      `PV_${HEX}.${BASE}`, // underscore prefix
      `x.${PREVIEW_LABEL}.${BASE}`, // extra label
      `${PREVIEW_LABEL}.x.${BASE}`,
      `${PREVIEW_LABEL}.${BASE}.`, // trailing dot
      `${PREVIEW_LABEL}.${BASE}.evil.test`,
      `${PREVIEW_LABEL}.${BASE}:99999`,
      `${PREVIEW_LABEL}.${BASE}:`,
      `${PREVIEW_LABEL}.${BASE}:80:80`,
      `user@${PREVIEW_LABEL}.${BASE}`,
      `${PREVIEW_LABEL}.${BASE}@evil.test`,
      `${PREVIEW_LABEL}.${BASE}/`,
      `${PREVIEW_LABEL}.${BASE}\u0000`,
      `${PREVIEW_LABEL}.example.org`, // foreign base
      `${PREVIEW_LABEL}.${BASE.slice(1)}`,
      `${PREVIEW_LABEL}x${BASE}`,
      `${SITE_LABEL}.${BASE}`, // a site is not a preview
      "",
    ];
    for (const host of bad) expect(preview(host), host).toBeUndefined();
  });
});

describe("flat layout: site hosts", () => {
  test("prj-<uuid>.<base> is a site and never a preview", () => {
    expect(site(`${SITE_LABEL}.${BASE}`)).toBe(`prj_${UUID}`);
    expect(preview(`${SITE_LABEL}.${BASE}`)).toBeUndefined();
    expect(projectSiteLabel(`prj_${UUID}`)).toBe(SITE_LABEL);
  });

  test("a preview or management host is never a site", () => {
    for (const host of [`${PREVIEW_LABEL}.${BASE}`, MGMT, BASE, `${HEX}.${BASE}`]) {
      expect(site(host), host).toBeUndefined();
    }
  });

  test("bad uuid, extra labels, trailing dot, port and foreign base are undefined", () => {
    const bad = [
      `prj-not-a-uuid.${BASE}`,
      `prj-${UUID.slice(1)}.${BASE}`,
      `prj-${UUID.toUpperCase()}x.${BASE}`,
      `prj_${UUID}.${BASE}`,
      `a.${SITE_LABEL}.${BASE}`,
      `${SITE_LABEL}.a.${BASE}`,
      `${SITE_LABEL}.${BASE}.`,
      `${SITE_LABEL}.${BASE}:99999`,
      `${SITE_LABEL}.example.org`,
      `${SITE_LABEL}.${BASE}.evil.test`,
    ];
    for (const host of bad) expect(site(host), host).toBeUndefined();
    expect(site(`${SITE_LABEL.toUpperCase()}.${BASE}:8443`)).toBe(`prj_${UUID}`);
  });
});

describe("flat layout: management host guard", () => {
  test("accepts exactly one ordinary label under the base", () => {
    expect(assertFlatLayout(MGMT, BASE)).toBe(MGMT);
    expect(assertFlatLayout(`Forge.${BASE.toUpperCase()}`, BASE)).toBe(MGMT);
    expect(assertFlatLayout(`prjx.${BASE}`, BASE)).toBe(`prjx.${BASE}`);
    expect(assertFlatLayout(`pvx.${BASE}`, BASE)).toBe(`pvx.${BASE}`);
  });

  test("rejects the base itself, extra labels, foreign hosts and the site/preview prefixes", () => {
    const bad = [
      BASE,
      `a.b.${BASE}`,
      `forge.example.org`,
      `forge.${BASE}.evil.test`,
      `prj-${UUID}.${BASE}`,
      `prj-anything.${BASE}`,
      `prj-.${BASE}`,
      `pv-${HEX}.${BASE}`,
      `pv-anything.${BASE}`,
      `PV-x.${BASE}`,
      "com.br",
      "forge",
    ];
    for (const host of bad) expect(() => assertFlatLayout(host, BASE), host).toThrow(TypeError);
  });

  test("rejects an invalid base", () => {
    expect(() => assertFlatLayout("forge.a..b", "a..b")).toThrow(TypeError);
  });
});

describe("nested layout is unchanged", () => {
  const id = HEX;
  test("preview hosts keep the two-label form", () => {
    expect(parsePreviewHost(`${id}.preview.${BASE}`, BASE)).toBe(id);
    expect(parsePreviewHost(`${id}.preview.${BASE}`, BASE, "nested")).toBe(id);
    expect(parsePreviewHost(`pv-${id}.${BASE}`, BASE)).toBeUndefined();
    expect(parsePreviewHost(`pv-${id}.${BASE}`, BASE, "nested")).toBeUndefined();
  });
});
