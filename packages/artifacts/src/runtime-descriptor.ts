/**
 * The runtime descriptor of a dynamic artifact (ADR 0012) and the built-in runtime catalog.
 *
 * A dynamic artifact is an ordinary artifact (manifest v1, same digest algorithm) that contains one
 * extra file, `.manyforge/runtime.json`, saying how its server code is started. Because the descriptor
 * is a manifest entry the digest covers it: the same digest always means the same runtime configuration.
 *
 * Everything here is pure (no filesystem, process or network) and every input is untrusted tenant
 * data. Errors carry a field path and a fixed reason code and never echo a tenant-supplied value.
 * CPU, disk and lifetime are deliberately not part of the descriptor. Guest memory is the one resource
 * an app may declare (`memoryMiB`, optional), because a small app needs far less than the operator's
 * default and the host fits more apps that way. That is safe because the operator's bounds still cap it:
 * a declared value outside `[RUNTIME_MIN_MEMORY_MIB, operator maximum]` is refused at upload, the
 * hosting supervisor clamps to the operator maximum again when it starts the VM, and admission counts
 * the instance's real size. The tenant can only choose within limits the operator set.
 *
 * Why this module lives in `@manyforge/artifacts`: the descriptor is a property of the artifact format,
 * and both consumers (the server validating an upload, the future hosting package starting the workload)
 * already depend on this package, which depends on nothing. The sandbox adapter (`boxlite-runtime`) does
 * not, on purpose: it knows images, not tenants. The catalog is therefore defined once, here, and the
 * hosting package hands the resolved `imageRef` to the adapter.
 */
import { RUNTIME_DESCRIPTOR_PATH, type ArtifactEntry, type ArtifactManifest } from "./manifest";
import type { ArtifactFileInput } from "./store-common";
import type { AnyArtifactStore } from "./types";

/** Where the descriptor lives inside an artifact. The `.manyforge/` directory is never served. */
export { RUNTIME_DESCRIPTOR_PATH };
export const RUNTIME_DIRECTORY = ".manyforge";
export const RUNTIME_DESCRIPTOR_MAX_BYTES = 16 * 1024;
/** Total size cap of a dynamic artifact (a static one keeps the admission limit of the store). */
export const DYNAMIC_ARTIFACT_MAX_BYTES = 128 * 1024 * 1024;

