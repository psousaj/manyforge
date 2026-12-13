/**
 * What a client sees of a custom domain: fixed codes, timestamps and ordered DNS instructions. Never a provider message,
 * never a credential. The TXT token is public by design (it proves control of DNS, nothing else).
 */
import { AUTH_PROVIDERS, type DomainRecord } from "@manyforge/storage";
import { TXT_LABEL, txtRecord } from "./txt-verifier";

export type DnsInstruction = {
  readonly type: "TXT" | "CNAME";
  /** Fully qualified record name. */
  readonly name: string;
  readonly value: string;
  readonly purpose: "verification" | "routing";
  /** Whether the domain cannot make progress without it in this state. */
  readonly required: boolean;
  readonly note: string;
};

export type DomainView = {
  readonly hostname: string;
  readonly state: DomainRecord["state"];
  readonly failureReason?: string;
  readonly mode: DomainRecord["mode"];
  readonly primary: boolean;
  /** Where a redirect domain sends visitors (the project's active primary), when there is one. */
  readonly redirectsTo?: string;
  readonly providerStatus: string | null;
  readonly sslStatus: string | null;
  /** The public address, once the domain is active. */
  readonly url?: string;
  /** Present for the primary domain: what to register at each OAuth provider once it is the site's origin. */
  readonly authCallbackUrls?: Readonly<Record<string, string>>;
  readonly dnsInstructions: readonly DnsInstruction[];
  readonly createdAt: string;
  readonly verifiedAt: string | null;
  readonly activatedAt: string | null;
  readonly lastCheckedAt: string | null;
};

/** Public suffixes that put the registrable name at three labels (`cliente.com.br`): the few that matter for a hint only. */
const SECOND_LEVEL = new Set(["com", "net", "org", "gov", "edu", "mil", "co", "ac", "ind", "adv", "art", "blog", "eco", "eti", "jus", "tur", "nom", "info", "biz"]);

/** A heuristic, used only to word a hint: is this name probably the root of a registered domain? */
export function looksLikeApex(hostname: string): boolean {
  const labels = hostname.split(".");
  if (labels.length <= 2) return true;
  return labels.length === 3 && (labels[2] as string).length === 2 && SECOND_LEVEL.has(labels[1] as string);
}

export const APEX_NOTE =
  "This looks like an apex (root) domain. A CNAME at the apex works only if your DNS provider supports CNAME flattening " +
  "(also called ALIAS or ANAME). If it does not, use the www host as the primary domain and redirect the apex to it at your " +
  "DNS provider or registrar.";

export function dnsInstructions(domain: DomainRecord, cnameTarget: string): DnsInstruction[] {
  if (domain.state === "failed" || domain.state === "removed") return [];
  const out: DnsInstruction[] = [];
  if (domain.state === "pending_verification") {
    const record = txtRecord(domain.hostname, domain.txtToken);
    out.push({
      type: "TXT",
      name: record.name,
      value: record.value,
      purpose: "verification",
      required: true,
      note: `Proves you control the domain. Create it first (name \`${TXT_LABEL}.${domain.hostname}\`); it can be removed once the domain is active.`,
    });
  }
  out.push({
    type: "CNAME",
    name: domain.hostname,
    value: cnameTarget,
    purpose: "routing",
    required: true,
    note: looksLikeApex(domain.hostname)
      ? APEX_NOTE
      : "Sends the traffic for this host to ManyForge. Remove any other A, AAAA or CNAME record on the same name first.",
  });
  return out;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export function domainView(domain: DomainRecord, options: { readonly cnameTarget: string; readonly redirectsTo?: string }): DomainView {
  return {
    hostname: domain.hostname,
    state: domain.state,
    ...(domain.failureReason !== null ? { failureReason: domain.failureReason } : {}),
    mode: domain.mode,
    primary: domain.isPrimary,
    ...(domain.mode === "redirect" && options.redirectsTo !== undefined ? { redirectsTo: options.redirectsTo } : {}),
    providerStatus: domain.providerStatus,
    sslStatus: domain.sslStatus,
    ...(domain.state === "active" ? { url: `https://${domain.hostname}/` } : {}),
    ...(domain.isPrimary
      ? {
          authCallbackUrls: Object.fromEntries(AUTH_PROVIDERS.map((provider) => [provider, `https://${domain.hostname}/api/auth/callback/${provider}`])),
        }
      : {}),
    dnsInstructions: dnsInstructions(domain, options.cnameTarget),
    createdAt: new Date(domain.createdAt).toISOString(),
    verifiedAt: iso(domain.verifiedAt),
    activatedAt: iso(domain.activatedAt),
    lastCheckedAt: iso(domain.lastCheckedAt),
  };
}
