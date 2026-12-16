import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { DomainStore, type DomainAddInput, type DomainRecord } from "./domain-store";
import { MIGRATIONS } from "./migrations";

let storage: Storage;
let store: DomainStore;
let now: number;
const T0 = 1_800_000_000_000;

beforeEach(() => {
  storage = openStorage(":memory:");
  now = T0;
  store = new DomainStore(storage.db, { clock: () => now });
});
afterEach(() => storage.close());

const project = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
const limits = { provider: "cloudflare", maxPerProject: 5, maxTotal: 90 } as const;
const add = (projectId: string, hostname: string, extra: Partial<DomainAddInput> = {}) => store.add({ projectId, hostname, ...limits, ...extra });
function added(projectId: string, hostname: string, extra: Partial<DomainAddInput> = {}): DomainRecord {
  const result = add(projectId, hostname, extra);
  if (!result.ok) throw new Error(`add failed: ${JSON.stringify(result.error)}`);
  return result.domain;
}
/** pending -> verifying -> active, as the service does it. */
function activate(domain: DomainRecord): DomainRecord {
  const verified = store.markVerified(domain.id, { nextCheckAt: now });
  if (!verified.ok) throw new Error("not verified");
  expect(store.setProviderHostname(domain.id, `cf-${domain.id.slice(4, 12)}`)).toBe(true);
  expect(store.markActive(domain.id, { nextCheckAt: now + 86_400_000, providerStatus: "active", sslStatus: "active" })).toBe(true);
  return store.getById(domain.id) as DomainRecord;
}
const exec = (sql: string) => storage.sqlite.exec(sql);

describe("migration 0015", () => {
  test("is appended after 0014 with later migrations preserved and creates the table with its indexes and triggers", () => {
    const domainMigrationIndex = MIGRATIONS.findIndex((migration) => migration.id === "0015_project_domains");
    expect(domainMigrationIndex).toBeGreaterThan(0);
    expect(MIGRATIONS[domainMigrationIndex - 1]?.id).toBe("0014_project_runtime");
    expect(MIGRATIONS[domainMigrationIndex + 1]?.id).toBe("0016_release_source");
    const names = (type: string) =>
      storage.sqlite.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = 'project_domains'").all(type).map((row) => row.name);
    expect(names("index")).toEqual(expect.arrayContaining(["project_domains_claim", "project_domains_per_project", "project_domains_primary"]));
    expect(names("trigger").sort()).toEqual(["project_domains_guard_state", "project_domains_guard_update", "project_domains_no_delete"]);
  });
});

