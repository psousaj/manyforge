import { mkdir, readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  LOG_LINE_COST_BYTES,
  LOG_RING_BYTES,
  LOG_RING_MAX_LINES,
  LogRing,
  MAX_RETIRED_RING_BYTES,
  MAX_RETIRED_RINGS,
  OUTPUT_BURST_BYTES,
  OUTPUT_BYTES_PER_SECOND,
  OutputBudget,
  compileRedaction,
  redactionStats,
  PERSISTED_LOG_BYTES,
  PERSISTED_LOG_RETENTION_MS,
  PERSISTED_LOG_TOTAL_BYTES,
  PersistentLogs,
  RETIRED_RING_RETENTION_MS,
  Redactor,
  RetiredRings,
} from "./logs";
import { liveProduction, settle, startPreview } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

/** Feeds `text` to a redactor in the given chunks and returns everything it released, including the flush. */
function run(secrets: Record<string, string>, chunks: string[]): string {
  const redactor = new Redactor(secrets);
  return chunks.map((chunk) => redactor.push(chunk)).join("") + redactor.flush();
}

describe("Redactor", () => {
  const SECRET = "s3cr3t-value-123";

  test("replaces a value with [REDACTED:NAME] wherever it appears", () => {
    expect(run({ API_KEY: SECRET }, [`key=${SECRET}\nagain ${SECRET}!\n`])).toBe("key=[REDACTED:API_KEY]\nagain [REDACTED:API_KEY]!\n");
  });

  test("a value split across chunks is still redacted, at every possible split point", () => {
    const text = `before ${SECRET} after\nnext line\n`;
    for (let i = 0; i <= text.length; i++) {
      expect([i, run({ TOKEN: SECRET }, [text.slice(0, i), text.slice(i)])]).toEqual([i, "before [REDACTED:TOKEN] after\nnext line\n"]);
    }
  });

  test("a value split across three and character-by-character chunks", () => {
    const text = `x${SECRET}y`;
    expect(run({ TOKEN: SECRET }, [...text])).toBe("x[REDACTED:TOKEN]y");
    expect(run({ TOKEN: SECRET }, [text.slice(0, 4), text.slice(4, 9), text.slice(9)])).toBe("x[REDACTED:TOKEN]y");
  });

  test("never releases a partial value before the next chunk can complete it", () => {
    const redactor = new Redactor({ TOKEN: SECRET });
    const first = redactor.push(`log: ${SECRET.slice(0, 7)}`);
    expect(first).not.toContain(SECRET.slice(0, 7));
    expect(first + redactor.push(SECRET.slice(7) + "\n") + redactor.flush()).toBe("log: [REDACTED:TOKEN]\n");
  });

  test("text up to a newline is released immediately (an idle process is not delayed)", () => {
    const redactor = new Redactor({ TOKEN: SECRET });
    expect(redactor.push("a complete line\n")).toBe("a complete line\n");
    expect(redactor.push("partial")).not.toBe("partial".repeat(2));
  });

  test("a trailing partial value at the end of the stream is masked, not leaked", () => {
    const redactor = new Redactor({ TOKEN: SECRET });
    const out = redactor.push(`oops ${SECRET.slice(0, 9)}`) + redactor.flush();
    expect(out).not.toContain(SECRET.slice(0, 9));
    expect(out.startsWith("oops ")).toBe(true);
  });

  test("several values, the longest first, and the same value under two names", () => {
    const out = run({ SHORT: "abcd1234", LONG: "abcd1234-and-more", DUP: "abcd1234" }, ["x abcd1234-and-more y abcd1234 z\n"]);
    expect(out).toBe("x [REDACTED:LONG] y [REDACTED:DUP] z\n"); // DUP sorts before SHORT, both have the same value
  });

  test("values shorter than 4 characters are not redacted (they would mask ordinary words)", () => {
    expect(run({ A: "abc", B: "x", C: "" }, ["abc x abc\n"])).toBe("abc x abc\n");
    expect(run({ A: "abcd" }, ["abc abcd\n"])).toBe("abc [REDACTED:A]\n");
  });

  test("regular-expression characters in a value are literal", () => {
    const value = "p@ss.*(w)[or]d+?";
    expect(run({ PW: value }, [`pw=${value}\nnot=p@ssXXwXXXorXd\n`])).toBe("pw=[REDACTED:PW]\nnot=p@ssXXwXXXorXd\n");
  });

  test("a value with a newline in it is found across lines and across chunks", () => {
    const value = "line-one\nline-two";
    const out = run({ PEM: value }, [`start ${value.slice(0, 10)}`, `${value.slice(10)} end\n`]);
    expect(out).toBe("start [REDACTED:PEM] end\n");
  });

  test("non-ASCII values", () => {
    expect(run({ PW: "sénha-ção-✓" }, ["a sénha-ção-✓ b\n"])).toBe("a [REDACTED:PW] b\n");
  });

  test("with no values to hide it is a pass-through", () => {
    expect(run({}, ["anything at all"])).toBe("anything at all");
  });

  test("the redacted text never contains a value, whatever the chunking (randomized)", () => {
    const secrets = { A: "alpha-secret-1", B: "bravo-secret-22", C: "charlie-s3cret!" };
    let seed = 12345;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let round = 0; round < 300; round++) {
      let text = "";
      for (let i = 0; i < 12; i++) text += rand() < 0.4 ? Object.values(secrets)[Math.floor(rand() * 3)] : Math.random().toString(36).slice(2, 8) + (rand() < 0.3 ? "\n" : " ");
      const chunks: string[] = [];
      for (let at = 0; at < text.length; ) {
        const size = 1 + Math.floor(rand() * 9);
        chunks.push(text.slice(at, at + size));
        at += size;
      }
      const out = run(secrets, chunks);
      for (const value of Object.values(secrets)) expect(out).not.toContain(value);
      expect(run(secrets, [text])).toBe(out); // chunking does not change the result
    }
  });
});

