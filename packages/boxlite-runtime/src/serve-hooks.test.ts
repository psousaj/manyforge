import { afterEach, describe, expect, test } from "bun:test";
import { SandboxError } from "@manyforge/sandbox";
import { harness, spec, type Harness } from "./testing/harness";

const harnesses: Harness[] = [];
const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const h of harnesses.splice(0)) h.cleanup();
});

function make(): Harness {
  const h = harness();
  harnesses.push(h);
  return h;
}

/** A host listener that holds connections open: the guest port counts as ready. */
function readyPort(): number {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() {}, data() {} } });
  servers.push(server);
  return server.port;
}

/** A listener that resets at once, like an unbound guest port: `serve` never becomes ready. */
function resettingPort(): number {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (socket) => { socket.end(); }, data() {} } });
  servers.push(server);
  return server.port;
}

async function until(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

type Output = { id: string; port: number; stream: string; text: string };
type Exit = { id: string; port: number; exitCode: number | null };

function recorder() {
  const output: Output[] = [];
  const exits: Exit[] = [];
  return {
    output,
    exits,
    hooks: {
      onServeOutput: (id: string, port: number, stream: "stdout" | "stderr", text: string) => {
        output.push({ id, port, stream, text });
      },
      onServeExit: (id: string, port: number, exitCode: number | null) => {
        exits.push({ id, port, exitCode });
      },
    },
  };
}

async function started(h: Harness, hooks: Parameters<Harness["open"]>[0], port: number) {
  h.fake.nextHostPort = port;
  const runtime = await h.open(hooks);
  const created = await runtime.create(spec({ ports: [3000] }));
  await runtime.start(created.id);
  return { runtime, id: created.id };
}

const request = { argv: ["bun", "server.ts"] as [string, ...string[]], port: 3000, readyTimeoutMs: 3000 };

describe("serve output and exit hooks", () => {
  test("output chunks arrive as the SDK delivers them, per stream, with the sandbox and port", async () => {
    const h = make();
    const rec = recorder();
    const { runtime, id } = await started(h, rec.hooks, readyPort());
    // Arbitrary boundaries: a line split in two chunks, two lines in one.
    h.fake.execHandler = () => ({ hang: true, stdout: ["listen", "ing on 3000\nsecond\nthird", "\n"], stderr: ["warn: ", "x\n"] });
    await runtime.serve(id, request);
    await until(() => rec.output.length === 5, "all five chunks");
    expect(rec.output.filter((chunk) => chunk.stream === "stdout").map((chunk) => chunk.text)).toEqual(["listen", "ing on 3000\nsecond\nthird", "\n"]);
    expect(rec.output.filter((chunk) => chunk.stream === "stderr").map((chunk) => chunk.text)).toEqual(["warn: ", "x\n"]);
    for (const chunk of rec.output) expect(chunk).toMatchObject({ id, port: 3000 });
    // The adapter's own ring is unchanged by the hook.
    expect(runtime.serveLogs(id, 3000)).toEqual({ stdout: "listening on 3000\nsecond\nthird\n", stderr: "warn: x\n" });
    expect(rec.exits).toEqual([]); // still running
  });

  test("a crash fires the exit hook once, after its output, and serve still fails with workload_exited", async () => {
    const h = make();
    const rec = recorder();
    const order: string[] = [];
    const { runtime, id } = await started(
      h,
      {
        onServeOutput: (...args) => {
          order.push("output");
          rec.hooks.onServeOutput(...args);
        },
        onServeExit: (...args) => {
          order.push("exit");
          rec.hooks.onServeExit(...args);
        },
      },
      resettingPort(),
    );
    h.fake.execHandler = () => ({ exitCode: 3, stderr: ["TypeError: boom\n"] });
    const error = (await runtime.serve(id, request).catch((e: unknown) => e)) as SandboxError;
    expect(error.detail).toEqual({ code: "workload_exited", exitCode: 3 });
    await until(() => rec.exits.length === 1, "the exit hook");
    await Bun.sleep(50);
    expect(rec.exits).toEqual([{ id, port: 3000, exitCode: 3 }]);
    expect(order).toEqual(["output", "exit"]);
    expect(rec.output).toEqual([{ id, port: 3000, stream: "stderr", text: "TypeError: boom\n" }]);
  });

  test("serve reports a dead process only after its last words were delivered, however late they arrive", async () => {
    const h = make();
    const rec = recorder();
    const { runtime, id } = await started(h, rec.hooks, resettingPort());
    const line = "server: error while loading shared libraries: libfoo.so.1: cannot open shared object file\n";
    // The stream delivers well after the exit status, past serve's own 100 ms poll.
    h.fake.execHandler = () => ({ exitCode: 127, stderr: [line], stderrGate: Bun.sleep(600) });
    const error = (await runtime.serve(id, request).catch((e: unknown) => e)) as SandboxError;
    expect(error.detail).toEqual({ code: "workload_exited", exitCode: 127 });
    // A supervisor tears the sandbox down on this error, so the output must already have reached the hook.
    expect(rec.output.map((chunk) => chunk.text)).toEqual([line]);
  });

  test("a clean exit later on reports its code; a signal exit is 128 + signal", async () => {
    const h = make();
    const rec = recorder();
    const { runtime, id } = await started(h, rec.hooks, readyPort());
    h.fake.execHandler = () => ({ hang: true });
    await runtime.serve(id, request);
    expect(rec.exits).toEqual([]);
    await runtime.stop(id); // kills what it serves: the fake reports -9
    await until(() => rec.exits.length === 1, "the exit hook after stop");
    expect(rec.exits).toEqual([{ id, port: 3000, exitCode: 137 }]);
  });

  test("an unreportable status (wait rejects) is null, while serve sees a failed workload", async () => {
    const h = make();
    const rec = recorder();
    const { runtime, id } = await started(h, rec.hooks, resettingPort());
    h.fake.execHandler = () => ({ waitThrows: new Error("vm gone") });
    const error = (await runtime.serve(id, request).catch((e: unknown) => e)) as SandboxError;
    expect(error.detail).toEqual({ code: "workload_exited", exitCode: -1 });
    await until(() => rec.exits.length === 1, "the exit hook");
    expect(rec.exits).toEqual([{ id, port: 3000, exitCode: null }]);
  });

  test("the readiness timeout kills the process and the exit hook still fires", async () => {
    const h = make();
    const rec = recorder();
    const { runtime, id } = await started(h, rec.hooks, resettingPort());
    h.fake.execHandler = () => ({ hang: true, stdout: ["starting\n"] });
    const error = (await runtime.serve(id, { ...request, readyTimeoutMs: 500 }).catch((e: unknown) => e)) as SandboxError;
    expect(error.code).toBe("timeout");
    await until(() => rec.exits.length === 1, "the exit hook");
    expect(rec.exits[0]).toMatchObject({ exitCode: 137 });
    expect(rec.output).toEqual([{ id, port: 3000, stream: "stdout", text: "starting\n" }]);
  });

  test("streams that never close delay the exit hook by a bounded grace, not forever", async () => {
    const h = make();
    const rec = recorder();
    const { runtime, id } = await started(h, rec.hooks, resettingPort());
    h.fake.execHandler = () => ({ exitCode: 5, stdout: ["last words\n"], stuckStreams: true });
    await runtime.serve(id, request).catch(() => undefined);
    const startedAt = Date.now();
    await until(() => rec.exits.length === 1, "the exit hook", 5000);
    expect(Date.now() - startedAt).toBeLessThan(3500);
    expect(rec.exits[0]).toMatchObject({ exitCode: 5 });
    expect(rec.output.map((chunk) => chunk.text)).toEqual(["last words\n"]);
  });

  test("a throwing or rejecting hook never breaks the adapter and is reported once through onDiagnostic", async () => {
    const h = make();
    let calls = 0;
    const { runtime, id } = await started(
      h,
      {
        onServeOutput: () => {
          calls += 1;
          throw new Error("hook exploded with secret=hunter2\nsecond line");
        },
        onServeExit: async () => {
          throw new TypeError("async hook rejected");
        },
      },
      resettingPort(),
    );
    h.fake.execHandler = () => ({ exitCode: 1, stdout: ["a", "b", "c"], stderr: ["d"] });
    const error = (await runtime.serve(id, request).catch((e: unknown) => e)) as SandboxError;
    expect(error.detail).toEqual({ code: "workload_exited", exitCode: 1 }); // the adapter's own outcome is untouched
    await until(() => h.diagnostics.some((line) => line.startsWith("onServeExit")), "the exit failure report");
    expect(calls).toBe(4); // every chunk still reached the hook
    expect(runtime.serveLogs(id, 3000)).toBeUndefined(); // entry dropped by the failed serve, as without hooks
    const reported = h.diagnostics.filter((line) => line.includes("hook failed"));
    expect(reported).toEqual([
      "onServeOutput hook failed: Error: hook exploded with secret=hunter2 | second line",
      "onServeExit hook failed: TypeError: async hook rejected",
    ]); // once per hook, newlines flattened by the shared sanitizer
    // The adapter keeps working afterwards.
    h.fake.execHandler = () => ({ hang: true });
    expect((await runtime.inspect(id)).state).toBe("running");
  });

  test("a hook is not fed an adapter that already succeeded: serve readiness is independent of hook behaviour", async () => {
    const h = make();
    const { runtime, id } = await started(
      h,
      {
        onServeOutput: () => {
          throw new Error("nope");
        },
      },
      readyPort(),
    );
    h.fake.execHandler = () => ({ hang: true, stdout: ["ready\n"] });
    const endpoint = await runtime.serve(id, request);
    expect(endpoint.host).toBe("127.0.0.1");
    await until(() => runtime.serveLogs(id, 3000)?.stdout === "ready\n", "the ring");
  });

  test("a failing diagnostic sink cannot break the adapter either", async () => {
    const h = make();
    const rec = recorder();
    const { runtime, id } = await started(
      h,
      {
        onServeOutput: () => {
          throw new Error("hook");
        },
        onDiagnostic: () => {
          throw new Error("sink");
        },
        onServeExit: rec.hooks.onServeExit,
      },
      readyPort(),
    );
    h.fake.execHandler = () => ({ hang: true, stdout: ["x"] });
    await runtime.serve(id, request);
    await runtime.stop(id);
    await until(() => rec.exits.length === 1, "the exit hook");
  });

  test("without hooks nothing changes: output is only kept in the ring", async () => {
    const h = make();
    const { runtime, id } = await started(h, {}, readyPort());
    h.fake.execHandler = () => ({ hang: true, stdout: ["plain\n"] });
    await runtime.serve(id, request);
    await until(() => runtime.serveLogs(id, 3000)?.stdout === "plain\n", "the ring");
  });
});
