/**
 * The operator dashboard session (`/dashboard/api/session`) and the cookie as the operator credential on `/v1`, end to end through
 * `server.fetch`: login, logout and expiry, the password guard it shares with the OAuth consent page (one lockout, one unlock), and the
 * same-origin proof without which the cookie is not looked at (CSRF). A bearer token must keep working exactly as before.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { PeerInfo } from "@manyforge/gateway";
import { OAuthStore } from "@manyforge/storage";
import { OperatorLogin } from "./operator-login";
import { api, createProject, MGMT, OPERATOR_PASSWORD, setup, testMcpConfig, type Env } from "./test-support";

const ORIGIN = `https://${MGMT}`;
const COOKIE = "__Host-mf_dash";
const HOUR = 3_600_000;
const DASH = { origin: ORIGIN, "x-manyforge-dashboard": "1" };

let env: Env | undefined;
afterEach(async () => {
  if (env !== undefined) {
    expect(env.internalErrors).toEqual([]);
    await env.cleanup();
  }
  env = undefined;
});

async function boot(tuning: Parameters<typeof setup>[0] = {}): Promise<Env> {
  env = await setup({ mcp: await testMcpConfig(), ...tuning });
  return env;
}

const peer = (address: string): PeerInfo => ({ requestIP: () => ({ address }) });
type Sent = { status: number; headers: Headers; text: string; json: any };
async function send(e: Env, path: string, init: RequestInit & { ip?: string } = {}): Promise<Sent> {
  const { ip, ...rest } = init;
  const response = await e.server.fetch(new Request(`http://${MGMT}${path}`, rest), ip === undefined ? undefined : peer(ip));
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}

const JSON_BODY = { "content-type": "application/json" };
const login = (e: Env, password: string, ip = "203.0.113.9", headers: Record<string, string> = DASH) =>
  send(e, "/dashboard/api/session", { method: "POST", headers: { ...JSON_BODY, ...headers }, body: JSON.stringify({ password }), ip });
const cookieOf = (reply: Sent): string => /(__Host-mf_dash=[^;]*)/.exec(reply.headers.get("set-cookie") ?? "")?.[1] ?? "";
const secretOf = (cookie: string): string => cookie.slice(COOKIE.length + 1);
/** A request the dashboard itself would make: the cookie plus the same-origin proof. */
const asDashboard = (e: Env, path: string, cookie: string, init: RequestInit & { ip?: string } = {}) =>
  send(e, path, { ...init, headers: { ...DASH, cookie, ...(init.headers as Record<string, string> | undefined) } });
async function signedIn(e: Env, ip?: string): Promise<string> {
  const reply = await login(e, OPERATOR_PASSWORD, ip);
  expect(reply.status).toBe(200);
  return cookieOf(reply);
}