describe("LogRing", () => {
  test("cuts output into lines per stream and keeps system lines", () => {
    const ring = new LogRing();
    ring.write("stdout", "one\ntw", 1);
    ring.write("stderr", "err\n", 2);
    ring.write("stdout", "o\nthree", 3);
    ring.system("restarting in 1s", 4);
    ring.flush("stdout", 5);
    expect(ring.lines().map((l) => `${l.stream}:${l.text}`)).toEqual(["stdout:one", "stderr:err", "stdout:two", "system:restarting in 1s", "stdout:three"]);
  });

  test("tail and since", () => {
    const ring = new LogRing();
    for (let i = 1; i <= 10; i++) ring.write("stdout", `line ${i}\n`, i * 100);
    expect(ring.lines({ tail: 3 }).map((l) => l.text)).toEqual(["line 8", "line 9", "line 10"]);
    expect(ring.lines({ since: 900 }).map((l) => l.text)).toEqual(["line 9", "line 10"]);
    expect(ring.lines({ since: 500, tail: 2 }).map((l) => l.text)).toEqual(["line 9", "line 10"]);
  });

  test("is bounded to 256 KiB: the oldest lines go, the newest stay", () => {
    const ring = new LogRing();
    const line = "x".repeat(1000);
    for (let i = 0; i < 600; i++) ring.write("stdout", `${i} ${line}\n`, i);
    expect(ring.bytes).toBeLessThanOrEqual(LOG_RING_BYTES);
    expect(ring.lines().at(-1)?.text.startsWith("599 ")).toBe(true);
    expect(ring.lines()[0]?.text.startsWith("0 ")).toBe(false);
    expect(ring.lines().length).toBeGreaterThan(200);
  });

  test("a very long line is split, never unbounded", () => {
    const ring = new LogRing();
    ring.write("stdout", "y".repeat(100_000) + "\n", 1);
    expect(ring.lines().every((l) => l.text.length <= 8 * 1024)).toBe(true);
    expect(ring.bytes).toBeLessThanOrEqual(LOG_RING_BYTES);
  });

  test("tailText is at most the requested bytes and keeps the newest lines", () => {
    const ring = new LogRing();
    for (let i = 0; i < 2000; i++) ring.write("stdout", `entry number ${i}\n`, 1_800_000_000_000 + i);
    const text = ring.tailText(PERSISTED_LOG_BYTES);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PERSISTED_LOG_BYTES);
    expect(text.trimEnd().endsWith("entry number 1999")).toBe(true);
  });
});

