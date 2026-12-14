/**
 * The proof of control of a customer's name: a TXT record `_manyforge.<hostname>` whose value is `mf-verify=<token>`.
 *
 * The lookup goes to well-known public resolvers (never the host's own, which may be split-horizon or cache negative
 * answers for long), with a short timeout and two tries. A long value is delivered as several <=255-byte chunks; they are
 * joined before the comparison, as DNS defines. The token is public by design: it proves nothing but that whoever asked
 * can edit the zone.
 *
 * Runtimes differ in how they hand chunks back (Node groups them per record, Bun returns each chunk as its own record). The
 * value is 42 bytes, so it always fits one chunk; joining is kept for runtimes that group, and is harmless for the others.
 */
import { Resolver } from "node:dns/promises";

export const TXT_LABEL = "_manyforge";
export const TXT_VALUE_PREFIX = "mf-verify=";
export const PUBLIC_RESOLVERS = ["1.1.1.1", "8.8.8.8"] as const;
export const TXT_TIMEOUT_MS = 3_000;
export const TXT_TRIES = 2;

/** `found`: the record is there. `missing`: the resolvers answered and it is not. `unavailable`: no usable answer (try later). */
export type TxtOutcome = "found" | "missing" | "unavailable";

export type TxtVerifier = {
  check(hostname: string, token: string): Promise<TxtOutcome>;
};

/** The record name and the value the customer must publish. */
export function txtRecord(hostname: string, token: string): { readonly name: string; readonly value: string } {
  return { name: `${TXT_LABEL}.${hostname}`, value: `${TXT_VALUE_PREFIX}${token}` };
}

export type ResolveTxt = (name: string) => Promise<string[][]>;

const NO_ANSWER = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "NOTFOUND"]);

export type DnsTxtVerifierOptions = {
  /** Tests only: a fake resolver. */
  readonly resolveTxt?: ResolveTxt;
  /** Tests only: resolver addresses (with optional `:port`) instead of the public ones. */
  readonly servers?: readonly string[];
  readonly timeoutMs?: number;
  readonly tries?: number;
};

export class DnsTxtVerifier implements TxtVerifier {
  readonly #resolveTxt: ResolveTxt;

  constructor(options: DnsTxtVerifierOptions = {}) {
    if (options.resolveTxt !== undefined) {
      this.#resolveTxt = options.resolveTxt;
      return;
    }
    // A fresh resolver per lookup: a long-lived one keeps the answer cache of its channel, and a "no such record"
    // answer seen before the customer published the TXT would then be reused for up to the zone's negative TTL
    // (30 minutes on Cloudflare zones), so the proof would stay invisible long after it exists.
    const timeout = options.timeoutMs ?? TXT_TIMEOUT_MS;
    const tries = options.tries ?? TXT_TRIES;
    const servers = [...(options.servers ?? PUBLIC_RESOLVERS)];
    this.#resolveTxt = (name) => {
      const resolver = new Resolver({ timeout, tries });
      resolver.setServers(servers);
      return resolver.resolveTxt(name);
    };
  }

  async check(hostname: string, token: string): Promise<TxtOutcome> {
    const { name, value } = txtRecord(hostname, token);
    if (name.length > 253) return "missing"; // not a name DNS can carry, so no record can exist
    let records: string[][];
    try {
      records = await this.#resolveTxt(name);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return typeof code === "string" && NO_ANSWER.has(code) ? "missing" : "unavailable";
    }
    for (const chunks of records) {
      if (chunks.join("").trim() === value) return "found";
    }
    return "missing";
  }
}