export const RUNTIME_KINDS = ["astro-ssr", "elysia", "binary"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

export type RuntimeCatalogEntry = {
  /** Immutable image reference by digest; never a tag. */
  readonly image: string;
  /** The kinds this runtime can start; a descriptor naming any other is refused. */
  readonly kinds: readonly RuntimeKind[];
};

/**
 * Runtime aliases a descriptor may name. An alias is immutable: its image never changes (a new Bun
 * version is a new alias and a ManyForge release). `bun-1.4.5` is `oven/bun:1.4.5-alpine`, resolved on
 * 2026-12-13 and the image the BoxLite integration suite validates (`DEFAULT_IMAGE` in
 * `packages/boxlite-runtime/src/integration/support.ts`); change both together.
 *
 * `linux-x64-v1` runs a compiled Linux x86-64 server (kind `binary`). It is `gcr.io/distroless/cc-debian13:debug`,
 * resolved on 2026-12-30: glibc, libgcc_s, libstdc++, CA certificates and tzdata, plus the busybox `sleep`,
 * `mkdir`, `tar` and `rm` the sandbox adapter runs in the guest. A newer base image is a new alias.
 */
export const RUNTIME_CATALOG: Readonly<Record<string, RuntimeCatalogEntry>> = Object.freeze({
  "bun-1.4.5": Object.freeze({
    image: "oven/bun@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b",
    kinds: Object.freeze(["astro-ssr", "elysia"] as const),
  }),
  "linux-x64-v1": Object.freeze({
    image: "gcr.io/distroless/cc-debian13@sha256:83d77aa79d94f59196cd465202a399b02b8ddd3b8353153b11c07915accac78e",
    kinds: Object.freeze(["binary"] as const),
  }),
});

/**
 * Smallest guest memory (MiB) a descriptor may declare and the hosting runtime may create: what the guest kernel and the
 * guest agent need plus about 40 MiB for the app. The repository evidence does not pin the kernel-plus-agent figure
 * directly: a 128 MiB guest shows `MemTotal` 108,036 kB (about 22 MiB is reserved before userspace) and a 256 MiB guest
 * with an Elysia server (37 MiB RSS) had 159 to 178 MiB of `MemAvailable` out of 231 MiB (`docs/validation/m0-ovh-nested-kvm.md`),
 * which puts kernel plus agent plus page cache near 50 MiB. 96 MiB is that figure with a margin, the owner's stated fallback.
 * No guest below 128 MiB has been booted in the repository's evidence, so this is a documented floor, not a measured one.
 * The BoxLite adapter takes its minimum from this constant (one source of truth).
 */
export const RUNTIME_MIN_MEMORY_MIB = 96;
/** Largest guest memory any configuration may allow (the operator's per-instance ceiling is bounded by it). */
export const RUNTIME_MEMORY_CEILING_MIB = 4096;

export const DEFAULT_RUNTIME_PORT = 3000;
export const DEFAULT_HEALTH_TIMEOUT_SECONDS = 30;
export const MAX_ENV_NAMES = 64;

/** Environment variable names (descriptor `env` lists and per-project env values share these rules). */
export const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;
/**
 * Names the platform owns: the process's address and mode, and what decides which code runs and how (`PATH`, the dynamic
 * loader's `LD_*`, `NODE_OPTIONS`, and Bun's own `BUN_*` switches). A tenant that wants any of them is asking to change how
 * its own runtime starts, which the descriptor (not the environment) is for.
 */
const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set(["PORT", "HOST", "NODE_ENV", "PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS"]);
const RESERVED_ENV_PREFIXES = ["MANYFORGE_", "BUN_"] as const;

/** Why `name` cannot be an environment variable of a workload, or `undefined` when it can. */
export function envNameProblem(name: unknown): "invalid-name" | "reserved-name" | undefined {
  if (typeof name !== "string" || !ENV_NAME_PATTERN.test(name)) return "invalid-name";
  if (RESERVED_ENV_NAMES.has(name) || RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) return "reserved-name";
  return undefined;
}
/** The entry of a Bun app is a script; a `binary` entry may have any name, and its content is checked instead. */
const ENTRY_EXTENSION = /\.(?:js|mjs|cjs)$/;
const HEALTH_PATH_MAX_BYTES = 256;

export type RuntimeDescriptorReason =
  | "too-large"
  | "dynamic-artifact-too-large"
  | "not-utf8"
  | "not-json"
  | "not-an-object"
  | "unknown-key"
  | "missing"
  | "invalid"
  | "unsupported"
  | "unknown-alias"
  | "kind-mismatch"
  | "not-elf"
  | "wrong-architecture"
  | "not-executable"
  | "not-in-manifest"
  | "reserved-path"
  | "out-of-range"
  | "too-long"
  | "too-many"
  | "invalid-name"
  | "reserved-name"
  | "duplicate-name";

/**
 * `field` locates the problem (`"$"` is the whole document, `env.required[2]` an array element);
 * `reason` is a fixed code. The message is built from those two and nothing the tenant wrote.
 */
export class RuntimeDescriptorError extends Error {
  override readonly name = "RuntimeDescriptorError";
  readonly field: string;
  readonly reason: RuntimeDescriptorReason;
  constructor(field: string, reason: RuntimeDescriptorReason) {
    super(`runtime descriptor is not valid: ${field} (${reason})`);
    this.field = field;
    this.reason = reason;
  }
}

function fail(field: string, reason: RuntimeDescriptorReason): never {
  throw new RuntimeDescriptorError(field, reason);
}

/** The validated, normalized descriptor, with the catalog image resolved at validation time. */
export interface RuntimeDescriptor {
  readonly kind: RuntimeKind;
  readonly runtime: string;
  /** The catalog's immutable image for `runtime`, recorded so a later catalog change cannot alter it. */
  readonly imageRef: string;
  readonly entry: string;
  readonly port: number;
  readonly health: { readonly path: string; readonly timeoutSeconds: number };
  readonly env: { readonly required: readonly string[]; readonly optional: readonly string[] };
  /** Guest memory the app declared (MiB), or `undefined` when it did not and the operator's default applies. */
  readonly memoryMiB?: number | undefined;
}

/** The operator's bounds a descriptor is validated against. Absent means only the structural bounds apply. */
export interface RuntimeDescriptorLimits {
  /** Smallest guest memory (MiB) an app may declare: the operator's `MANYFORGE_RUNTIME_INSTANCE_MIN_MEMORY_MIB` (never below {@link RUNTIME_MIN_MEMORY_MIB}). */
  readonly minMemoryMiB: number;
  /** Largest guest memory (MiB) an app may declare: the operator's `MANYFORGE_RUNTIME_INSTANCE_MAX_MEMORY_MIB`. */
  readonly maxMemoryMiB: number;
}

type JsonRecord = Record<string, unknown>;

function plainObject(value: unknown): JsonRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null ? (value as JsonRecord) : undefined;
}

