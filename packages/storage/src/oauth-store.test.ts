import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { MIGRATIONS, MigrationError, migrate } from "./migrations";
import {
  OAUTH_ACCESS_TTL_MS,
  OAUTH_GRANT_TTL_MS,
  OAUTH_REFRESH_TTL_MS,
  OAuthStore,
  type OAuthAuthMethod,
} from "./oauth-store";
import { hashToken, TokenStore } from "./token-store";

const T0 = 1_800_000_000_000;
const RESOURCE = "https://forge.example.test/mcp";
const DAY = 86_400_000;

let storage: Storage;
let store: OAuthStore;
let now: number;
const dirs: string[] = [];

beforeEach(() => {
  storage = openStorage(":memory:");
  now = T0;
  store = new OAuthStore(storage.db, { clock: () => now });
});
afterEach(() => {
  storage.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sql = (text: string, ...params: (string | number | null)[]) => storage.sqlite.query(text).run(...params);
const all = <T = Record<string, unknown>>(text: string, ...params: (string | number | null)[]) => storage.sqlite.query(text).all(...params) as T[];
const one = <T = Record<string, unknown>>(text: string, ...params: (string | number | null)[]) => storage.sqlite.query(text).get(...params) as T | null;
const project = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
const events = () => all<{ event: string; client_id: string | null; grant_id: string | null; ip_bucket: string | null }>("SELECT * FROM oauth_audit ORDER BY id");
const eventNames = () => events().map((e) => e.event);

function client(authMethod: OAuthAuthMethod = "none", approved = true) {
  const registered = store.registerClient({ authMethod, clientName: "Claude", redirectUris: ["http://127.0.0.1:8123/cb"] });
  if (approved) expect(store.approveClient(registered.clientId)).toEqual({ ok: true, firstApproval: true });
  return registered;
}
function grant(clientId: string, scope: { kind: "admin" } | { kind: "project"; projectId: string } = { kind: "admin" }, resource = RESOURCE) {
  const created = store.createGrant({ clientId, scope, resource });
  if (!created.ok) throw new Error(`grant failed: ${created.error}`);
  return created;
}
function session(scope: { kind: "admin" } | { kind: "project"; projectId: string } = { kind: "admin" }) {
  const c = client();
  const g = grant(c.clientId, scope);
  const pair = store.issuePair(g.grantId);
  if (!pair.ok || pair.refreshToken === null || pair.refreshExpiresAt === null) throw new Error("pair failed");
  return { clientId: c.clientId, grantId: g.grantId, grantExpiresAt: g.expiresAt, ...pair, refreshToken: pair.refreshToken, refreshExpiresAt: pair.refreshExpiresAt };
}

describe("migrations 0008_mcp_oauth and 0009_oauth_hardening", () => {
  const CHECKSUMS_0000_0008: Record<string, string> = {
    "0000_projects_deployments": "a81f71589e4742a6056977980f35b30e8795b403a4793e03e4f65c6b476b1518",
    "0001_preparation_jobs": "6ba0768c3ebce724781688fb75780cb1689dab30f12d9b4c8cd1e58921ab4a24",
    "0002_previews": "f865d1cb48fec97348c5189113868c48ed29e8beed247fcf95395bb22e2dc434",
    "0003_releases": "d01585728e34485b1fa816e69e35fba1a6b6820f532e401aa0e5280bd7a2defa",
    "0004_api_tokens": "f4f4bb0f2514c240bc78807fa645ab8b5463c420446f2013b9e95a312814f827",
    "0005_project_auth": "6974ae17af293ae7079e0101bf8c3c47fd459c415a56a673134440e7da8e84c6",
    "0006_project_data": "bd65b104cdf2a3e614946351afbcc9565ec648673c3ad1607ad090eae6ffd6a3",
    "0007_project_data_hold": "5c59cdbbd5539e6e575a9ba55da8667959f98a7fd489d06f2636d86a0a3c2b15",
    "0008_mcp_oauth": "a19dbed561fb5c9751b15ee072459d3b894e3663527c7e71727f0b30d4eeebeb",
  };
  const checksum = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

  test("0009 follows 0008 (0010 and 0011 are appended after it) and 0000-0008 are byte-for-byte unchanged", () => {
    expect(MIGRATIONS.map((m) => m.id).slice(7)).toEqual(["0007_project_data_hold", "0008_mcp_oauth", "0009_oauth_hardening", "0010_artifact_runtimes", "0011_project_env", "0012_runtime_instances", "0013_runtime_rollouts", "0014_project_runtime", "0015_project_domains", "0016_release_source", "0017_preview_slugs_and_access_codes", "0018_project_app_databases", "0019_app_database_quota_suspension", "0020_preview_slug_reservations", "0021_managed_preview_retries", "0022_preview_generation_identity", "0023_preview_slug_reservations_no_replace", "0024_app_database_single_scope", "0025_project_deletion", "0026_artifact_runtime_memory", "0027_project_group", "0028_project_name", "0029_preview_id_listing", "0030_dashboard_sessions", "0031_project_site_hosts", "0032_env_secret_flag", "0033_binary_artifact_runtimes"]);
    expect(MIGRATIONS.length).toBe(34);
    for (const m of MIGRATIONS.slice(0, 9)) expect(checksum(m.sql)).toBe(CHECKSUMS_0000_0008[m.id] as string);
  });

  test("records its checksum and rejects an edited 0009 (or 0008)", () => {
    for (const index of [8, 9]) {
      const m = MIGRATIONS[index];
      if (m === undefined) throw new Error("missing migration");
      expect(one<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE id = ?", m.id)?.checksum).toBe(checksum(m.sql));
      const edited = MIGRATIONS.map((x) => (x.id === m.id ? { id: x.id, sql: `${x.sql}\n-- edited` } : x));
      expect(() => migrate(storage.sqlite, edited)).toThrow(MigrationError);
    }
  });

  test("applied migrations must be a prefix: a build without 0009 refuses a database that has it, and a gap is refused", () => {
    expect(() => migrate(storage.sqlite, MIGRATIONS.slice(0, 9))).toThrow(/unknown migration 0009_oauth_hardening/);
    expect(() => migrate(storage.sqlite, MIGRATIONS.slice(0, 8))).toThrow(/unknown migration 0008_mcp_oauth/);
    const gap = new Database(":memory:", { strict: true });
    gap.exec("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY NOT NULL, checksum TEXT NOT NULL) STRICT");
    for (const m of MIGRATIONS.slice(0, 8)) gap.query("INSERT INTO schema_migrations VALUES (?, ?)").run(m.id, checksum(m.sql));
    const last = MIGRATIONS[9];
    if (last === undefined) throw new Error("missing 0009");
    gap.query("INSERT INTO schema_migrations VALUES (?, ?)").run(last.id, checksum(last.sql));
    expect(() => migrate(gap)).toThrow(/0009_oauth_hardening is applied but earlier migration 0008_mcp_oauth is not/);
    gap.close();
  });

  test("upgrades a populated 0008 file: clients, grants, tokens and audit rows survive, ids continue, old clients get the default grant types", () => {
    const dir = mkdtempSync(join(tmpdir(), "manyforge-oauth-0009-"));
    dirs.push(dir);
    const path = join(dir, "control-plane.sqlite");
    const old = new Database(path, { create: true, strict: true });
    old.exec("PRAGMA foreign_keys = ON");
    old.exec("PRAGMA journal_mode = WAL");
    migrate(old, MIGRATIONS.slice(0, 9));
    expect(old.query<{ id: string }, []>("SELECT id FROM schema_migrations ORDER BY rowid DESC LIMIT 1").get()?.id)
      .toBe("0008_mcp_oauth");
    const clientId = "mfc_" + "a".repeat(22);
    const grantId = "mfg_" + "g".repeat(22);
    old.query("INSERT INTO oauth_clients (client_id, auth_method, client_name, redirect_uris, created_at) VALUES (?, 'none', 'Old', '[\"http://127.0.0.1:1/cb\"]', 1000)").run(clientId);
    old.query("UPDATE oauth_clients SET approved_at = 1000 WHERE client_id = ?").run(clientId);
    old.query("INSERT INTO oauth_grants (id, client_id, scope_kind, resource, created_at, expires_at) VALUES (?, ?, 'admin', 'https://r.example/mcp', 1000, 2000)").run(grantId, clientId);
    old.query("INSERT INTO oauth_tokens (token_hash, grant_id, kind, created_at, expires_at) VALUES (?, ?, 'access', 1000, 1500)").run("1".repeat(64), grantId);
    for (const [at, event, ip] of [[1000, "client_registered", null], [1100, "login_failed", "203.0.113.0/24"], [1200, "consent_granted", "203.0.113.0/24"]] as const) {
      old.query("INSERT INTO oauth_audit (at, event, client_id, ip_bucket) VALUES (?, ?, ?, ?)").run(at, event, clientId, ip);
    }
    const before = {
      clients: old.query("SELECT client_id, auth_method, secret_hash, client_name, redirect_uris, created_at, approved_at, last_used_at, revoked_at FROM oauth_clients").all(),
      grants: old.query("SELECT * FROM oauth_grants").all(),
      tokens: old.query("SELECT * FROM oauth_tokens").all(),
      audit: old.query("SELECT * FROM oauth_audit ORDER BY id").all(),
      projectsTriggers: old.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name NOT LIKE 'oauth_audit%' ORDER BY name").all(),
    };
    old.close();

    const upgraded = openStorage(path);
    try {
      const sqlite = upgraded.sqlite;
      expect(sqlite.query("SELECT client_id, auth_method, secret_hash, client_name, redirect_uris, created_at, approved_at, last_used_at, revoked_at FROM oauth_clients").all()).toEqual(before.clients);
      expect(sqlite.query("SELECT * FROM oauth_grants").all()).toEqual(before.grants);
      expect(sqlite.query("SELECT * FROM oauth_tokens").all()).toEqual(before.tokens);
      expect(sqlite.query("SELECT * FROM oauth_audit ORDER BY id").all()).toEqual(before.audit);
      expect(sqlite.query("SELECT grant_types FROM oauth_clients").get()).toEqual({ grant_types: '["authorization_code","refresh_token"]' });
      // the other triggers are exactly as they were (0017 rebuilds the `previews` table, so its triggers move)
      for (const trigger of before.projectsTriggers as { name: string; sql: string }[]) {
        if (trigger.name === "oauth_clients_guard_update" || trigger.name === "project_auth_no_delete" || trigger.name.startsWith("previews_")) continue;
        expect(sqlite.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger.name)).toEqual(trigger);
      }
      // audit ids continue after the old ones, the new event is accepted, and the log is still append-only
      sqlite.query("INSERT INTO oauth_audit (at, event) VALUES (?, 'unlock')").run(5000);
      expect((sqlite.query("SELECT max(id) AS id FROM oauth_audit").get() as { id: number }).id).toBe(4);
      expect(() => sqlite.exec("UPDATE oauth_audit SET event = 'lockout'")).toThrow(/append-only/);
      expect(() => sqlite.exec("DELETE FROM oauth_audit")).toThrow(/append-only/);
      expect(() => sqlite.exec("INSERT OR REPLACE INTO oauth_audit (id, at, event) VALUES (1, 1, 'lockout')")).toThrow(/append-only/);
      expect(() => sqlite.exec("INSERT INTO oauth_audit (at, event) VALUES (1, 'nonsense')")).toThrow();
      expect(sqlite.query("SELECT sql FROM sqlite_master WHERE name = 'oauth_audit'").get()).toEqual({ sql: expect.stringMatching(/STRICT$/) });
      expect(sqlite.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'oauth_audit_at'").all()).toHaveLength(1);
    } finally {
      upgraded.close();
    }
  });

  test("upgrades a populated 0007 file, keeping every existing row and trigger", () => {
    const dir = mkdtempSync(join(tmpdir(), "manyforge-oauth-"));
    dirs.push(dir);
    const path = join(dir, "control-plane.sqlite");
    const old = new Database(path, { create: true, strict: true });
    old.exec("PRAGMA foreign_keys = ON");
    old.exec("PRAGMA journal_mode = WAL");
    migrate(old, MIGRATIONS.slice(0, 8));
    expect(old.query<{ id: string }, []>("SELECT id FROM schema_migrations ORDER BY rowid DESC LIMIT 1").get()?.id)
      .toBe("0007_project_data_hold");
    old.query("INSERT INTO projects (id, created_at) VALUES (?, ?)").run("prj_11111111-1111-4111-8111-111111111111", "2026-01-01T00:00:00.000Z");
    old
      .query("INSERT INTO api_tokens (token_hash, scope, project_id, created_at) VALUES (?, 'admin', NULL, 1000)")
      .run(hashToken("mfk_" + "A".repeat(43)));
    const before = {
      projects: old.query("SELECT rowid AS rid, id, created_at FROM projects").all(),
      tokens: old.query("SELECT rowid AS rid, * FROM api_tokens").all(),
      triggers: old.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all(),
      migrations: old.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all(),
    };
    expect(old.query("SELECT name FROM sqlite_master WHERE name LIKE 'oauth%'").all()).toEqual([]);
    old.close();

    const upgraded = openStorage(path);
    try {
      const sqlite = upgraded.sqlite;
      expect(sqlite.query("SELECT rowid AS rid, id, created_at FROM projects").all()).toEqual(before.projects);
      expect(sqlite.query("SELECT rowid AS rid, * FROM api_tokens").all()).toEqual(before.tokens);
      const migrations = sqlite.query("SELECT id, checksum FROM schema_migrations ORDER BY id").all();
      expect(migrations.slice(0, 8)).toEqual(before.migrations);
      expect(migrations.length).toBe(34);
      const triggers = sqlite.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as { name: string; sql: string }[];
      for (const t of before.triggers as { name: string; sql: string }[]) {
        if (t.name.startsWith("previews_")) continue; // 0017 rebuilds the previews table and its triggers
        if (t.name === "project_auth_no_delete") continue; // 0025 lets a project that is being deleted drop its Auth row
        expect(triggers).toContainEqual(t);
      }
      expect(triggers.filter((t) => t.name.startsWith("oauth_")).length).toBeGreaterThanOrEqual(15);

      // the new tables work on the upgraded file, against the pre-existing project
      const upgradedStore = new OAuthStore(upgraded.db, { clock: () => T0 });
      const c = upgradedStore.registerClient({ authMethod: "none", clientName: "x", redirectUris: ["http://127.0.0.1/cb"] });
      upgradedStore.approveClient(c.clientId);
      const g = upgradedStore.createGrant({
        clientId: c.clientId,
        scope: { kind: "project", projectId: "prj_11111111-1111-4111-8111-111111111111" },
        resource: RESOURCE,
      });
      expect(g.ok).toBe(true);
    } finally {
      upgraded.close();
    }
    // reopening is a no-op
    openStorage(path).close();
  });

  test("creates STRICT tables only (plus the prune gate) and the audit table has no foreign keys", () => {
    const tables = all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'oauth_%' ORDER BY name");
    expect(tables.map((t) => t.name)).toEqual(["oauth_audit", "oauth_clients", "oauth_grants", "oauth_prune_gate", "oauth_tokens"]);
    for (const t of tables) expect(t.sql).toMatch(/\) STRICT$/);
    expect(all("PRAGMA foreign_key_list(oauth_audit)")).toEqual([]);
  });
});

describe("oauth_clients constraints and triggers", () => {
  const insert = (over: Record<string, string | number | null> = {}) => {
    const row: Record<string, string | number | null> = {
      client_id: "mfc_" + "a".repeat(22),
      auth_method: "none",
      secret_hash: null,
      client_name: "Claude",
      redirect_uris: '["http://127.0.0.1:1/cb"]',
      created_at: 1000,
      ...over,
    };
    const cols = Object.keys(row);
    sql(`INSERT INTO oauth_clients (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...Object.values(row));
  };

  test("accepts a valid row, then rejects replacing it", () => {
    insert();
    expect(() => sql("INSERT OR REPLACE INTO oauth_clients (client_id, auth_method, client_name, redirect_uris, created_at) VALUES (?, 'none', 'n', '[\"a\"]', 1)", "mfc_" + "a".repeat(22))).toThrow(/never replaced/);
  });

  test.each([
    ["short id", { client_id: "mfc_" + "a".repeat(21) }],
    ["long id", { client_id: "mfc_" + "a".repeat(23) }],
    ["wrong prefix", { client_id: "mfg_" + "a".repeat(22) }],
    ["bad id character", { client_id: "mfc_" + "a".repeat(21) + "+" }],
    ["unknown auth method", { auth_method: "private_key_jwt" }],
    ["none with a secret", { secret_hash: "a".repeat(64) }],
    ["secret method without a secret", { auth_method: "client_secret_post", secret_hash: null }],
    ["non-hex secret hash", { auth_method: "client_secret_basic", secret_hash: "G".repeat(64) }],
    ["short secret hash", { auth_method: "client_secret_basic", secret_hash: "a".repeat(63) }],
    ["empty name", { client_name: "" }],
    ["name over 100", { client_name: "x".repeat(101) }],
    ["name with NUL", { client_name: "a\u0000b" }],
    ["redirect_uris not JSON", { redirect_uris: "http://x" }],
    ["redirect_uris not an array", { redirect_uris: '{"a":"b"}' }],
    ["no redirect uris", { redirect_uris: "[]" }],
    ["six redirect uris", { redirect_uris: JSON.stringify(Array.from({ length: 6 }, (_, i) => `http://127.0.0.1:${i}/`)) }],
    ["redirect_uris over 10000 chars", { redirect_uris: JSON.stringify(["a".repeat(10_001)]) }],
    ["non-string redirect uri", { redirect_uris: "[1]" }],
    ["redirect uri over 2048", { redirect_uris: JSON.stringify(["a".repeat(2049)]) }],
    ["empty redirect uri", { redirect_uris: '[""]' }],
    ["negative created_at", { created_at: -1 }],
    ["born approved", { approved_at: 1000 }],
    ["born revoked", { revoked_at: 1000 }],
    ["born used", { last_used_at: 1000 }],
  ])("rejects %s", (_name, over) => {
    expect(() => insert(over)).toThrow();
    expect(one("SELECT count(*) AS n FROM oauth_clients")).toEqual({ n: 0 });
  });

  test("accepts a confidential client with a secret hash and 5 redirect URIs", () => {
    insert({ auth_method: "client_secret_post", secret_hash: "a".repeat(64), redirect_uris: JSON.stringify(Array.from({ length: 5 }, (_, i) => `http://127.0.0.1:${i}/`)) });
  });

  test("identity columns are immutable; approval is set once; revocation is terminal", () => {
    insert({ auth_method: "client_secret_post", secret_hash: "a".repeat(64) });
    const id = "mfc_" + "a".repeat(22);
    for (const [column, value] of [
      ["client_id", "mfc_" + "b".repeat(22)],
      ["auth_method", "client_secret_basic"],
      ["secret_hash", "b".repeat(64)],
      ["client_name", "Other"],
      ["redirect_uris", '["http://127.0.0.1:2/cb"]'],
      ["created_at", 999],
    ] as const) {
      expect(() => sql(`UPDATE oauth_clients SET ${column} = ? WHERE client_id = ?`, value, id)).toThrow(/immutable/);
    }
    sql("UPDATE oauth_clients SET approved_at = 2000 WHERE client_id = ?", id);
    expect(() => sql("UPDATE oauth_clients SET approved_at = 3000 WHERE client_id = ?", id)).toThrow(/immutable/);
    expect(() => sql("UPDATE oauth_clients SET approved_at = NULL WHERE client_id = ?", id)).toThrow(/immutable/);
    sql("UPDATE oauth_clients SET last_used_at = 2500 WHERE client_id = ?", id);
    expect(() => sql("UPDATE oauth_clients SET last_used_at = 2400 WHERE client_id = ?", id)).toThrow(/immutable/);
    expect(() => sql("UPDATE oauth_clients SET last_used_at = NULL WHERE client_id = ?", id)).toThrow(/immutable/);
    expect(() => sql("UPDATE oauth_clients SET revoked_at = 500 WHERE client_id = ?", id)).toThrow(); // before creation
    sql("UPDATE oauth_clients SET revoked_at = 4000 WHERE client_id = ?", id);
    expect(() => sql("UPDATE oauth_clients SET revoked_at = NULL WHERE client_id = ?", id)).toThrow(/terminal/);
    expect(() => sql("UPDATE oauth_clients SET revoked_at = 5000 WHERE client_id = ?", id)).toThrow(/terminal/);
    expect(() => sql("UPDATE oauth_clients SET last_used_at = 6000 WHERE client_id = ?", id)).toThrow(/terminal/);
  });

  test("DELETE is allowed only while unapproved", () => {
    insert();
    insert({ client_id: "mfc_" + "b".repeat(22), approved_at: null });
    sql("UPDATE oauth_clients SET approved_at = 2000 WHERE client_id = ?", "mfc_" + "b".repeat(22));
    expect(() => sql("DELETE FROM oauth_clients WHERE client_id = ?", "mfc_" + "b".repeat(22))).toThrow(/only unapproved/);
    sql("DELETE FROM oauth_clients WHERE client_id = ?", "mfc_" + "a".repeat(22));
    expect(one("SELECT count(*) AS n FROM oauth_clients")).toEqual({ n: 1 });
  });
});

describe("oauth_grants constraints and triggers", () => {
  const insert = (clientId: string, over: Record<string, string | number | null> = {}) => {
    const row: Record<string, string | number | null> = {
      id: "mfg_" + "g".repeat(22),
      client_id: clientId,
      scope_kind: "admin",
      project_id: null,
      resource: RESOURCE,
      created_at: T0,
      expires_at: T0 + DAY,
      ...over,
    };
    const cols = Object.keys(row);
    sql(`INSERT INTO oauth_grants (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...Object.values(row));
  };

  test("needs an existing, approved, unrevoked client", () => {
    const unapproved = client("none", false);
    expect(() => insert(unapproved.clientId)).toThrow(/approved, unrevoked client/);
    expect(() => insert("mfc_" + "z".repeat(22))).toThrow();
    const ok = client();
    insert(ok.clientId);
    store.revokeClient(ok.clientId);
    expect(() => insert(ok.clientId, { id: "mfg_" + "h".repeat(22) })).toThrow(/approved, unrevoked client/);
  });

  test.each([
    ["short id", { id: "mfg_short" }],
    ["wrong prefix", { id: "mfc_" + "g".repeat(22) }],
    ["unknown scope kind", { scope_kind: "root" }],
    ["admin with a project", { project_id: "prj_x" }],
    ["project scope without a project", { scope_kind: "project", project_id: null }],
    ["empty resource", { resource: "" }],
    ["resource over 512", { resource: "r".repeat(513) }],
    ["expires before creation", { expires_at: T0 }],
    ["lifetime over 90 days", { expires_at: T0 + OAUTH_GRANT_TTL_MS + 1 }],
    ["revoked without a reason", { revoked_at: T0 }],
    ["reason without revocation", { revoke_reason: "operator" }],
    ["unknown reason", { revoked_at: T0, revoke_reason: "boredom" }],
    ["born revoked", { revoked_at: T0, revoke_reason: "operator" }],
    ["project that does not exist", { scope_kind: "project", project_id: "prj_missing" }],
  ])("rejects %s", (_name, over) => {
    const c = client();
    expect(() => insert(c.clientId, over)).toThrow();
    expect(one("SELECT count(*) AS n FROM oauth_grants")).toEqual({ n: 0 });
  });

  test("accepts every revoke reason and a project scope", () => {
    const c = client();
    const p = project();
    insert(c.clientId, { id: "mfg_" + "p".repeat(22), scope_kind: "project", project_id: p });
    const id = "mfg_" + "p".repeat(22);
    expect(() => sql("UPDATE oauth_grants SET revoked_at = ?, revoke_reason = 'bogus' WHERE id = ?", T0, id)).toThrow();
    for (const [i, reason] of ["operator", "client", "refresh_reuse", "code_reuse", "client_revoked"].entries()) {
      const gid = "mfg_" + String(i).repeat(22);
      insert(c.clientId, { id: gid });
      sql("UPDATE oauth_grants SET revoked_at = ?, revoke_reason = ? WHERE id = ?", T0 + 1, reason, gid);
      expect(one("SELECT revoke_reason AS r FROM oauth_grants WHERE id = ?", gid)).toEqual({ r: reason });
    }
  });

  test("only revocation can be recorded, once, and revoked_at / revoke_reason move together; no delete, no replace", () => {
    const c = client();
    const id = "mfg_" + "g".repeat(22);
    insert(c.clientId);
    for (const [column, value] of [
      ["client_id", c.clientId],
      ["resource", "https://other.example/mcp"],
      ["created_at", T0 - 1],
      ["expires_at", T0 + 2 * DAY],
      ["scope_kind", "project"],
    ] as const) {
      expect(() => sql(`UPDATE oauth_grants SET ${column} = ? WHERE id = ?`, value, id)).toThrow();
    }
    expect(() => sql("UPDATE oauth_grants SET revoked_at = ? WHERE id = ?", T0, id)).toThrow(); // reason missing
    expect(() => sql("UPDATE oauth_grants SET revoke_reason = 'operator' WHERE id = ?", id)).toThrow(); // revocation missing
    sql("UPDATE oauth_grants SET revoked_at = ?, revoke_reason = 'operator' WHERE id = ?", T0 + 5, id);
    expect(() => sql("UPDATE oauth_grants SET revoke_reason = 'client' WHERE id = ?", id)).toThrow(/only revocation/);
    expect(() => sql("UPDATE oauth_grants SET revoked_at = NULL, revoke_reason = NULL WHERE id = ?", id)).toThrow(/only revocation/);
    expect(() => sql("DELETE FROM oauth_grants WHERE id = ?", id)).toThrow(/never deleted/);
    expect(() => sql("INSERT OR REPLACE INTO oauth_grants (id, client_id, scope_kind, resource, created_at, expires_at) VALUES (?, ?, 'admin', 'r', 1, 2)", id, c.clientId)).toThrow(/never replaced/);
  });

  test("a client with a grant cannot be deleted even if it were unapproved (RESTRICT)", () => {
    const c = client();
    grant(c.clientId);
    expect(() => sql("DELETE FROM oauth_clients WHERE client_id = ?", c.clientId)).toThrow();
  });
});

describe("oauth_tokens constraints and triggers", () => {
  const H1 = "1".repeat(64);
  const H2 = "2".repeat(64);
  const insert = (grantId: string, over: Record<string, string | number | null> = {}) => {
    const row: Record<string, string | number | null> = {
      token_hash: H1,
      grant_id: grantId,
      kind: "refresh",
      created_at: T0,
      expires_at: T0 + 1000,
      ...over,
    };
    const cols = Object.keys(row);
    sql(`INSERT INTO oauth_tokens (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...Object.values(row));
  };
  const fixture = () => {
    const c = client();
    return grant(c.clientId);
  };

  test.each([
    ["short hash", { token_hash: "1".repeat(63) }],
    ["uppercase hash", { token_hash: "A".repeat(64) }],
    ["unknown kind", { kind: "id" }],
    ["expires at creation", { expires_at: T0 }],
    ["born used", { used_at: T0 }],
    ["used access token", { kind: "access", used_at: T0 }],
    ["outlives its grant", { expires_at: T0 + 400 * DAY }],
  ])("rejects %s", (_name, over) => {
    const g = fixture();
    expect(() => insert(g.grantId, over)).toThrow();
    expect(one("SELECT count(*) AS n FROM oauth_tokens")).toEqual({ n: 0 });
  });

  test("rejects a missing grant, a revoked grant and a replacement", () => {
    const g = fixture();
    expect(() => insert("mfg_" + "q".repeat(22))).toThrow();
    insert(g.grantId);
    expect(() => sql("INSERT OR REPLACE INTO oauth_tokens (token_hash, grant_id, kind, created_at, expires_at) VALUES (?, ?, 'access', 1, 2)", H1, g.grantId)).toThrow(/never replaced/);
    store.revokeGrant(g.grantId, "operator");
    expect(() => insert(g.grantId, { token_hash: H2 })).toThrow(/unrevoked grant/);
  });

  test("used_at goes NULL to a value once, on refresh tokens only; nothing else changes", () => {
    const g = fixture();
    const otherGrant = grant(client().clientId);
    insert(g.grantId);
    insert(g.grantId, { token_hash: H2, kind: "access" });
    expect(() => sql("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?", T0 + 1, H2)).toThrow();
    for (const [column, value] of [
      ["token_hash", "3".repeat(64)],
      ["grant_id", otherGrant.grantId],
      ["kind", "access"],
      ["created_at", T0 - 1],
      ["expires_at", T0 + 5000],
    ] as const) {
      expect(() => sql(`UPDATE oauth_tokens SET ${column} = ?, used_at = ? WHERE token_hash = ?`, value, T0 + 1, H1)).toThrow();
    }
    expect(() => sql("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?", T0 - 1, H1)).toThrow(); // before creation
    sql("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?", T0 + 1, H1);
    expect(() => sql("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?", T0 + 2, H1)).toThrow(/one-time use/);
    expect(() => sql("UPDATE oauth_tokens SET used_at = NULL WHERE token_hash = ?", H1)).toThrow(/one-time use/);
  });

  test("DELETE is refused unless the store armed the gate with a clock that has passed expires_at", () => {
    const g = fixture();
    insert(g.grantId);
    expect(() => sql("DELETE FROM oauth_tokens WHERE token_hash = ?", H1)).toThrow(/only expired/);
    // the gate is disarmed (0) outside the store's prune transaction
    expect(one("SELECT now FROM oauth_prune_gate")).toEqual({ now: 0 });
    // arming with a clock before expiry still refuses; at expiry it allows
    sql("UPDATE oauth_prune_gate SET now = ?", T0 + 999);
    expect(() => sql("DELETE FROM oauth_tokens WHERE token_hash = ?", H1)).toThrow(/only expired/);
    sql("UPDATE oauth_prune_gate SET now = ?", T0 + 1000);
    sql("DELETE FROM oauth_tokens WHERE token_hash = ?", H1);
    sql("UPDATE oauth_prune_gate SET now = 0");
    expect(() => sql("INSERT INTO oauth_prune_gate (id, now) VALUES (2, 0)")).toThrow();
    expect(() => sql("DELETE FROM oauth_prune_gate")).toThrow(/exactly one row/);
  });
});

describe("oauth_audit", () => {
  test("is append-only and bounded", () => {
    sql("INSERT INTO oauth_audit (at, event, ip_bucket) VALUES (?, 'login_failed', '203.0.113.0/24')", T0);
    expect(() => sql("UPDATE oauth_audit SET event = 'lockout'")).toThrow(/append-only/);
    expect(() => sql("DELETE FROM oauth_audit")).toThrow(/append-only/);
    expect(() => sql("INSERT INTO oauth_audit (id, at, event) VALUES (1, ?, 'lockout')", T0)).toThrow(/append-only/);
    expect(() => sql("INSERT OR REPLACE INTO oauth_audit (id, at, event) VALUES (1, ?, 'lockout')", T0)).toThrow(/append-only/);
    expect(() => sql("INSERT INTO oauth_audit (at, event) VALUES (?, 'something_else')", T0)).toThrow();
    expect(() => sql("INSERT INTO oauth_audit (at, event, ip_bucket) VALUES (?, 'lockout', ?)", T0, "x".repeat(65))).toThrow();
    expect(() => sql("INSERT INTO oauth_audit (at, event, ip_bucket) VALUES (?, 'lockout', '')", T0)).toThrow();
    expect(() => sql("INSERT INTO oauth_audit (at, event, client_id) VALUES (?, 'lockout', 'nope')", T0)).toThrow();
    expect(() => sql("INSERT INTO oauth_audit (at, event, grant_id) VALUES (?, 'lockout', ?)", T0, "mfc_" + "a".repeat(22))).toThrow();
    expect(() => sql("INSERT INTO oauth_audit (at, event) VALUES (-1, 'lockout')")).toThrow();
    for (const event of [
      "client_registered", "client_pruned", "consent_granted", "consent_denied", "login_failed", "lockout",
      "token_issued", "token_refreshed", "refresh_reuse", "code_reuse", "grant_revoked", "client_revoked",
    ]) sql("INSERT INTO oauth_audit (at, event) VALUES (?, ?)", T0, event);
    expect(one("SELECT count(*) AS n FROM oauth_audit")).toEqual({ n: 13 });
  });

  test("store.audit records caller-observed events, bounds the bucket, and keeps rows of pruned clients", () => {
    const c = client("none", false);
    store.audit({ event: "consent_denied", clientId: c.clientId, ipBucket: "198.51.100.0/24" });
    store.audit({ event: "login_failed" });
    expect(() => store.audit({ event: "lockout", ipBucket: "x".repeat(65) })).toThrow(RangeError);
    now += DAY;
    expect(store.pruneUnapproved(now)).toBe(1);
    expect(eventNames()).toEqual(["client_registered", "consent_denied", "login_failed", "client_pruned"]);
    expect(events()[1]).toMatchObject({ client_id: c.clientId, ip_bucket: "198.51.100.0/24" });
  });
});

describe("OAuthStore clients", () => {
  test("registers a public client: mfc_ id, no secret, unapproved, audited", () => {
    const c = client("none", false);
    expect(c.clientId).toMatch(/^mfc_[A-Za-z0-9_-]{22}$/);
    expect(c.clientSecret).toBeNull();
    expect(c.createdAt).toBe(T0);
    expect(store.getClient(c.clientId)).toEqual({
      clientId: c.clientId,
      authMethod: "none",
      secretHash: null,
      clientName: "Claude",
      redirectUris: ["http://127.0.0.1:8123/cb"],
      grantTypes: ["authorization_code", "refresh_token"],
      createdAt: T0,
      approvedAt: null,
      lastUsedAt: null,
      revokedAt: null,
    });
    expect(eventNames()).toEqual(["client_registered"]);
  });

  test.each(["client_secret_post", "client_secret_basic"] as const)("%s: the secret is returned once and only its SHA-256 is stored", (method) => {
    const c = client(method, false);
    expect(c.clientSecret).toMatch(/^mfcs_[A-Za-z0-9_-]{43}$/);
    expect(store.getClient(c.clientId)?.secretHash).toBe(hashToken(c.clientSecret as string));
    expect(JSON.stringify(all("SELECT * FROM oauth_clients"))).not.toContain(c.clientSecret as string);
    expect(store.verifyClientSecret(c.clientId, c.clientSecret as string)).toBe(true);
    expect(store.verifyClientSecret(c.clientId, "mfcs_" + "x".repeat(43))).toBe(false);
    expect(store.verifyClientSecret(c.clientId, "")).toBe(false);
    expect(store.verifyClientSecret("mfc_" + "x".repeat(22), c.clientSecret as string)).toBe(false);
  });

  test("a public client never verifies a secret", () => {
    const c = client("none");
    expect(store.verifyClientSecret(c.clientId, "anything")).toBe(false);
  });

  test("rejects malformed registrations without writing anything", () => {
    const base = { authMethod: "none" as const, clientName: "n", redirectUris: ["http://127.0.0.1/cb"] };
    const bad = [
      { ...base, authMethod: "private_key_jwt" as unknown as "none" },
      { ...base, clientName: "" },
      { ...base, clientName: "x".repeat(101) },
      { ...base, clientName: "a\0b" },
      { ...base, redirectUris: [] },
      { ...base, redirectUris: Array.from({ length: 6 }, (_, i) => `http://127.0.0.1:${i}/`) },
      { ...base, redirectUris: [""] },
      { ...base, redirectUris: ["a".repeat(2049)] },
      { ...base, redirectUris: ["a\0b"] },
      { ...base, redirectUris: [1 as unknown as string] },
      { ...base, redirectUris: Array.from({ length: 5 }, () => "a".repeat(2048)) }, // 10 255 chars of JSON
    ];
    for (const input of bad) expect(() => store.registerClient(input)).toThrow(RangeError);
    expect(one("SELECT count(*) AS n FROM oauth_clients")).toEqual({ n: 0 });
    expect(events()).toEqual([]);
  });

  test("approval is idempotent, keeps the first time, and refuses unknown and revoked clients", () => {
    const c = client("none", false);
    now += 10;
    expect(store.approveClient(c.clientId)).toEqual({ ok: true, firstApproval: true });
    const first = store.getClient(c.clientId)?.approvedAt;
    expect(first).toBe(T0 + 10);
    now += 10;
    expect(store.approveClient(c.clientId)).toEqual({ ok: true, firstApproval: false });
    expect(store.getClient(c.clientId)?.approvedAt).toBe(first as number);
    expect(store.approveClient("mfc_" + "n".repeat(22))).toEqual({ ok: false, error: "client_not_found" });
    expect(store.approveClient("garbage")).toEqual({ ok: false, error: "client_not_found" });
    const r = client("none", false);
    store.revokeClient(r.clientId);
    expect(store.approveClient(r.clientId)).toEqual({ ok: false, error: "client_revoked" });
  });

  test("counts, list (no secrets, newest first) and getClient for unknown ids", () => {
    const a = client("client_secret_basic");
    now += 1;
    const b = client("none", false);
    now += 1;
    const c = client("none");
    store.revokeClient(c.clientId);
    expect(store.countApproved()).toBe(1);
    expect(store.countUnapproved()).toBe(1);
    const list = store.listClients();
    expect(list.map((x) => x.clientId)).toEqual([c.clientId, b.clientId, a.clientId]);
    expect(JSON.stringify(list)).not.toContain("secretHash");
    expect(JSON.stringify(list)).not.toContain(hashToken(a.clientSecret as string));
    expect(list[2]).toMatchObject({ authMethod: "client_secret_basic", approvedAt: T0 });
    expect(store.getClient("mfc_" + "n".repeat(22))).toBeUndefined();
    expect(store.getClient("../etc")).toBeUndefined();
  });

  test("pruneUnapproved removes only old unapproved clients and audits each", () => {
    const oldUnapproved = client("none", false);
    const oldApproved = client("none");
    now += 1000;
    const fresh = client("none", false);
    expect(store.pruneUnapproved(T0 + 500)).toBe(1);
    expect(store.getClient(oldUnapproved.clientId)).toBeUndefined();
    expect(store.getClient(oldApproved.clientId)).toBeDefined();
    expect(store.getClient(fresh.clientId)).toBeDefined();
    expect(store.pruneUnapproved(T0 + 500)).toBe(0);
    expect(store.pruneUnapproved(now + 1)).toBe(1); // the fresh one, now old enough
    expect(store.getClient(oldApproved.clientId)).toBeDefined(); // approved clients are never pruned
    expect(events().filter((e) => e.event === "client_pruned").map((e) => e.client_id)).toEqual([oldUnapproved.clientId, fresh.clientId]);
    expect(() => store.pruneUnapproved(Number.NaN)).toThrow(RangeError);
  });
});

describe("OAuthStore grants and token pairs", () => {
  test("createGrant needs an approved, unrevoked client and an existing project", () => {
    const unapproved = client("none", false);
    expect(store.createGrant({ clientId: unapproved.clientId, scope: { kind: "admin" }, resource: RESOURCE })).toEqual({ ok: false, error: "client_not_approved" });
    expect(store.createGrant({ clientId: "mfc_" + "n".repeat(22), scope: { kind: "admin" }, resource: RESOURCE })).toEqual({ ok: false, error: "client_not_found" });
    const c = client();
    expect(store.createGrant({ clientId: c.clientId, scope: { kind: "project", projectId: "prj_missing" }, resource: RESOURCE })).toEqual({ ok: false, error: "project_not_found" });
    expect(() => store.createGrant({ clientId: c.clientId, scope: { kind: "admin" }, resource: "" })).toThrow(RangeError);
    expect(() => store.createGrant({ clientId: c.clientId, scope: { kind: "project", projectId: "../x" }, resource: RESOURCE })).toThrow(RangeError);
    const p = project();
    const g = store.createGrant({ clientId: c.clientId, scope: { kind: "project", projectId: p }, resource: RESOURCE });
    expect(g).toMatchObject({ ok: true, expiresAt: T0 + OAUTH_GRANT_TTL_MS });
    store.revokeClient(c.clientId);
    expect(store.createGrant({ clientId: c.clientId, scope: { kind: "admin" }, resource: RESOURCE })).toEqual({ ok: false, error: "client_revoked" });
  });

  test("the grant lifetime is 90 days and cannot be configured longer", () => {
    expect(() => new OAuthStore(storage.db, { grantTtlMs: OAUTH_GRANT_TTL_MS + 1 })).toThrow(RangeError);
    expect(() => new OAuthStore(storage.db, { accessTtlMs: 0 })).toThrow(RangeError);
    const g = grant(client().clientId);
    expect(g.expiresAt - T0).toBe(90 * DAY);
  });

  test("issuePair returns 43-character tokens, stores only their hashes, audits and touches the client", () => {
    const s = session();
    expect(s.accessToken).toMatch(/^mfat_[A-Za-z0-9_-]{43}$/);
    expect(s.refreshToken).toMatch(/^mfrt_[A-Za-z0-9_-]{43}$/);
    expect(s.accessExpiresAt).toBe(T0 + OAUTH_ACCESS_TTL_MS);
    expect(s.refreshExpiresAt).toBe(T0 + OAUTH_REFRESH_TTL_MS);
    const rows = all<{ token_hash: string; kind: string }>("SELECT token_hash, kind FROM oauth_tokens ORDER BY kind");
    expect(rows).toEqual([
      { token_hash: hashToken(s.accessToken), kind: "access" },
      { token_hash: hashToken(s.refreshToken), kind: "refresh" },
    ]);
    const dump = JSON.stringify(all("SELECT * FROM oauth_tokens")) + JSON.stringify(all("SELECT * FROM oauth_audit"));
    expect(dump).not.toContain(s.accessToken);
    expect(dump).not.toContain(s.refreshToken);
    expect(store.getClient(s.clientId)?.lastUsedAt).toBe(T0);
    expect(eventNames()).toEqual(["client_registered", "token_issued"]);
    expect(events()[1]).toMatchObject({ client_id: s.clientId, grant_id: s.grantId });
  });

  test("issuePair refuses unknown, revoked, expired and client-revoked grants", () => {
    expect(store.issuePair("mfg_" + "n".repeat(22))).toEqual({ ok: false, error: "grant_not_found" });
    expect(store.issuePair("nope")).toEqual({ ok: false, error: "grant_not_found" });
    const c = client();
    const g1 = grant(c.clientId);
    store.revokeGrant(g1.grantId, "operator");
    expect(store.issuePair(g1.grantId)).toEqual({ ok: false, error: "grant_inactive" });
    const g2 = grant(c.clientId);
    now = g2.expiresAt;
    expect(store.issuePair(g2.grantId)).toEqual({ ok: false, error: "grant_inactive" });
  });

  test("token lifetimes never pass the grant's expiry", () => {
    const c = client();
    const g = grant(c.clientId);
    now = g.expiresAt - 10 * 60_000;
    const pair = store.issuePair(g.grantId);
    if (!pair.ok) throw new Error("pair");
    expect(now + OAUTH_ACCESS_TTL_MS).toBeGreaterThan(g.expiresAt);
    expect(pair.accessExpiresAt).toBe(g.expiresAt);
    expect(pair.refreshExpiresAt).toBe(g.expiresAt);
  });
});

describe("OAuthStore.authenticateAccess", () => {
  test("accepts a live token, returns grant, client, scope and expiry", () => {
    const p = project();
    const s = session({ kind: "project", projectId: p });
    expect(store.authenticateAccess(s.accessToken, RESOURCE)).toEqual({
      grantId: s.grantId,
      clientId: s.clientId,
      scope: { kind: "project", projectId: p },
      expiresAt: T0 + OAUTH_ACCESS_TTL_MS,
    });
    const a = session();
    expect(store.authenticateAccess(a.accessToken, RESOURCE)?.scope).toEqual({ kind: "admin" });
  });

  test("rejects every invalid case", () => {
    const s = session();
    const check = (secret: string, resource = RESOURCE) => store.authenticateAccess(secret, resource);
    expect(check(s.accessToken)).toBeDefined();
    // malformed, unknown, wrong kind
    expect(check("")).toBeUndefined();
    expect(check("mfat_short")).toBeUndefined();
    expect(check("mfk_" + "A".repeat(43))).toBeUndefined();
    expect(check("mfat_" + "A".repeat(43))).toBeUndefined();
    expect(check(s.refreshToken)).toBeUndefined();
    expect(check(s.accessToken.replace("mfat_", "mfrt_"))).toBeUndefined();
    expect(store.authenticateAccess(undefined as unknown as string, RESOURCE)).toBeUndefined();
    // resource must match exactly
    expect(check(s.accessToken, RESOURCE + "/")).toBeUndefined();
    expect(check(s.accessToken, RESOURCE.toUpperCase())).toBeUndefined();
    expect(check(s.accessToken, "")).toBeUndefined();
    expect(check(s.accessToken, "https://forge.example.test")).toBeUndefined();
    // expiry is judged by the injected clock, boundary included
    now = s.accessExpiresAt - 1;
    expect(check(s.accessToken)).toBeDefined();
    now = s.accessExpiresAt;
    expect(check(s.accessToken)).toBeUndefined();
    now = T0;
    expect(check(s.accessToken)).toBeDefined();
    // grant revoked
    expect(store.revokeGrant(s.grantId, "operator")).toBe(true);
    expect(check(s.accessToken)).toBeUndefined();
  });

  test("rejects when the grant has expired even though the access token row has not", () => {
    const c = client();
    const g = grant(c.clientId);
    now = g.expiresAt - 60_000;
    const pair = store.issuePair(g.grantId);
    if (!pair.ok) throw new Error("pair");
    expect(store.authenticateAccess(pair.accessToken, RESOURCE)).toBeDefined();
    now = g.expiresAt;
    expect(store.authenticateAccess(pair.accessToken, RESOURCE)).toBeUndefined();
  });

  test("rejects when the client is revoked, without any grant revocation being needed", () => {
    const s = session();
    // bypass the store's cascade to prove authenticateAccess checks the client itself
    sql("UPDATE oauth_clients SET revoked_at = ? WHERE client_id = ?", T0 + 1, s.clientId);
    expect(one("SELECT revoked_at FROM oauth_grants WHERE id = ?", s.grantId)).toEqual({ revoked_at: null });
    expect(store.authenticateAccess(s.accessToken, RESOURCE)).toBeUndefined();
  });

  test("a token never authenticates for another grant's resource", () => {
    const c = client();
    const g = grant(c.clientId, { kind: "admin" }, "https://a.example/mcp");
    const pair = store.issuePair(g.grantId);
    if (!pair.ok) throw new Error("pair");
    expect(store.authenticateAccess(pair.accessToken, "https://a.example/mcp")).toBeDefined();
    expect(store.authenticateAccess(pair.accessToken, "https://b.example/mcp")).toBeUndefined();
  });
});

describe("OAuthStore.rotateRefresh", () => {
  test("rotates: marks the old token used, issues a new pair, slides the refresh expiry, audits", () => {
    const s = session();
    now += 10 * DAY;
    const next = store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE);
    if (!next.ok) throw new Error(`rotate failed: ${next.error}`);
    expect(next.grantId).toBe(s.grantId);
    expect(next.accessToken).not.toBe(s.accessToken);
    expect(next.refreshToken).not.toBe(s.refreshToken);
    expect(next.accessExpiresAt).toBe(now + OAUTH_ACCESS_TTL_MS);
    expect(next.refreshExpiresAt).toBe(now + OAUTH_REFRESH_TTL_MS); // 30 days sliding from now, not from issuance
    expect(one<{ used_at: number }>("SELECT used_at FROM oauth_tokens WHERE token_hash = ?", hashToken(s.refreshToken))?.used_at).toBe(now);
    expect(store.authenticateAccess(next.accessToken, RESOURCE)).toBeDefined();
    expect(store.getClient(s.clientId)?.lastUsedAt).toBe(now);
    expect(eventNames()).toEqual(["client_registered", "token_issued", "token_refreshed"]);
    // the sliding window keeps going
    now += 25 * DAY;
    const again = store.rotateRefresh(next.refreshToken, s.clientId, RESOURCE);
    expect(again.ok).toBe(true);
  });

  test("the refresh token is capped by the grant's absolute expiry", () => {
    const current = session();
    let refresh = current.refreshToken;
    const steps = [25, 50, 75]; // each rotation inside the previous refresh token's 30 days
    let last: { refreshExpiresAt: number; accessExpiresAt: number } | undefined;
    for (const day of steps) {
      now = T0 + day * DAY;
      const next = store.rotateRefresh(refresh, current.clientId, RESOURCE);
      if (!next.ok) throw new Error(next.error);
      expect(next.refreshExpiresAt).toBe(Math.min(now + OAUTH_REFRESH_TTL_MS, current.grantExpiresAt));
      refresh = next.refreshToken;
      last = next;
    }
    expect(last?.refreshExpiresAt).toBe(current.grantExpiresAt); // 75 + 30 days would pass day 90: capped
    now = current.grantExpiresAt;
    expect(store.rotateRefresh(refresh, current.clientId, RESOURCE)).toEqual({ ok: false, error: "expired" });
  });

  test("re-use of a used refresh token revokes the grant (refresh_reuse) and every token with it", () => {
    const s = session();
    const next = store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE);
    if (!next.ok) throw new Error(next.error);
    expect(store.authenticateAccess(next.accessToken, RESOURCE)).toBeDefined();
    now += 1000;
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE, { ipBucket: "203.0.113.0/24" })).toEqual({ ok: false, error: "reuse" });
    expect(one("SELECT revoke_reason, revoked_at FROM oauth_grants WHERE id = ?", s.grantId)).toEqual({ revoke_reason: "refresh_reuse", revoked_at: now });
    expect(store.authenticateAccess(next.accessToken, RESOURCE)).toBeUndefined();
    expect(store.authenticateAccess(s.accessToken, RESOURCE)).toBeUndefined();
    // the legitimate newer refresh token is dead too
    expect(store.rotateRefresh(next.refreshToken, s.clientId, RESOURCE)).toEqual({ ok: false, error: "grant_inactive" });
    expect(eventNames()).toEqual(["client_registered", "token_issued", "token_refreshed", "grant_revoked", "refresh_reuse"]);
    expect(events().find((e) => e.event === "refresh_reuse")).toMatchObject({ client_id: s.clientId, grant_id: s.grantId, ip_bucket: "203.0.113.0/24" });
  });

  test("replaying the same token twice in a row: first rotates, second revokes", () => {
    const s = session();
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE).ok).toBe(true);
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE)).toEqual({ ok: false, error: "reuse" });
    // a third replay on the already revoked grant still reports reuse and does not revoke twice
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE)).toEqual({ ok: false, error: "reuse" });
    expect(eventNames().filter((e) => e === "grant_revoked")).toHaveLength(1);
  });

  test("a used token that has also expired is just expired", () => {
    const s = session();
    store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE);
    now = s.refreshExpiresAt;
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE)).toEqual({ ok: false, error: "expired" });
    expect(one("SELECT revoked_at FROM oauth_grants WHERE id = ?", s.grantId)).toEqual({ revoked_at: null });
  });

  test("rejects without consuming the token on client or resource mismatch", () => {
    const s = session();
    const other = client();
    expect(store.rotateRefresh(s.refreshToken, other.clientId, RESOURCE)).toEqual({ ok: false, error: "client_mismatch" });
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE + "/")).toEqual({ ok: false, error: "resource_mismatch" });
    expect(one("SELECT used_at FROM oauth_tokens WHERE token_hash = ?", hashToken(s.refreshToken))).toEqual({ used_at: null });
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE).ok).toBe(true);
  });

  test("rejects malformed, unknown, access and expired tokens", () => {
    const s = session();
    expect(store.rotateRefresh("", s.clientId, RESOURCE)).toEqual({ ok: false, error: "invalid_token" });
    expect(store.rotateRefresh("mfrt_short", s.clientId, RESOURCE)).toEqual({ ok: false, error: "invalid_token" });
    expect(store.rotateRefresh("mfrt_" + "A".repeat(43), s.clientId, RESOURCE)).toEqual({ ok: false, error: "invalid_token" });
    expect(store.rotateRefresh(s.accessToken, s.clientId, RESOURCE)).toEqual({ ok: false, error: "invalid_token" });
    expect(store.rotateRefresh(s.accessToken.replace("mfat_", "mfrt_"), s.clientId, RESOURCE)).toEqual({ ok: false, error: "invalid_token" });
    now = s.refreshExpiresAt - 1;
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE).ok).toBe(true);
  });

  test("rejects when the grant was revoked or the client is revoked", () => {
    const a = session();
    store.revokeGrant(a.grantId, "client");
    expect(store.rotateRefresh(a.refreshToken, a.clientId, RESOURCE)).toEqual({ ok: false, error: "grant_inactive" });
    const b = session();
    sql("UPDATE oauth_clients SET revoked_at = ? WHERE client_id = ?", T0 + 1, b.clientId);
    expect(store.rotateRefresh(b.refreshToken, b.clientId, RESOURCE)).toEqual({ ok: false, error: "client_revoked" });
  });

  test("two immediate transactions on one file cannot both redeem a token", () => {
    const dir = mkdtempSync(join(tmpdir(), "manyforge-oauth-race-"));
    dirs.push(dir);
    const path = join(dir, "cp.sqlite");
    const first = openStorage(path);
    const second = openStorage(path);
    try {
      const a = new OAuthStore(first.db, { clock: () => T0 });
      const b = new OAuthStore(second.db, { clock: () => T0 });
      const c = a.registerClient({ authMethod: "none", clientName: "c", redirectUris: ["http://127.0.0.1/cb"] });
      a.approveClient(c.clientId);
      const g = a.createGrant({ clientId: c.clientId, scope: { kind: "admin" }, resource: RESOURCE });
      if (!g.ok) throw new Error("grant");
      const pair = a.issuePair(g.grantId);
      if (!pair.ok || pair.refreshToken === null) throw new Error("pair");
      const results = [a.rotateRefresh(pair.refreshToken, c.clientId, RESOURCE), b.rotateRefresh(pair.refreshToken, c.clientId, RESOURCE)];
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok && r.error === "reuse")).toHaveLength(1);
    } finally {
      first.close();
      second.close();
    }
  });
});

