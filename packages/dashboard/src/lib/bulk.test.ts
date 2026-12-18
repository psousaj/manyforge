import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api";
import { batchResultSchema } from "@/api/schemas";
import { BATCH_MAX, chunk, failureCode, listForConfirm, outcomeOf, runBatches, summarize } from "./bulk";
import { pruneSelection, selectAllState, selectedLabel, toggleAllVisible, toggleKey } from "./selection";

describe("selection", () => {
  it("toggles and forces a key", () => {
    const one = toggleKey(new Set(), "a");
    expect([...one]).toEqual(["a"]);
    expect([...toggleKey(one, "a")]).toEqual([]);
    expect([...toggleKey(one, "a", true)]).toEqual(["a"]);
    expect([...toggleKey(one, "b", false)]).toEqual(["a"]);
  });

  it("drops keys that are no longer listed", () => {
    expect([...pruneSelection(new Set(["a", "b", "c"]), ["a", "c", "d"])]).toEqual(["a", "c"]);
  });

  it("select-all state of the visible rows", () => {
    expect(selectAllState(new Set(), [])).toBe(false);
    expect(selectAllState(new Set(["x"]), ["a", "b"])).toBe(false);
    expect(selectAllState(new Set(["a"]), ["a", "b"])).toBe("indeterminate");
    expect(selectAllState(new Set(["a", "b", "x"]), ["a", "b"])).toBe(true);
  });

  it("select all adds the visible rows; when all are selected it removes only them", () => {
    expect([...toggleAllVisible(new Set(["x", "a"]), ["a", "b"])].sort()).toEqual(["a", "b", "x"]);
    expect([...toggleAllVisible(new Set(["x", "a", "b"]), ["a", "b"])]).toEqual(["x"]);
  });

  it("labels the count in pt-BR", () => {
    expect(selectedLabel(1)).toBe("1 selecionado");
    expect(selectedLabel(3)).toBe("3 selecionados");
  });
});

describe("batch results", () => {
  it("the schema takes per-item results with an optional error", () => {
    const parsed = batchResultSchema.parse({ results: [{ id: "a", ok: true }, { id: "b", ok: false, error: { code: "preview_not_found", message: "x" } }] });
    expect(parsed.results[1]?.error?.code).toBe("preview_not_found");
    expect(batchResultSchema.safeParse({ results: [{ id: "a" }] }).success).toBe(false);
    expect(batchResultSchema.safeParse({}).success).toBe(false);
  });

  it("pairs ids with results in request order; a mismatched or missing entry is a failure", () => {
    const outcome = outcomeOf(["a", "b", "c", "d"], [
      { id: "a", ok: true },
      { id: "b", ok: false, error: { code: "primary_in_use", message: "m" } },
      { id: "x", ok: true },
    ]);
    expect(outcome.succeeded).toEqual(["a"]);
    expect(outcome.failed).toEqual([
      { id: "b", code: "primary_in_use" },
      { id: "c", code: "invalid_response" },
      { id: "d", code: "invalid_response" },
    ]);
  });

  it("chunks at the API's 50 items", () => {
    const ids = Array.from({ length: 120 }, (_, i) => `p${i}`);
    expect(chunk(ids).map((c) => c.length)).toEqual([BATCH_MAX, BATCH_MAX, 20]);
  });

  it("runs consecutive batches, reports progress, and fails a whole batch with its error code", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `p${i}`);
    const progress = vi.fn();
    const send = vi
      .fn()
      .mockImplementationOnce(async (batch: string[]) => ({ results: batch.map((id) => ({ id, ok: true })) }))
      .mockImplementationOnce(async () => {
        throw new ApiError({ status: 401, code: "unauthorized", message: "unauthorized" });
      });
    const outcome = await runBatches(ids, send, progress);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[0]).toHaveLength(50);
    expect(send.mock.calls[1]?.[0]).toEqual(ids.slice(50));
    expect(outcome.succeeded).toHaveLength(50);
    expect(outcome.failed).toHaveLength(10);
    expect(outcome.failed[0]).toEqual({ id: "p50", code: "unauthorized" });
    expect(progress.mock.calls).toEqual([[0, 60], [50, 60], [60, 60]]);
  });

  it("codes for failures that are not API errors", () => {
    expect(failureCode(new ApiError({ status: 409, code: "domain_taken", message: "" }))).toBe("domain_taken");
    expect(failureCode(new DOMException("x", "AbortError"))).toBe("aborted");
    expect(failureCode(new Error("boom"))).toBe("unexpected_error");
  });

  it("summarizes with labels and bounds the confirmation list", () => {
    const summary = summarize("Removidos", { succeeded: ["google"], failed: [{ id: "github", code: "provider_not_found" }] }, (id) => id.toUpperCase());
    expect(summary).toEqual({ verb: "Removidos", succeeded: ["GOOGLE"], failed: [{ label: "GITHUB", code: "provider_not_found" }] });
    const labels = Array.from({ length: 15 }, (_, i) => `d${i}`);
    const text = listForConfirm(labels, 12);
    expect(text.split("\n")).toHaveLength(13);
    expect(text).toContain("• d0");
    expect(text.endsWith("e mais 3")).toBe(true);
  });
});
