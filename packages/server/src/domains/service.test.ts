import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeClock } from "@manyforge/hosting/test-support";
import { DeploymentStore, DomainStore, openStorage, type Storage } from "@manyforge/storage";
import { ApiError } from "../errors";
import { ProviderError } from "./provider";
import { DomainReconciler } from "./reconciler";
import {
  ACTIVE_POLL_MS,
  CLEANUP_RETRY_MS,
  DomainService,
  MAX_PROVIDER_CALLS_PER_TICK,
  MIN_MANUAL_INTERVAL_MS,
  PENDING_TTL_MS,
  UNHEALTHY_GRACE_MS,
  VERIFYING_TTL_MS,
  type DomainRoute,
} from "./service";
import { FakeDomainProvider, FakeTxtVerifier } from "./testing";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CNAME = "sites.forge-sites.example";
const RESERVED = ["forge-sites.example", "forge-previews.example", "manage.forge.example", CNAME];

let storage: Storage;
let clock: FakeClock;
let store: DomainStore;
let provider: FakeDomainProvider;
let txt: FakeTxtVerifier;
let service: DomainService;
let errors: unknown[];
let primaryChanges: string[];

function build(options: { maxPerProject?: number; maxTotal?: number } = {}): DomainService {
  return new DomainService({
    store,
    provider,
    verifier: txt,
    clock: () => clock.now(),
    cnameTarget: CNAME,
    reserved: RESERVED,
    random: () => 0.5, // jitter factor exactly 1
    onError: (error) => errors.push(error),
    onPrimaryChange: (projectId) => primaryChanges.push(projectId),
    ...options,
  });
}

beforeEach(() => {
  storage = openStorage(":memory:");
  clock = new FakeClock(1_800_000_000_000);
  store = new DomainStore(storage.db, { clock: () => clock.now() });
  provider = new FakeDomainProvider();
  txt = new FakeTxtVerifier();
  errors = [];
  primaryChanges = [];
  service = build();
});
afterEach(() => storage.close());

const project = () => new DeploymentStore(storage.db).createProject({ at: "2026-01-01T00:00:00.000Z" }).id;
const token = (projectId: string, hostname: string) => store.get(projectId, hostname)!.txtToken;
const row = (projectId: string, hostname: string) => store.get(projectId, hostname)!;
const state = (projectId: string, hostname: string) => row(projectId, hostname).state;
function publish(projectId: string, hostname: string): void {
  txt.publish(hostname, token(projectId, hostname));
}
async function expectError(work: Promise<unknown> | (() => unknown), status: number, code: string): Promise<void> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect([(error as ApiError).status, (error as ApiError).code]).toEqual([status, code]);
    return;
  }
  throw new Error(`expected ApiError ${status} ${code}`);
}
/** Walks a domain through proof and provider activation. */
async function activate(projectId: string, hostname: string): Promise<void> {
  service.add(projectId, { hostname });
  publish(projectId, hostname);
  await service.verify(projectId, hostname);
  expect(state(projectId, hostname)).toBe("verifying");
  provider.set(hostname, "active", "active");
  await clock.advance(MIN_MANUAL_INTERVAL_MS + 1);
  await service.verify(projectId, hostname);
  expect(state(projectId, hostname)).toBe("active");
}