describe("OAuthStore revocation", () => {
  test("revokeGrant is terminal, idempotent in effect, audited, and validates the reason via the type and CHECK", () => {
    const s = session();
    expect(store.revokeGrant(s.grantId, "operator", { ipBucket: "192.0.2.0/24" })).toBe(true);
    expect(store.revokeGrant(s.grantId, "client")).toBe(false);
    expect(one("SELECT revoke_reason FROM oauth_grants WHERE id = ?", s.grantId)).toEqual({ revoke_reason: "operator" });
    expect(store.revokeGrant("mfg_" + "n".repeat(22), "operator")).toBe(false);
    expect(store.revokeGrant("junk", "operator")).toBe(false);
    expect(eventNames().filter((e) => e === "grant_revoked")).toHaveLength(1);
    expect(events().at(-1)).toMatchObject({ client_id: s.clientId, grant_id: s.grantId, ip_bucket: "192.0.2.0/24" });
    const c = client();
    const g = grant(c.clientId);
    expect(() => store.revokeGrant(g.grantId, "bogus" as "operator")).toThrow();
    expect(one("SELECT revoked_at FROM oauth_grants WHERE id = ?", g.grantId)).toEqual({ revoked_at: null });
  });

  test.each(["operator", "client", "code_reuse"] as const)("revokeGrant records reason %s", (reason) => {
    const s = session();
    store.revokeGrant(s.grantId, reason);
    expect(one("SELECT revoke_reason FROM oauth_grants WHERE id = ?", s.grantId)).toEqual({ revoke_reason: reason });
  });

  test("revokeClient cascades to every live grant as client_revoked and leaves earlier revocations alone", () => {
    const c = client();
    const live1 = grant(c.clientId);
    const live2 = grant(c.clientId);
    const earlier = grant(c.clientId);
    const pair = store.issuePair(live1.grantId);
    if (!pair.ok || pair.refreshToken === null) throw new Error("pair");
    store.revokeGrant(earlier.grantId, "operator");
    const bystander = session();
    now += 5;
    expect(store.revokeClient(c.clientId, { ipBucket: "192.0.2.0/24" })).toBe(true);
    expect(store.revokeClient(c.clientId)).toBe(false);
    expect(all("SELECT id, revoke_reason, revoked_at FROM oauth_grants WHERE client_id = ? ORDER BY revoke_reason", c.clientId).map((r) => (r as { revoke_reason: string }).revoke_reason).sort()).toEqual(["client_revoked", "client_revoked", "operator"]);
    expect(one("SELECT revoke_reason, revoked_at FROM oauth_grants WHERE id = ?", live2.grantId)).toEqual({ revoke_reason: "client_revoked", revoked_at: now });
    expect(one("SELECT revoke_reason FROM oauth_grants WHERE id = ?", earlier.grantId)).toEqual({ revoke_reason: "operator" });
    expect(store.getClient(c.clientId)?.revokedAt).toBe(now);
    expect(store.authenticateAccess(pair.accessToken, RESOURCE)).toBeUndefined();
    expect(store.rotateRefresh(pair.refreshToken, c.clientId, RESOURCE).ok).toBe(false);
    // another client is untouched
    expect(store.authenticateAccess(bystander.accessToken, RESOURCE)).toBeDefined();
    expect(eventNames().filter((e) => e === "client_revoked")).toHaveLength(1);
    expect(eventNames().filter((e) => e === "grant_revoked")).toHaveLength(3); // earlier + two cascaded
    expect(store.revokeClient("junk")).toBe(false);
    expect(store.revokeClient("mfc_" + "n".repeat(22))).toBe(false);
  });

  test("revoking an unapproved client is allowed and ends registration", () => {
    const c = client("none", false);
    expect(store.revokeClient(c.clientId)).toBe(true);
    expect(store.countUnapproved()).toBe(0);
    expect(store.pruneUnapproved(T0 + 1)).toBe(1); // still deletable: it was never approved
  });
});

