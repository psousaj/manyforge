/**
 * TEST DOUBLE ONLY. An in-memory stand-in for the BoxLite SDK so the adapter's policy, state handling and
 * error mapping can be unit tested without KVM. It proves nothing about isolation or about the real SDK:
 * that is what the opt-in KVM suite (`bun run test:boxlite`) is for. Never import this from production code.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  BoxliteBox,
  BoxliteBoxInfo,
  BoxliteBoxOptions,
  BoxliteCopyOptions,
  BoxliteExecStream,
  BoxliteExecution,
  BoxliteRuntime,
  BoxliteSdk,
} from "../sdk";

export class FakeBoxliteError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type ExecScript = {
  readonly stdout?: readonly string[];
  readonly stderr?: readonly string[];
  readonly exitCode?: number;
  /** Never finishes on its own; only `kill()` ends it (exit code -9). */
  readonly hang?: boolean;
  readonly throws?: Error;
  /** `wait()` rejects, like an SDK that lost the VM. */
  readonly waitThrows?: Error;
  /** The streams never close (a grandchild holding the pipe): `next()` stays pending after the chunks. */
  readonly stuckStreams?: boolean;
};

export type FakeBox = {
  id: string;
  name: string;
  options: BoxliteBoxOptions;
  status: "configured" | "running" | "stopped";
  pid: number | undefined;
  hostPorts: Map<number, number>;
  guestFiles: Map<string, Buffer | "dir">;
  execs: Array<{ argv: string[]; env: Array<[string, string]> | null; cwd: string | null; timeoutSecs: number | null }>;
};

type Operation = "create" | "start" | "stop" | "remove" | "exec" | "copyIn" | "copyOut" | "info" | "listInfo";

export class FakeBoxlite {
  readonly boxes = new Map<string, FakeBox>();
  readonly failures = new Map<Operation, Error>();
  /** Persistent faults for exercising repeated cleanup/recheck passes. */
  readonly persistentFailures = new Map<Operation, Error>();
  readonly createCalls: BoxliteBoxOptions[] = [];
  execHandler: (argv: string[]) => ExecScript = () => ({ exitCode: 0 });
  createDelayMs = 0;
  /** What published ports claim to be bound to; the adapter must refuse anything but loopback. */
  publishedHostIp = "127.0.0.1";
  /** Host ports are handed out from here, like BoxLite's automatic assignment. */
  nextHostPort = 41000;
  private counter = 0;
  readonly shutdowns: number[] = [];
  createGate: Promise<void> | undefined;
  onCreateStart: (() => void) | undefined;
  onRemove: ((idOrName: string) => void) | undefined;
  closes = 0;
  /** How many times a handle was fetched with `get`; the adapter must not re-fetch per operation. */
  getCalls = 0;

  private maybeFail(operation: Operation): void {
    const error = this.persistentFailures.get(operation) ?? this.failures.get(operation);
    if (error) {
      if (!this.persistentFailures.has(operation)) this.failures.delete(operation);
      throw error;
    }
  }

  private infoOf(box: FakeBox): BoxliteBoxInfo {
    return {
      id: box.id,
      name: box.name,
      state: { status: box.status, running: box.status === "running", ...(box.pid === undefined ? {} : { pid: box.pid }) },
      network: {
        publishedPorts:
          box.status === "running"
            ? [...box.hostPorts].map(([guestPort, hostPort]) => ({ guestPort, hostPort, hostIp: this.publishedHostIp, protocol: "tcp" }))
            : [],
      },
    };
  }

