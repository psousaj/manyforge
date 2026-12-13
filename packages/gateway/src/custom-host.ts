/**
 * Validation of a customer's own host name (issue #15, ADR 0013). Pure: no DNS, no I/O.
 *
 * A custom hostname is an ASCII LDH name (letters, digits, hyphens) of at least two labels, lowercase. Internationalised
 * names are given in their `xn--` A-label form, so what is stored, proven in DNS and served is one byte-for-byte string.
 * Refused outright: a trailing dot, a port, a wildcard, an IP literal, an underscore, anything that is not a bare host
 * name. Refused as reserved: any name that equals, sits under or is an ancestor of a name the platform itself owns (the
 * site and preview base domains, the management host, the CNAME target, the Cloudflare zone). The ancestor rule is also
 * what keeps public-suffix-like names such as `com.br` out: they are ancestors of the operator's own domain.
 */
import { domainsOverlap } from "./host";

export const MIN_HOSTNAME_LENGTH = 4;
export const MAX_HOSTNAME_LENGTH = 253;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC = /^[0-9]+$/;

export type HostnameProblem = "invalid_hostname" | "reserved_hostname";
export type HostnameCheck = { readonly ok: true; readonly hostname: string } | { readonly ok: false; readonly reason: HostnameProblem };

/** The syntax alone, on an already lowercase name. */
export function isCustomHostname(name: string): boolean {
  if (name.length < MIN_HOSTNAME_LENGTH || name.length > MAX_HOSTNAME_LENGTH) return false;
  const labels = name.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!LABEL.test(label)) return false;
    // `--` at positions 3-4 is reserved for A-labels: `xn--` only, and with something after it.
    if (label.slice(2, 4) === "--" && (!label.startsWith("xn--") || label.length === 4)) return false;
  }
  // An all-numeric top label is never a real TLD, and four numeric labels are an IPv4 literal.
  return !NUMERIC.test(labels[labels.length - 1] as string);
}

/**
 * Normalises (lowercases) and validates `input`. `reserved` lists the platform's own names (already normalized): the
 * result is `reserved_hostname` when the name overlaps any of them.
 */
export function validateCustomHostname(input: unknown, options: { readonly reserved: readonly string[] }): HostnameCheck {
  if (typeof input !== "string" || input.length > MAX_HOSTNAME_LENGTH) return { ok: false, reason: "invalid_hostname" };
  // Only ASCII is ever lowercased here: a non-ASCII name must fail the syntax check, not be folded into one that passes.
  const hostname = input.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  if (!isCustomHostname(hostname)) return { ok: false, reason: "invalid_hostname" };
  for (const name of options.reserved) {
    if (domainsOverlap(hostname, name.toLowerCase())) return { ok: false, reason: "reserved_hostname" };
  }
  return { ok: true, hostname };
}