describe("add", () => {
  test("creates a pending claim with a public 128-bit token and a dom_ id; the first domain is the primary", () => {
    const projectId = project();
    const result = add(projectId, "www.cliente.com.br");
    expect(result).toMatchObject({ ok: true, created: true });
    if (!result.ok) throw new Error("unreachable");
    expect(result.domain).toMatchObject({
      projectId,
      hostname: "www.cliente.com.br",
      state: "pending_verification",
      mode: "serve",
      isPrimary: true,
      failureReason: null,
      provider: "cloudflare",
      providerHostnameId: null,
      cleanupPending: false,
      createdAt: T0,
      verifiedAt: null,
      activatedAt: null,
      removedAt: null,
      updatedAt: T0,
    });
    expect(result.domain.id).toMatch(/^dom_[0-9a-f-]{36}$/);
    expect(result.domain.txtToken).toMatch(/^[0-9a-f]{32}$/);
    expect(added(projectId, "cliente.com.br").isPrimary).toBe(false);
    expect(added(projectId, "outro.com.br").mode).toBe("redirect");
  });

  test("tokens are unique per row", () => {
    const projectId = project();
    expect(new Set(["a.example.com", "b.example.com", "c.example.com"].map((h) => added(projectId, h).txtToken)).size).toBe(3);
  });

  test("is idempotent for the same project and name", () => {
    const projectId = project();
    const first = added(projectId, "www.cliente.com.br");
    const again = add(projectId, "www.cliente.com.br");
    expect(again).toMatchObject({ ok: true, created: false });
    if (!again.ok) throw new Error("unreachable");
    expect(again.domain).toEqual(first);
    expect(store.countForProject(projectId)).toBe(1);
  });

  test("an unknown project is reported", () => {
    expect(add("prj_00000000-0000-4000-8000-000000000000", "www.cliente.com.br")).toEqual({ ok: false, error: { code: "project_not_found" } });
  });

  test("primary: true is refused when a primary exists; primary: false keeps the first domain a redirect", () => {
    const projectId = project();
    added(projectId, "www.cliente.com.br");
    expect(add(projectId, "cliente.com.br", { primary: true })).toEqual({ ok: false, error: { code: "primary_exists" } });
    const other = project();
    expect(added(other, "www.outro.com.br", { primary: false })).toMatchObject({ isPrimary: false, mode: "redirect" });
  });

  test("caps: five per project and ninety overall, counting every state but removed", () => {
    const projectId = project();
    for (let i = 0; i < 5; i++) added(projectId, `d${i}.cliente.com.br`);
    expect(add(projectId, "d5.cliente.com.br")).toEqual({ ok: false, error: { code: "domain_limit", scope: "project" } });
    // removing one frees a slot
    expect(store.markRemoved(store.get(projectId, "d4.cliente.com.br")!.id)).toBe(true);
    expect(add(projectId, "d5.cliente.com.br")).toMatchObject({ ok: true, created: true });
    // global
    const small = { maxPerProject: 5, maxTotal: 6 };
    const second = project();
    expect(add(second, "g1.outro.com.br", small).ok).toBe(true);
    expect(add(second, "g2.outro.com.br", small).ok).toBe(false);
    expect(add(second, "g2.outro.com.br", small)).toEqual({ ok: false, error: { code: "domain_limit", scope: "global" } });
  });

  test("another project's pending claim does not block; its proven claim does", () => {
    const a = project();
    const b = project();
    const claimA = added(a, "www.cliente.com.br");
    expect(add(b, "www.cliente.com.br")).toMatchObject({ ok: true, created: true });
    expect(store.markVerified(claimA.id, { nextCheckAt: now }).ok).toBe(true);
    const c = project();
    expect(add(c, "www.cliente.com.br")).toEqual({ ok: false, error: { code: "domain_taken" } });
  });
});

describe("claim races", () => {
  test("two pending claims: the first proof wins and the other fails as claimed_elsewhere in the same transaction", () => {
    const a = project();
    const b = project();
    const c = project();
    const claimA = added(a, "www.cliente.com.br");
    const claimB = added(b, "www.cliente.com.br");
    const claimC = added(c, "www.cliente.com.br");
    now += 1000;
    const proof = store.markVerified(claimB.id, { nextCheckAt: now + 60_000 });
    expect(proof.ok).toBe(true);
    if (!proof.ok) throw new Error("unreachable");
    expect(proof.domain).toMatchObject({ state: "verifying", verifiedAt: T0 + 1000, nextCheckAt: T0 + 61_000 });
    expect(proof.failedClaims.map((d) => d.id).sort()).toEqual([claimA.id, claimC.id].sort());
    for (const lost of [claimA, claimC]) {
      expect(store.getById(lost.id)).toMatchObject({ state: "failed", failureReason: "claimed_elsewhere", isPrimary: false });
    }
    expect(store.claimant("www.cliente.com.br")?.id).toBe(claimB.id);
  });

  test("a late proof for a name somebody else holds fails instead of taking it", () => {
    const a = project();
    const b = project();
    const claimA = added(a, "www.cliente.com.br");
    const claimB = added(b, "www.cliente.com.br");
    expect(store.markVerified(claimA.id, { nextCheckAt: now }).ok).toBe(true);
    // claimB was already failed by A's proof; even forcing the call changes nothing
    expect(store.markVerified(claimB.id, { nextCheckAt: now })).toEqual({ ok: false, error: { code: "not_pending" } });
    expect(store.getById(claimB.id)).toMatchObject({ state: "failed", failureReason: "claimed_elsewhere" });
  });

  test("the database refuses two claims on one name even if the store is bypassed", () => {
    const a = project();
    const b = project();
    const claimA = added(a, "www.cliente.com.br");
    const claimB = added(b, "www.cliente.com.br");
    exec(`UPDATE project_domains SET state = 'verifying', verified_at = ${T0} WHERE id = '${claimA.id}'`);
    expect(() => exec(`UPDATE project_domains SET state = 'verifying', verified_at = ${T0} WHERE id = '${claimB.id}'`)).toThrow(/UNIQUE/);
    expect(() => exec(`UPDATE project_domains SET state = 'active', verified_at = ${T0}, activated_at = ${T0} WHERE id = '${claimB.id}'`)).toThrow();
  });

  test("after the owner removes an active claim the name is free again", () => {
    const a = project();
    const b = project();
    const claimA = activate(added(a, "www.cliente.com.br"));
    expect(add(b, "www.cliente.com.br")).toEqual({ ok: false, error: { code: "domain_taken" } });
    expect(store.markRemoved(claimA.id)).toBe(true);
    const claimB = added(b, "www.cliente.com.br");
    expect(store.markVerified(claimB.id, { nextCheckAt: now }).ok).toBe(true);
    expect(store.claimant("www.cliente.com.br")?.projectId).toBe(b);
  });
});