describe("add", () => {
  test("claims a name as pending_verification, makes no provider call and returns the DNS instructions in order", () => {
    const p = project();
    const { view, created } = service.add(p, { hostname: "WWW.Cliente.com.br" });
    expect(created).toBe(true);
    expect(view).toMatchObject({ hostname: "www.cliente.com.br", state: "pending_verification", mode: "serve", primary: true, providerStatus: null, sslStatus: null });
    expect(view.url).toBeUndefined();
    expect(view.dnsInstructions.map((i) => [i.type, i.name, i.value, i.purpose, i.required])).toEqual([
      ["TXT", "_manyforge.www.cliente.com.br", `mf-verify=${token(p, "www.cliente.com.br")}`, "verification", true],
      ["CNAME", "www.cliente.com.br", CNAME, "routing", true],
    ]);
    expect(view.authCallbackUrls).toMatchObject({ google: "https://www.cliente.com.br/api/auth/callback/google" });
    expect(provider.calls).toEqual([]);
    expect(txt.checks).toEqual([]);
  });

  test("the apex hint is spelled out exactly: CNAME flattening, or www plus an apex redirect", () => {
    const p = project();
    const apex = service.add(p, { hostname: "cliente.com.br" }).view;
    const cname = apex.dnsInstructions.find((i) => i.type === "CNAME")!;
    expect(cname.note).toContain("CNAME at the apex works only if your DNS provider supports CNAME flattening");
    expect(cname.note).toContain("use the www host as the primary domain and redirect the apex to it");
    const www = service.add(p, { hostname: "www.cliente.com.br" }).view;
    expect(www.dnsInstructions.find((i) => i.type === "CNAME")!.note).not.toContain("apex");
    const short = service.add(project(), { hostname: "cliente.io" }).view;
    expect(short.dnsInstructions.find((i) => i.type === "CNAME")!.note).toContain("apex");
  });

  test("is idempotent for the same project and name", () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    const again = service.add(p, { hostname: "www.cliente.com.br" });
    expect(again.created).toBe(false);
    expect(service.list(p)).toHaveLength(1);
  });

  test("refuses invalid and reserved names with fixed codes, and never echoes the input", async () => {
    const p = project();
    for (const hostname of ["not a host", "*.cliente.com.br", "www.cliente.com.br.", "1.2.3.4", 42, undefined, "https://x.com"]) {
      await expectError(() => service.add(p, { hostname }), 422, "invalid_hostname");
    }
    for (const hostname of ["forge-sites.example", "x.forge-sites.example", "manage.forge.example", "sites.forge-sites.example", "forge-previews.example"]) {
      await expectError(() => service.add(p, { hostname }), 422, "reserved_hostname");
    }
    try {
      service.add(p, { hostname: "evil<script>.example.com" });
    } catch (error) {
      expect((error as ApiError).message).not.toContain("evil");
    }
    expect(service.list(p)).toEqual([]);
  });

  test("another project's proven claim is 409 domain_taken; its pending claim is not", async () => {
    const a = project();
    const b = project();
    service.add(a, { hostname: "www.cliente.com.br" });
    expect(service.add(b, { hostname: "www.cliente.com.br" }).created).toBe(true);
    publish(a, "www.cliente.com.br");
    await service.verify(a, "www.cliente.com.br");
    await expectError(() => service.add(project(), { hostname: "www.cliente.com.br" }), 409, "domain_taken");
  });

  test("caps: 429 domain_limit per project and globally", async () => {
    const p = project();
    for (let i = 0; i < 5; i++) service.add(p, { hostname: `d${i}.cliente.com.br` });
    await expectError(() => service.add(p, { hostname: "d5.cliente.com.br" }), 429, "domain_limit");
    const small = build({ maxTotal: 6 });
    small.add(project(), { hostname: "x.outro.com.br" });
    try {
      small.add(project(), { hostname: "y.outro.com.br" });
      throw new Error("expected 429");
    } catch (error) {
      expect(error).toMatchObject({ status: 429, code: "domain_limit", details: { scope: "global" } });
    }
  });

  test("primary: the first domain is primary; a later one must be promoted after it is active", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    expect(service.add(p, { hostname: "cliente.com.br" }).view).toMatchObject({ primary: false, mode: "redirect" });
    await expectError(() => service.add(p, { hostname: "outro.com.br", primary: true }), 409, "primary_exists");
  });
});

