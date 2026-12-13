/**
 * Shared by the hosting KVM suites (test code, never imported by ManyForge): the work-dir guard, the `RESULT` recorder,
 * and the `Controller` that drives `controller.ts` (the real adapter, supervisor and gateways in a separate process).
 */
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const work = process.env.MANYFORGE_HOSTING_KVM_DIR ?? "";
if (!work.startsWith("/")) throw new Error("set MANYFORGE_HOSTING_KVM_DIR to an absolute, disposable work directory");
export const resultsFile = join(work, "results.jsonl");
export const record = (name: string, data: Record<string, unknown>) => {
  const line = JSON.stringify({ name, at: new Date().toISOString(), ...data });
  console.log(`RESULT ${line}`);
  appendFileSync(resultsFile, `${line}\n`);
};

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs: number, stepMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}

export class Controller {
  readonly events: Array<Record<string, unknown>> = [];
  readonly stderr: string[] = [];
  readonly #pending = new Map<number, (message: { ok: boolean; result?: unknown; error?: string; ms: number }) => void>();
  #seq = 0;
  proxyPort = 0;
  gatewayPort = 0;
  readonly startedAt = Date.now();
  readonly proc: ReturnType<typeof Bun.spawn>;

  private constructor(proc: ReturnType<typeof Bun.spawn>) {
    this.proc = proc;
  }

  static async start(label: string, entry = "controller.ts"): Promise<Controller> {
    const proc = Bun.spawn(["bun", join(here, entry), work], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: join(work, "home"), XDG_DATA_HOME: join(work, "home", ".local", "share") },
    });
    const controller = new Controller(proc);
    void controller.#pump(proc.stdout as ReadableStream<Uint8Array>);
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) controller.stderr.push(decoder.decode(chunk));
    })();
    const ready = await until(`${label} controller ready`, () => controller.events.find((e) => e.event === "ready"), 180_000, 100);
    controller.proxyPort = ready.proxyPort as number;
    controller.gatewayPort = (ready.gatewayPort as number | undefined) ?? 0;
    return controller;
  }

  async #pump(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() === "") continue;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          this.events.push({ event: "raw", line });
          continue;
        }
        if (typeof message.id === "number") this.#pending.get(message.id)?.(message as never);
        else this.events.push(message);
      }
    }
  }

  call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 240_000): Promise<T> {
    const id = ++this.#seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${cmd} timed out after ${timeoutMs} ms`)), timeoutMs);
      this.#pending.set(id, (message) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (message.ok) resolve(message.result as T);
        else reject(new Error(`${cmd} failed: ${message.error}`));
      });
      (this.proc.stdin as { write(data: string): void }).write(`${JSON.stringify({ id, cmd, ...args })}\n`);
    });
  }

  get(path: string, timeoutMs = 10_000) {
    return fetch(`http://127.0.0.1:${this.proxyPort}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  }

  async kill9(): Promise<void> {
    this.proc.kill("SIGKILL");
    await this.proc.exited;
  }

  async shutdown(): Promise<void> {
    try {
      await this.call("shutdown", {}, 60_000);
    } catch {
      // already gone
    }
    await Promise.race([this.proc.exited, sleep(10_000)]);
    if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
  }
}