describe("OAuthStore.pruneExpiredTokens", () => {
  test("deletes only tokens expired by the store clock, keeps a used refresh token until it expires, and disarms the gate", () => {
    const s = session();
    const next = store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE);
    if (!next.ok) throw new Error(next.error);
    expect(store.pruneExpiredTokens()).toBe(0);
    expect(one("SELECT count(*) AS n FROM oauth_tokens")).toEqual({ n: 4 });

    now = T0 + OAUTH_ACCESS_TTL_MS; // both access tokens expire here
    expect(store.pruneExpiredTokens()).toBe(2);
    expect(all<{ kind: string }>("SELECT kind FROM oauth_tokens").map((r) => r.kind)).toEqual(["refresh", "refresh"]);
    // the used refresh token survives, so replay is still detected
    expect(store.rotateRefresh(s.refreshToken, s.clientId, RESOURCE)).toEqual({ ok: false, error: "reuse" });

    now = T0 + OAUTH_REFRESH_TTL_MS;
    expect(store.pruneExpiredTokens()).toBe(2);
    expect(one("SELECT count(*) AS n FROM oauth_tokens")).toEqual({ n: 0 });
    expect(one("SELECT now FROM oauth_prune_gate")).toEqual({ now: 0 });
    expect(store.pruneExpiredTokens()).toBe(0);
  });

  test("a failed prune rolls the gate back, and a stray DELETE is still refused afterwards", () => {
    const s = session();
    now = T0 + OAUTH_ACCESS_TTL_MS;
    const broken = new OAuthStore(storage.db, { clock: () => Number.NaN });
    expect(() => broken.pruneExpiredTokens()).toThrow(RangeError);
    expect(one("SELECT now FROM oauth_prune_gate")).toEqual({ now: 0 });
    expect(() => sql("DELETE FROM oauth_tokens WHERE token_hash = ?", hashToken(s.accessToken))).toThrow(/only expired/);
  });

  test("is judged by the store's clock, not the wall clock", () => {
    const s = session(); // T0 is later than the wall clock here: a trigger using the wall clock would refuse these deletes
    now = T0 + OAUTH_ACCESS_TTL_MS - 1;
    expect(store.pruneExpiredTokens()).toBe(0);
    now = T0 + OAUTH_ACCESS_TTL_MS;
    expect(store.pruneExpiredTokens()).toBe(1);
    expect(store.authenticateAccess(s.accessToken, RESOURCE)).toBeUndefined();
  });
});