describe("transitions", () => {
  test("pending -> verifying -> active records times and the provider id", () => {
    const projectId = project();
    const domain = added(projectId, "www.cliente.com.br");
    now += 5_000;
    const verified = store.markVerified(domain.id, { nextCheckAt: now + 1 });
    expect(verified.ok).toBe(true);
    expect(store.setProviderHostname(domain.id, "cf-123")).toBe(true);
    now += 5_000;
    expect(store.markActive(domain.id, { nextCheckAt: now + 86_400_000, providerStatus: "active", sslStatus: "active" })).toBe(true);
    expect(store.getById(domain.id)).toMatchObject({
      state: "active",
      verifiedAt: T0 + 5_000,
      activatedAt: T0 + 10_000,
      providerHostnameId: "cf-123",
      providerStatus: "active",
      sslStatus: "active",
      unhealthySince: null,
    });
    expect(store.routable().map((d) => d.hostname)).toEqual(["www.cliente.com.br"]);
  });

  test("markActive needs verifying; markVerified needs pending (compare-and-set)", () => {
    const projectId = project();
    const domain = added(projectId, "www.cliente.com.br");
    expect(store.markActive(domain.id, { nextCheckAt: now })).toBe(false);
    expect(store.markVerified(domain.id, { nextCheckAt: now }).ok).toBe(true);
    expect(store.markVerified(domain.id, { nextCheckAt: now })).toEqual({ ok: false, error: { code: "not_pending" } });
    expect(store.markActive(domain.id, { nextCheckAt: now })).toBe(true);
    expect(store.markActive(domain.id, { nextCheckAt: now })).toBe(false);
  });

  test("markFailed records a fixed reason, demotes the primary and queues provider cleanup only when a hostname exists", () => {
    const projectId = project();
    const pending = added(projectId, "www.cliente.com.br");
    const failed = store.markFailed(pending.id, "verification_expired");
    expect(failed).toMatchObject({ state: "failed", failureReason: "verification_expired", isPrimary: false, mode: "redirect", cleanupPending: false, nextCheckAt: null });
    expect(store.markFailed(pending.id, "dns_moved")).toBeUndefined(); // already failed

    const other = project();
    const active = activate(added(other, "www.outro.com.br"));
    const gone = store.markFailed(active.id, "dns_moved");
    expect(gone).toMatchObject({ state: "failed", failureReason: "dns_moved", cleanupPending: true, nextCheckAt: T0 });
    expect(store.routable()).toEqual([]);
    expect(store.claimant("www.outro.com.br")).toBeUndefined();
  });

  test("markRemoved is a tombstone: cleanup is queued when a provider hostname exists, and the row stays", () => {
    const projectId = project();
    const active = activate(added(projectId, "www.cliente.com.br"));
    expect(store.markRemoved(active.id)).toBe(true);
    expect(store.markRemoved(active.id)).toBe(false);
    expect(store.getById(active.id)).toMatchObject({ state: "removed", removedAt: now, cleanupPending: true, isPrimary: false });
    expect(store.list(projectId)).toEqual([]);
    expect(store.get(projectId, "www.cliente.com.br")).toBeUndefined();
    expect(store.due(now, 10).map((d) => d.id)).toEqual([active.id]);
    expect(store.markCleanupDone(active.id)).toBe(true);
    expect(store.markCleanupDone(active.id)).toBe(false);
    expect(store.due(now + 1e9, 10)).toEqual([]);
    expect(store.getById(active.id)).toMatchObject({ cleanupPending: false });
  });

  test("a removed name can be added again as a new row", () => {
    const projectId = project();
    const first = added(projectId, "www.cliente.com.br");
    store.markRemoved(first.id);
    const second = added(projectId, "www.cliente.com.br");
    expect(second.id).not.toBe(first.id);
    expect(second.txtToken).not.toBe(first.txtToken);
    expect(second.isPrimary).toBe(true);
  });

  test("recordCheck schedules, records statuses, and sets or clears unhealthySince only when asked", () => {
    const projectId = project();
    const domain = activate(added(projectId, "www.cliente.com.br"));
    now += 1000;
    expect(store.recordCheck(domain.id, { nextCheckAt: now + 10, providerStatus: "moved", sslStatus: "active", unhealthySince: now })).toBe(true);
    expect(store.getById(domain.id)).toMatchObject({ providerStatus: "moved", unhealthySince: now, lastCheckedAt: now, nextCheckAt: now + 10 });
    now += 1000;
    expect(store.recordCheck(domain.id, { nextCheckAt: now + 10 })).toBe(true);
    expect(store.getById(domain.id)).toMatchObject({ providerStatus: "moved", unhealthySince: now - 1000 });
    expect(store.recordCheck(domain.id, { nextCheckAt: now + 10, providerStatus: "active", unhealthySince: null })).toBe(true);
    expect(store.getById(domain.id)).toMatchObject({ providerStatus: "active", unhealthySince: null });
    store.markRemoved(domain.id);
    expect(store.recordCheck(domain.id, { nextCheckAt: now })).toBe(false);
  });

  test("provider status text is bounded to a fixed alphabet; anything else is stored as 'unknown'", () => {
    const projectId = project();
    const domain = activate(added(projectId, "www.cliente.com.br"));
    store.recordCheck(domain.id, { nextCheckAt: now, providerStatus: "<script>alert(1)</script>", sslStatus: "x".repeat(200) });
    expect(store.getById(domain.id)).toMatchObject({ providerStatus: "unknown", sslStatus: "unknown" });
  });

  test("due returns live rows whose time has come, oldest first, and honors the limit", () => {
    const projectId = project();
    const a = added(projectId, "a.cliente.com.br", { nextCheckAt: T0 + 30 });
    const b = added(projectId, "b.cliente.com.br", { nextCheckAt: T0 + 10 });
    added(projectId, "c.cliente.com.br", { nextCheckAt: T0 + 100 });
    expect(store.due(T0, 10)).toEqual([]);
    expect(store.due(T0 + 50, 10).map((d) => d.id)).toEqual([b.id, a.id]);
    expect(store.due(T0 + 50, 1).map((d) => d.id)).toEqual([b.id]);
    expect(() => store.due(T0, 0)).toThrow(RangeError);
  });

  test("providerHostnameIds lists live provider hostnames and those awaiting cleanup", () => {
    const projectId = project();
    const one = activate(added(projectId, "a.cliente.com.br"));
    const two = activate(added(projectId, "b.cliente.com.br"));
    store.markRemoved(two.id);
    const three = activate(added(projectId, "c.cliente.com.br"));
    store.markCleanupDone(two.id);
    expect([...store.providerHostnameIds()].sort()).toEqual([one.providerHostnameId as string, three.providerHostnameId as string].sort());
  });
});

