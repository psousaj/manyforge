import {
  SandboxError,
  type PrivateEndpoint,
  type SandboxCreateSpec,
  type SandboxId,
  type SandboxInfo,
  type SandboxListFilter,
  type ServeRequest,
} from "@manyforge/sandbox";
import type { HostProbe } from "../admission";
import type { HealthProbe } from "../health";
import { createRuntimeHooks, type DeliverFile, type HostingRuntime, type RuntimeHooks } from "../types";

export type FakeWorldOptions = {
  /** Host `MemAvailable` in MiB. Default 2000. */
  readonly memAvailableMiB?: number;
  readonly freeDiskBytes?: number;
};

type Sandbox = {
  id: SandboxId;
  spec: SandboxCreateSpec;
  state: "created" | "running" | "stopped";
  files: string[];
  served: { request: ServeRequest; port: number; alive: boolean; endpoint: PrivateEndpoint } | undefined;
  /** What the guest's health endpoint answers (undefined = connection refused). */
  health: number | undefined | "default";
  /** The adapter's lifetime stop has happened: the VM is halted and `start`/`serve` are refused for good. */
  expired: boolean;
};

/**
 * A fake sandbox runtime, health prober and host probe, with failure injection (tests only). The behaviour of the
 * workload is scripted: `serveScript` is consumed one entry per `serve` call (default `ok`), `crash` ends a served
 * process like the adapter's exit hook would, and `setHealth` decides what the guest's health endpoint answers.
 */
export class FakeWorld {
  readonly hooks: RuntimeHooks = createRuntimeHooks();
  readonly sandboxes = new Map<SandboxId, Sandbox>();
  readonly created: SandboxCreateSpec[] = [];
  readonly destroyed: SandboxId[] = [];
  readonly deliveries: Array<{ id: SandboxId; paths: string[] }> = [];
  readonly serveCalls: Array<{ id: SandboxId; request: ServeRequest; at: number }> = [];
  /** Set by the harness: the fake clock, so calls can be timed. */
  now: () => number = () => 0;
  readonly probes: Array<{ port: number; path: string; host: string }> = [];
  /** One entry per `serve` call: `ok`, `exit:<code>` (the process dies before it is ready) or `timeout`. */
  serveScript: string[] = [];
  /** Simulates process identities captured by adapter startup reconciliation. */
  startupSurvivorsRemain = false;
  /** When set, `create` rejects with this code. */
  failCreate: "capacity_exhausted" | "unavailable_runtime" | undefined;
  /** One-shot create refusal, used to model capacity that becomes available on a later reconciliation pass. */
  failNextCreate: "capacity_exhausted" | "unavailable_runtime" | undefined;
  failDestroy = false;
  beforeDestroy: ((id: SandboxId) => Promise<void>) | undefined;
  failDeliver = false;
  /** Called after `serve` succeeded, with the new process (lets a test make it healthy or sick). */
  onServed: ((id: SandboxId) => void) | undefined;
  afterProbe: (() => void) | undefined;
  /** Async barriers for deterministic lock-order and credential-race tests. */
  beforeCreate: ((spec: SandboxCreateSpec) => Promise<void>) | undefined;
  beforeServe: ((id: SandboxId, request: ServeRequest) => Promise<void>) | undefined;
  /**
   * Schedules the adapter's lifetime stop (`maxLifetimeSeconds` after `create`) on the test's clock; the harness sets it.
   * Without it a sandbox lives forever. At the deadline the VM halts (a served process ends with exit code 137) and,
   * like the real adapter, `start` and `serve` are refused afterwards.
   */
  timer: ((ms: number, fn: () => void) => () => void) | undefined;
  hostMemAvailableMiB: number;
  hostFreeDiskBytes: number;
  cgroupHeadroomMiB: number | undefined;
  #nextId = 1;
  #nextPort = 41000;
  /** Health answers by default: 200 for a live process. */
  defaultHealth: number | undefined = 200;
  /** Answers consumed one per probe before the per-sandbox or default answer applies (a flapping endpoint). */
  healthScript: Array<number | undefined> = [];

  constructor(options: FakeWorldOptions = {}) {
    this.hostMemAvailableMiB = options.memAvailableMiB ?? 2000;
    this.hostFreeDiskBytes = options.freeDiskBytes ?? 50 * 1024 ** 3;
  }