describe("RetiredRings", () => {
  test("a destroyed instance's ring is kept for an hour, at most 20 of them", () => {
    let now = 1_000;
    const rings = new RetiredRings(() => now);
    const ring = new LogRing();
    rings.retire("k0", ring);
    expect(rings.find("k0")?.ring).toBe(ring);
    now += RETIRED_RING_RETENTION_MS - 1;
    expect(rings.find("k0")).toBeDefined();
    now += 2;
    expect(rings.find("k0")).toBeUndefined();
    for (let i = 0; i < MAX_RETIRED_RINGS + 5; i++) rings.retire(`k${i}`, new LogRing());
    expect(rings.size).toBe(MAX_RETIRED_RINGS);
    expect(rings.find("k0")).toBeUndefined(); // the oldest went
    expect(rings.find(`k${MAX_RETIRED_RINGS + 4}`)).toBeDefined();
  });
});

describe("PersistentLogs", () => {
  async function dirOf() {
    h = await harness();
    return join(h.dir, "persisted");
  }

  test("writes <id>.log with mode 0600, atomically, and reads it back", async () => {
    const dir = await dirOf();
    const logs = new PersistentLogs(dir, () => 5_000);
    await logs.write("rin_abc", "hello\n");
    expect((await stat(join(dir, "rin_abc.log"))).mode & 0o777).toBe(0o600);
    expect(await logs.read("rin_abc")).toBe("hello\n");
    expect(await logs.read("rin_missing")).toBeUndefined();
    expect(await readdir(dir)).toEqual(["rin_abc.log"]); // no temp file left
    await expect(logs.write("../escape", "x")).rejects.toThrow(RangeError);
    expect(await logs.read("../etc/passwd")).toBeUndefined();
  });

  test("files older than 7 days are removed", async () => {
    const dir = await dirOf();
    let now = Date.UTC(2026, 11, 1);
    const logs = new PersistentLogs(dir, () => now);
    await logs.write("rin_old", "old");
    now += PERSISTED_LOG_RETENTION_MS + 60_000;
    await logs.write("rin_new", "new");
    expect(await readdir(dir)).toEqual(["rin_new.log"]);
  });

  test("the directory is trimmed to 32 MiB, oldest first", async () => {
    const dir = await dirOf();
    await mkdir(dir, { recursive: true });
    const now = Date.UTC(2026, 11, 1);
    const big = Buffer.alloc(9 * 1024 * 1024, 97);
    for (let i = 0; i < 5; i++) {
      const file = join(dir, `rin_f${i}.log`);
      await writeFile(file, big);
      await utimes(file, new Date(now - (5 - i) * 1000), new Date(now - (5 - i) * 1000)); // f0 oldest
    }
    const logs = new PersistentLogs(dir, () => now);
    await logs.prune();
    const left = (await readdir(dir)).sort();
    expect(left).toEqual(["rin_f2.log", "rin_f3.log", "rin_f4.log"]); // 27 MiB <= 32 MiB < 36 MiB
    let total = 0;
    for (const name of left) total += (await stat(join(dir, name))).size;
    expect(total).toBeLessThanOrEqual(PERSISTED_LOG_TOTAL_BYTES);
  });
});

