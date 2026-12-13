/**
 * Cloudflare for SaaS as the TLS and routing provider of customer domains (issue #15, ADR 0013): every verified customer
 * host name becomes a custom hostname on the operator's zone, validated by HTTP (the customer's CNAME already sends the
 * traffic to Cloudflare, which answers the challenge itself) with a DV certificate.
 *
 * Properties, each covered by a test against a local fake of the API:
 * - the API token lives in a private field behind no accessor, so `JSON.stringify`, spreading and Bun's `inspect` of the
 *   provider cannot show it; it is sent only as a bearer header to a fixed origin;
 * - every call has a deadline and `redirect: "error"`, so a hostile or broken endpoint can neither hang nor bounce the
 *   token to another host; response bodies are read with a size cap;
 * - failures carry the HTTP status and Cloudflare's numeric error codes only (`ProviderError`), never a body, a header, the
 *   URL or the token; `429` honours `Retry-After` and pauses the whole provider so a rate limit is not hammered;
 * - `create` is idempotent: it looks the hostname up first and adopts what exists, so a crash between the provider call and
 *   the database write, or a retry, converges instead of failing on Cloudflare's duplicate error;
 * - identifiers used in a URL path are validated first, and statuses are reduced to a fixed lowercase alphabet.
 */
import { ProviderError, type DomainProvider, type ProviderHostname } from "./provider";

export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
export const CLOUDFLARE_TIMEOUT_MS = 10_000;
/** The longest pause a `Retry-After` can impose, and the one used when the header is missing or unusable. */
export const MAX_PAUSE_MS = 60 * 60 * 1000;
export const DEFAULT_PAUSE_MS = 60_000;
/** A response larger than this is treated as invalid; a custom hostname page is a few KiB. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
/** Cloudflare's error code for "a custom hostname with this name already exists". */
const DUPLICATE_HOSTNAME_CODE = 1406;

const ZONE_ID = /^[0-9a-f]{32}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const STATUS = /^[a-z0-9_]{1,40}$/;

export type CloudflareOptions = {
  /** 32 hex characters. */
  readonly zoneId: string;
  readonly apiToken: string;
  /** Tests only: a local fake. Production always talks to {@link CLOUDFLARE_API_BASE}. */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  /** Trusted epoch-millisecond clock for the rate-limit pause. */
  readonly clock?: () => number;
  /** Tests only. */
  readonly fetch?: typeof fetch;
};

type Json = Record<string, unknown>;

function sanitizeStatus(value: unknown): string {
  return typeof value === "string" && STATUS.test(value.toLowerCase()) ? value.toLowerCase() : "unknown";
}

function errorCodes(body: unknown): number[] {
  if (typeof body !== "object" || body === null) return [];
  const errors = (body as Json).errors;
  if (!Array.isArray(errors)) return [];
  const codes: number[] = [];
  for (const entry of errors) {
    const code = typeof entry === "object" && entry !== null ? (entry as Json).code : undefined;
    if (typeof code === "number" && Number.isSafeInteger(code) && code >= 0) codes.push(code);
  }
  return codes;
}

/** `Retry-After` in delta-seconds or an HTTP date, bounded; undefined when absent, unusable or not in the future. */
function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const text = header.trim();
  let wait: number;
  if (/^[0-9]{1,15}$/.test(text)) wait = Number(text) * 1000;
  else {
    const date = /^[A-Za-z]{3},/.test(text) ? Date.parse(text) : Number.NaN;
    if (Number.isNaN(date)) return undefined;
    wait = date - now;
  }
  return wait > 0 ? Math.min(wait, MAX_PAUSE_MS) : undefined;
}

async function readBounded(response: Response, signal: AbortSignal): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderError("invalid_response");
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new ProviderError("timeout");
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new ProviderError("invalid_response");
      parts.push(value);
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

export class CloudflareSaasProvider implements DomainProvider {
  readonly name = "cloudflare" as const;
  readonly #token: string;
  readonly #collection: string;
  readonly #timeoutMs: number;
  readonly #clock: () => number;
  readonly #fetch: typeof fetch;
  #pausedUntil = 0;

  constructor(options: CloudflareOptions) {
    if (!ZONE_ID.test(options.zoneId)) throw new TypeError("zoneId must be 32 hexadecimal characters");
    if (typeof options.apiToken !== "string" || options.apiToken.length < 8 || /[^\x21-\x7e]/.test(options.apiToken)) {
      throw new TypeError("apiToken is not a valid API token");
    }
    this.#token = options.apiToken;
    this.#collection = `${options.baseUrl ?? CLOUDFLARE_API_BASE}/zones/${options.zoneId}/custom_hostnames`;
    this.#timeoutMs = options.timeoutMs ?? CLOUDFLARE_TIMEOUT_MS;
    this.#clock = options.clock ?? Date.now;
    this.#fetch = options.fetch ?? fetch;
  }

  /** Epoch ms until which calls are refused locally after a `429` (0 when not paused). */
  get pausedUntil(): number {
    return this.#pausedUntil > this.#clock() ? this.#pausedUntil : 0;
  }

