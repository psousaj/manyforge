import { describe, expect, test } from "bun:test";
import { LOG_RESPONSE_MAX_BYTES, boundLogLines, parseLogTarget, rolloutFailure } from "./hosting-api";

const line = (text: string, at = 0) => ({ at, stream: "stdout" as const, text });

describe("rolloutFailure", () => {
  test("every refusal the supervisor can answer has a fixed API error", () => {
    const mapped = (failure: Parameters<typeof rolloutFailure>[0]) => {
      const error = rolloutFailure(failure);
      return error === undefined ? undefined : [error.status, error.code];
    };
    expect(mapped({ ok: false, reason: "rollout_in_progress" })).toEqual([409, "rollout_in_progress"]);
    expect(mapped({ ok: false, reason: "unknown_runtime" })).toEqual([503, "runtime_unavailable"]);
    expect(mapped({ ok: false, reason: "closed" })).toEqual([503, "runtime_unavailable"]);
    expect(mapped({ ok: false, reason: "artifact_not_found" })).toEqual([404, "artifact_not_found"]);
    expect(mapped({ ok: false, reason: "no_production" })).toEqual([409, "no_production"]);
    expect(mapped({ ok: false, reason: "env_incomplete", missing: ["A"] })).toEqual([409, "env_incomplete"]);
    expect(mapped({ ok: false, reason: "runtime_capacity", refusal: "memory_floor" })).toEqual([503, "runtime_capacity"]);
    expect(mapped({ ok: false, reason: "health_gate_failed", rolloutId: "rol_a" })).toEqual([409, "health_check_failed"]);
    expect(mapped({ ok: false, reason: "provision_failed", rolloutId: "rol_a" })).toEqual([409, "health_check_failed"]);
    // the release store's own errors are the caller's to map
    expect(mapped({ ok: false, reason: "release", error: { code: "project_not_found", projectId: "prj_x" } })).toBeUndefined();
  });

  test("the error carries the rollout id and a fixed message, and capacity says when to retry", () => {
    const failed = rolloutFailure({ ok: false, reason: "health_gate_failed", rolloutId: "rol_abc" }, { envUpdated: true });
    expect(failed?.details).toEqual({ rolloutId: "rol_abc", reason: "health_gate_failed", envUpdated: true });
    expect(failed?.message).not.toContain("rol_abc");
    const capacity = rolloutFailure({ ok: false, reason: "runtime_capacity", refusal: "instances", rolloutId: "rol_z" });
    expect(capacity?.headers).toEqual({ "Retry-After": "30" });
    expect(capacity?.details).toEqual({ reason: "instances", rolloutId: "rol_z" });
  });
});

describe("parseLogTarget", () => {
  test("production by default, a preview by a legacy 32-hex id, a short id or a slug, nothing else", () => {
    expect(parseLogTarget(null)).toEqual({ kind: "production" });
    expect(parseLogTarget("production")).toEqual({ kind: "production" });
    expect(parseLogTarget(`preview:${"ab".repeat(16)}`)).toEqual({ kind: "preview", previewId: "ab".repeat(16) });
    expect(parseLogTarget("preview:k3m9x2q7ht5w")).toEqual({ kind: "preview", previewId: "k3m9x2q7ht5w" });
    expect(parseLogTarget("preview:loja-do-ze")).toEqual({ kind: "preview", previewId: "loja-do-ze" });
    for (const bad of ["", "Production", "preview:", "preview:ABC", "preview:a--b", "preview:-abc", `preview:${"a".repeat(41)}`, "preview:../x", "site", "production:1"]) {
      expect(() => parseLogTarget(bad)).toThrow();
    }
  });
});

describe("boundLogLines", () => {
  test("keeps everything that fits, and the newest lines when it does not", () => {
    const few = [line("a"), line("b")];
    expect(boundLogLines(few)).toEqual({ lines: few, truncated: false });
    const many = Array.from({ length: 500 }, (_, i) => line(`${"x".repeat(1000)} ${i}`, i));
    const bounded = boundLogLines(many);
    expect(bounded.truncated).toBe(true);
    expect(bounded.lines.at(-1)?.text.endsWith(" 499")).toBe(true);
    expect(bounded.lines.map((l) => l.at)).toEqual([...bounded.lines.map((l) => l.at)].sort((a, b) => a - b)); // oldest first
    const bytes = bounded.lines.reduce((sum, l) => sum + Buffer.byteLength(l.text) + 48, 0);
    expect(bytes).toBeLessThanOrEqual(LOG_RESPONSE_MAX_BYTES);
  });

  test("one enormous line is cut to its tail on a character boundary instead of answering nothing", () => {
    const huge = line("é".repeat(100_000) + "END");
    const bounded = boundLogLines([line("older"), huge]);
    expect(bounded.truncated).toBe(true);
    expect(bounded.lines).toHaveLength(1);
    const text = bounded.lines[0]?.text ?? "";
    expect(text.endsWith("END")).toBe(true);
    expect(text).not.toContain("�");
    expect(Buffer.byteLength(text) + 48).toBeLessThanOrEqual(LOG_RESPONSE_MAX_BYTES);
  });
});
