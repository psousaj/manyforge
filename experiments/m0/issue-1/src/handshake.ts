// Supervisor <-> phase-child handshake for the M0 #1 KVM harness (diagnostic fixture, NOT production code).
//
// Purpose: a phase child must not reach the native SDK unless THIS run's live supervisor started it for THIS
// phase. Being PID-1's child (ppid == 1) is not enough: every orphan in the private namespace is adopted by PID 1,
// and `--phase` can be typed by hand. The supervisor therefore spawns each child with a bounded IPC channel and
// the child answers a challenge before importing the SDK:
//
//   supervisor --hello(challenge, MAC_S)--> child --ready(MAC_C)--> supervisor --go(MAC_G)--> child
//
// MACs are HMAC-SHA256 over run id, phase, PID namespace id, the intended child's namespace pid and the fresh
// per-phase challenge, keyed by a random key the supervisor stored in the private 0700 run directory. This
// catches accidental/adopted/direct invocation and a stale or foreign supervisor. It is NOT a security boundary
// against a hostile actor with the same UID who can read the run directory or alter the code.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type Role = "S" | "C" | "G";
export type Msg = { t: "hello" | "ready" | "go"; challenge?: string; mac: string };
export type HandshakeCtx = { key: string; runId: string; phase: string; pidNs: string; childPid: number };
/** `next` resolves with the next message, or rejects on timeout / disconnect. */
export type Channel = { send(m: Msg): void; next(timeoutMs: number): Promise<unknown> };

export const newKey = (): string => randomBytes(32).toString("hex");
export const newChallenge = (): string => randomBytes(16).toString("hex");

export function mac(ctx: HandshakeCtx, role: Role, challenge: string): string {
  return createHmac("sha256", ctx.key).update([role, ctx.runId, ctx.phase, ctx.pidNs, String(ctx.childPid), challenge].join("\0")).digest("hex");
}

function macEquals(a: unknown, b: string): boolean {
  if (typeof a !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function asMsg(v: unknown, t: Msg["t"]): Msg {
  if (typeof v !== "object" || v === null) throw new Error("handshake: malformed message");
  const m = v as { t?: unknown; challenge?: unknown; mac?: unknown };
  if (m.t !== t) throw new Error(`handshake: expected '${t}', got '${String(m.t)}'`);
  if (typeof m.mac !== "string") throw new Error("handshake: missing mac");
  if (m.challenge !== undefined && (typeof m.challenge !== "string" || !/^[0-9a-f]{32}$/.test(m.challenge))) throw new Error("handshake: malformed challenge");
  return m as Msg;
}

/** Problems with the inherited channel itself (no IPC => no supervisor handoff => fail closed). */
export function channelProblems(p: { hasSend: boolean; connected: boolean }): string[] {
  const out: string[] = [];
  if (!p.hasSend) out.push("no inherited supervisor IPC channel (process.send missing): not spawned by the run's supervisor");
  else if (!p.connected) out.push("supervisor IPC channel is not connected");
  return out;
}

export async function supervisorSide(ch: Channel, ctx: HandshakeCtx, timeoutMs = 5000): Promise<void> {
  const challenge = newChallenge();
  ch.send({ t: "hello", challenge, mac: mac(ctx, "S", challenge) });
  const ready = asMsg(await ch.next(timeoutMs), "ready");
  if (!macEquals(ready.mac, mac(ctx, "C", challenge))) throw new Error("handshake: child proof invalid (wrong run, phase, namespace, pid or key)");
  ch.send({ t: "go", mac: mac(ctx, "G", challenge) });
}

export async function childSide(ch: Channel, ctx: HandshakeCtx, timeoutMs = 5000): Promise<void> {
  const hello = asMsg(await ch.next(timeoutMs), "hello");
  const challenge = hello.challenge;
  if (challenge === undefined) throw new Error("handshake: hello without challenge");
  if (!macEquals(hello.mac, mac(ctx, "S", challenge))) throw new Error("handshake: supervisor proof invalid (not this run's live supervisor)");
  ch.send({ t: "ready", mac: mac(ctx, "C", challenge) });
  const go = asMsg(await ch.next(timeoutMs), "go");
  if (!macEquals(go.mac, mac(ctx, "G", challenge))) throw new Error("handshake: go proof invalid");
}

/** Adapt Node/Bun IPC (`process`/`ChildProcess` message + disconnect events) to a Channel. Messages are queued. */
export function queueChannel(send: (m: Msg) => void, subscribe: (onMessage: (m: unknown) => void, onClose: () => void) => void): Channel {
  const queue: unknown[] = [];
  let closed = false;
  let waiter: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined;
  subscribe(
    (m) => {
      if (waiter) {
        const w = waiter;
        waiter = undefined;
        clearTimeout(w.timer);
        w.resolve(m);
      } else queue.push(m);
    },
    () => {
      closed = true;
      if (waiter) {
        const w = waiter;
        waiter = undefined;
        clearTimeout(w.timer);
        w.reject(new Error("handshake: channel closed"));
      }
    },
  );
  return {
    send,
    next(timeoutMs) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      if (closed) return Promise.reject(new Error("handshake: channel closed"));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = undefined;
          reject(new Error(`handshake: no message within ${timeoutMs}ms`));
        }, timeoutMs);
        waiter = { resolve, reject, timer };
      });
    },
  };
}
