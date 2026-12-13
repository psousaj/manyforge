/**
 * Content-addressed blob storage behind the object artifact store, and its S3 implementation.
 *
 * Why `presign()` + `fetch` and not `S3Client.file().write()/stream()`: Bun's S3 client has no timeout
 * and no abort (an endpoint that accepts a connection and never answers hangs the caller forever) and
 * reports bad credentials and server errors as the same opaque error. Bun's client still does the
 * SigV4 signing (`presign`); the transport is a plain `fetch`, so every request has a deadline, can be
 * cancelled, never follows a redirect with a signed URL, and its HTTP status is known exactly.
 *
 * Secrets: the access key and secret live only inside the `Bun.S3Client` held in a private field.
 * Signed URLs exist for the duration of one request and are never stored, logged or put in an error;
 * errors carry a kind and an HTTP status, nothing else.
 */

export type BlobBackendErrorKind =
  /** The object does not exist (404). */
  | "not-found"
  /** Timeout, connection failure, 5xx, 408, 409 or 429: worth retrying later. */
  | "unavailable"
  /** 401/403: the credentials or the bucket policy refuse the request. A configuration problem. */
  | "denied"
  /** Any other unexpected answer. */
  | "failed";

export class BlobBackendError extends Error {
  readonly kind: BlobBackendErrorKind;
  readonly status: number | undefined;
  constructor(kind: BlobBackendErrorKind, message: string, status?: number) {
    super(message);
    this.name = "BlobBackendError";
    this.kind = kind;
    this.status = status;
  }
}

export interface BlobMetadata {
  readonly size: number;
  /** The object's ETag with its quotes removed, when the server sent one. */
  readonly etag: string | undefined;
}

export interface BlobReadResult {
  /** `Content-Length` of the object; the caller must still count what it receives. */
  readonly size: number;
  readonly stream: ReadableStream<Uint8Array>;
}

export interface BlobRequestOptions {
  /** Cancels the request; the abort reason is rethrown unchanged. */
  readonly signal?: AbortSignal;
  /** Deadline for this request including the body transfer. Defaults to the backend's. */
  readonly timeoutMs?: number;
}

/**
 * Immutable, content-addressed objects. Keys are chosen by the store from validated identifiers;
 * a backend must still refuse keys outside `[A-Za-z0-9/_.-]`.
 */
export interface BlobBackend {
  /** Metadata of `key`, or `undefined` when it does not exist. */
  head(key: string, options?: BlobRequestOptions): Promise<BlobMetadata | undefined>;
  /** Creates `key`; never replaces an existing object (`"exists"` is returned instead). */
  putIfAbsent(key: string, body: Blob, options?: BlobRequestOptions): Promise<"created" | "exists">;
  /** The object's bytes; rejects with kind `not-found` when it does not exist. */
  get(key: string, options?: BlobRequestOptions): Promise<BlobReadResult>;
  /** Cheap check that the endpoint, bucket and credentials work (kind `denied` for bad credentials). */
  probe(options?: BlobRequestOptions): Promise<void>;
}

export interface S3BlobBackendOptions {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Default per-request deadline. */
  readonly timeoutMs?: number;
  /** Extra attempts after a transient failure of `head`, `putIfAbsent` or the start of `get`. */
  readonly retries?: number;
  /** Test hook: the delay before each retry. */
  readonly retryDelayMs?: (attempt: number) => number;
}

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,1023}$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 2;
/** A signed URL is valid this long; it is created immediately before the request that uses it. */
const PRESIGN_SECONDS = 300;
const PROBE_KEY = "manyforge/probe";

function assertKey(key: string): void {
  if (typeof key !== "string" || !SAFE_KEY.test(key) || key.includes("..") || key.includes("//")) {
    throw new TypeError("invalid object key");
  }
}

function classifyStatus(status: number): BlobBackendErrorKind {
  if (status === 404) return "not-found";
  if (status === 401 || status === 403) return "denied";
  if (status === 408 || status === 409 || status === 429 || status >= 500) return "unavailable";
  return "failed";
}

function statusError(status: number): BlobBackendError {
  const kind = classifyStatus(status);
  const what = kind === "denied" ? "refused the credentials" : kind === "not-found" ? "has no such object" : "answered an error";
  return new BlobBackendError(kind, `object storage ${what} (HTTP ${status})`, status);
}

function parseSize(header: string | null): number | undefined {
  if (header === null || !/^[0-9]{1,15}$/.test(header)) return undefined;
  return Number(header);
}

export class S3BlobBackend implements BlobBackend {
  readonly #client: Bun.S3Client;
  readonly #timeoutMs: number;
  readonly #retries: number;
  readonly #retryDelayMs: (attempt: number) => number;

