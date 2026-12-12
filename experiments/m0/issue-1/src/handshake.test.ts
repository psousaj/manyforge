// Handshake tests over an IN-MEMORY channel pair (no process, namespace, microVM or KVM involved).
// They pin that a phase child proceeds only after this run's live supervisor answered for this phase/pid, and
// that missing/adopted/foreign handoff fails closed. Not a security boundary against a hostile same-UID actor.
import { describe, expect, test } from "bun:test";
import { channelProblems, childSide, queueChannel, supervisorSide, type Channel, type HandshakeCtx, type Msg } from "./handshake.ts";

const ctx: HandshakeCtx = { key: "ab".repeat(32), runId: "cd".repeat(16), phase: "create", pidNs: "pid:[4026533000]", childPid: 9 };

/** Two connected queue channels; `close()` simulates a disconnect on both ends. */
function pair(): { sup: Channel; child: Channel; close: () => void } {
  const handlers: { sup?: [(m: unknown) => void, () => void]; child?: [(m: unknown) => void, () => void] } = {};
  const sup = queueChannel(
    (m: Msg) => queueMicrotask(() => handlers.child?.[0](structuredClone(m))),
    (onMessage, onClose) => {
      handlers.sup = [onMessage, onClose];
    },
  );
  const child = queueChannel(
    (m: Msg) => queueMicrotask(() => handlers.sup?.[0](structuredClone(m))),
    (onMessage, onClose) => {
      handlers.child = [onMessage, onClose];
    },
  );
  return { sup, child, close: () => (handlers.sup?.[1](), handlers.child?.[1]()) };
}

describe("handshake", () => {
  test("child proceeds only after the supervisor's challenge/response completes", async () => {
    const { sup, child } = pair();
    await Promise.all([supervisorSide(sup, ctx, 500), childSide(child, ctx, 500)]);
  });

  test("adopted / hand-started child with no supervisor on the channel times out and fails", async () => {
    const { child } = pair(); // nobody speaks for the supervisor
    await expect(childSide(child, ctx, 30)).rejects.toThrow(/no message within 30ms/);
  });

  test("a disconnected channel fails immediately", async () => {
    const { child, close } = pair();
    close();
    await expect(childSide(child, ctx, 500)).rejects.toThrow(/channel closed/);
  });

  test("foreign supervisor (wrong key) is rejected by the child before any reply", async () => {
    const { sup, child } = pair();
    const results = await Promise.allSettled([supervisorSide(sup, { ...ctx, key: "ef".repeat(32) }, 100), childSide(child, ctx, 100)]);
    expect(results[1].status).toBe("rejected");
    expect(String((results[1] as PromiseRejectedResult).reason)).toContain("supervisor proof invalid");
    expect(results[0].status).toBe("rejected"); // supervisor never gets a child proof
  });

  test("a supervisor issuing for another pid or phase is rejected", async () => {
    for (const other of [{ ...ctx, childPid: 10 }, { ...ctx, phase: "remove" }, { ...ctx, runId: "11".repeat(16) }, { ...ctx, pidNs: "pid:[4026539999]" }]) {
      const { sup, child } = pair();
      const [, c] = await Promise.allSettled([supervisorSide(sup, other, 100), childSide(child, ctx, 100)]);
      expect(c.status).toBe("rejected");
    }
  });

  test("a child with the wrong identity cannot satisfy the supervisor", async () => {
    const { sup, child } = pair();
    const [s] = await Promise.allSettled([supervisorSide(sup, ctx, 200), childSide(child, { ...ctx, key: "00".repeat(32) }, 200)]);
    expect(s.status).toBe("rejected");
  });

  test("malformed messages are rejected", async () => {
    const { child, sup } = pair();
    sup.send({ t: "go", mac: "x" });
    await expect(childSide(child, ctx, 200)).rejects.toThrow(/expected 'hello'/);
  });
});

describe("channelProblems", () => {
  test("no inherited IPC channel fails closed", () => {
    expect(channelProblems({ hasSend: false, connected: false })[0]).toContain("no inherited supervisor IPC channel");
    expect(channelProblems({ hasSend: true, connected: false })[0]).toContain("not connected");
    expect(channelProblems({ hasSend: true, connected: true })).toEqual([]);
  });
});