describe("login, read and logout", () => {
  test("a correct password sets a __Host- cookie and answers the session; only its hash is stored", async () => {
    const e = await boot();
    const reply = await login(e, OPERATOR_PASSWORD);
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({ operator: true, expiresAt: new Date(e.clock.now + 12 * HOUR).toISOString() });
    expect(reply.headers.get("cache-control")).toBe("no-store");
    const header = reply.headers.get("set-cookie") ?? "";
    expect(header).toMatch(/^__Host-mf_dash=[A-Za-z0-9_-]{43}; /);
    for (const attribute of ["Path=/", "Secure", "HttpOnly", "SameSite=Strict", "Max-Age=43200"]) expect(header).toContain(attribute);
    expect(header).not.toContain("Domain");
    const secret = secretOf(cookieOf(reply));
    const rows = e.storage.sqlite.query<{ id_hash: string }, []>("SELECT * FROM dashboard_sessions").all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows)).toContain(createHash("sha256").update(secret, "utf8").digest("hex"));
    const read = await asDashboard(e, "/dashboard/api/session", cookieOf(reply));
    expect([read.status, read.json]).toEqual([200, reply.json]);
    expect(e.storage.sqlite.query("SELECT event FROM oauth_audit WHERE event = 'dashboard_login'").all()).toHaveLength(1);
  });

  test("a wrong password is a fixed 401 with no cookie; a missing or oversized one is a 400", async () => {
    const e = await boot();
    const wrong = await login(e, "wrong");
    expect([wrong.status, wrong.json.error.code, wrong.headers.get("set-cookie")]).toEqual([401, "invalid_credentials", null]);
    expect(wrong.text).not.toContain("wrong");
    expect((await send(e, "/dashboard/api/session", { method: "POST", headers: { ...JSON_BODY, ...DASH }, body: "{}", ip: "203.0.113.9" })).status).toBe(400);
    expect((await send(e, "/dashboard/api/session", { method: "POST", headers: { ...JSON_BODY, ...DASH }, body: JSON.stringify({ password: "x", extra: 1 }), ip: "203.0.113.9" })).status).toBe(400);
    expect((await send(e, "/dashboard/api/session", { method: "POST", headers: { ...JSON_BODY, ...DASH }, body: JSON.stringify({ password: "x".repeat(5000) }), ip: "203.0.113.9" })).status).toBeGreaterThanOrEqual(400);
    expect((await send(e, "/dashboard/api/session", { method: "POST", headers: { "content-type": "text/plain", ...DASH }, body: "x", ip: "203.0.113.9" })).status).toBe(415);
    expect(e.storage.sqlite.query("SELECT 1 FROM dashboard_sessions").all()).toHaveLength(0);
  });

  test("logout revokes the session and clears the cookie; it is idempotent", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    const out = await asDashboard(e, "/dashboard/api/session", cookie, { method: "DELETE" });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await asDashboard(e, "/dashboard/api/session", cookie)).status).toBe(401);
    expect((await asDashboard(e, "/v1/projects", cookie)).status).toBe(401);
    expect((await asDashboard(e, "/dashboard/api/session", cookie, { method: "DELETE" })).status).toBe(204);
    expect(e.storage.sqlite.query("SELECT event FROM oauth_audit WHERE event = 'dashboard_logout'").all()).toHaveLength(1);
  });

  test("a session ends at its absolute expiry and an unknown cookie is nothing", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    e.clock.now += 12 * HOUR - 1;
    expect((await asDashboard(e, "/dashboard/api/session", cookie)).status).toBe(200);
    e.clock.now += 1;
    expect((await asDashboard(e, "/dashboard/api/session", cookie)).status).toBe(401);
    expect((await asDashboard(e, "/v1/projects", cookie)).status).toBe(401);
    expect((await asDashboard(e, "/dashboard/api/session", `${COOKIE}=${"A".repeat(43)}`)).status).toBe(401);
    expect((await asDashboard(e, "/dashboard/api/session", `${COOKIE}=`)).status).toBe(401);
  });

  test("at most maxLive sessions are live: the oldest is revoked when another logs in", async () => {
    const e = await boot({ dashboardTuning: { maxLive: 2 } });
    const first = await signedIn(e);
    e.clock.now += 1000;
    const second = await signedIn(e);
    e.clock.now += 1000;
    const third = await signedIn(e);
    expect((await asDashboard(e, "/dashboard/api/session", first)).status).toBe(401);
    expect((await asDashboard(e, "/dashboard/api/session", second)).status).toBe(200);
    expect((await asDashboard(e, "/dashboard/api/session", third)).status).toBe(200);
    expect(e.storage.sqlite.query("SELECT 1 FROM dashboard_sessions WHERE revoked_at IS NULL").all()).toHaveLength(2);
  });

  test("only GET, POST and DELETE exist on the session path", async () => {
    const e = await boot();
    const put = await send(e, "/dashboard/api/session", { method: "PUT", headers: DASH });
    expect([put.status, put.headers.get("allow")]).toEqual([405, "GET, POST, DELETE"]);
  });

  test("without an operator password configured the path is unknown (404)", async () => {
    env = await setup();
    const e = env;
    const reply = await login(e, OPERATOR_PASSWORD);
    expect([reply.status, reply.json.error.code]).toEqual([404, "not_found"]);
  });
});