describe("a supervised instance's logs", () => {
  test("output is redacted before it reaches the ring, system events are in it, and it can be read by target", async () => {
    h = await harness();
    const project = h.project();
    h.env.update(project, { scopes: ["preview"], set: { DB_PASSWORD: "hunter2-hunter2", SHORT: "ab" }, unset: [] });
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DB_PASSWORD"] } });
    const { previewId, outcome } = await startPreview(h, project, digest);
    const sandbox = h.world.byOwner((outcome as { instanceId: string }).instanceId)!;
    h.world.emit(sandbox.id, "stdout", "connecting with hunter2-hun");
    h.world.emit(sandbox.id, "stdout", "ter2 to the db\n");
    h.world.emit(sandbox.id, "stderr", "warn: ab is short\n");
    const snapshot = await h.supervisor.logs({ kind: "preview", previewId }, { tail: 50 });
    expect(snapshot.source).toBe("live");
    const text = snapshot.lines.map((l) => `${l.stream}:${l.text}`);
    expect(text).toContain("stdout:connecting with [REDACTED:DB_PASSWORD] to the db");
    expect(text).toContain("stderr:warn: ab is short"); // values under 4 characters are not redacted
    expect(text.some((line) => line.startsWith("system:") && line.includes("ready"))).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("hunter2");
  });

  test("a crash keeps the ring and persists the redacted tail of a crashed instance (0600) for the operator", async () => {
    h = await harness();
    const project = h.project();
    h.env.update(project, { scopes: ["preview"], set: { TOKEN: "very-secret-token" }, unset: [] });
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["TOKEN"] } });
    const { outcome, previewId } = await startPreview(h, project, digest);
    const id = (outcome as { instanceId: string }).instanceId;
    const sandbox = h.world.byOwner(id)!;
    h.world.emit(sandbox.id, "stderr", "fatal: bad token very-secret-token\n");
    h.world.crash(sandbox.id, 70);
    await h.clock.advance(2_000);
    await settle(h);
    const file = join(h.config.logDir, `${id}.log`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const text = await readFile(file, "utf8");
    expect(text).toContain("fatal: bad token [REDACTED:TOKEN]");
    expect(text).toContain("the process exited (code 70)");
    expect(text).not.toContain("very-secret-token");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PERSISTED_LOG_BYTES);
    void previewId;
  });

  test("a destroyed instance's ring stays readable for an hour (retained), then nothing is left of a clean shutdown", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1");
    const { previewId, outcome } = await startPreview(h, project, digest, 3 * 3_600_000);
    const sandbox = h.world.byOwner((outcome as { instanceId: string }).instanceId)!;
    h.world.emit(sandbox.id, "stdout", "last words\n");
    await h.supervisor.previewDeleted(previewId);
    const kept = await h.supervisor.logs({ kind: "preview", previewId });
    expect(kept.source).toBe("retained");
    expect(kept.lines.map((l) => l.text)).toContain("last words");
    await h.clock.advance(RETIRED_RING_RETENTION_MS + 1_000);
    expect((await h.supervisor.logs({ kind: "preview", previewId })).source).toBe("none"); // not crashed, so nothing persisted
  });

  test("the logs of a production target are those of the instance that serves it now", async () => {
    h = await harness();
    const live = await liveProduction(h);
    const first = [...h.world.sandboxes.values()][0]!;
    h.world.emit(first.id, "stdout", "from the first\n");
    const v2 = await h.dynamicArtifact(live.projectId, "v2");
    h.approve(live.projectId, v2);
    await h.clock.until(h.supervisor.publish({ projectId: live.projectId, digest: v2, expectedCurrentDigest: live.digest }));
    const now = await h.supervisor.logs({ kind: "production", projectId: live.projectId });
    expect(now.source).toBe("live");
    expect(now.lines.some((l) => l.text === "from the first")).toBe(false);
  });

  test("a failed instance's logs are available after it is gone (persisted)", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { health: { path: "/healthz", timeoutSeconds: 5 } });
    const world = h.world;
    world.onServed = (id) => {
      world.setHealth(id, 500);
      world.emit(id, "stdout", "booting\n");
    };
    const { previewId, outcome } = await startPreview(h, project, digest);
    expect(h.instances.get((outcome as { instanceId: string }).instanceId)?.status).toBe("failed");
    const snapshot = await h.supervisor.logs({ kind: "preview", previewId });
    expect(["retained", "persisted"]).toContain(snapshot.source);
    expect(snapshot.lines.map((l) => l.text).some((t) => t.includes("booting"))).toBe(true);
  });

  test("persisted failed preview logs follow the exact current generation after retained rings expire", async () => {
    h = await harness();
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "reused-preview-logs", { health: { path: "/healthz", timeoutSeconds: 5 } });
    const currentHarness = h;
    const world = currentHarness.world;
    let boot = "old-generation";
    world.onServed = (id) => {
      world.setHealth(id, 500);
      world.emit(id, "stdout", `${boot}\n`);
    };
    const old = await startPreview(currentHarness, project, digest, 3 * 60 * 60 * 1000, "reused-logs");
    const oldGeneration = currentHarness.previews.resolve(old.previewId)!.generationId;
    currentHarness.previews.deleteForProject(project, old.previewId);
    await currentHarness.supervisor.previewDeleted(old.previewId, oldGeneration);

    boot = "current-generation";
    const current = await startPreview(currentHarness, project, digest, 3 * 60 * 60 * 1000, "reused-logs");
    const currentGeneration = currentHarness.previews.resolve(current.previewId)!.generationId;
    expect(currentGeneration).not.toBe(oldGeneration);
    const currentInstance = (current.outcome as { instanceId: string }).instanceId;

    await currentHarness.clock.advance(RETIRED_RING_RETENTION_MS + 1_000);
    const snapshot = await currentHarness.supervisor.logs({ kind: "preview", previewId: current.previewId });

    expect(snapshot.source).toBe("persisted");
    expect(snapshot.instanceId).toBe(currentInstance);
    expect(snapshot.lines.map((line) => line.text)).toContain("current-generation");
    expect(snapshot.lines.map((line) => line.text)).not.toContain("old-generation");
  });
});


