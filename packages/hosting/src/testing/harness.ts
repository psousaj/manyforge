import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ARTIFACT_LIMITS,
  guardRuntimeDescriptor,
  parseArtifactManifest,
  type AnyArtifactStore,
  type ArtifactDescriptor,
  type ArtifactEntry,
} from "@manyforge/artifacts";
import { createSecretBox } from "@manyforge/secrets";
import {
  ArtifactRuntimeStore,
  ENV_HKDF_INFO,
  PreviewStore,
  ProjectEnvStore,
  ProjectRuntimeStore,
  ReleaseStore,
  RolloutStore,
  RuntimeInstanceStore,
  openStorage,
  type Storage,
} from "@manyforge/storage";
import { FakeClock } from "./fake-clock";
import { FakeWorld, type FakeWorldOptions } from "./fake-world";
import { hostingConfig, type HostingConfig } from "../config";
import { createSupervisor, type Supervisor } from "../supervisor";
import type { ManagedEnvSource } from "../managed-env";

const enc = new TextEncoder();

/** Enough of an ELF64 x86-64 executable for the upload check (all ASCII, so it survives the text encoding). */
export const elfStub = (marker: string): string => `\x7fELF\x02\x01\x01${"\0".repeat(9)}\x02\0\x3e\0\x01\0\0\0\0\x10\x40\0${"\0".repeat(36)}${marker}`;
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

export type TestDescriptor = {
  /** `binary` makes a `linux-x64-v1` app whose entry (default `server`) is an ELF stub. */
  readonly kind?: "astro-ssr" | "elysia" | "binary";
  readonly entry?: string;
  readonly health?: { readonly path: string; readonly timeoutSeconds?: number };
  readonly env?: { readonly required?: readonly string[]; readonly optional?: readonly string[] };
  readonly port?: number;
  /** The guest memory the app declares (MiB). Validated against the structural bounds only: the operator's are the supervisor's to apply. */
  readonly memoryMiB?: number;
};

export type Harness = {
  readonly storage: Storage;
  readonly clock: FakeClock;
  readonly world: FakeWorld;
  /** An in-memory artifact store (no real I/O, so everything settles in microtasks under the fake clock). */
  readonly artifacts: Pick<AnyArtifactStore, "lookup" | "open">;
  readonly releases: ReleaseStore;
  readonly previews: PreviewStore;
  readonly env: ProjectEnvStore;
  readonly instances: RuntimeInstanceStore;
  readonly rollouts: RolloutStore;
  readonly runtimes: ArtifactRuntimeStore;
  readonly projectRuntime: ProjectRuntimeStore;
  config: HostingConfig;
  readonly dir: string;
  readonly events: Array<{ event: string; instanceId?: string; detail?: string | number }>;
  supervisor: Supervisor;
  /** A supervisor over the same database and store but a fresh fake runtime hooks object: a controller restart. */
  restart(overrides?: Partial<HostingConfig>): Supervisor;
  project(): string;
  /** Stores a dynamic artifact (descriptor included) and returns its digest. Different `marker`s give different digests. */
  dynamicArtifact(projectId: string, marker: string, descriptor?: TestDescriptor): Promise<string>;
  staticArtifact(projectId: string, marker: string): Promise<string>;
  /** Records a preview of the digest (what makes it publishable) without starting anything. */
  approve(projectId: string, digest: string, ttlMs?: number, slug?: string): { previewId: string; expiresAt: number };
  cleanup(): Promise<void>;
};