describe("one password guard for the dashboard and the OAuth consent page", () => {
  const authorizeUrl = (clientId: string) =>
    `/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:8123/cb",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
      resource: `${ORIGIN}/mcp`,
    })}`;
  async function oauthClient(e: Env): Promise<string> {
    const reg = await send(e, "/oauth/register", {
      method: "POST",
      headers: JSON_BODY,
      body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:8123/cb"], client_name: "T", token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(201);
    return reg.json.client_id;
  }
  /** One wrong password on the consent page. */
  async function oauthWrong(e: Env, clientId: string, ip: string): Promise<Sent> {
    const page = await send(e, authorizeUrl(clientId), { ip });
    if (page.status !== 200) return page;
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(page.text)?.[1] ?? "";
    const consentCookie = /(__Host-mf_consent=[^;]+)/.exec(page.headers.get("set-cookie") ?? "")?.[1] ?? "";
    return send(e, "/oauth/authorize", {
      method: "POST",
      ip,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, "sec-fetch-site": "same-origin", cookie: consentCookie },
      body: new URLSearchParams({ rid: field("rid"), csrf: field("csrf"), scope: "admin", password: "wrong", decision: "allow" }).toString(),
    });
  }

  test("five wrong dashboard passwords lock the network out of the dashboard AND of the consent page, with the OAuth cadence", async () => {
    const e = await boot();
    const clientId = await oauthClient(e);
    for (let i = 0; i < 4; i++) expect((await login(e, "wrong")).status).toBe(401);
    const locked = await login(e, "wrong");
    expect([locked.status, locked.json.error.code, locked.headers.get("retry-after")]).toEqual([429, "login_locked", "900"]);
    // even the correct password is refused while locked, and the lock covers the whole /24
    expect((await login(e, OPERATOR_PASSWORD)).status).toBe(429);
    expect((await login(e, OPERATOR_PASSWORD, "203.0.113.200")).status).toBe(429);
    expect((await send(e, authorizeUrl(clientId), { ip: "203.0.113.9" })).status).toBe(429);
    // another network is untouched
    expect((await login(e, OPERATOR_PASSWORD, "198.51.100.7")).status).toBe(200);
    // the lock eases after its time
    e.clock.now += 901_000;
    expect((await login(e, OPERATOR_PASSWORD)).status).toBe(200);
  });

  test("wrong passwords on the consent page lock the dashboard login", async () => {
    const e = await boot();
    const clientId = await oauthClient(e);
    for (let i = 0; i < 5; i++) {
      const reply = await oauthWrong(e, clientId, "203.0.113.9");
      expect(reply.status).toBe(i < 4 ? 403 : 429);
    }
    const refused = await login(e, OPERATOR_PASSWORD);
    expect([refused.status, refused.json.error.code]).toEqual([429, "login_locked"]);
    expect((await login(e, OPERATOR_PASSWORD, "198.51.100.7")).status).toBe(200);
  });

  test("the global failure ceiling is shared: failures on the consent page refuse every dashboard login", async () => {
    const e = await boot({ oauthTuning: { limits: { globalFailuresPerHour: 3 } } });
    const clientId = await oauthClient(e);
    for (let i = 0; i < 3; i++) expect((await oauthWrong(e, clientId, `203.0.${i}.9`)).status).toBe(403);
    const refused = await login(e, OPERATOR_PASSWORD, "198.51.100.77");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("an unlock (admin token) clears the lock and the failure count for the dashboard login", async () => {
    const e = await boot();
    for (let i = 0; i < 5; i++) await login(e, "wrong");
    expect((await login(e, OPERATOR_PASSWORD)).status).toBe(429);
    expect((await api(e.server, "/v1/oauth/unlock", e.adminToken, "POST")).json).toEqual({ unlocked: true });
    expect((await login(e, OPERATOR_PASSWORD)).status).toBe(200);
    // the counts restarted from zero: four more wrong ones do not lock
    for (let i = 0; i < 4; i++) expect((await login(e, "wrong", "198.51.100.5")).status).toBe(401);
    await api(e.server, "/v1/oauth/unlock", e.adminToken, "POST");
    for (let i = 0; i < 4; i++) expect((await login(e, "wrong", "198.51.100.5")).status).toBe(401);
    expect(e.storage.sqlite.query("SELECT 1 FROM oauth_audit WHERE event = 'unlock'").all()).toHaveLength(2);
  });

  test("the dashboard has its own attempt ceiling per address (rate_limited), independent of the lockout", async () => {
    const e = await boot({ dashboardTuning: { attemptsPerIpPer15Min: 3 } });
    for (let i = 0; i < 3; i++) expect((await login(e, OPERATOR_PASSWORD)).status).toBe(200);
    const limited = await login(e, OPERATOR_PASSWORD);
    expect([limited.status, limited.json.error.code]).toEqual([429, "rate_limited"]);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("the same-origin proof (CSRF)", () => {
  test("login and logout without Origin and the dashboard header are 403 and change nothing", async () => {
    const e = await boot();
    for (const headers of [{}, { origin: ORIGIN }, { "x-manyforge-dashboard": "1" }, { origin: "https://evil.example", "x-manyforge-dashboard": "1" }, { origin: ORIGIN, "x-manyforge-dashboard": "0" }]) {
      const reply = await login(e, OPERATOR_PASSWORD, "203.0.113.9", headers);
      expect([JSON.stringify(headers), reply.status, reply.headers.get("set-cookie")]).toEqual([JSON.stringify(headers), 403, null]);
    }
    expect(e.storage.sqlite.query("SELECT 1 FROM dashboard_sessions").all()).toHaveLength(0);
    // a refused attempt is not a password failure
    expect(e.storage.sqlite.query("SELECT 1 FROM oauth_audit WHERE event = 'login_failed'").all()).toHaveLength(0);
    const cookie = await signedIn(e);
    expect((await send(e, "/dashboard/api/session", { method: "DELETE", headers: { cookie } })).status).toBe(403);
    expect((await asDashboard(e, "/dashboard/api/session", cookie)).status).toBe(200); // still live
  });

  test("the cookie is ignored on /v1 without the proof, for every method, GET included", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    const attempts: [string, Record<string, string>][] = [
      ["no headers", {}],
      ["the dashboard header only", { "x-manyforge-dashboard": "1" }],
      ["Origin only", { origin: ORIGIN }],
      ["another Origin", { origin: "https://evil.example", "x-manyforge-dashboard": "1" }],
      ["a prefix of the Origin", { origin: `${ORIGIN}.evil.example`, "x-manyforge-dashboard": "1" }],
      ["a null Origin", { origin: "null", "x-manyforge-dashboard": "1" }],
      ["the header with another value", { origin: ORIGIN, "x-manyforge-dashboard": "true" }],
      ["cross-site Sec-Fetch-Site", { origin: ORIGIN, "x-manyforge-dashboard": "1", "sec-fetch-site": "cross-site" }],
      ["same-site Sec-Fetch-Site", { "x-manyforge-dashboard": "1", "sec-fetch-site": "same-site" }],
    ];
    for (const [label, headers] of attempts) {
      for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
        const path = method === "GET" ? "/v1/projects" : method === "POST" ? "/v1/projects" : "/v1/projects/prj_x";
        const reply = await send(e, path, { method, headers: { ...headers, cookie } });
        expect([label, method, reply.status, reply.json?.error?.code]).toEqual([label, method, 401, "unauthorized"]);
      }
    }
    expect(e.storage.sqlite.query("SELECT 1 FROM projects").all()).toHaveLength(0);
  });

  test("a browser that sends no Origin on a same-origin GET is accepted through Sec-Fetch-Site; the header is still required", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    const ok = await send(e, "/v1/projects", { headers: { cookie, "x-manyforge-dashboard": "1", "sec-fetch-site": "same-origin" } });
    expect(ok.status).toBe(200);
    expect((await send(e, "/v1/projects", { headers: { cookie, "sec-fetch-site": "same-origin" } })).status).toBe(401);
    // a conflicting Origin cannot be rescued by Sec-Fetch-Site
    expect((await send(e, "/v1/projects", { headers: { cookie, origin: "https://evil.example", "x-manyforge-dashboard": "1", "sec-fetch-site": "same-origin" } })).status).toBe(401);
  });

  test("the session read without the proof is the anonymous 401", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    const reply = await send(e, "/dashboard/api/session", { headers: { cookie } });
    expect([reply.status, reply.json.error.code]).toEqual([401, "unauthorized"]);
  });
});

describe("the cookie as the operator credential on /v1", () => {
  test("it works as admin through the ordinary routes: create, list, rename, read previews", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    const created = await asDashboard(e, "/v1/projects", cookie, { method: "POST", headers: JSON_BODY, body: JSON.stringify({ name: "Loja", group: "clinicare" }) });
    expect([created.status, created.json.name, created.json.group]).toEqual([201, "Loja", "clinicare"]);
    const id = created.json.id as string;
    const listed = await asDashboard(e, "/v1/projects", cookie);
    expect(listed.json.projects.map((p: { id: string }) => p.id)).toEqual([id]);
    const patched = await asDashboard(e, `/v1/projects/${id}`, cookie, { method: "PATCH", headers: JSON_BODY, body: JSON.stringify({ name: "Loja 2" }) });
    expect([patched.status, patched.json]).toMatchObject([200, { id, group: "clinicare", name: "Loja 2" }]);
    expect((await asDashboard(e, `/v1/projects/${id}/previews`, cookie)).json).toEqual({ previews: [] });
    expect((await asDashboard(e, `/v1/projects/${id}/releases`, cookie)).status).toBe(200);
    // operator-only routes accept it too (the operator is the one human): unlock needs an operator credential
    expect((await asDashboard(e, "/v1/oauth/unlock", cookie, { method: "POST" })).json).toEqual({ unlocked: true });
  });

  test("an Authorization header is judged alone: a bad bearer is 401 even with a valid cookie, a project token keeps its own scope", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    const mine = await createProject(e);
    const other = await createProject(e);
    const bad = await asDashboard(e, "/v1/projects", cookie, { headers: { authorization: "Bearer mfk_nope" } });
    expect(bad.status).toBe(401);
    const scoped = await asDashboard(e, "/v1/projects", cookie, { headers: { authorization: `Bearer ${mine.token}` } });
    expect(scoped.json.projects.map((p: { id: string }) => p.id)).toEqual([mine.id]);
    expect((await asDashboard(e, `/v1/projects/${other.id}/previews`, cookie, { headers: { authorization: `Bearer ${mine.token}` } })).status).toBe(404);
    // and the bearer alone, with no cookie and no proof, is exactly what it was
    const plain = await api(e.server, "/v1/projects", e.adminToken);
    expect(plain.json.projects).toHaveLength(2);
    expect((await api(e.server, "/v1/projects", undefined)).status).toBe(401);
  });

  test("/mcp never reads the cookie", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    // Not asDashboard: the MCP endpoint refuses a foreign Origin on its own; here the cookie travels alone, as a browser would send it.
    const reply = await send(e, "/mcp", {
      method: "POST",
      headers: { ...JSON_BODY, accept: "application/json, text/event-stream", cookie, "x-manyforge-dashboard": "1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(reply.status).toBe(401);
  });

  test("a revoked or expired session stops working on /v1 at once", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    expect((await asDashboard(e, "/v1/projects", cookie)).status).toBe(200);
    e.clock.now += 12 * HOUR;
    expect((await asDashboard(e, "/v1/projects", cookie)).status).toBe(401);
  });
});

describe("the proof is checked before any budget is spent", () => {
  test("requests without the same-origin proof never use up the per-address or the global login allowance", async () => {
    const e = await boot({ dashboardTuning: { attemptsPerIpPer15Min: 3, attemptsGlobalPer15Min: 3 } });
    for (let i = 0; i < 12; i++) {
      const refused = await login(e, OPERATOR_PASSWORD, `203.0.113.${i}`, i % 2 === 0 ? {} : { origin: "https://evil.example", "x-manyforge-dashboard": "1" });
      expect(refused.status).toBe(403);
    }
    // the operator still gets all three of their attempts, and the fourth is the one that is limited
    for (let i = 0; i < 3; i++) expect((await login(e, OPERATOR_PASSWORD, "198.51.100.7")).status).toBe(200);
    expect((await login(e, OPERATOR_PASSWORD, "198.51.100.7")).json.error.code).toBe("rate_limited");
  });
});

describe("a correct password never wins against a lock that fell first", () => {
  test("concurrent logins: five wrong passwords then correct ones, all in flight together, create no session", async () => {
    const e = await boot();
    const replies = await Promise.all([
      ...Array.from({ length: 5 }, () => login(e, "wrong")),
      login(e, OPERATOR_PASSWORD),
      login(e, OPERATOR_PASSWORD),
    ]);
    expect(replies.map((r) => r.status)).toEqual([401, 401, 401, 401, 429, 429, 429]);
    expect(replies.slice(5).map((r) => r.json.error.code)).toEqual(["login_locked", "login_locked"]);
    expect(replies.slice(5).every((r) => r.headers.get("set-cookie") === null)).toBe(true);
    expect(e.storage.sqlite.query("SELECT 1 FROM dashboard_sessions").all()).toHaveLength(0);
    expect(e.storage.sqlite.query("SELECT 1 FROM oauth_audit WHERE event = 'dashboard_login'").all()).toHaveLength(0);
    expect((await login(e, OPERATOR_PASSWORD)).status).toBe(429);
  });
});

describe("OperatorLogin.attempt", () => {
  const store = (e: Env) => new OAuthStore(e.storage.db, { clock: () => e.clock.now });
  const make = (e: Env, verify: (password: string) => Promise<boolean>) =>
    new OperatorLogin({
      store: store(e),
      operatorPasswordHash: "unused",
      trustedProxies: new Set(),
      now: () => e.clock.now,
      globalFailuresPerHour: 1000,
      verifyPassword: async (password) => verify(password),
    });
  const ctx = (ip = "203.0.113.9") => ({ bucket: `${ip.split(".").slice(0, 3).join(".")}.0/24`, ip });

  test("attempts queued together: the failure that locks the bucket is recorded before the next one starts, which then verifies nothing", async () => {
    const e = await boot();
    const verified: string[] = [];
    const guard = make(e, async (password) => {
      verified.push(password);
      await Promise.resolve();
      return password === "right";
    });
    const queued = [...Array.from({ length: 5 }, () => "wrong"), "right", "right"].map((password) => guard.attempt(password, ctx()));
    expect(queued.every((q) => q !== undefined)).toBe(true);
    const outcomes = await Promise.all(queued as Promise<unknown>[]);
    expect(outcomes.map((o) => (o as { kind: string }).kind)).toEqual(["wrong", "wrong", "wrong", "wrong", "wrong", "locked", "locked"]);
    expect((outcomes[4] as { lock?: { lockMs: number } }).lock?.lockMs).toBe(900_000);
    expect(verified).toEqual(["wrong", "wrong", "wrong", "wrong", "wrong"]); // the two correct ones were never even verified
  });

  test("a different bucket is not affected by a lock, and a success clears only its own bucket", async () => {
    const e = await boot();
    const guard = make(e, async (password) => password === "right");
    for (let i = 0; i < 5; i++) await guard.attempt("wrong", ctx("203.0.113.9"));
    expect((await guard.attempt("right", ctx("203.0.113.9")))?.kind).toBe("locked");
    expect((await guard.attempt("right", ctx("198.51.100.9")))?.kind).toBe("granted");
    guard.unlock();
    expect((await guard.attempt("right", ctx("203.0.113.9")))?.kind).toBe("granted");
  });

  test("a restart replays the failures, the dashboard successes and the unlocks from the audit log", async () => {
    const e = await boot();
    // four wrong passwords on the dashboard, then a restart: one more locks, so the budget was kept across the restart
    for (let i = 0; i < 4; i++) expect((await login(e, "wrong")).status).toBe(401);
    const afterRestart = make(e, async (p) => p === "right");
    expect(afterRestart.lockedForSeconds("203.0.113.0/24")).toBe(0);
    expect((await afterRestart.attempt("wrong", ctx()))?.kind).toBe("wrong");
    expect((await afterRestart.attempt("right", ctx()))?.kind).toBe("locked");
    // a dashboard login clears its own bucket, and the restart knows it
    const f = await boot();
    for (let i = 0; i < 4; i++) await login(f, "wrong");
    expect((await login(f, OPERATOR_PASSWORD)).status).toBe(200);
    const again = make(f, async (p) => p === "right");
    for (let i = 0; i < 4; i++) expect((await again.attempt("wrong", ctx()))?.kind).toBe("wrong");
    // an unlock forgets everything before it, across the restart too
    const g = await boot();
    for (let i = 0; i < 5; i++) await login(g, "wrong");
    expect((await login(g, OPERATOR_PASSWORD)).status).toBe(429);
    await api(g.server, "/v1/oauth/unlock", g.adminToken, "POST");
    const unlocked = make(g, async (p) => p === "right");
    expect(unlocked.lockedForSeconds("203.0.113.0/24")).toBe(0);
    expect((await unlocked.attempt("right", ctx()))?.kind).toBe("granted");
  });
});

describe("the origin proof is exact", () => {
  test("an Origin with a port, a trailing slash, other case or another scheme is not the management origin", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    const variants = [`${ORIGIN}:443`, `${ORIGIN}:8443`, `${ORIGIN}/`, ORIGIN.toUpperCase(), `https://${MGMT.toUpperCase()}`, `http://${MGMT}`, `https://${MGMT}.evil.example`];
    for (const origin of variants) {
      const headers = { origin, "x-manyforge-dashboard": "1" };
      expect([origin, (await login(e, OPERATOR_PASSWORD, "198.51.100.1", headers)).status]).toEqual([origin, 403]);
      expect([origin, (await send(e, "/v1/projects", { headers: { ...headers, cookie } })).status]).toEqual([origin, 401]);
      expect([origin, (await send(e, "/dashboard/api/session", { headers: { ...headers, cookie } })).status]).toEqual([origin, 401]);
    }
    expect((await send(e, "/v1/projects", { headers: { ...DASH, cookie } })).status).toBe(200);
  });

  test("Sec-Fetch-Site: same-origin without an Origin vouches for GET only, never for a request that changes state", async () => {
    const e = await boot();
    const cookie = await signedIn(e);
    const fetchOnly = { "x-manyforge-dashboard": "1", "sec-fetch-site": "same-origin" };
    expect((await login(e, OPERATOR_PASSWORD, "198.51.100.1", fetchOnly)).status).toBe(403);
    expect((await send(e, "/dashboard/api/session", { method: "DELETE", headers: { ...fetchOnly, cookie } })).status).toBe(403);
    expect((await send(e, "/dashboard/api/session", { headers: { ...fetchOnly, cookie } })).status).toBe(200);
    for (const method of ["POST", "PATCH", "DELETE"]) {
      const path = method === "POST" ? "/v1/projects" : "/v1/projects/prj_x";
      const reply = await send(e, path, { method, headers: { ...fetchOnly, cookie } });
      expect([method, reply.status]).toEqual([method, 401]);
    }
    expect(e.storage.sqlite.query("SELECT 1 FROM projects").all()).toHaveLength(0);
    expect((await asDashboard(e, "/dashboard/api/session", cookie)).status).toBe(200); // the DELETE changed nothing
    // with the real Origin the same methods work
    expect((await send(e, "/v1/projects", { method: "POST", headers: { ...DASH, cookie } })).status).toBe(201);
  });

  test("two cookies of the dashboard's name are refused outright, even when each is a live session", async () => {
    const e = await boot();
    const first = await signedIn(e);
    e.clock.now += 1000;
    const second = await signedIn(e);
    expect((await asDashboard(e, "/v1/projects", first)).status).toBe(200);
    expect((await asDashboard(e, "/v1/projects", second)).status).toBe(200);
    for (const both of [`${first}; ${second}`, `${first}; other=1; ${second}`, `${first}; ${first}`]) {
      expect([both.length, (await asDashboard(e, "/v1/projects", both)).status]).toEqual([both.length, 401]);
      expect([both.length, (await asDashboard(e, "/dashboard/api/session", both)).status]).toEqual([both.length, 401]);
    }
    // logging out with two cookies revokes neither
    expect((await asDashboard(e, "/dashboard/api/session", `${first}; ${second}`, { method: "DELETE" })).status).toBe(204);
    expect((await asDashboard(e, "/v1/projects", first)).status).toBe(200);
  });
});