describe("primary", () => {
  test("setPrimary promotes an active domain and demotes the old primary atomically", () => {
    const projectId = project();
    const www = activate(added(projectId, "www.cliente.com.br"));
    const apex = activate(added(projectId, "cliente.com.br"));
    expect(store.setPrimary(projectId, apex.id)).toMatchObject({ ok: true, domain: { isPrimary: true, mode: "serve" } });
    expect(store.getById(www.id)).toMatchObject({ isPrimary: false, mode: "redirect" });
    expect(store.setPrimary(projectId, apex.id)).toMatchObject({ ok: true }); // idempotent
  });

  test("a domain that is not active cannot be promoted, nor can another project's or a removed one", () => {
    const projectId = project();
    const other = project();
    activate(added(projectId, "www.cliente.com.br"));
    const pending = added(projectId, "cliente.com.br");
    expect(store.setPrimary(projectId, pending.id)).toEqual({ ok: false, error: { code: "not_active" } });
    const foreign = added(other, "www.outro.com.br");
    expect(store.setPrimary(projectId, foreign.id)).toEqual({ ok: false, error: { code: "not_found" } });
    const gone = added(projectId, "x.cliente.com.br");
    store.markRemoved(gone.id);
    expect(store.setPrimary(projectId, gone.id)).toEqual({ ok: false, error: { code: "not_found" } });
  });

  test("one primary per project is enforced by the database", () => {
    const projectId = project();
    added(projectId, "www.cliente.com.br");
    const second = added(projectId, "cliente.com.br");
    expect(() => exec(`UPDATE project_domains SET is_primary = 1, mode = 'serve' WHERE id = '${second.id}'`)).toThrow(/UNIQUE/);
  });
});

