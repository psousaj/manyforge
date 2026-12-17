/**
 * Custom domains: the lifecycle, the routing table and the reconciler's unit of work (issue #15, ADR 0013).
 *
 *   add -> pending_verification        no provider call; the customer publishes the TXT proof and the CNAME
 *   TXT found -> verifying             the provider hostname is created (adopting an existing one) and polled
 *   provider active + certificate -> active      only now routable
 *   failed (a fixed reason) -> removed            the provider hostname is deleted until the provider confirms
 *
 * Invariants:
 * - Control of the name is proven by DNS before anything is created at the provider, and the first proof wins the claim
 *   (the store fails every other pending claim on the same name in the same transaction).
 * - A domain is routable only while `active`. The routing table is rebuilt after every committed write and on every
 *   reconciler tick, and routing never reads the provider.
 * - Every state change is a compare-and-set in the store; every row's work is serialized, so a manual verification, a
 *   reconciler tick and a removal never interleave on one row.
 * - Provider and DNS failures never change a domain's state by themselves: they reschedule the next check (honouring a rate
 *   limit's pause). Only the timers below move a domain to `failed`.
 * - Provider calls per tick are bounded; a crash between a provider call and the database write is safe because `create` adopts.
 * - Nothing the provider or DNS says reaches a client: views carry fixed codes only.
 */
import { validateCustomHostname } from "@manyforge/gateway";
import { DomainStore, type DomainFailureReason, type DomainRecord } from "@manyforge/storage";
import { ApiError } from "../errors";
import { isProviderActive, ProviderError, type DomainProvider, type ProviderHostname } from "./provider";
import type { TxtVerifier } from "./txt-verifier";
import { domainView, type DomainView } from "./view";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const MAX_DOMAINS_PER_PROJECT = 5;
export const MAX_DOMAINS_TOTAL = 90;
/** A claim that is never proven is dropped after this long. */
export const PENDING_TTL_MS = 14 * DAY;
/** A proven claim whose provider hostname never becomes active is failed after this long. */
export const VERIFYING_TTL_MS = 7 * DAY;
/** How often an active domain is checked at the provider. */
export const ACTIVE_POLL_MS = DAY;
/** While the provider reports an active domain unhealthy (`moved`, `blocked`) it is checked more often. */
export const UNHEALTHY_POLL_MS = 6 * HOUR;
/** A domain unhealthy for this long releases its claim. */
export const UNHEALTHY_GRACE_MS = 72 * HOUR;
export const MIN_SPACING_MS = MINUTE;
export const MAX_SPACING_MS = HOUR;
export const CLEANUP_RETRY_MS = 5 * MINUTE;
export const MAX_ROWS_PER_TICK = 20;
export const MAX_PROVIDER_CALLS_PER_TICK = 20;
/** A manual verification of a row that was checked this recently is answered from what is stored. */
export const MIN_MANUAL_INTERVAL_MS = 5_000;

const BLOCKED = new Set(["blocked", "pending_blocked", "test_blocked"]);

export type DomainRoute =
  | { readonly kind: "serve"; readonly projectId: string; readonly hostname: string }
  | { readonly kind: "redirect"; readonly projectId: string; readonly to: string };

export type DomainServiceOptions = {
  readonly store: DomainStore;
  readonly provider: DomainProvider;
  readonly verifier: TxtVerifier;
  /** Trusted epoch-millisecond clock. */
  readonly clock: () => number;
  /** What the customer's CNAME points to. */
  readonly cnameTarget: string;
  /** The platform's own names a customer can never claim (see `reservedHostnames`). */
  readonly reserved: readonly string[];
  readonly maxPerProject?: number;
  readonly maxTotal?: number;
  /** In `[0, 1)`; spreads the next check of each row. */
  readonly random?: () => number;
  /** A project's active primary host changed (activated, replaced, failed, removed): its auth instance must be rebuilt. */
  readonly onPrimaryChange?: (projectId: string) => void;
  /** Receives unexpected errors and provider failures; never request data. */
  readonly onError?: (error: unknown) => void;
};

export type TickReport = {
  readonly rows: number;
  readonly providerCalls: number;
  readonly stopped: "budget" | "paused" | undefined;
};

export type DomainUpdate = { readonly mode?: unknown; readonly primary?: unknown };