describe("log ingestion is bounded (audit M2)", () => {
  test("every line is charged a fixed cost, so a flood of tiny lines cannot grow the ring past its line cap", () => {
    const ring = new LogRing();
    for (let i = 0; i < 50_000; i++) ring.write("stdout", "\n", i); // empty lines: 1 byte of text each
    expect(ring.lines().length).toBeLessThanOrEqual(LOG_RING_MAX_LINES);
    expect(ring.bytes).toBeLessThanOrEqual(LOG_RING_BYTES);
    expect(LOG_LINE_COST_BYTES).toBeGreaterThanOrEqual(32);
    const small = new LogRing();
    for (let i = 0; i < 10; i++) small.write("stdout", `l${i}\n`, i);
    expect(small.bytes).toBe(10 * (LOG_LINE_COST_BYTES + 3)); // 2-char text plus the newline marker, plus the fixed cost
  });

  test("a million lines are taken quickly (a circular buffer, no array shifting) and the newest survive", () => {
    const ring = new LogRing();
    const started = performance.now();
    for (let i = 0; i < 1_000_000; i++) ring.write("stdout", `${i}\n`, i);
    expect(performance.now() - started).toBeLessThan(5000);
    const lines = ring.lines();
    expect(lines.at(-1)?.text).toBe("999999");
    expect(lines.length).toBeLessThanOrEqual(LOG_RING_MAX_LINES);
    // tail, since and tailText keep their meaning across the wrap
    expect(ring.lines({ tail: 3 }).map((l) => l.text)).toEqual(["999997", "999998", "999999"]);
    expect(ring.lines({ since: 999_998 }).map((l) => l.text)).toEqual(["999998", "999999"]);
    expect(ring.tailText(100).trimEnd().endsWith("999999")).toBe(true);
  });

  test("a compiled redaction is shared: many redactors of one revision compile the matcher once", () => {
    const before = redactionStats.compiled;
    const compiled = compileRedaction({ API_KEY: "value-one-123", TOKEN: "value-two-456" });
    expect(redactionStats.compiled).toBe(before + 1);
    const a = new Redactor(compiled);
    const b = new Redactor(compiled);
    for (let i = 0; i < 1000; i++) a.push("nothing to see\n");
    expect(redactionStats.compiled).toBe(before + 1); // pushing never compiles
    expect(a.push("x value-one-123 y\n") + a.flush()).toBe("x [REDACTED:API_KEY] y\n");
    expect(b.push("value-two-456\n") + b.flush()).toBe("[REDACTED:TOKEN]\n");
    expect(new Redactor({ K: "a-secret-value" }).push("a-secret-value\n")).toBe("[REDACTED:K]\n"); // the plain form still works
  });

  test("an output budget lets a burst through, drops the excess, counts the drops, and refills with time", () => {
    let now = 0;
    const budget = new OutputBudget(() => now);
    expect(budget.admit(OUTPUT_BURST_BYTES)).toBe(true);
    expect(budget.admit(1)).toBe(false);
    expect(budget.admit(1000)).toBe(false);
    expect(budget.takeDropped()).toEqual({ bytes: 1001, chunks: 2 });
    expect(budget.takeDropped()).toEqual({ bytes: 0, chunks: 0 });
    now += 1000;
    expect(budget.admit(OUTPUT_BYTES_PER_SECOND)).toBe(true); // one second of refill
    expect(budget.admit(1)).toBe(false);
    now += 10 * 60_000;
    expect(budget.admit(OUTPUT_BURST_BYTES)).toBe(true); // the bucket is capped at the burst, however long it idled
    expect(budget.admit(OUTPUT_BURST_BYTES)).toBe(false);
  });

  test("retired rings are capped by their total bytes as well as their count", () => {
    const rings = new RetiredRings(() => 0);
    for (let i = 0; i < 15; i++) {
      const ring = new LogRing();
      for (let j = 0; j < 300; j++) ring.write("stdout", `${"x".repeat(900)}\n`, j);
      rings.retire(`k${i}`, ring);
    }
    expect(rings.totalBytes).toBeLessThanOrEqual(MAX_RETIRED_RING_BYTES);
    expect(rings.find("k14")).toBeDefined(); // the newest stays
    expect(rings.find("k0")).toBeUndefined();
    expect(rings.size).toBeLessThan(15);
  });
});