  readonly runtime: HostingRuntime = {
    recheckStartupCleanup: async () => !this.startupSurvivorsRemain,
    create: async (spec: SandboxCreateSpec): Promise<SandboxInfo> => {
      await this.beforeCreate?.(spec);
      if (this.failCreate !== undefined) throw new SandboxError({ code: this.failCreate });
      if (this.failNextCreate !== undefined) {
        const code = this.failNextCreate;
        this.failNextCreate = undefined;
        throw new SandboxError({ code });
      }
      const id = `sbx_${this.#nextId++}`;
      this.created.push(spec);
      const sandbox: Sandbox = { id, spec, state: "created", files: [], served: undefined, health: "default", expired: false };
      this.sandboxes.set(id, sandbox);
      this.timer?.(spec.resources.maxLifetimeSeconds * 1000, () => {
        if (this.sandboxes.get(id) !== sandbox) return;
        sandbox.expired = true;
        sandbox.state = "stopped";
        if (sandbox.served?.alive === true) this.#die(sandbox, 137);
      });
      return this.#info(id);
    },
    start: async (id) => {
      const sandbox = this.#require(id);
      if (sandbox.expired) throw new SandboxError({ code: "timeout" });
      sandbox.state = "running";
      return this.#info(id);
    },
    stop: async (id) => {
      const sandbox = this.#require(id);
      sandbox.state = "stopped";
      if (sandbox.served?.alive === true) this.#die(sandbox, 137);
      return this.#info(id);
    },
    destroy: async (id) => {
      await this.beforeDestroy?.(id);
      if (this.failDestroy) throw new SandboxError({ code: "unavailable_runtime" });
      const sandbox = this.sandboxes.get(id);
      if (sandbox === undefined) return;
      if (sandbox.served?.alive === true) this.#die(sandbox, 137);
      this.sandboxes.delete(id);
      this.destroyed.push(id);
    },
    list: async (filter?: SandboxListFilter) => {
      return [...this.sandboxes.keys()]
        .map((id) => this.#info(id))
        .filter((info) => filter?.purpose === undefined || info.spec.purpose === filter.purpose);
    },
    serve: async (id, request) => {
      await this.beforeServe?.(id, request);
      const sandbox = this.#require(id);
      if (sandbox.expired) throw new SandboxError({ code: "timeout" });
      this.serveCalls.push({ id, request, at: this.now() });
      const step = this.serveScript.shift() ?? "ok";
      if (step === "timeout") throw new SandboxError({ code: "timeout" });
      if (step.startsWith("exit:")) {
        const code = Number(step.slice(5));
        // The adapter also fires the exit hook for a process that dies before readiness.
        this.hooks.onServeExit(id, request.port, code);
        throw new SandboxError({ code: "workload_exited", exitCode: code });
      }
      const endpoint = { host: "127.0.0.1" as const, port: this.#nextPort++ };
      sandbox.served = { request, port: request.port, alive: true, endpoint };
      this.onServed?.(id);
      return endpoint;
    },
    deliverArtifact: async (id, files: readonly DeliverFile[]) => {
      const sandbox = this.#require(id);
      if (this.failDeliver) throw new Error("delivery failed");
      // Read every file like the adapter does, so the store's verified reads are exercised.
      for (const file of files) {
        const content = await file.open();
        for await (const _chunk of content as AsyncIterable<Uint8Array>) void _chunk;
      }
      sandbox.files = files.map((file) => file.path);
      this.deliveries.push({ id, paths: sandbox.files });
      return {};
    },
  };

  readonly probe: HealthProbe = async (target, request) => {
    this.probes.push({ port: target.port, path: request.path, host: request.hostHeader });
    for (const sandbox of this.sandboxes.values()) {
      if (sandbox.served?.alive === true && sandbox.served.endpoint.port === target.port) {
        const result = this.healthScript.length > 0
          ? this.healthScript.shift()
          : sandbox.health === "default" ? this.defaultHealth : sandbox.health;
        this.afterProbe?.();
        return result;
      }
    }
    this.afterProbe?.();
    return undefined;
  };

  readonly host: HostProbe = {
    memAvailableMiB: () => this.hostMemAvailableMiB,
    cgroupHeadroomMiB: () => this.cgroupHeadroomMiB,
    freeDiskBytes: () => this.hostFreeDiskBytes,
  };

  #require(id: SandboxId): Sandbox {
    const sandbox = this.sandboxes.get(id);
    if (sandbox === undefined) throw new SandboxError({ code: "not_found" });
    return sandbox;
  }

  #info(id: SandboxId): SandboxInfo {
    const sandbox = this.#require(id);
    return { id, state: sandbox.state, spec: sandbox.spec, endpoints: [] };
  }

  #die(sandbox: Sandbox, code: number): void {
    if (sandbox.served === undefined) return;
    sandbox.served.alive = false;
    this.hooks.onServeExit(sandbox.id, sandbox.served.port, code);
  }

  /** Ends the served process of a sandbox like a crash (the adapter's exit hook fires). */
  crash(id: SandboxId, code = 1): void {
    this.#die(this.#require(id), code);
  }

  /** What the guest's health endpoint answers from now on (`undefined`: connection refused). */
  setHealth(id: SandboxId, status: number | undefined): void {
    this.#require(id).health = status;
  }

  /** Output of the workload, as the adapter's hook would deliver it. */
  emit(id: SandboxId, stream: "stdout" | "stderr", text: string): void {
    const sandbox = this.#require(id);
    this.hooks.onServeOutput(id, sandbox.served?.port ?? 0, stream, text);
  }

  /** Live sandboxes whose process is running. */
  get running(): Sandbox[] {
    return [...this.sandboxes.values()].filter((sandbox) => sandbox.served?.alive === true);
  }

  /** The sandbox serving a given owner deployment id (`rin_...`). */
  byOwner(instanceId: string): Sandbox | undefined {
    return [...this.sandboxes.values()].find((sandbox) => sandbox.spec.owner.deploymentId === instanceId);
  }
}