describe("verification: pending -> verifying -> active", () => {
  test("without the TXT record nothing moves and no provider call is made", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    const view = await service.verify(p, "www.cliente.com.br");
    expect(view.state).toBe("pending_verification");
    expect(txt.checks).toEqual(["www.cliente.com.br"]);
    expect(provider.calls).toEqual([]);
  });

  test("with the TXT record the provider hostname is created and polled; active needs provider status and certificate", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    const verifying = await service.verify(p, "www.cliente.com.br");
    expect(verifying).toMatchObject({ state: "verifying", providerStatus: "pending", sslStatus: "initializing" });
    expect(verifying.url).toBeUndefined();
    expect(verifying.dnsInstructions.map((i) => i.type)).toEqual(["CNAME"]); // the proof is done
    expect(provider.calls).toEqual(["create www.cliente.com.br"]);
    expect(row(p, "www.cliente.com.br").providerHostnameId).toBe("cf0001");
    expect(service.resolve("www.cliente.com.br")).toBeUndefined(); // not routable yet

    // Provider active but the certificate is not: still verifying.
    provider.set("www.cliente.com.br", "active", "pending_validation");
    await clock.advance(MIN_MANUAL_INTERVAL_MS + 1);
    expect((await service.verify(p, "www.cliente.com.br")).state).toBe("verifying");
    expect(provider.calls.at(-1)).toBe("refresh cf0001"); // a no-change PATCH kick, not a create
    expect(service.resolve("www.cliente.com.br")).toBeUndefined();

    provider.set("www.cliente.com.br", "active", "active");
    await clock.advance(MIN_MANUAL_INTERVAL_MS + 1);
    const active = await service.verify(p, "www.cliente.com.br");
    expect(active).toMatchObject({ state: "active", url: "https://www.cliente.com.br/", providerStatus: "active", sslStatus: "active" });
    expect(service.resolve("www.cliente.com.br")).toEqual({ kind: "serve", projectId: p, hostname: "www.cliente.com.br" });
  });

  test("an unavailable lookup never moves a domain; the proof is looked up again later", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    txt.forced = "unavailable";
    expect((await service.verify(p, "www.cliente.com.br")).state).toBe("pending_verification");
    txt.forced = undefined;
    publish(p, "www.cliente.com.br");
    await clock.advance(MIN_MANUAL_INTERVAL_MS + 1);
    expect((await service.verify(p, "www.cliente.com.br")).state).toBe("verifying");
  });

  test("repeated manual verification inside a few seconds is answered from storage (no extra DNS or provider call)", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    await service.verify(p, "www.cliente.com.br");
    await service.verify(p, "www.cliente.com.br");
    await service.verify(p, "www.cliente.com.br");
    expect(txt.checks).toHaveLength(1);
    await clock.advance(MIN_MANUAL_INTERVAL_MS);
    await service.verify(p, "www.cliente.com.br");
    expect(txt.checks).toHaveLength(2);
  });

  test("the TXT proof is not needed again once active", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    txt.unpublish("www.cliente.com.br", token(p, "www.cliente.com.br"));
    await clock.advance(ACTIVE_POLL_MS + HOUR);
    await service.tick();
    expect(state(p, "www.cliente.com.br")).toBe("active");
  });

  test("the first proof wins: other projects' pending claims fail as claimed_elsewhere", async () => {
    const a = project();
    const b = project();
    service.add(a, { hostname: "www.cliente.com.br" });
    service.add(b, { hostname: "www.cliente.com.br" });
    // B's owner publishes the proof and verifies first.
    publish(b, "www.cliente.com.br");
    await service.verify(b, "www.cliente.com.br");
    expect(state(b, "www.cliente.com.br")).toBe("verifying");
    expect(row(a, "www.cliente.com.br")).toMatchObject({ state: "failed", failureReason: "claimed_elsewhere" });
    expect(service.get(a, "www.cliente.com.br")).toMatchObject({ state: "failed", failureReason: "claimed_elsewhere", dnsInstructions: [] });
    // A's later publication of its own token changes nothing.
    publish(a, "www.cliente.com.br");
    await clock.advance(MIN_MANUAL_INTERVAL_MS + 1);
    expect((await service.verify(a, "www.cliente.com.br")).state).toBe("failed");
    expect(provider.callsTo("create")).toHaveLength(1);
  });

  test("a pending claim a third project is losing is never created at the provider", async () => {
    const a = project();
    const b = project();
    service.add(a, { hostname: "www.cliente.com.br" });
    service.add(b, { hostname: "www.cliente.com.br" });
    publish(a, "www.cliente.com.br");
    publish(b, "www.cliente.com.br"); // both proofs exist (e.g. the same operator): still only one claim
    await Promise.all([service.verify(a, "www.cliente.com.br"), service.verify(b, "www.cliente.com.br")]);
    const states = [state(a, "www.cliente.com.br"), state(b, "www.cliente.com.br")].sort();
    expect(states).toEqual(["failed", "verifying"]);
    expect(provider.callsTo("create")).toHaveLength(1);
  });
});