describe("an instance that floods its output", () => {
  test("the excess is dropped and reported once as a system line; the ring stays bounded; the instance keeps running", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h, "v1");
    const sandbox = [...h.world.sandboxes.values()][0]!;
    const chunk = "z".repeat(60_000) + "\n";
    for (let i = 0; i < 200; i++) h.world.emit(sandbox.id, "stdout", chunk); // 12 MB in one instant
    await h.clock.advance(2000);
    h.world.emit(sandbox.id, "stdout", "after the flood\n");
    const snapshot = await h.supervisor.logs({ kind: "production", projectId });
    const text = snapshot.lines.map((l) => `${l.stream}:${l.text}`);
    const dropped = text.filter((t) => t.startsWith("system:") && t.includes("dropped"));
    expect(dropped.length).toBeGreaterThanOrEqual(1);
    expect(dropped.length).toBeLessThanOrEqual(3);
    expect(text.at(-1)).toBe("stdout:after the flood");
    const ring = h.supervisor.status().instances[0];
    expect(ring?.status).toBe("ready");
    expect(snapshot.lines.reduce((sum, l) => sum + l.text.length, 0)).toBeLessThanOrEqual(LOG_RING_BYTES);
  });

  test("the same environment revision compiles its redaction once, however many instances use it", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h, "v1");
    h.env.update(projectId, { scopes: ["production"], set: { GREETING: "a-greeting-value" }, unset: [] });
    const before = redactionStats.compiled;
    await h.clock.until(h.supervisor.applyEnv({ projectId }));
    const afterOne = redactionStats.compiled;
    await h.clock.until(h.supervisor.applyEnv({ projectId })); // already on this revision: nothing starts
    for (let i = 0; i < 3; i++) await h.clock.until(h.supervisor.restartPreview("0".repeat(32))); // unknown preview: nothing starts
    expect(afterOne - before).toBeLessThanOrEqual(1);
    expect(redactionStats.compiled).toBe(afterOne);
  });
});
