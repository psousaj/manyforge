import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DeploymentStore } from "./deployment-store";
import { openStorage, type Storage } from "./database";
import { hashToken, TokenStore } from "./token-store";

let storage: Storage;
let tokens: TokenStore;
let now: number;

beforeEach(() => {
  storage = openStorage(":memory:");
  now = 1_700_000_000_000;
  tokens = new TokenStore(storage.db, { clock: () => now });
});
afterEach(() => storage.close());

const project = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;

describe("TokenStore", () => {
  test("bootstraps exactly one admin token and stores only its hash", () => {
    expect(tokens.hasAdmin()).toBe(false);
    const secret = tokens.createAdminTokenIfNone();
    expect(secret).toMatch(/^mfk_[A-Za-z0-9_-]{43}$/);
    expect(tokens.hasAdmin()).toBe(true);
    expect(tokens.createAdminTokenIfNone()).toBeUndefined();
    expect(tokens.authenticate(secret as string)).toEqual({ kind: "admin" });

    const rows = storage.sqlite.query<{ token_hash: string }, []>("SELECT token_hash FROM api_tokens").all();
    expect(rows).toEqual([{ token_hash: hashToken(secret as string) }]);
    expect(JSON.stringify(storage.sqlite.query("SELECT * FROM api_tokens").all())).not.toContain(secret as string);
  });

  test("project tokens carry exactly their project", () => {
    const a = project();
    const b = project();
    const ta = tokens.issueProjectToken(a);
    const tb = tokens.issueProjectToken(b);
    if (!ta.ok || !tb.ok) throw new Error("expected tokens");
    expect(ta.secret).not.toBe(tb.secret);
    expect(tokens.authenticate(ta.secret)).toEqual({ kind: "project", projectId: a });
    expect(tokens.authenticate(tb.secret)).toEqual({ kind: "project", projectId: b });
    expect(tokens.issueProjectToken("prj_missing")).toEqual({
      ok: false,
      error: { code: "project_not_found", projectId: "prj_missing" },
    });
  });

  test("rejects malformed, unknown and revoked secrets", () => {
    const secret = tokens.createAdminTokenIfNone() as string;
    for (const bad of ["", "mfk_", "x".repeat(47), `${secret}x`, secret.toUpperCase(), `mfk_${"A".repeat(43)}`]) {
      expect(tokens.authenticate(bad)).toBeUndefined();
    }
    storage.sqlite.query("UPDATE api_tokens SET revoked_at = ?").run(now + 1);
    expect(tokens.authenticate(secret)).toBeUndefined();
    expect(tokens.hasAdmin()).toBe(false);
    // A revoked admin no longer blocks bootstrap of a new one.
    expect(tokens.createAdminTokenIfNone()).toBeDefined();
  });

  test("revoke takes back exactly one live token", () => {
    const secret = tokens.createAdminTokenIfNone() as string;
    expect(tokens.revoke("mfk_nope")).toBe(false);
    expect(tokens.revoke(`mfk_${"A".repeat(43)}`)).toBe(false);
    expect(tokens.revoke(secret)).toBe(true);
    expect(tokens.revoke(secret)).toBe(false);
    expect(tokens.authenticate(secret)).toBeUndefined();
    expect(tokens.hasAdmin()).toBe(false);
  });

  test("rows cannot be deleted, rewritten or un-revoked", () => {
    const id = project();
    const issued = tokens.issueProjectToken(id);
    if (!issued.ok) throw new Error("expected token");
    expect(() => storage.sqlite.exec("DELETE FROM api_tokens")).toThrow(/never deleted/);
    expect(() => storage.sqlite.exec("UPDATE api_tokens SET scope = 'admin', project_id = NULL")).toThrow(
      /only revocation/,
    );
    storage.sqlite.query("UPDATE api_tokens SET revoked_at = ?").run(now);
    expect(() => storage.sqlite.exec("UPDATE api_tokens SET revoked_at = NULL")).toThrow(/only revocation/);
    expect(() =>
      storage.sqlite
        .query("INSERT INTO api_tokens (token_hash, scope, project_id, created_at) VALUES (?, 'admin', ?, 0)")
        .run(hashToken("mfk_x"), id),
    ).toThrow();
  });
});