/** Throws unless every own key is in `allowed`. The offending key's name is never reported. */
function onlyKeys(record: JsonRecord, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(field, "unknown-key");
  }
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) fail(field, "invalid");
  if (value < min || value > max) fail(field, "out-of-range");
  return value;
}

function healthPath(value: unknown): string {
  const field = "health.path";
  if (typeof value !== "string") fail(field, "invalid");
  if (value.length > HEALTH_PATH_MAX_BYTES) fail(field, "too-long"); // bytes >= UTF-16 units
  // Origin-form: one leading `/` (not `//`), printable ASCII only, no query, fragment, backslash or
  // dot-dot segment. Bytes equal characters from here on.
  if (!/^\/[\x21-\x7e]*$/.test(value) || value.startsWith("//") || /[?#\\]/.test(value)) fail(field, "invalid");
  if (value.split("/").includes("..")) fail(field, "invalid");
  return value;
}

function envNames(value: unknown, field: "env.required" | "env.optional", seen: Set<string>): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(field, "invalid");
  const names: string[] = [];
  value.forEach((name: unknown, index) => {
    const where = `${field}[${index}]`;
    const problem = envNameProblem(name);
    if (problem !== undefined) fail(where, problem);
    const valid = name as string; // `envNameProblem` accepted it, so it is a string
    if (seen.has(valid)) fail(where, "duplicate-name");
    seen.add(valid);
    names.push(valid);
  });
  return names;
}

function hasEntry(manifest: Pick<ArtifactManifest, "entries">, path: string): boolean {
  return manifest.entries.some((entry) => entry.path === path);
}

/** True when the artifact carries a runtime descriptor, that is, when it is a dynamic artifact. */
export function hasRuntimeDescriptor(manifest: Pick<ArtifactManifest, "entries">): boolean {
  return hasEntry(manifest, RUNTIME_DESCRIPTOR_PATH);
}

/**
 * Parses and validates the bytes of `.manyforge/runtime.json` against `manifest` (the entry must be one
 * of its files). `limits` are the operator's bounds (the upload path passes them; re-reading a stored artifact does not, so
 * an artifact accepted under a larger maximum stays readable and the supervisor clamps it when it starts the VM).
 * Throws {@link RuntimeDescriptorError}; nothing else.
 */
export function parseRuntimeDescriptor(
  bytes: Uint8Array,
  manifest: Pick<ArtifactManifest, "entries">,
  limits?: RuntimeDescriptorLimits,
): RuntimeDescriptor {
  if (bytes.byteLength > RUNTIME_DESCRIPTOR_MAX_BYTES) fail("$", "too-large");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail("$", "not-utf8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("$", "not-json");
  }
  const root = plainObject(parsed);
  if (root === undefined) return fail("$", "not-an-object");
  onlyKeys(root, ["schema", "kind", "runtime", "entry", "port", "health", "env", "memoryMiB"], "$");

  const own = (record: JsonRecord, key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);

  const schema = own(root, "schema");
  if (schema === undefined) fail("schema", "missing");
  if (schema !== 1) fail("schema", "unsupported");

  const kind = own(root, "kind");
  if (kind === undefined) fail("kind", "missing");
  if (typeof kind !== "string" || !(RUNTIME_KINDS as readonly string[]).includes(kind)) fail("kind", "unsupported");

  const alias = own(root, "runtime");
  if (alias === undefined) fail("runtime", "missing");
  if (typeof alias !== "string" || !Object.hasOwn(RUNTIME_CATALOG, alias)) fail("runtime", "unknown-alias");
  const catalogEntry = RUNTIME_CATALOG[alias] as RuntimeCatalogEntry;
  if (!catalogEntry.kinds.includes(kind as RuntimeKind)) fail("runtime", "kind-mismatch");

  const entry = own(root, "entry");
  if (entry === undefined) fail("entry", "missing");
  if (typeof entry !== "string") fail("entry", "invalid");
  if (entry === RUNTIME_DIRECTORY || entry.startsWith(`${RUNTIME_DIRECTORY}/`)) fail("entry", "reserved-path");
  // Membership in the manifest is what rules out traversal, absolute and dot segments: a manifest path
  // is already canonical.
  if (!hasEntry(manifest, entry)) fail("entry", "not-in-manifest");
  if (kind !== "binary" && !ENTRY_EXTENSION.test(entry)) fail("entry", "invalid");

  const rawPort = own(root, "port");
  const port = rawPort === undefined ? DEFAULT_RUNTIME_PORT : integer(rawPort, "port", 1024, 65535);

  const rawHealth = own(root, "health");
  if (rawHealth === undefined) fail("health", "missing");
  const health = plainObject(rawHealth);
  if (health === undefined) return fail("health", "invalid");
  onlyKeys(health, ["path", "timeoutSeconds"], "health");
  const rawPath = own(health, "path");
  if (rawPath === undefined) fail("health.path", "missing");
  const path = healthPath(rawPath);
  const rawTimeout = own(health, "timeoutSeconds");
  const timeoutSeconds =
    rawTimeout === undefined ? DEFAULT_HEALTH_TIMEOUT_SECONDS : integer(rawTimeout, "health.timeoutSeconds", 5, 120);

  const rawEnv = own(root, "env");
  let required: readonly string[] = [];
  let optional: readonly string[] = [];
  if (rawEnv !== undefined) {
    const env = plainObject(rawEnv);
    if (env === undefined) return fail("env", "invalid");
    onlyKeys(env, ["required", "optional"], "env");
    const count = (list: unknown) => (Array.isArray(list) ? list.length : 0);
    if (count(own(env, "required")) + count(own(env, "optional")) > MAX_ENV_NAMES) fail("env", "too-many");
    const seen = new Set<string>();
    required = envNames(own(env, "required"), "env.required", seen);
    optional = envNames(own(env, "optional"), "env.optional", seen);
  }

  // The operator's bounds when known; never outside the structural ones (the guest floor and the ceiling).
  const rawMemory = own(root, "memoryMiB");
  const memoryMiB =
    rawMemory === undefined
      ? undefined
      : integer(
          rawMemory,
          "memoryMiB",
          Math.max(limits?.minMemoryMiB ?? RUNTIME_MIN_MEMORY_MIB, RUNTIME_MIN_MEMORY_MIB),
          Math.min(limits?.maxMemoryMiB ?? RUNTIME_MEMORY_CEILING_MIB, RUNTIME_MEMORY_CEILING_MIB),
        );

  return Object.freeze({
    kind: kind as RuntimeKind,
    runtime: alias,
    imageRef: catalogEntry.image,
    entry,
    port,
    health: Object.freeze({ path, timeoutSeconds }),
    env: Object.freeze({ required: Object.freeze([...required]), optional: Object.freeze([...optional]) }),
    ...(memoryMiB === undefined ? {} : { memoryMiB }),
  });
}

/** Size of an ELF64 header: all that is read of a `binary` entry. */
const ELF_HEADER_BYTES = 64;
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const ELF_CLASS_64 = 2;
const ELF_DATA_LITTLE = 1;
const ELF_MACHINE_X86_64 = 62;
const ELF_TYPE_EXEC = 2;
const ELF_TYPE_DYN = 3;

/**
 * Why a file starting with `head` (up to 64 bytes) is not a Linux x86-64 executable, or `undefined` when it looks
 * like one. A position-independent executable and a shared library are both `ET_DYN`; only the entry point tells
 * them apart here, so a library built with one (glibc's own libc.so.6) is accepted and fails the health gate instead.
 */
function elfProblem(head: Uint8Array): "not-elf" | "wrong-architecture" | "not-executable" | undefined {
  if (head.byteLength < 20 || ELF_MAGIC.some((byte, index) => head[index] !== byte)) return "not-elf";
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (head[4] !== ELF_CLASS_64 || head[5] !== ELF_DATA_LITTLE || view.getUint16(18, true) !== ELF_MACHINE_X86_64) {
    return "wrong-architecture";
  }
  if (head.byteLength < ELF_HEADER_BYTES) return "not-elf";
  const type = view.getUint16(16, true);
  if ((type !== ELF_TYPE_EXEC && type !== ELF_TYPE_DYN) || view.getBigUint64(24, true) === 0n) return "not-executable";
  return undefined;
}

export interface RuntimeDescriptorGuard {
  /** The same files, with the descriptor validated as it streams. Pass this to `store.commit`. */
  readonly files: AsyncIterable<ArtifactFileInput>;
  /** The validated descriptor once the descriptor file has been consumed; `undefined` for a static artifact. */
  readonly descriptor: () => RuntimeDescriptor | undefined;
}

/**
 * Wraps the file input of an upload so that an invalid descriptor (or a `binary` entry that is not a Linux
 * x86-64 executable) fails the commit before the input ends and therefore before anything is published. Cheap checks that need only the manifest (descriptor size,
 * the 128 MiB cap of a dynamic artifact) throw here, before a byte is read. A static artifact (no
 * descriptor entry) passes through unchanged. Throws {@link RuntimeDescriptorError}.
 */
export function guardRuntimeDescriptor(
  manifest: ArtifactManifest,
  files: Iterable<ArtifactFileInput> | AsyncIterable<ArtifactFileInput>,
  limits?: RuntimeDescriptorLimits,
): RuntimeDescriptorGuard {
  const entry: ArtifactEntry | undefined = manifest.entries.find((candidate) => candidate.path === RUNTIME_DESCRIPTOR_PATH);
  let validated: RuntimeDescriptor | undefined;
  if (entry === undefined) {
    return { files: passthrough(files), descriptor: () => undefined };
  }
  if (entry.size > RUNTIME_DESCRIPTOR_MAX_BYTES) fail("$", "too-large");
  if (manifest.totalBytes > DYNAMIC_ARTIFACT_MAX_BYTES) fail("$", "dynamic-artifact-too-large");

  // The first bytes of each file seen before the descriptor (any of them may turn out to be a binary entry):
  // at most 64 bytes per manifest entry.
  const heads = new Map<string, Uint8Array>();

  /** Checks the binary entry as soon as both the descriptor and its first bytes have been seen, in either order. */
  function checkBinaryEntry(): void {
    if (validated?.kind !== "binary") return;
    const head = heads.get(validated.entry);
    if (head === undefined) return;
    const problem = elfProblem(head);
    if (problem !== undefined) fail("entry", problem);
  }

  async function* sniff(path: string, source: ArtifactFileInput["chunks"]): AsyncGenerator<Uint8Array> {
    const head = new Uint8Array(ELF_HEADER_BYTES);
    let length = 0;
    for await (const chunk of source) {
      if (length < ELF_HEADER_BYTES && chunk instanceof Uint8Array) {
        // Copied before the consumer sees the chunk: the producer may reuse its buffer.
        const part = chunk.subarray(0, ELF_HEADER_BYTES - length);
        head.set(part, length);
        length += part.byteLength;
      }
      yield chunk;
    }
    heads.set(path, head.subarray(0, length));
    checkBinaryEntry();
  }

  async function* guarded(): AsyncGenerator<ArtifactFileInput> {
    for await (const file of files) {
      if (file.path !== RUNTIME_DESCRIPTOR_PATH) {
        const mayBeBinaryEntry = validated === undefined || (validated.kind === "binary" && validated.entry === file.path);
        yield mayBeBinaryEntry ? { path: file.path, chunks: sniff(file.path, file.chunks) } : file;
        continue;
      }
      const source = file.chunks;
      async function* inspect(): AsyncGenerator<Uint8Array> {
        const collected: Uint8Array[] = [];
        let length = 0;
        for await (const chunk of source) {
          length += chunk.byteLength;
          if (length > RUNTIME_DESCRIPTOR_MAX_BYTES) fail("$", "too-large");
          collected.push(chunk);
          yield chunk;
        }
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of collected) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        // Throwing here, at the end of this file's chunks, aborts the commit while later files are
        // still unread. Content the store later finds differs from the manifest is its error to report.
        validated = parseRuntimeDescriptor(bytes, manifest, limits);
        checkBinaryEntry();
      }
      yield { path: file.path, chunks: inspect() };
    }
  }
  return { files: guarded(), descriptor: () => validated };
}