describe("OAuthStore and the existing token store coexist", () => {
  test("mfk_ tokens are not OAuth tokens and OAuth tokens are not API tokens", () => {
    const tokens = new TokenStore(storage.db, { clock: () => now });
    const admin = tokens.createAdminTokenIfNone() as string;
    const s = session();
    expect(store.authenticateAccess(admin, RESOURCE)).toBeUndefined();
    expect(tokens.authenticate(s.accessToken)).toBeUndefined();
  });
});

describe("OAuthStore.revokeByToken and recentAudit", () => {
  test("revokes the whole grant from either token, only for the grant's own client", () => {
    const a = session();
    const other = client();
    expect(store.revokeByToken(a.accessToken, other.clientId)).toBe(false);
    expect(store.revokeByToken("mfk_" + "A".repeat(43), a.clientId)).toBe(false);
    expect(store.revokeByToken("mfat_" + "A".repeat(43), a.clientId)).toBe(false);
    expect(store.authenticateAccess(a.accessToken, RESOURCE)).toBeDefined();
    expect(store.revokeByToken(a.refreshToken, a.clientId, { ipBucket: "192.0.2.0/24" })).toBe(true);
    expect(store.authenticateAccess(a.accessToken, RESOURCE)).toBeUndefined();
    expect(one("SELECT revoke_reason FROM oauth_grants WHERE id = ?", a.grantId)).toEqual({ revoke_reason: "client" });
    expect(store.revokeByToken(a.refreshToken, a.clientId)).toBe(false);
    const b = session();
    expect(store.revokeByToken(b.accessToken, b.clientId)).toBe(true);
    expect(store.rotateRefresh(b.refreshToken, b.clientId, RESOURCE)).toEqual({ ok: false, error: "grant_inactive" });
  });

  test("recentAudit returns the requested events since a time, oldest first", () => {
    store.audit({ event: "login_failed" });
    now += 1000;
    store.audit({ event: "lockout" });
    store.audit({ event: "consent_granted" });
    now += 1000;
    store.audit({ event: "login_failed" });
    expect(store.recentAudit(T0 + 1000, ["login_failed", "consent_granted"])).toEqual([
      { at: T0 + 1000, event: "consent_granted", ipBucket: null },
      { at: T0 + 2000, event: "login_failed", ipBucket: null },
    ]);
    expect(store.recentAudit(T0, [])).toEqual([]);
  });
});