describe("database invariants (raw SQL, store bypassed)", () => {
  const insert = (projectId: string, overrides: Record<string, string | number | null> = {}) => {
    const row: Record<string, string | number | null> = {
      id: `dom_${crypto.randomUUID()}`,
      project_id: projectId,
      hostname: "www.cliente.com.br",
      mode: "redirect",
      is_primary: 0,
      state: "pending_verification",
      txt_token: "0123456789abcdef0123456789abcdef",
      provider: "cloudflare",
      created_at: T0,
      updated_at: T0,
      ...overrides,
    };
    const keys = Object.keys(row);
    storage.sqlite.query(`INSERT INTO project_domains (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(Object.values(row) as Array<string | number | null>));
    return row.id as string;
  };

  test("rows are never deleted", () => {
    const id = insert(project());
    expect(() => exec(`DELETE FROM project_domains WHERE id = '${id}'`)).toThrow(/never deleted/);
  });

  test("a project with domains cannot be deleted (RESTRICT)", () => {
    const projectId = project();
    insert(projectId);
    expect(() => exec(`DELETE FROM projects WHERE id = '${projectId}'`)).toThrow();
  });

  test.each(["id", "project_id", "hostname", "txt_token", "provider", "created_at"])("%s is immutable", (column) => {
    const projectId = project();
    const id = insert(projectId);
    const value: Record<string, string> = {
      id: `'dom_${crypto.randomUUID()}'`,
      project_id: `'${project()}'`,
      hostname: "'otro.cliente.com.br'",
      txt_token: "'ffffffffffffffffffffffffffffffff'",
      provider: "'caddy'",
      created_at: String(T0 + 1),
    };
    expect(() => exec(`UPDATE project_domains SET ${column} = ${value[column]} WHERE id = '${id}'`)).toThrow(/immutable/);
  });

  test("verified_at never changes once set; updated_at never goes back", () => {
    const id = insert(project(), { state: "verifying", verified_at: T0 });
    expect(() => exec(`UPDATE project_domains SET verified_at = ${T0 + 1} WHERE id = '${id}'`)).toThrow(/immutable/);
    exec(`UPDATE project_domains SET updated_at = ${T0 + 5} WHERE id = '${id}'`);
    expect(() => exec(`UPDATE project_domains SET updated_at = ${T0 + 1} WHERE id = '${id}'`)).toThrow(/time never goes back/);
  });

  test("removed is terminal and removed_at is fixed", () => {
    const id = insert(project(), { state: "removed", removed_at: T0 });
    for (const state of ["pending_verification", "verifying", "active", "failed"]) {
      expect(() => exec(`UPDATE project_domains SET state = '${state}' WHERE id = '${id}'`)).toThrow();
    }
    expect(() => exec(`UPDATE project_domains SET removed_at = ${T0 + 1} WHERE id = '${id}'`)).toThrow(/immutable/);
  });

  test("states only move forward", () => {
    const projectId = project();
    const active = insert(projectId, { hostname: "a.cliente.com.br", state: "active", verified_at: T0, activated_at: T0 });
    expect(() => exec(`UPDATE project_domains SET state = 'pending_verification' WHERE id = '${active}'`)).toThrow(/not allowed/);
    expect(() => exec(`UPDATE project_domains SET state = 'verifying' WHERE id = '${active}'`)).toThrow(/not allowed/);
    const failed = insert(projectId, { hostname: "b.cliente.com.br", state: "failed", failure_reason: "dns_moved" });
    expect(() => exec(`UPDATE project_domains SET state = 'active', failure_reason = NULL, verified_at = ${T0}, activated_at = ${T0} WHERE id = '${failed}'`)).toThrow(/not allowed/);
    const pending = insert(projectId, { hostname: "c.cliente.com.br" });
    expect(() => exec(`UPDATE project_domains SET state = 'active', verified_at = ${T0}, activated_at = ${T0} WHERE id = '${pending}'`)).toThrow(/not allowed/);
  });

  test("failed exactly when a failure reason is set", () => {
    const projectId = project();
    expect(() => insert(projectId, { state: "failed" })).toThrow(/CHECK/);
    expect(() => insert(projectId, { state: "pending_verification", failure_reason: "dns_moved" })).toThrow(/CHECK/);
    expect(() => insert(projectId, { state: "failed", failure_reason: "because" })).toThrow(/CHECK/);
    expect(insert(projectId, { state: "failed", failure_reason: "dns_moved" })).toMatch(/^dom_/);
  });

  test("verifying and active need verified_at; active needs activated_at; removed needs removed_at", () => {
    const projectId = project();
    expect(() => insert(projectId, { state: "verifying" })).toThrow(/CHECK/);
    expect(() => insert(projectId, { state: "active", activated_at: T0 })).toThrow(/CHECK/);
    expect(() => insert(projectId, { state: "active", verified_at: T0 })).toThrow(/CHECK/);
    expect(() => insert(projectId, { state: "removed" })).toThrow(/CHECK/);
    expect(() => insert(projectId, { removed_at: T0 })).toThrow(/CHECK/);
  });

  test("a primary serves and is neither failed nor removed", () => {
    const projectId = project();
    expect(() => insert(projectId, { is_primary: 1, mode: "redirect" })).toThrow(/CHECK/);
    expect(() => insert(projectId, { is_primary: 1, mode: "serve", state: "failed", failure_reason: "dns_moved" })).toThrow(/CHECK/);
  });

  test.each([
    ["hostname not lowercase", { hostname: "WWW.cliente.com.br" }],
    ["hostname too short", { hostname: "a.b" }],
    ["unknown mode", { mode: "proxy" }],
    ["unknown provider", { provider: "route53" }],
    ["token not 32 hex", { txt_token: "short" }],
    ["token not lowercase hex", { txt_token: "0123456789ABCDEF0123456789ABCDEF" }],
    ["id without prefix", { id: "x".repeat(40) }],
    ["status outside the alphabet", { provider_status: "Active!" }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => insert(project(), overrides)).toThrow(/CHECK/);
  });

  test("the per-project and claim indexes are partial: removed rows do not count", () => {
    const projectId = project();
    insert(projectId, { state: "removed", removed_at: T0 });
    insert(projectId, { state: "removed", removed_at: T0 });
    insert(projectId);
    expect(() => insert(projectId)).toThrow(/UNIQUE/);
  });
});
