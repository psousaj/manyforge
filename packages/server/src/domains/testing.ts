/** Test doubles for the domain provider and the TXT lookup. Tests only: nothing in production imports this file. */
import type { DomainProviderName } from "@manyforge/storage";
import { ProviderError, type DomainProvider, type ProviderHostname } from "./provider";
import { txtRecord, type TxtOutcome, type TxtVerifier } from "./txt-verifier";

export type FakeHostname = { id: string; hostname: string; status: string; sslStatus: string };

/** An in-memory provider whose hostnames start `pending` and change only when the test says so. */
export class FakeDomainProvider implements DomainProvider {
  readonly name: DomainProviderName;
  readonly hostnames = new Map<string, FakeHostname>();
  /** One entry per call, in order: `create example.com`, `get h1`, `refresh h1`, `delete h1`, `list`. */
  readonly calls: string[] = [];
  /** Statuses a new hostname starts with. */
  initial: { status: string; sslStatus: string } = { status: "pending", sslStatus: "initializing" };
  #seq = 0;
  #failures: { error: ProviderError; remaining: number; match: RegExp | undefined }[] = [];

  constructor(name: DomainProviderName = "cloudflare") {
    this.name = name;
  }

  /** Makes the next `times` calls (optionally only those whose log line matches) throw `error`. */
  failNext(error: ProviderError, times = 1, match?: RegExp): void {
    this.#failures.push({ error, remaining: times, match });
  }

  /** Changes what the provider reports for a hostname (by name). */
  set(hostname: string, status: string, sslStatus = status): void {
    const entry = [...this.hostnames.values()].find((candidate) => candidate.hostname === hostname);
    if (entry === undefined) throw new Error(`no such hostname: ${hostname}`);
    entry.status = status;
    entry.sslStatus = sslStatus;
  }

  /** Adds a hostname the platform did not create (an orphan, or one left by a crash before the database write). */
  seed(hostname: string, status = "pending", sslStatus = "initializing"): FakeHostname {
    const entry = { id: `cf${String(++this.#seq).padStart(4, "0")}`, hostname, status, sslStatus };
    this.hostnames.set(entry.id, entry);
    return entry;
  }

  callsTo(verb: string): string[] {
    return this.calls.filter((call) => call.startsWith(`${verb} `) || call === verb);
  }

  #enter(line: string): void {
    this.calls.push(line);
    for (const failure of this.#failures) {
      if (failure.remaining > 0 && (failure.match === undefined || failure.match.test(line))) {
        failure.remaining -= 1;
        throw failure.error;
      }
    }
  }

  #view(entry: FakeHostname | undefined): ProviderHostname | undefined {
    return entry === undefined ? undefined : { id: entry.id, status: entry.status, sslStatus: entry.sslStatus };
  }

  async create(hostname: string): Promise<ProviderHostname> {
    this.#enter(`create ${hostname}`);
    const existing = [...this.hostnames.values()].find((entry) => entry.hostname === hostname);
    if (existing !== undefined) return this.#view(existing) as ProviderHostname;
    return this.#view(this.seed(hostname, this.initial.status, this.initial.sslStatus)) as ProviderHostname;
  }

  async get(id: string): Promise<ProviderHostname | undefined> {
    this.#enter(`get ${id}`);
    return this.#view(this.hostnames.get(id));
  }

  async refresh(id: string): Promise<ProviderHostname | undefined> {
    this.#enter(`refresh ${id}`);
    return this.#view(this.hostnames.get(id));
  }

  async delete(id: string): Promise<void> {
    this.#enter(`delete ${id}`);
    this.hostnames.delete(id);
  }

  async list(): Promise<readonly { readonly id: string; readonly hostname: string }[]> {
    this.#enter("list");
    return [...this.hostnames.values()].map((entry) => ({ id: entry.id, hostname: entry.hostname }));
  }
}

/** A TXT lookup answered from a set of published records; a test can also make it fail. */
export class FakeTxtVerifier implements TxtVerifier {
  readonly published = new Set<string>();
  readonly checks: string[] = [];
  /** When set, every check answers this instead of looking at the records. */
  forced: TxtOutcome | undefined;

  /** Publishes the record the customer is told to create. */
  publish(hostname: string, token: string): void {
    const { name, value } = txtRecord(hostname, token);
    this.published.add(`${name}=${value}`);
  }

  unpublish(hostname: string, token: string): void {
    const { name, value } = txtRecord(hostname, token);
    this.published.delete(`${name}=${value}`);
  }

  async check(hostname: string, token: string): Promise<TxtOutcome> {
    this.checks.push(hostname);
    if (this.forced !== undefined) return this.forced;
    const { name, value } = txtRecord(hostname, token);
    return this.published.has(`${name}=${value}`) ? "found" : "missing";
  }
}