  private boxHandle(box: FakeBox): BoxliteBox {
    const owner = this;
    // Mirrors BoxLite 0.16.4: stop() invalidates the handle, `runtime.get()` returns a new one.
    let invalidated = false;
    const alive = (): void => {
      if (invalidated) {
        throw new FakeBoxliteError("stopped", "stopped: Handle invalidated after stop(). Use runtime.get() to get a new handle.");
      }
    };
    return {
      id: box.id,
      async info() {
        alive();
        owner.maybeFail("info");
        return owner.infoOf(box);
      },
      async start() {
        alive();
        owner.maybeFail("start");
        box.status = "running";
        box.pid = 4_000_000 + owner.counter; // not a real pid: nothing in /proc will match
      },
      async stop() {
        alive();
        owner.maybeFail("stop");
        box.status = "stopped";
        invalidated = true;
      },
      async exec(command, args, env, _tty, _user, timeoutSecs, workingDir) {
        alive();
        owner.maybeFail("exec");
        const argv = [command, ...(args ?? [])];
        box.execs.push({ argv, env, cwd: workingDir, timeoutSecs });
        const script = owner.execHandler(argv);
        if (script.throws) throw script.throws;
        return owner.execution(script);
      },
      async copyIn(hostPath: string, dest: string, _options?: BoxliteCopyOptions | null) {
        alive();
        owner.maybeFail("copyIn");
        box.guestFiles.set(dest, readFileSync(hostPath));
      },
      async copyOut(src: string, hostDest: string, _options?: BoxliteCopyOptions | null) {
        alive();
        owner.maybeFail("copyOut");
        const file = box.guestFiles.get(src);
        if (file === undefined) throw new FakeBoxliteError("not_found", "not found: source path does not exist");
        if (file === "dir") mkdirSync(hostDest);
        else {
          mkdirSync(dirname(hostDest), { recursive: true });
          writeFileSync(hostDest, file);
        }
      },
    };
  }

  private execution(script: ExecScript): BoxliteExecution {
    let killed = false;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = (chunks: readonly string[] | undefined): BoxliteExecStream => {
      const queue = [...(chunks ?? [])];
      return {
        async next() {
          if (queue.length > 0) return queue.shift() as string;
          if (script.stuckStreams) await new Promise<never>(() => undefined);
          if (script.hang) await gate;
          return null;
        },
      };
    };
    return {
      stdout: async () => stream(script.stdout),
      stderr: async () => stream(script.stderr),
      wait: async () => {
        if (script.waitThrows) throw script.waitThrows;
        if (script.hang) await gate;
        return { exitCode: killed ? -9 : (script.exitCode ?? 0) };
      },
      kill: async () => {
        killed = true;
        release?.();
      },
    };
  }

  runtime(): BoxliteRuntime {
    const owner = this;
    return {
      async create(options, name) {
        owner.maybeFail("create");
        owner.createCalls.push(options);
        owner.onCreateStart?.();
        if (owner.createGate !== undefined) await owner.createGate;
        if (owner.createDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, owner.createDelayMs));
        if ([...owner.boxes.values()].some((box) => box.name === name)) {
          throw new FakeBoxliteError("already_exists", `already exists: box with name '${name}'`);
        }
        owner.counter += 1;
        const hostPorts = new Map<number, number>();
        for (const port of options.ports ?? []) hostPorts.set(port.guestPort, owner.nextHostPort++);
        const box: FakeBox = {
          id: `Box${String(owner.counter).padStart(9, "0")}`,
          name,
          options,
          status: "configured",
          pid: undefined,
          hostPorts,
          guestFiles: new Map(),
          execs: [],
        };
        owner.boxes.set(box.id, box);
        return owner.boxHandle(box);
      },
      async get(idOrName) {
        owner.getCalls += 1;
        const box = owner.find(idOrName);
        return box ? owner.boxHandle(box) : null;
      },
      async getInfo(idOrName) {
        const box = owner.find(idOrName);
        return box ? owner.infoOf(box) : null;
      },
      async listInfo() {
        owner.maybeFail("listInfo");
        return [...owner.boxes.values()].map((box) => owner.infoOf(box));
      },
      async remove(idOrName) {
        owner.onRemove?.(idOrName);
        owner.maybeFail("remove");
        const box = owner.find(idOrName);
        if (!box) throw new FakeBoxliteError("not_found", `not found: box ${idOrName}`);
        owner.boxes.delete(box.id);
      },
      async shutdown(timeout) {
        owner.shutdowns.push(timeout ?? 0);
      },
      close() {
        owner.closes += 1;
      },
    };
  }

  private find(idOrName: string): FakeBox | undefined {
    return [...this.boxes.values()].find((box) => box.id === idOrName || box.name === idOrName);
  }

  sdk(): BoxliteSdk {
    return {
      createRuntime: () => this.runtime(),
      errorCode: (error) => (error instanceof FakeBoxliteError ? error.code : undefined),
    };
  }

  /** Simulates a controller crash: VMs die with it, records stay, state says nothing about it. */
  crash(): void {
    for (const box of this.boxes.values()) {
      if (box.status === "running") box.status = "stopped";
    }
  }
}