  constructor(options: S3BlobBackendOptions) {
    // `Bun.S3Client` keeps the secret internally; nothing else holds it.
    this.#client = new Bun.S3Client({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      endpoint: options.endpoint,
      bucket: options.bucket,
      region: options.region,
    });
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#retries = options.retries ?? DEFAULT_RETRIES;
    this.#retryDelayMs = options.retryDelayMs ?? ((attempt) => 200 * 4 ** attempt);
  }

  /** One signed request. Throws `BlobBackendError` or the caller's abort reason. */
  async #send(
    method: "GET" | "HEAD" | "PUT",
    key: string,
    init: { readonly body?: Blob; readonly headers?: Record<string, string> },
    options: BlobRequestOptions | undefined,
  ): Promise<Response> {
    assertKey(key);
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? this.#timeoutMs);
    const signal = options?.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    signal.throwIfAborted();
    const url = this.#client.file(key).presign({ method, expiresIn: PRESIGN_SECONDS });
    try {
      return await fetch(url, {
        method,
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.headers !== undefined ? { headers: init.headers } : {}),
        redirect: "error",
        signal,
      });
    } catch (error) {
      // The caller's own cancellation is not an outage.
      if (options?.signal?.aborted === true) throw options.signal.reason;
      if (timeout.aborted) throw new BlobBackendError("unavailable", "object storage request timed out");
      // The fetch error can mention the signed URL: keep only the fact that it failed.
      throw new BlobBackendError("unavailable", "object storage is unreachable");
    }
  }

  async #retrying<T>(options: BlobRequestOptions | undefined, run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        const transient = error instanceof BlobBackendError && error.kind === "unavailable";
        if (!transient || attempt >= this.#retries) throw error;
        options?.signal?.throwIfAborted();
        await new Promise((done) => setTimeout(done, this.#retryDelayMs(attempt)));
      }
    }
  }

  head(key: string, options?: BlobRequestOptions): Promise<BlobMetadata | undefined> {
    return this.#retrying(options, async () => {
      const response = await this.#send("HEAD", key, {}, options);
      if (response.status === 404) return undefined;
      if (response.status !== 200) throw statusError(response.status);
      const size = parseSize(response.headers.get("content-length"));
      if (size === undefined) throw new BlobBackendError("failed", "object storage sent no valid size");
      const etag = response.headers.get("etag")?.replace(/^W\//, "").replace(/^"|"$/g, "");
      return { size, etag: etag === undefined || etag === "" ? undefined : etag };
    });
  }

  putIfAbsent(key: string, body: Blob, options?: BlobRequestOptions): Promise<"created" | "exists"> {
    return this.#retrying(options, async () => {
      const response = await this.#send(
        "PUT",
        key,
        { body, headers: { "If-None-Match": "*", "Content-Type": "application/octet-stream" } },
        options,
      );
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 200 || response.status === 201 || response.status === 204) return "created";
      // Precondition Failed: the key exists. A server that ignores the header simply overwrites the
      // same content-addressed bytes; the caller looked first and verifies afterwards either way.
      if (response.status === 412) return "exists";
      throw statusError(response.status);
    });
  }

  get(key: string, options?: BlobRequestOptions): Promise<BlobReadResult> {
    return this.#retrying(options, async () => {
      const response = await this.#send("GET", key, {}, options);
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        throw statusError(response.status);
      }
      const size = parseSize(response.headers.get("content-length"));
      if (size === undefined || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        throw new BlobBackendError("failed", "object storage sent no valid size");
      }
      return { size, stream: response.body };
    });
  }

  async probe(options?: BlobRequestOptions): Promise<void> {
    // A GET of an absent key: `NoSuchKey` proves the bucket exists and the signature is accepted, 403
    // means it is not, and only a GET body can tell `NoSuchBucket` (a wrong bucket name) from it.
    await this.#retrying(options, async () => {
      const response = await this.#send("GET", PROBE_KEY, {}, options);
      let text = "";
      if (response.status === 404) {
        // Bounded: an error document, never an object.
        const reader = response.body?.getReader();
        let received = 0;
        while (reader !== undefined && received < 4096) {
          const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }));
          if (chunk.done) break;
          received += chunk.value.byteLength;
          text += new TextDecoder().decode(chunk.value);
        }
        await reader?.cancel().catch(() => undefined);
        if (text.includes("NoSuchBucket")) throw new BlobBackendError("failed", "object storage reports that the bucket does not exist", 404);
        return;
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 200) throw statusError(response.status);
    });
  }
}