  async #call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Json | undefined }> {
    const now = this.#clock();
    if (this.#pausedUntil > now) throw new ProviderError("paused", { retryAfterMs: this.#pausedUntil - now });
    const signal = AbortSignal.timeout(this.#timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(`${this.#collection}${path}`, {
        method,
        redirect: "error",
        signal,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      text = await readBounded(response, signal);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      // Never the original error: a network error's message can carry the URL.
      throw new ProviderError(signal.aborted ? "timeout" : "network");
    }
    let json: Json | undefined;
    try {
      const parsed: unknown = text === "" ? undefined : JSON.parse(text);
      json = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Json) : undefined;
    } catch {
      json = undefined;
    }
    if (response.status === 429) {
      const wait = retryAfterMs(response.headers.get("retry-after"), this.#clock()) ?? DEFAULT_PAUSE_MS;
      this.#pausedUntil = this.#clock() + wait;
      throw new ProviderError("http", { status: 429, codes: errorCodes(json), retryAfterMs: wait });
    }
    return { status: response.status, json };
  }

  /** Throws for anything that is not a 2xx with `success: true`; `404` is returned to the caller that wants it. */
  #expect(result: { status: number; json: Json | undefined }, allow404 = false): Json | undefined {
    if (allow404 && result.status === 404) return undefined;
    if (result.status < 200 || result.status > 299) throw new ProviderError("http", { status: result.status, codes: errorCodes(result.json) });
    if (result.json === undefined || result.json.success !== true) throw new ProviderError("invalid_response", { status: result.status });
    return result.json;
  }

  #hostname(value: unknown): ProviderHostname & { readonly hostname: string } {
    if (typeof value !== "object" || value === null) throw new ProviderError("invalid_response");
    const entry = value as Json;
    const ssl = typeof entry.ssl === "object" && entry.ssl !== null ? (entry.ssl as Json) : {};
    if (typeof entry.id !== "string" || !ID.test(entry.id) || typeof entry.hostname !== "string") throw new ProviderError("invalid_response");
    return { id: entry.id, hostname: entry.hostname.toLowerCase(), status: sanitizeStatus(entry.status), sslStatus: sanitizeStatus(ssl.status) };
  }

  #validId(id: string): string {
    if (!ID.test(id)) throw new TypeError("not a provider hostname id");
    return id;
  }

  async #find(hostname: string): Promise<ProviderHostname | undefined> {
    const body = this.#expect(await this.#call("GET", `?hostname=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}`));
    const result = body?.result;
    if (!Array.isArray(result)) throw new ProviderError("invalid_response");
    for (const raw of result) {
      const found = this.#hostname(raw);
      if (found.hostname === hostname) return { id: found.id, status: found.status, sslStatus: found.sslStatus };
    }
    return undefined;
  }

  async create(hostname: string): Promise<ProviderHostname> {
    const existing = await this.#find(hostname);
    if (existing !== undefined) return existing;
    const result = await this.#call("POST", "", {
      hostname,
      ssl: { method: "http", type: "dv", bundle_method: "ubiquitous", wildcard: false },
    });
    if (result.status === 409 || errorCodes(result.json).includes(DUPLICATE_HOSTNAME_CODE)) {
      // Lost a race with another creator (or a retry of ours): adopt what exists.
      const raced = await this.#find(hostname);
      if (raced !== undefined) return raced;
    }
    const created = this.#hostname(this.#expect(result)?.result);
    return { id: created.id, status: created.status, sslStatus: created.sslStatus };
  }

  async get(id: string): Promise<ProviderHostname | undefined> {
    const body = this.#expect(await this.#call("GET", `/${this.#validId(id)}`), true);
    if (body === undefined) return undefined;
    const found = this.#hostname(body.result);
    return { id: found.id, status: found.status, sslStatus: found.sslStatus };
  }

  async refresh(id: string): Promise<ProviderHostname | undefined> {
    // The same settings again: no change, which makes Cloudflare re-run its validation now instead of on its own schedule.
    const body = this.#expect(await this.#call("PATCH", `/${this.#validId(id)}`, { ssl: { method: "http", type: "dv" } }), true);
    if (body === undefined) return undefined;
    const found = this.#hostname(body.result);
    return { id: found.id, status: found.status, sslStatus: found.sslStatus };
  }

  async delete(id: string): Promise<void> {
    this.#expect(await this.#call("DELETE", `/${this.#validId(id)}`), true);
  }

  async list(): Promise<readonly { readonly id: string; readonly hostname: string }[]> {
    const out: { id: string; hostname: string }[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = this.#expect(await this.#call("GET", `?page=${page}&per_page=${PAGE_SIZE}`));
      const result = body?.result;
      if (!Array.isArray(result)) throw new ProviderError("invalid_response");
      for (const raw of result) {
        const found = this.#hostname(raw);
        out.push({ id: found.id, hostname: found.hostname });
      }
      const info = body?.result_info;
      const totalPages = typeof info === "object" && info !== null && typeof (info as Json).total_pages === "number" ? ((info as Json).total_pages as number) : 1;
      if (page >= totalPages || result.length === 0) break;
    }
    return out;
  }
}