describe("expiry timers", () => {
  test("pending_verification fails as verification_expired after 14 days", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    await clock.advance(PENDING_TTL_MS - MINUTE);
    await service.verify(p, "www.cliente.com.br");
    expect(state(p, "www.cliente.com.br")).toBe("pending_verification");
    await clock.advance(2 * MINUTE);
    const view = await service.verify(p, "www.cliente.com.br");
    expect(view).toMatchObject({ state: "failed", failureReason: "verification_expired" });
    expect(provider.calls).toEqual([]);
  });

  test("verifying fails as activation_timeout after 7 days and its provider hostname is deleted", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    await service.verify(p, "www.cliente.com.br");
    const providerId = row(p, "www.cliente.com.br").providerHostnameId!;
    await clock.advance(VERIFYING_TTL_MS - HOUR);
    await service.tick();
    expect(state(p, "www.cliente.com.br")).toBe("verifying");
    await clock.advance(2 * HOUR);
    await service.tick();
    expect(row(p, "www.cliente.com.br")).toMatchObject({ state: "failed", failureReason: "activation_timeout", cleanupPending: false });
    expect(provider.hostnames.has(providerId)).toBe(false);
  });

  test("while verifying the provider is kicked with exponentially growing spacing, capped at an hour", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    await service.verify(p, "www.cliente.com.br");
    const kicks: number[] = [];
    let last = clock.now();
    for (let i = 0; i < 60; i++) {
      await clock.advance(MINUTE);
      const before = provider.callsTo("refresh").length;
      await service.tick();
      if (provider.callsTo("refresh").length > before) {
        kicks.push(clock.now() - last);
        last = clock.now();
      }
    }
    // Spacing starts at a minute and never shrinks; the gaps grow as the claim ages.
    expect(kicks.length).toBeGreaterThan(3);
    for (let i = 1; i < kicks.length; i++) expect(kicks[i]).toBeGreaterThanOrEqual(kicks[i - 1] as number);
    expect(kicks[0]).toBe(MINUTE);
    expect(kicks.at(-1)!).toBeLessThanOrEqual(HOUR);
  });

  test("a blocked provider hostname fails a verifying domain at once as provider_blocked", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    await service.verify(p, "www.cliente.com.br");
    provider.set("www.cliente.com.br", "blocked", "pending_validation");
    await clock.advance(MIN_MANUAL_INTERVAL_MS + 1);
    const view = await service.verify(p, "www.cliente.com.br");
    expect(view).toMatchObject({ state: "failed", failureReason: "provider_blocked" });
    expect(provider.hostnames.size).toBe(0); // cleaned up
  });
});

describe("active domains", () => {
  test("are polled every 24 hours, not more often", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    provider.calls.length = 0;
    await clock.advance(ACTIVE_POLL_MS - 5 * MINUTE);
    await service.tick();
    expect(provider.calls).toEqual([]);
    await clock.advance(10 * MINUTE);
    await service.tick();
    expect(provider.calls).toEqual(["get cf0001"]);
    await clock.advance(HOUR);
    await service.tick();
    expect(provider.calls).toHaveLength(1);
  });

  test("moved for 72 hours releases the claim; shorter and recovered does not", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    provider.set("www.cliente.com.br", "moved", "active");
    await clock.advance(ACTIVE_POLL_MS + MINUTE);
    await service.tick();
    expect(row(p, "www.cliente.com.br")).toMatchObject({ state: "active", providerStatus: "moved" });
    expect(row(p, "www.cliente.com.br").unhealthySince).not.toBeNull();
    // Still routable during the grace period.
    expect(service.resolve("www.cliente.com.br")).toBeDefined();
    // Recovers: the clock resets.
    provider.set("www.cliente.com.br", "active", "active");
    await clock.advance(UNHEALTHY_GRACE_MS / 2);
    await service.tick();
    expect(row(p, "www.cliente.com.br")).toMatchObject({ state: "active", unhealthySince: null });
    // Moves again and stays moved past the grace period.
    provider.set("www.cliente.com.br", "moved", "active");
    await clock.advance(ACTIVE_POLL_MS + MINUTE);
    await service.tick();
    for (let i = 0; i < 12; i++) {
      await clock.advance(UNHEALTHY_GRACE_MS / 8);
      await service.tick();
      if (state(p, "www.cliente.com.br") === "failed") break;
    }
    expect(row(p, "www.cliente.com.br")).toMatchObject({ state: "failed", failureReason: "dns_moved", cleanupPending: false });
    expect(service.resolve("www.cliente.com.br")).toBeUndefined();
    expect(provider.hostnames.size).toBe(0);
    // The claim is free again; another project can take the name.
    const other = project();
    expect(service.add(other, { hostname: "www.cliente.com.br" }).created).toBe(true);
  });

  test("blocked for 72 hours fails as provider_blocked", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    provider.set("www.cliente.com.br", "blocked", "active");
    for (let i = 0; i < 20; i++) {
      await clock.advance(UNHEALTHY_GRACE_MS / 8);
      await service.tick();
    }
    expect(row(p, "www.cliente.com.br")).toMatchObject({ state: "failed", failureReason: "provider_blocked" });
  });

  test("ordinary provider statuses (certificate renewal) do not hurt an active domain", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    provider.set("www.cliente.com.br", "active", "pending_validation");
    await clock.advance(ACTIVE_POLL_MS + MINUTE);
    await service.tick();
    expect(row(p, "www.cliente.com.br")).toMatchObject({ state: "active", sslStatus: "pending_validation", unhealthySince: null });
  });

  test("a hostname deleted at the provider is created again (adopting) instead of being served on thin air", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    provider.hostnames.clear();
    await clock.advance(ACTIVE_POLL_MS + MINUTE);
    await service.tick();
    expect(row(p, "www.cliente.com.br")).toMatchObject({ state: "active", providerHostnameId: "cf0002", providerStatus: "pending" });
    expect(provider.callsTo("create")).toHaveLength(2);
  });
});

