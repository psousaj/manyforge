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
  PreviewIntentStore,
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
import type { HostingRuntime } from "../types";

const enc = new TextEncoder();
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

export type TestDescriptor = {
  readonly kind?: "astro-ssr" | "elysia";
  readonly entry?: string;
  readonly health?: { readonly path: string; readonly timeoutSeconds?: number };
  readonly env?: { readonly required?: readonly string[]; readonly optional?: readonly string[] };
  readonly port?: number;
};

export type Harness = {
  readonly storage: Storage;
  readonly clock: FakeClock;
  readonly world: FakeWorld;
  /** An in-memory artifact store (no real I/O, so everything settles in microtasks under the fake clock). */
  readonly artifacts: Pick<AnyArtifactStore, "lookup" | "open">;
  readonly releases: ReleaseStore;
  readonly previews: PreviewStore;
  readonly previewIntents: PreviewIntentStore;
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
    readonly startupCleanupUnknown?: boolean;
    readonly startupCleanupBlockedScopes?: readonly string[];
    /** Test-only adapter injection for cross-layer startup cleanup regressions. */
    readonly runtime?: HostingRuntime;
    readonly afterCleanupPump?: () => Promise<void>;
    readonly onEvent?: (event: { event: string; instanceId?: string; projectId?: string }) => void;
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
  const previewIntents = new PreviewIntentStore(storage.db, { clock: clockFn });
  const env = new ProjectEnvStore(storage.db, createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO }), { clock: clockFn });
  const instances = new RuntimeInstanceStore(storage.db, { clock: clockFn });
  const rollouts = new RolloutStore(storage.db, { clock: clockFn });
  const runtimes = new ArtifactRuntimeStore(storage.db, { clock: clockFn });
  const projectRuntime = new ProjectRuntimeStore(storage.db, { clock: clockFn });
  world.now = clockFn;
  world.timer = (ms, fn) => clock.timer(ms, fn);
  let config = hostingConfig({ logDir: join(dir, "runtime", "logs"), ...options.config });
  const events: Harness["events"] = [];
  let projectCounter = 0;
  let idCounter = 0;

  function build(): Supervisor {
    return createSupervisor({
      runtime: options.runtime ?? world.runtime,
      hooks: world.hooks,
      artifacts,
      runtimes,
      instances,
      rollouts,
      releases,
      previews,
      previewIntents,
      env,
      projectRuntime,
      config,
      clock,
      probe: world.probe,
      host: world.host,
      ...(options.startupCleanupUnknown === true ? { startupCleanupUnknown: true } : {}),
      ...(options.startupCleanupBlockedScopes !== undefined
        ? { startupCleanupBlockedScopes: options.startupCleanupBlockedScopes }
        : {}),
      ...(options.managed !== undefined ? { managed: options.managed } : {}),
      ...(options.afterCleanupPump !== undefined ? { afterCleanupPump: options.afterCleanupPump } : {}),
      ...(options.hosts === false ? {} : { hosts: { site: (id: string) => `${id}.sites.test`, preview: (id: string) => `${id}.previews.test` } }),
      newId: (prefix) => `${prefix}_${(++idCounter).toString(16).padStart(6, "0")}`,
       onEvent: (event) => {
         events.push(event);
         options.onEvent?.(event);
       },
    });
  }

  const h: Harness = {
    storage,
    clock,
    world,
    artifacts,
    releases,
    previews,
    previewIntents,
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
      const body = {
        schema: 1,
        kind: descriptor.kind ?? "elysia",
        runtime: "bun-1.4.5",
        entry: descriptor.entry ?? "server/entry.mjs",
        ...(descriptor.port !== undefined ? { port: descriptor.port } : {}),
        health: { path: descriptor.health?.path ?? "/healthz", ...(descriptor.health?.timeoutSeconds !== undefined ? { timeoutSeconds: descriptor.health.timeoutSeconds } : {}) },
        env: { required: descriptor.env?.required ?? [], optional: descriptor.env?.optional ?? [] },
      };
      return commit(projectId, {
        [descriptor.entry ?? "server/entry.mjs"]: `export default "${marker}";`,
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