async function* passthrough(
  files: Iterable<ArtifactFileInput> | AsyncIterable<ArtifactFileInput>,
): AsyncGenerator<ArtifactFileInput> {
  yield* files;
}

/**
 * Re-parses the descriptor of a stored artifact: `undefined` for an unknown or static artifact. Throws
 * {@link RuntimeDescriptorError} if the stored descriptor is no longer valid (for example the catalog
 * dropped its alias) and the store's own errors if the artifact cannot be read.
 */
export async function readRuntimeDescriptor(
  artifacts: Pick<AnyArtifactStore, "lookup" | "open">,
  projectId: string,
  digest: string,
): Promise<RuntimeDescriptor | undefined> {
  const artifact = await artifacts.lookup(projectId, digest);
  if (artifact === undefined) return undefined;
  const entry = artifact.manifest.entries.find((candidate) => candidate.path === RUNTIME_DESCRIPTOR_PATH);
  if (entry === undefined) return undefined;
  if (entry.size > RUNTIME_DESCRIPTOR_MAX_BYTES) fail("$", "too-large");
  const file = await artifacts.open(artifact, entry);
  const bytes = new Uint8Array(await (await file.body()).arrayBuffer());
  return parseRuntimeDescriptor(bytes, artifact.manifest);
}

/**
 * The derived runtime row of `(projectId, digest)`, rebuilt from the artifact when it is missing (for
 * example after restoring the database while the artifact is still in the bucket). The artifact, not the
 * row, is the source of truth. `undefined` when the artifact is unknown or static.
 */
export async function ensureArtifactRuntime<R extends RuntimeDescriptor>(
  deps: {
    readonly artifacts: Pick<AnyArtifactStore, "lookup" | "open">;
    readonly runtimes: {
      get(projectId: string, digest: string): R | undefined;
      record(projectId: string, digest: string, descriptor: RuntimeDescriptor): R;
    };
  },
  projectId: string,
  digest: string,
): Promise<R | undefined> {
  const existing = deps.runtimes.get(projectId, digest);
  if (existing !== undefined) return existing;
  const descriptor = await readRuntimeDescriptor(deps.artifacts, projectId, digest);
  return descriptor === undefined ? undefined : deps.runtimes.record(projectId, digest, descriptor);
}