describe("removal and cleanup", () => {
  test("remove tombstones the row, stops routing at once and deletes the provider hostname", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    await service.remove(p, "www.cliente.com.br");
    expect(service.resolve("www.cliente.com.br")).toBeUndefined();
    expect(provider.hostnames.size).toBe(0);
    expect(service.list(p)).toEqual([]);
    await expectError(() => service.get(p, "www.cliente.com.br"), 404, "domain_not_found");
    expect(store.claimsFor("www.cliente.com.br")).toEqual([]); // a tombstone holds no claim
  });

  test("when the provider is down the delete stays queued with cleanup_pending until it succeeds", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    const id = row(p, "www.cliente.com.br").id;
    provider.failNext(new ProviderError("http", { status: 502 }), 2, /^delete/);
    await service.remove(p, "www.cliente.com.br");
    expect(store.getById(id)).toMatchObject({ state: "removed", cleanupPending: true });
    expect(provider.hostnames.size).toBe(1);
    expect(service.resolve("www.cliente.com.br")).toBeUndefined(); // routing is already off
    await clock.advance(CLEANUP_RETRY_MS - 1000);
    await service.tick();
    expect(provider.callsTo("delete")).toHaveLength(1);
    await clock.advance(2000);
    await service.tick(); // second failure
    expect(store.getById(id)).toMatchObject({ cleanupPending: true });
    await clock.advance(CLEANUP_RETRY_MS + 1000);
    await service.tick();
    expect(store.getById(id)).toMatchObject({ state: "removed", cleanupPending: false });
    expect(provider.hostnames.size).toBe(0);
  });

  test("removing a pending domain needs no provider call", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    await service.remove(p, "www.cliente.com.br");
    expect(provider.calls).toEqual([]);
    expect(service.add(p, { hostname: "www.cliente.com.br" }).created).toBe(true); // can be claimed again, new token
  });

  test("the primary cannot be removed while other domains exist", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    service.add(p, { hostname: "cliente.com.br" });
    await expectError(service.remove(p, "www.cliente.com.br"), 409, "primary_in_use");
    await service.remove(p, "cliente.com.br");
    await service.remove(p, "www.cliente.com.br");
    expect(service.list(p)).toEqual([]);
  });

  test("an unknown or foreign domain is 404 and a second remove is 404 (the row is gone from the project)", async () => {
    const a = project();
    const b = project();
    service.add(a, { hostname: "www.cliente.com.br" });
    await expectError(service.remove(b, "www.cliente.com.br"), 404, "domain_not_found");
    await service.remove(a, "www.cliente.com.br");
    await expectError(service.remove(a, "www.cliente.com.br"), 404, "domain_not_found");
  });
});