export class DomainService {
  readonly #store: DomainStore;
  readonly #provider: DomainProvider;
  readonly #verifier: TxtVerifier;
  readonly #clock: () => number;
  readonly #cnameTarget: string;
  readonly #reserved: readonly string[];
  readonly #maxPerProject: number;
  readonly #maxTotal: number;
  readonly #random: () => number;
  readonly #onPrimaryChange: (projectId: string) => void;
  readonly #onError: (error: unknown) => void;
  readonly #locks = new Map<string, Promise<unknown>>();
  #table = new Map<string, DomainRoute>();
  #primaries = new Map<string, string>();
  #primed = false;
  #calls = 0;
  #pausedUntil = 0;

  constructor(options: DomainServiceOptions) {
    this.#store = options.store;
    this.#provider = options.provider;
    this.#verifier = options.verifier;
    this.#clock = options.clock;
    this.#cnameTarget = options.cnameTarget;
    this.#reserved = options.reserved;
    this.#maxPerProject = options.maxPerProject ?? MAX_DOMAINS_PER_PROJECT;
    this.#maxTotal = options.maxTotal ?? MAX_DOMAINS_TOTAL;
    this.#random = options.random ?? Math.random;
    this.#onPrimaryChange = options.onPrimaryChange ?? (() => undefined);
    this.#onError = options.onError ?? (() => undefined);
    this.rebuild();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Routing

  /** Rebuilds the in-memory routing table from the active rows and reports primaries that changed. */
  rebuild(): void {
    const rows = this.#store.routable();
    const primaries = new Map<string, string>();
    for (const row of rows) if (row.isPrimary) primaries.set(row.projectId, row.hostname);
    const table = new Map<string, DomainRoute>();
    for (const row of rows) {
      if (row.isPrimary) table.set(row.hostname, { kind: "serve", projectId: row.projectId, hostname: row.hostname });
      else {
        const to = primaries.get(row.projectId);
        if (to !== undefined) table.set(row.hostname, { kind: "redirect", projectId: row.projectId, to });
      }
    }
    const before = this.#primaries;
    this.#table = table;
    this.#primaries = primaries;
    if (!this.#primed) {
      this.#primed = true;
      return;
    }
    for (const projectId of new Set([...before.keys(), ...primaries.keys()])) {
      if (before.get(projectId) !== primaries.get(projectId)) {
        try {
          this.#onPrimaryChange(projectId);
        } catch (error) {
          this.#onError(error);
        }
      }
    }
  }

  /** The route of a request authority (`host[:port]`), for active domains only. */
  resolve(authority: string): DomainRoute | undefined {
    const match = /^([^:\s]{1,253})(?::[0-9]{1,5})?$/.exec(authority.toLowerCase());
    return match === null ? undefined : this.#table.get(match[1] as string);
  }

  /** `https://<host>` of the project's active primary domain, when it has one. */
  primaryOrigin(projectId: string): string | undefined {
    const host = this.#primaries.get(projectId);
    return host === undefined ? undefined : `https://${host}`;
  }

  /** `verifying` or `active` when some project holds the claim on this name (certificates may be issued for it in Caddy mode). */
  claimState(hostname: string): "verifying" | "active" | undefined {
    const state = this.#store.claimant(hostname)?.state;
    return state === "verifying" || state === "active" ? state : undefined;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Reads

  #view(row: DomainRecord): DomainView {
    const primary = this.#store.list(row.projectId).find((candidate) => candidate.isPrimary && candidate.state === "active");
    return domainView(row, { cnameTarget: this.#cnameTarget, ...(primary !== undefined ? { redirectsTo: primary.hostname } : {}) });
  }

  list(projectId: string): DomainView[] {
    return this.#store.list(projectId).map((row) => this.#view(row));
  }

  get(projectId: string, hostname: string): DomainView {
    return this.#view(this.#find(projectId, hostname));
  }

  #find(projectId: string, hostname: string): DomainRecord {
    const row = typeof hostname === "string" ? this.#store.get(projectId, hostname.toLowerCase()) : undefined;
    if (row === undefined) throw new ApiError(404, "domain_not_found", "no such domain in this project");
    return row;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Writes

  /** Claims a name for a project: `pending_verification`, and nothing else happens until the customer publishes the proof. */
  add(projectId: string, input: { readonly hostname: unknown; readonly primary?: unknown }): { readonly view: DomainView; readonly created: boolean } {
    const checked = validateCustomHostname(input.hostname, { reserved: this.#reserved });
    if (!checked.ok) {
      throw checked.reason === "reserved_hostname"
        ? new ApiError(422, "reserved_hostname", "this host name belongs to the platform and cannot be used")
        : new ApiError(422, "invalid_hostname", "hostname must be a lowercase ASCII host name of at least two labels (use the xn-- form for international names), without scheme, port, wildcard or trailing dot");
    }
    const result = this.#store.add({
      projectId,
      hostname: checked.hostname,
      provider: this.#provider.name,
      maxPerProject: this.#maxPerProject,
      maxTotal: this.#maxTotal,
      ...(typeof input.primary === "boolean" ? { primary: input.primary } : {}),
    });
    if (!result.ok) {
      switch (result.error.code) {
        case "project_not_found":
          throw new ApiError(404, "project_not_found", "project not found");
        case "domain_taken":
          throw new ApiError(409, "domain_taken", "another project already controls this host name");
        case "domain_limit":
          throw new ApiError(429, "domain_limit", result.error.scope === "project" ? `a project may hold at most ${this.#maxPerProject} domains` : "this installation has reached its domain limit", {
            details: { scope: result.error.scope },
          });
        case "primary_exists":
          throw new ApiError(409, "primary_exists", "the project already has a primary domain; add this one without primary and promote it once it is active");
      }
    }
    return { view: this.#view(result.domain), created: result.created };
  }

  /**
   * Re-checks one domain now: the TXT proof while pending, the provider while verifying or active. Never fails because DNS or the
   * provider is down: the state simply does not move. Repeated calls inside a few seconds are answered from what is stored.
   */
  async verify(projectId: string, hostname: string): Promise<DomainView> {
    const row = this.#find(projectId, hostname);
    const checked = row.lastCheckedAt;
    if (checked !== null && this.#clock() - checked < MIN_MANUAL_INTERVAL_MS && row.state !== "failed") return this.#view(row);
    return this.#view(await this.#advance(row.id));
  }

  update(projectId: string, hostname: string, input: DomainUpdate): DomainView {
    const row = this.#find(projectId, hostname);
    const { mode, primary } = input;
    if (mode === undefined && primary === undefined) throw new ApiError(400, "invalid_request", "mode or primary is required");
    if (mode !== undefined && mode !== "serve" && mode !== "redirect") throw new ApiError(400, "invalid_request", 'mode must be "serve" or "redirect"');
    if (primary !== undefined && typeof primary !== "boolean") throw new ApiError(400, "invalid_request", "primary must be a boolean");
    const wantsPrimary = primary === true || (primary === undefined && mode === "serve");
    const wantsNotPrimary = primary === false || (primary === undefined && mode === "redirect");
    if (mode === "serve" && primary === false) throw new ApiError(400, "invalid_request", "a domain that does not serve cannot be the primary");
    if (mode === "redirect" && primary === true) throw new ApiError(400, "invalid_request", "the primary domain serves; it cannot be a redirect");
    if (wantsPrimary && !row.isPrimary) {
      if (mode === "serve" && primary === undefined) {
        throw new ApiError(400, "invalid_request", "only the primary domain serves; promote this one with primary: true");
      }
      const promoted = this.#store.setPrimary(projectId, row.id);
      if (!promoted.ok) {
        throw promoted.error.code === "not_active"
          ? new ApiError(409, "domain_not_active", "only an active domain can become the primary")
          : new ApiError(404, "domain_not_found", "no such domain in this project");
      }
      this.rebuild();
    } else if (wantsNotPrimary && row.isPrimary) {
      throw new ApiError(409, "primary_required", "promote another active domain to primary instead of demoting this one");
    }
    return this.#view(this.#find(projectId, hostname));
  }

  /** Removes a domain (a tombstone) and deletes its provider hostname, now if the provider answers, later otherwise. */
  async remove(projectId: string, hostname: string): Promise<void> {
    const row = this.#find(projectId, hostname);
    await this.#serial(row.id, async () => {
      const fresh = this.#store.getById(row.id);
      if (fresh === undefined || fresh.state === "removed") return;
      if (fresh.isPrimary && this.#store.list(projectId).length > 1) {
        throw new ApiError(409, "primary_in_use", "the primary domain cannot be removed while the project has other domains; promote another active domain or remove them first");
      }
      this.#store.markRemoved(fresh.id);
      this.rebuild();
      const removed = this.#store.getById(fresh.id);
      if (removed?.cleanupPending === true) await this.#cleanup(removed);
    });
  }

  /**
   * A project deletion: removes every domain of the project that is not removed yet, the primary last, so no domain keeps serving
   * (or being redirected to) the deleted project. Provider cleanup is tracked per row and retried by the reconciler when the provider
   * is down, so this does not wait on it. Idempotent: removed domains are not listed.
   */
  async removeAll(projectId: string): Promise<void> {
    const rows = this.#store.list(projectId);
    for (const row of [...rows].sort((a, b) => Number(a.isPrimary) - Number(b.isPrimary))) {
      await this.remove(projectId, row.hostname);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The state machine

  #serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(id) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(id, tail);
    void tail.then(() => {
      if (this.#locks.get(id) === tail) this.#locks.delete(id);
    });
    return run;
  }

  #jitter(ms: number): number {
    return Math.round(ms * (0.9 + 0.2 * this.#random()));
  }

  /** Exponential spacing by age: a quarter of the time the claim has been waiting, between a minute and an hour. */
  #spacing(age: number): number {
    return this.#jitter(Math.min(Math.max(age / 4, MIN_SPACING_MS), MAX_SPACING_MS));
  }

  async #provide<T>(call: () => Promise<T>): Promise<T> {
    const now = this.#clock();
    if (this.#pausedUntil > now) throw new ProviderError("paused", { retryAfterMs: this.#pausedUntil - now });
    this.#calls += 1;
    try {
      return await call();
    } catch (error) {
      if (error instanceof ProviderError && error.retryAfterMs !== undefined && (error.kind === "paused" || error.status === 429)) {
        this.#pausedUntil = Math.max(this.#pausedUntil, this.#clock() + error.retryAfterMs);
      }
      throw error;
    }
  }

  /** Runs one step of the row's state machine and returns the row as it is afterwards. */
  #advance(id: string): Promise<DomainRecord> {
    return this.#serial(id, async () => {
      let row = this.#store.getById(id);
      if (row === undefined) throw new ApiError(404, "domain_not_found", "no such domain in this project");
      try {
        const entered = row.state;
        if (entered === "pending_verification") row = await this.#stepPending(row);
        if (row.state === "verifying") row = await this.#stepVerifying(row);
        else if (entered === "active") row = await this.#stepActive(row);
        if ((row.state === "failed" || row.state === "removed") && row.cleanupPending) row = await this.#cleanup(row);
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        this.#onError(error);
        const now = this.#clock();
        const base = row.state === "verifying" ? now - (row.verifiedAt ?? now) : now - row.createdAt;
        const wait = Math.max(error.retryAfterMs ?? 0, row.state === "active" ? this.#jitter(HOUR) : row.cleanupPending ? CLEANUP_RETRY_MS : this.#spacing(base));
        this.#store.schedule(id, now + wait);
      }
      return this.#store.getById(id) as DomainRecord;
    });
  }

  #fail(row: DomainRecord, reason: DomainFailureReason): DomainRecord {
    const failed = this.#store.markFailed(row.id, reason) ?? (this.#store.getById(row.id) as DomainRecord);
    this.rebuild();
    return failed;
  }

  async #stepPending(row: DomainRecord): Promise<DomainRecord> {
    const now = this.#clock();
    if (now >= row.createdAt + PENDING_TTL_MS) return this.#fail(row, "verification_expired");
    const outcome = await this.#verifier.check(row.hostname, row.txtToken);
    if (outcome !== "found") {
      this.#store.recordCheck(row.id, { nextCheckAt: this.#clock() + this.#spacing(this.#clock() - row.createdAt) });
      return this.#store.getById(row.id) as DomainRecord;
    }
    const verified = this.#store.markVerified(row.id, { nextCheckAt: this.#clock() });
    this.rebuild();
    if (!verified.ok) return this.#store.getById(row.id) as DomainRecord;
    return verified.domain;
  }

  /** Records a provider hostname for the row, or deletes it again if the row stopped being live while the call was in flight. */
  async #adopt(row: DomainRecord, hostname: ProviderHostname): Promise<boolean> {
    if (this.#store.setProviderHostname(row.id, hostname.id)) return true;
    try {
      await this.#provide(() => this.#provider.delete(hostname.id));
    } catch (error) {
      this.#onError(error);
    }
    return false;
  }

  async #stepVerifying(row: DomainRecord): Promise<DomainRecord> {
    const now = this.#clock();
    const verifiedAt = row.verifiedAt ?? now;
    if (now >= verifiedAt + VERIFYING_TTL_MS) return this.#fail(row, "activation_timeout");
    let hostname: ProviderHostname | undefined;
    if (row.providerHostnameId === null) {
      hostname = await this.#provide(() => this.#provider.create(row.hostname));
      if (!(await this.#adopt(row, hostname))) return this.#store.getById(row.id) as DomainRecord;
    } else {
      const id = row.providerHostnameId;
      hostname = await this.#provide(() => this.#provider.refresh(id));
      if (hostname === undefined) {
        // The provider lost it (deleted from its dashboard): forget the id and create it again.
        this.#store.clearProviderHostname(row.id);
        hostname = await this.#provide(() => this.#provider.create(row.hostname));
        if (!(await this.#adopt(row, hostname))) return this.#store.getById(row.id) as DomainRecord;
      }
    }
    const after = this.#clock();
    if (isProviderActive(hostname)) {
      this.#store.markActive(row.id, { nextCheckAt: after + this.#jitter(ACTIVE_POLL_MS), providerStatus: hostname.status, sslStatus: hostname.sslStatus });
      this.rebuild();
    } else if (BLOCKED.has(hostname.status)) {
      return this.#fail(row, "provider_blocked");
    } else {
      this.#store.recordCheck(row.id, {
        nextCheckAt: after + this.#spacing(after - verifiedAt),
        providerStatus: hostname.status,
        sslStatus: hostname.sslStatus,
      });
    }
    return this.#store.getById(row.id) as DomainRecord;
  }

  async #stepActive(row: DomainRecord): Promise<DomainRecord> {
    let hostname: ProviderHostname | undefined;
    if (row.providerHostnameId !== null) {
      const id = row.providerHostnameId;
      hostname = await this.#provide(() => this.#provider.get(id));
    }
    if (hostname === undefined) {
      // Missing at the provider: create it again (adopting if it reappeared) rather than serving on a hostname that is gone.
      this.#store.clearProviderHostname(row.id);
      hostname = await this.#provide(() => this.#provider.create(row.hostname));
      if (!(await this.#adopt(row, hostname))) return this.#store.getById(row.id) as DomainRecord;
    }
    const now = this.#clock();
    const reason: DomainFailureReason | undefined = hostname.status === "moved" ? "dns_moved" : BLOCKED.has(hostname.status) ? "provider_blocked" : undefined;
    if (reason === undefined) {
      this.#store.recordCheck(row.id, {
        nextCheckAt: now + this.#jitter(ACTIVE_POLL_MS),
        providerStatus: hostname.status,
        sslStatus: hostname.sslStatus,
        unhealthySince: null,
      });
      return this.#store.getById(row.id) as DomainRecord;
    }
    const since = row.unhealthySince ?? now;
    if (now - since >= UNHEALTHY_GRACE_MS) return this.#fail(row, reason);
    this.#store.recordCheck(row.id, {
      nextCheckAt: now + this.#jitter(UNHEALTHY_POLL_MS),
      providerStatus: hostname.status,
      sslStatus: hostname.sslStatus,
      unhealthySince: since,
    });
    return this.#store.getById(row.id) as DomainRecord;
  }

  /** Deletes the provider hostname of a failed or removed row; until the provider confirms, the row stays queued. */
  async #cleanup(row: DomainRecord): Promise<DomainRecord> {
    if (row.providerHostnameId === null) {
      this.#store.markCleanupDone(row.id);
      return this.#store.getById(row.id) as DomainRecord;
    }
    const id = row.providerHostnameId;
    try {
      await this.#provide(() => this.#provider.delete(id));
      this.#store.markCleanupDone(row.id);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      this.#onError(error);
      this.#store.schedule(row.id, this.#clock() + Math.max(error.retryAfterMs ?? 0, CLEANUP_RETRY_MS));
    }
    return this.#store.getById(row.id) as DomainRecord;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The reconciler's unit of work

  /**
   * Processes the rows whose check is due, oldest first, with a bound on rows and on provider calls. While the provider is
   * paused (a rate limit) the rows that need it are left for a later tick; pending rows, which only need DNS, still run.
   */
  async tick(): Promise<TickReport> {
    const start = this.#calls;
    let rows = 0;
    let stopped: TickReport["stopped"];
    for (const row of this.#store.due(this.#clock(), MAX_ROWS_PER_TICK)) {
      if (this.#calls - start >= MAX_PROVIDER_CALLS_PER_TICK) {
        stopped = "budget";
        break;
      }
      if (row.state !== "pending_verification" && this.#pausedUntil > this.#clock()) {
        stopped = "paused";
        continue;
      }
      rows += 1;
      try {
        await this.#advance(row.id);
      } catch (error) {
        this.#onError(error);
      }
    }
    this.rebuild();
    return { rows, providerCalls: this.#calls - start, stopped };
  }

  /**
   * Hostnames the provider holds that no row accounts for. Reported, never deleted: a hostname could belong to something else
   * on the same zone, or to a row a restored backup no longer has, and deleting it is the operator's call.
   */
  async orphans(): Promise<readonly { readonly id: string; readonly hostname: string }[]> {
    const known = this.#store.providerHostnameIds();
    return (await this.#provide(() => this.#provider.list())).filter((entry) => !known.has(entry.id));
  }
}