describe("OAuthStore.getGrant", () => {
  test("returns owner and revocation state, undefined for unknown ids", () => {
    const s = session();
    expect(store.getGrant(s.grantId)).toEqual({ id: s.grantId, clientId: s.clientId, revokedAt: null });
    store.revokeGrant(s.grantId, "operator");
    expect(store.getGrant(s.grantId)?.revokedAt).toBe(T0);
    expect(store.getGrant("mfg_" + "n".repeat(22))).toBeUndefined();
    expect(store.getGrant("junk")).toBeUndefined();
  });
});

describe("OAuthStore.listActiveGrants", () => {
  test("lists only live grants, newest first, with their scope and no secrets", () => {
    const p = project();
    const c = client();
    const first = grant(c.clientId);
    now += 10;
    const second = grant(c.clientId, { kind: "project", projectId: p });
    now += 10;
    const revoked = grant(c.clientId);
    store.revokeGrant(revoked.grantId, "operator");
    const expiring = new OAuthStore(storage.db, { clock: () => now, grantTtlMs: 1000 }).createGrant({ clientId: c.clientId, scope: { kind: "admin" }, resource: RESOURCE });
    if (!expiring.ok) throw new Error("grant");
    now += 2000; // the short-lived one has expired
    const listed = store.listActiveGrants();
    expect(listed.map((g) => g.id)).toEqual([second.grantId, first.grantId]);
    expect(listed[0]).toEqual({ id: second.grantId, clientId: c.clientId, scope: { kind: "project", projectId: p }, resource: RESOURCE, createdAt: T0 + 10, expiresAt: second.expiresAt });
    expect(JSON.stringify(listed)).not.toMatch(/mfat_|mfrt_|[0-9a-f]{64}/);
  });
});