describe("primary and redirects", () => {
  test("www primary serves and the apex redirects to it", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    await activate(p, "cliente.com.br");
    expect(service.resolve("www.cliente.com.br")).toEqual({ kind: "serve", projectId: p, hostname: "www.cliente.com.br" });
    expect(service.resolve("cliente.com.br")).toEqual({ kind: "redirect", projectId: p, to: "www.cliente.com.br" });
    expect(service.get(p, "cliente.com.br")).toMatchObject({ mode: "redirect", primary: false, redirectsTo: "www.cliente.com.br" });
    expect(service.get(p, "cliente.com.br").authCallbackUrls).toBeUndefined();
    expect(service.primaryOrigin(p)).toBe("https://www.cliente.com.br");
  });

  test("a redirect domain whose primary is not active yet is not routable", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" }); // primary, still pending
    service.add(p, { hostname: "cliente.com.br" });
    publish(p, "cliente.com.br");
    await service.verify(p, "cliente.com.br");
    provider.set("cliente.com.br", "active", "active");
    await clock.advance(MIN_MANUAL_INTERVAL_MS + 1);
    await service.verify(p, "cliente.com.br");
    expect(state(p, "cliente.com.br")).toBe("active");
    expect(service.resolve("cliente.com.br")).toBeUndefined();
  });

  test("PATCH primary promotes an active domain, demotes the old one and reports the primary change", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    await activate(p, "cliente.com.br");
    primaryChanges.length = 0;
    const view = service.update(p, "cliente.com.br", { primary: true });
    expect(view).toMatchObject({ primary: true, mode: "serve" });
    expect(service.resolve("cliente.com.br")).toEqual({ kind: "serve", projectId: p, hostname: "cliente.com.br" });
    expect(service.resolve("www.cliente.com.br")).toEqual({ kind: "redirect", projectId: p, to: "cliente.com.br" });
    expect(primaryChanges).toEqual([p]);
    expect(service.primaryOrigin(p)).toBe("https://cliente.com.br");
  });

  test("promoting a domain that is not active is 409 domain_not_active", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    service.add(p, { hostname: "cliente.com.br" });
    await expectError(() => service.update(p, "cliente.com.br", { primary: true }), 409, "domain_not_active");
  });

  test("update validation: needs a field, rejects wrong types, and cannot demote the primary or serve a non-primary", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    await activate(p, "cliente.com.br");
    await expectError(() => service.update(p, "cliente.com.br", {}), 400, "invalid_request");
    await expectError(() => service.update(p, "cliente.com.br", { primary: "yes" }), 400, "invalid_request");
    await expectError(() => service.update(p, "cliente.com.br", { mode: "proxy" }), 400, "invalid_request");
    await expectError(() => service.update(p, "cliente.com.br", { mode: "serve" }), 400, "invalid_request");
    await expectError(() => service.update(p, "cliente.com.br", { mode: "serve", primary: false }), 400, "invalid_request");
    await expectError(() => service.update(p, "cliente.com.br", { mode: "redirect", primary: true }), 400, "invalid_request");
    await expectError(() => service.update(p, "www.cliente.com.br", { primary: false }), 409, "primary_required");
    await expectError(() => service.update(p, "www.cliente.com.br", { mode: "redirect" }), 409, "primary_required");
    // no-ops
    expect(service.update(p, "www.cliente.com.br", { primary: true }).primary).toBe(true);
    expect(service.update(p, "cliente.com.br", { primary: false }).primary).toBe(false);
    expect(service.update(p, "cliente.com.br", { mode: "redirect" }).mode).toBe("redirect");
  });

  test("the primary becoming active, failing or being removed reports a primary change; redirects do not", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    expect(primaryChanges).toEqual([p]);
    await activate(p, "cliente.com.br");
    expect(primaryChanges).toEqual([p]);
    await service.remove(p, "cliente.com.br");
    expect(primaryChanges).toEqual([p]);
    await service.remove(p, "www.cliente.com.br");
    expect(primaryChanges).toEqual([p, p]);
  });
});