export async function harness(
  options: {
    readonly config?: Partial<HostingConfig>;
    readonly world?: FakeWorldOptions;
    readonly hosts?: boolean;
    /** The platform-managed variables (the app database's `DATABASE_URL`); absent means none. */
    readonly managed?: ManagedEnvSource;
  } = {},
): Promise<Harness> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-hosting-")));
  const storage = openStorage(":memory:");
  const clock = new FakeClock();
  const clockFn = () => clock.now();
  const world = new FakeWorld(options.world);
  const stored = new Map<string, { descriptor: ArtifactDescriptor; bytes: Map<string, Uint8Array> }>();
  const artifacts: Harness["artifacts"] = {
    lookup: async (projectId, digest) => {
      const entry = stored.get(`${projectId}/${digest}`);
      return entry?.descriptor;
    },
    open: async (descriptor, entry: ArtifactEntry) => {
      const bytes = stored.get(`${descriptor.projectId}/${descriptor.digest}`)?.bytes.get(entry.path);
      if (bytes === undefined) throw new Error("no such file");
      return { body: async () => new Blob([bytes]) };
    },
  };
  const releases = new ReleaseStore(storage.db, { clock: clockFn });
  const previews = new PreviewStore(storage.db, { clock: clockFn });
  const env = new ProjectEnvStore(storage.db, createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO }), { clock: clockFn });
  const instances = new RuntimeInstanceStore(storage.db, { clock: clockFn });
  const rollouts = new RolloutStore(storage.db, { clock: clockFn });
  const runtimes = new ArtifactRuntimeStore(storage.db, { clock: clockFn });
  const projectRuntime = new ProjectRuntimeStore(storage.db, { clock: clockFn });
  world.now = clockFn;
  world.timer = (ms, fn) => clock.timer(ms, fn);
  // The tests keep the old two-instance cap unless a test sets another (or `undefined`); the product default is no cap.
  let config = hostingConfig({ logDir: join(dir, "runtime", "logs"), maxInstances: 2, ...options.config });
  const events: Harness["events"] = [];
  let projectCounter = 0;
  let idCounter = 0;

  function build(): Supervisor {
    return createSupervisor({
      runtime: world.runtime,
      hooks: world.hooks,
      artifacts,
      runtimes,
      instances,
      rollouts,
      releases,
      previews,
      env,
      projectRuntime,
      config,
      clock,
      probe: world.probe,
      host: world.host,
      ...(options.managed !== undefined ? { managed: options.managed } : {}),
      ...(options.hosts === false ? {} : { hosts: { site: (id: string) => `${id}.sites.test`, preview: (id: string) => `${id}.previews.test` } }),
      newId: (prefix) => `${prefix}_${(++idCounter).toString(16).padStart(6, "0")}`,
      onEvent: (event) => events.push(event),
    });
  }

  const h: Harness = {
    storage,
    clock,
    world,
    artifacts,
    releases,
    previews,
    env,
    instances,
    rollouts,
    runtimes,
    projectRuntime,
    config,
    dir,
    events,
    supervisor: build(),
    restart(overrides) {
      config = hostingConfig({ ...config, ...overrides });
      h.config = config;
      h.supervisor = build();
      return h.supervisor;
    },
    project() {
      const id = `prj_${(++projectCounter).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
      storage.sqlite.exec(`INSERT INTO projects (id, created_at) VALUES ('${id}', 'x')`);
      return id;
    },
    async dynamicArtifact(projectId, marker, descriptor = {}) {
      const binary = descriptor.kind === "binary";
      const entry = descriptor.entry ?? (binary ? "server" : "server/entry.mjs");
      const body = {
        schema: 1,
        kind: descriptor.kind ?? "elysia",
        runtime: binary ? "linux-x64-v1" : "bun-1.4.5",
        entry,
        ...(descriptor.port !== undefined ? { port: descriptor.port } : {}),
        health: { path: descriptor.health?.path ?? "/healthz", ...(descriptor.health?.timeoutSeconds !== undefined ? { timeoutSeconds: descriptor.health.timeoutSeconds } : {}) },
        env: { required: descriptor.env?.required ?? [], optional: descriptor.env?.optional ?? [] },
        ...(descriptor.memoryMiB !== undefined ? { memoryMiB: descriptor.memoryMiB } : {}),
      };
      return commit(projectId, {
        [entry]: binary ? elfStub(marker) : `export default "${marker}";`,
        "client/index.html": `<h1>${marker}</h1>`,
        ".manyforge/runtime.json": JSON.stringify(body),
      });
    },
    staticArtifact(projectId, marker) {
      return commit(projectId, { "index.html": `<h1>${marker}</h1>` });
    },
    approve(projectId, digest, ttlMs = 60 * 60 * 1000, slug) {
      const created = previews.create({ projectId, digest, ttlMs, ...(slug !== undefined ? { slug } : {}) });
      if (!created.ok) throw new Error("could not create the preview");
      return { previewId: created.previewId, expiresAt: created.expiresAt };
    },
    async cleanup() {
      // `close` waits for work that may be sleeping on the fake clock, so drive time while it finishes.
      await clock.until(h.supervisor.close(), { maxMs: 10 * 60 * 1000 });
      storage.close();
      await rm(dir, { recursive: true, force: true });
    },
  };

  async function commit(projectId: string, files: Record<string, string>): Promise<string> {
    const entries = Object.entries(files)
      .map(([path, text]) => ({ path, size: enc.encode(text).byteLength, sha256: sha(text) }))
      .sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
    const manifest = parseArtifactManifest({ version: 1, entries }, DEFAULT_ARTIFACT_LIMITS);
    const guard = guardRuntimeDescriptor(
      manifest,
      entries.map((entry) => ({ path: entry.path, chunks: [enc.encode(files[entry.path] as string)] })),
    );
    for await (const file of guard.files) for await (const _chunk of file.chunks) void _chunk; // validates the descriptor
    const descriptor = guard.descriptor();
    if (descriptor !== undefined) runtimes.record(projectId, manifest.digest, descriptor);
    stored.set(`${projectId}/${manifest.digest}`, {
      descriptor: { projectId, digest: manifest.digest, manifest },
      bytes: new Map(Object.entries(files).map(([path, text]) => [path, enc.encode(text)])),
    });
    return manifest.digest;
  }

  return h;
}
