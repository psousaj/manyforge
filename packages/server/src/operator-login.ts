/**
 * The operator's password check, shared by every place that asks for it: the OAuth consent page and the dashboard session login.
 * There is one operator and one password, so there is one guard: the argon2id hash is verified one verification at a time (a bounded
 * queue), failures are counted per address bucket with a global ceiling and recorded in the OAuth audit log, a lockout refuses every
 * attempt (nothing is verified, so the lock leaks nothing), and an operator unlock clears it everywhere, also across a restart.
 * A weaker second copy of this logic would be a way around the lockout, which is why the two surfaces share this one object.
 *
 * Nothing here stores or logs a password.
 */
import { selectClientIp, type PeerInfo } from "@manyforge/gateway";
import type { OAuthStore } from "@manyforge/storage";
import { LoginThrottles, SingleFlight } from "./oauth/limits";

const HOUR_MS = 3_600_000;

/** Exact address for limits (IPv6 by /64), `"unknown"` when unknown. */
export function limitKey(ip: string | undefined): string {
  if (ip === undefined) return "unknown";
  const groups = ip.includes(":") ? expandIpv6(ip) : undefined;
  return groups === undefined ? ip : groups.slice(0, 4).join(":");
}

/** Coarse bucket recorded in the audit log (IPv4 /24, IPv6 /48); never a full address. */
export function auditBucket(ip: string | undefined): string | undefined {
  if (ip === undefined) return undefined;
  if (!ip.includes(":")) {
    const parts = ip.split(".");
    return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0/24` : undefined;
  }
  const groups = expandIpv6(ip);
  return groups === undefined ? undefined : `${groups.slice(0, 3).join(":")}::/48`;
}

function expandIpv6(ip: string): string[] | undefined {
  if (ip.includes(".")) return undefined;
  const halves = ip.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] === "" || halves[0] === undefined ? [] : halves[0].split(":");
  const tail = halves.length === 2 && halves[1] !== "" && halves[1] !== undefined ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  return [...head, ...Array<string>(fill).fill("0"), ...tail].map((group) => group.toLowerCase().padStart(4, "0"));
}

export type OperatorLoginDeps = {
  readonly store: Pick<OAuthStore, "audit" | "recentAudit" | "latestUnlockId">;
  readonly operatorPasswordHash: string;
  /** Canonical IP literals of trusted reverse proxies. */
  readonly trustedProxies: ReadonlySet<string>;
  readonly now: () => number;
  /** Failed password attempts from all address buckets together that lock every login for a while. */
  readonly globalFailuresPerHour: number;
  /** Defaults to `Bun.password.verify`. */
  readonly verifyPassword?: (password: string, hash: string) => Promise<boolean>;
};

/** What one password attempt came to. */
export type LoginAttempt =
  /** The password is right and its bucket is not locked; the bucket's failures are cleared. */
  | { readonly kind: "granted" }
  /** The password is wrong: audited and counted; `lock` is set when this failure locked the bucket. */
  | { readonly kind: "wrong"; readonly lock?: { readonly lockMs: number } }
  /** The bucket (or the global ceiling) was locked before the check began or while it ran: nothing is granted, whatever the password. */
  | { readonly kind: "locked"; readonly seconds: number };

export class OperatorLogin {
  readonly #deps: OperatorLoginDeps;
  readonly #verify: (password: string, hash: string) => Promise<boolean>;
  readonly #queue = new SingleFlight(8);
  readonly #throttles: LoginThrottles;
  #seenUnlock: number;

  constructor(deps: OperatorLoginDeps) {
    this.#deps = deps;
    this.#verify = deps.verifyPassword ?? ((password, hash) => Bun.password.verify(password, hash));
    this.#throttles = new LoginThrottles({ now: deps.now, globalCeiling: deps.globalFailuresPerHour });
    // A restart must not hand a guesser a fresh budget: replay recent failures from the audit log, in order. An `unlock` row forgets
    // everything before it; a success (an OAuth consent or a dashboard login) clears only the bucket it came from.
    for (const row of deps.store.recentAudit(deps.now() - 72 * HOUR_MS, ["login_failed", "consent_granted", "dashboard_login", "unlock"])) {
      if (row.event === "unlock") this.#throttles.reset();
      else if (row.event === "login_failed") this.#throttles.recordFailure(row.ipBucket ?? "unknown", row.at);
      else this.#throttles.recordSuccess(row.ipBucket ?? "unknown");
    }
    this.#seenUnlock = deps.store.latestUnlockId();
  }

  /** The client address: the connecting peer, or the `X-Forwarded-For` hop a trusted proxy vouches for. */
  clientIp(request: Request, peer: PeerInfo | undefined): string | undefined {
    let address: string | undefined;
    try {
      address = peer?.requestIP(request)?.address;
    } catch {
      address = undefined;
    }
    return selectClientIp(address, request.headers.get("x-forwarded-for"), this.#deps.trustedProxies);
  }

  /** The bucket a login attempt counts against: the audit bucket of its address, or `unknown` without one. */
  bucketOf(ip: string | undefined): string {
    return auditBucket(ip) ?? "unknown";
  }

  /** An unlock written by another process (`manyforge unlock`) takes effect on the next login request. */
  syncUnlock(): void {
    const latest = this.#deps.store.latestUnlockId();
    if (latest > this.#seenUnlock) {
      this.#seenUnlock = latest;
      this.#throttles.reset();
    }
  }

  /** Seconds a login from this bucket stays refused (its own lock or the global ceiling), or 0. */
  lockedForSeconds(bucket: string): number {
    return this.#throttles.lockedForSeconds(bucket);
  }

  /**
   * One password attempt, one verification at a time. `undefined` when too many are already queued (the caller answers "busy"); rejects
   * when the verifier itself fails.
   *
   * The lock is decided INSIDE the queued job, which is the one place attempts are serialized: it is re-read right before the
   * verification (an attempt queued behind the failure that locked the bucket verifies nothing) and again right after it (a lock that
   * fell while this verification ran refuses a correct password too), and the failure or success is recorded in the same job, before
   * the next queued attempt starts. Checking the lock only before queueing would let every attempt already in flight pass it, so a
   * correct password queued behind the fifth wrong one would still succeed on a locked bucket.
   */
  attempt(password: string, context: { readonly bucket: string; readonly ip: string | undefined; readonly clientId?: string }): Promise<LoginAttempt> | undefined {
    return this.#queue.run(async (): Promise<LoginAttempt> => {
      const { bucket } = context;
      const before = this.#throttles.lockedForSeconds(bucket);
      if (before > 0) return { kind: "locked", seconds: before };
      const valid = await this.#verify(password, this.#deps.operatorPasswordHash);
      const after = this.#throttles.lockedForSeconds(bucket);
      if (after > 0) return { kind: "locked", seconds: after };
      if (!valid) {
        const lock = this.#recordFailure(bucket, context.ip, context.clientId);
        return lock === undefined ? { kind: "wrong" } : { kind: "wrong", lock };
      }
      this.#throttles.recordSuccess(bucket);
      return { kind: "granted" };
    });
  }

  /** A wrong password: audited (`login_failed`, with the client when there is one), counted, and the lockout audited when this one locked. */
  #recordFailure(bucket: string, ip: string | undefined, clientId?: string): { readonly lockMs: number } | undefined {
    const context = this.#auditContext(ip);
    this.#deps.store.audit({ event: "login_failed", ...(clientId !== undefined ? { clientId } : {}), ...context });
    const lock = this.#throttles.recordFailure(bucket);
    if (lock !== undefined) this.#deps.store.audit({ event: "lockout", ...context });
    return lock;
  }

  /** Operator unlock: records it in the audit log (so a restart respects it) and clears every lockout now. */
  unlock(): void {
    this.#deps.store.audit({ event: "unlock" });
    this.#seenUnlock = this.#deps.store.latestUnlockId();
    this.#throttles.reset();
  }

  /** The audit fields an address contributes: its coarse bucket, never the address. */
  auditContext(ip: string | undefined): { readonly ipBucket?: string } {
    return this.#auditContext(ip);
  }

  #auditContext(ip: string | undefined): { readonly ipBucket?: string } {
    const ipBucket = auditBucket(ip);
    return ipBucket === undefined ? {} : { ipBucket };
  }
}