describe("provider and DNS failures", () => {
  test("a failing provider leaves the state alone and reschedules; the error is reported without request data", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    provider.failNext(new ProviderError("http", { status: 500, codes: [1000] }), 1);
    const view = await service.verify(p, "www.cliente.com.br");
    expect(view.state).toBe("verifying");
    expect(row(p, "www.cliente.com.br").providerHostnameId).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ProviderError);
    // The next attempt creates it.
    await clock.advance(2 * MINUTE);
    await service.tick();
    expect(row(p, "www.cliente.com.br").providerHostnameId).not.toBeNull();
  });

  test("a rate limit pauses every provider call until Retry-After; pending rows still get their DNS check", async () => {
    const p = project();
    const q = project();
    await activate(p, "www.cliente.com.br");
    service.add(q, { hostname: "www.outro.com.br" });
    await clock.advance(ACTIVE_POLL_MS + MINUTE);
    provider.failNext(new ProviderError("http", { status: 429, retryAfterMs: 10 * MINUTE }), 1);
    const report = await service.tick();
    expect(report.providerCalls).toBe(1);
    const callsAfter429 = provider.calls.length;
    expect(row(p, "www.cliente.com.br").nextCheckAt).toBeGreaterThanOrEqual(clock.now() + 10 * MINUTE);
    // Inside the pause no provider call is made, even for a row that is due.
    store.schedule(row(p, "www.cliente.com.br").id, clock.now());
    await clock.advance(MINUTE);
    const paused = await service.tick();
    expect(paused.stopped).toBe("paused");
    expect(provider.calls).toHaveLength(callsAfter429);
    expect(txt.checks).toContain("www.outro.com.br");
  });

  test("an unexpected error in one row does not stop the tick", async () => {
    const p = project();
    service.add(p, { hostname: "a.cliente.com.br" });
    service.add(p, { hostname: "b.cliente.com.br" });
    publish(p, "b.cliente.com.br");
    const original = txt.check.bind(txt);
    txt.check = async (hostname, tokenValue) => {
      if (hostname === "a.cliente.com.br") throw new Error("boom");
      return original(hostname, tokenValue);
    };
    await service.tick();
    expect(errors).toHaveLength(1);
    expect(state(p, "b.cliente.com.br")).toBe("verifying");
  });

  test("a crash between the provider create and the database write is repaired: the retry adopts the hostname", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    provider.seed("www.cliente.com.br", "pending", "pending_validation"); // created by a call whose answer was lost
    await service.verify(p, "www.cliente.com.br");
    expect(row(p, "www.cliente.com.br")).toMatchObject({ state: "verifying", providerHostnameId: "cf0001" });
    expect(provider.hostnames.size).toBe(1);
  });

  test("a provider hostname created for a row that was removed meanwhile is deleted again, not leaked", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    const original = provider.create.bind(provider);
    provider.create = async (hostname) => {
      const created = await original(hostname);
      store.markRemoved(row(p, "www.cliente.com.br").id); // removed while the call was in flight
      return created;
    };
    await service.verify(p, "www.cliente.com.br");
    expect(provider.hostnames.size).toBe(0);
  });
});

describe("tick budget and reconciler", () => {
  test("at most about 20 provider calls per tick; the rest wait for the next one", async () => {
    const projects = Array.from({ length: 10 }, project);
    for (const p of projects) {
      for (const host of ["a", "b", "c"]) {
        const hostname = `${host}.p${projects.indexOf(p)}.cliente.com.br`;
        service.add(p, { hostname, primary: false });
        publish(p, hostname);
      }
    }
    // 30 pending claims, all verified by DNS in one go: the tick only handles its bounded share.
    const first = await service.tick();
    expect(first.rows).toBe(20);
    expect(first.providerCalls).toBe(MAX_PROVIDER_CALLS_PER_TICK);
    const verified = store.due(Number.MAX_SAFE_INTEGER - 1, 100).filter((r) => r.state === "verifying").length;
    expect(verified).toBeGreaterThan(0);
    await clock.advance(2 * MINUTE);
    const second = await service.tick();
    expect(second.rows).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) {
      await clock.advance(2 * MINUTE);
      const next = await service.tick();
      expect(next.providerCalls).toBeLessThanOrEqual(MAX_PROVIDER_CALLS_PER_TICK + 1);
    }
    expect(provider.hostnames.size).toBe(30);
  });

  test("each row's next check is jittered so a fleet does not synchronize", async () => {
    const jittered = new DomainService({ store, provider, verifier: txt, clock: () => clock.now(), cnameTarget: CNAME, reserved: RESERVED, random: () => 1 - Number.EPSILON });
    const p = project();
    const q = project();
    for (const [pr, host] of [[p, "a.cliente.com.br"], [q, "b.outro.com.br"]] as const) {
      jittered.add(pr, { hostname: host });
      publish(pr, host);
      await jittered.verify(pr, host);
    }
    const lowJitter = new DomainService({ store, provider, verifier: txt, clock: () => clock.now(), cnameTarget: CNAME, reserved: RESERVED, random: () => 0 });
    const r = project();
    lowJitter.add(r, { hostname: "c.tercero.com.br" });
    publish(r, "c.tercero.com.br");
    await lowJitter.verify(r, "c.tercero.com.br");
    const high = row(p, "a.cliente.com.br").nextCheckAt! - clock.now();
    const low = row(r, "c.tercero.com.br").nextCheckAt! - clock.now();
    expect(high).toBeGreaterThan(low);
  });

  test("the reconciler ticks every 60 seconds on the injected clock and stops cleanly", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    const reconciler = new DomainReconciler({ service, clock, onError: (error) => errors.push(error) });
    reconciler.start();
    await clock.advance(59 * 1000);
    expect(state(p, "www.cliente.com.br")).toBe("pending_verification");
    await clock.advance(2 * 1000);
    expect(state(p, "www.cliente.com.br")).toBe("verifying");
    provider.set("www.cliente.com.br", "active", "active");
    for (let i = 0; i < 10 && state(p, "www.cliente.com.br") !== "active"; i++) await clock.advance(MINUTE);
    expect(state(p, "www.cliente.com.br")).toBe("active");
    await reconciler.stop();
    expect(clock.pendingTimers).toBe(0);
    const calls = provider.calls.length;
    await clock.advance(DAY * 2);
    expect(provider.calls).toHaveLength(calls);
  });

  test("a failing tick is reported and the loop keeps going", async () => {
    let ticks = 0;
    const reconciler = new DomainReconciler({
      service: {
        tick: async () => {
          ticks += 1;
          if (ticks === 1) throw new Error("boom");
          return { rows: 0, providerCalls: 0, stopped: undefined };
        },
        orphans: async () => [],
      },
      clock,
      onError: (error) => errors.push(error),
    });
    reconciler.start();
    await clock.advance(3 * MINUTE + 1000);
    expect(ticks).toBe(3);
    expect(errors).toHaveLength(1);
    await reconciler.stop();
  });

  test("startup reports orphaned provider hostnames and never deletes them", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    provider.seed("leaked.cliente.com.br");
    const reported: unknown[] = [];
    const reconciler = new DomainReconciler({ service, clock, onOrphans: (orphans) => reported.push(...orphans) });
    reconciler.start();
    await clock.advance(1);
    await reconciler.stop();
    expect(reported).toEqual([{ id: "cf0002", hostname: "leaked.cliente.com.br" }]);
    expect(provider.callsTo("delete")).toEqual([]);
    expect(provider.hostnames.has("cf0002")).toBe(true);
  });

  test("an orphan report that fails is reported as an error and the loop still starts", async () => {
    provider.failNext(new ProviderError("network"), 1, /^list/);
    const reconciler = new DomainReconciler({ service, clock, onError: (error) => errors.push(error) });
    reconciler.start();
    await clock.advance(1);
    expect(errors).toHaveLength(1);
    expect(clock.pendingTimers).toBe(1);
    await reconciler.stop();
  });
});