describe("grant types (migration 0009)", () => {
  const input = { authMethod: "none" as const, clientName: "G", redirectUris: ["http://127.0.0.1:1/cb"] };

  test("the default is authorization_code plus refresh_token, and the registered set is stored and readable", () => {
    const a = store.registerClient(input);
    expect(store.getClient(a.clientId)?.grantTypes).toEqual(["authorization_code", "refresh_token"]);
    const b = store.registerClient({ ...input, grantTypes: ["authorization_code"] });
    expect(store.getClient(b.clientId)?.grantTypes).toEqual(["authorization_code"]);
    expect(store.listClients().find((c) => c.clientId === b.clientId)?.grantTypes).toEqual(["authorization_code"]);
    expect(one("SELECT grant_types FROM oauth_clients WHERE client_id = ?", b.clientId)).toEqual({ grant_types: '["authorization_code"]' });
  });

  test("a client without refresh_token gets an access token only, and cannot refresh", () => {
    const c = store.registerClient({ ...input, grantTypes: ["authorization_code"] });
    store.approveClient(c.clientId);
    const g = grant(c.clientId);
    const pair = store.issuePair(g.grantId);
    if (!pair.ok) throw new Error("pair");
    expect(pair.refreshToken).toBeNull();
    expect(pair.refreshExpiresAt).toBeNull();
    expect(store.authenticateAccess(pair.accessToken, RESOURCE)).toBeDefined();
    expect(all("SELECT kind FROM oauth_tokens")).toEqual([{ kind: "access" }]);
  });

  test("rotateRefresh refuses a client that never registered refresh_token, even if a refresh token row existed", () => {
    const c = store.registerClient(input);
    store.approveClient(c.clientId);
    const g = grant(c.clientId);
    const pair = store.issuePair(g.grantId);
    if (!pair.ok || pair.refreshToken === null) throw new Error("pair");
    // a database edited behind the store's back: the registered set is the authority, and it is immutable
    expect(() => sql("UPDATE oauth_clients SET grant_types = '[\"authorization_code\"]' WHERE client_id = ?", c.clientId)).toThrow(/immutable/);
    const noRefresh = store.registerClient({ ...input, grantTypes: ["authorization_code"] });
    store.approveClient(noRefresh.clientId);
    const g2 = grant(noRefresh.clientId);
    const p2 = store.issuePair(g2.grantId);
    if (!p2.ok) throw new Error("pair");
    // forge a refresh row for it and present it
    const forged = "mfrt_" + "Q".repeat(43);
    sql("INSERT INTO oauth_tokens (token_hash, grant_id, kind, created_at, expires_at) VALUES (?, ?, 'refresh', ?, ?)", hashToken(forged), g2.grantId, T0, T0 + 1000);
    expect(store.rotateRefresh(forged, noRefresh.clientId, RESOURCE)).toEqual({ ok: false, error: "refresh_not_allowed" });
  });

  test("rejects malformed grant types in the store and in SQL", () => {
    for (const bad of [[], ["refresh_token"], ["implicit"], ["authorization_code", "password"], ["authorization_code", "authorization_code", "refresh_token"]]) {
      expect(() => store.registerClient({ ...input, grantTypes: bad as never })).toThrow(RangeError);
    }
    const id = "mfc_" + "z".repeat(22);
    const insert = (value: string) => sql("INSERT INTO oauth_clients (client_id, auth_method, client_name, redirect_uris, created_at, grant_types) VALUES (?, 'none', 'x', '[\"a\"]', 1, ?)", id, value);
    for (const bad of ["not json", "{}", "[]", '["refresh_token"]', '["implicit"]', "[1]", '["authorization_code","refresh_token","x"]']) expect(() => insert(bad)).toThrow();
    insert('["authorization_code"]');
  });
});

describe("unlock events and audit replay (migration 0009)", () => {
  test("latestUnlockId follows unlock rows; recentAudit returns the ip bucket and the unlock event", () => {
    expect(store.latestUnlockId()).toBe(0);
    store.audit({ event: "login_failed", ipBucket: "203.0.113.0/24" });
    store.audit({ event: "login_failed" });
    store.audit({ event: "unlock" });
    const id = store.latestUnlockId();
    expect(id).toBeGreaterThan(0);
    store.audit({ event: "login_failed", ipBucket: "198.51.100.0/24" });
    store.audit({ event: "unlock" });
    expect(store.latestUnlockId()).toBeGreaterThan(id);
    expect(store.recentAudit(T0, ["login_failed", "unlock", "consent_granted"])).toEqual([
      { at: T0, event: "login_failed", ipBucket: "203.0.113.0/24" },
      { at: T0, event: "login_failed", ipBucket: null },
      { at: T0, event: "unlock", ipBucket: null },
      { at: T0, event: "login_failed", ipBucket: "198.51.100.0/24" },
      { at: T0, event: "unlock", ipBucket: null },
    ]);
  });
});