describe("routing table", () => {
  test("is rebuilt from the database at construction, so a restart serves what was active", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    const restarted = build();
    const route: DomainRoute | undefined = restarted.resolve("www.cliente.com.br");
    expect(route).toEqual({ kind: "serve", projectId: p, hostname: "www.cliente.com.br" });
    expect(restarted.claimState("www.cliente.com.br")).toBe("active");
    expect(primaryChanges).toEqual([p]); // the first build is silent
  });

  test("resolve is exact: case-insensitive, a port is ignored, everything else is undefined", async () => {
    const p = project();
    await activate(p, "www.cliente.com.br");
    expect(service.resolve("WWW.CLIENTE.COM.BR")).toBeDefined();
    expect(service.resolve("www.cliente.com.br:8443")).toBeDefined();
    for (const bad of ["cliente.com.br", "x.www.cliente.com.br", "www.cliente.com.br.", "www.cliente.com.br:99999x", "[::1]", "", "www.cliente.com.br/x", " www.cliente.com.br"]) {
      expect(service.resolve(bad)).toBeUndefined();
    }
  });

  test("claimState: verifying and active hold a claim; pending, failed and removed do not", async () => {
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    expect(service.claimState("www.cliente.com.br")).toBeUndefined();
    publish(p, "www.cliente.com.br");
    await service.verify(p, "www.cliente.com.br");
    expect(service.claimState("www.cliente.com.br")).toBe("verifying");
    await service.remove(p, "www.cliente.com.br");
    expect(service.claimState("www.cliente.com.br")).toBeUndefined();
  });
});

describe("caddy provider semantics", () => {
  test("a verified domain is active in the same call", async () => {
    provider = new FakeDomainProvider("caddy");
    provider.initial = { status: "active", sslStatus: "active" };
    service = build();
    const p = project();
    service.add(p, { hostname: "www.cliente.com.br" });
    publish(p, "www.cliente.com.br");
    expect((await service.verify(p, "www.cliente.com.br")).state).toBe("active");
    expect(row(p, "www.cliente.com.br").provider).toBe("caddy");
  });
});
