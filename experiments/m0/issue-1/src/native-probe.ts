// M0 #1 diagnostic fixture (NOT production code).
//
// Stages are reported separately so "native addon import", "runtime
// initialisation" and "VM needs" are not conflated:
//   import   - load @boxlite-ai/boxlite (napi addon) in this process
//   init     - construct a JsBoxlite runtime bound to a throwaway home dir
//              (observed: the constructor itself requires openable /dev/kvm)
//   preflight- can this process open /dev/kvm read-write (a VM prerequisite)
// VM lifecycle is deliberately NOT exercised here; see kvm-lifecycle.ts.
//
// Output: one JSON document on stdout. Progress/diagnostics go to stderr.
import { closeSync, constants, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Stage = {
  ok: boolean;
  ms: number;
  detail?: Json;
  error?: Json;
};

const args = new Set(process.argv.slice(2));
const keepHome = args.has("--keep-home");

function errJson(e: unknown): Json {
  if (e instanceof Error) {
    const o: { [k: string]: Json } = { name: e.name, message: e.message.slice(0, 2000) };
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") o.code = code;
    const errno = (e as { errno?: unknown }).errno;
    if (typeof errno === "number") o.errno = errno;
    if (e.stack) o.stack = e.stack.split("\n").slice(0, 6).join("\n");
    // napi-rs loaders attach every per-candidate load failure as `cause`.
    const cause = (e as { cause?: unknown }).cause;
    if (Array.isArray(cause)) o.cause = cause.slice(0, 8).map((c) => (c instanceof Error ? `${c.name}: ${c.message}`.slice(0, 600) : String(c)));
    else if (cause instanceof Error) o.cause = `${cause.name}: ${cause.message}`.slice(0, 600);
    return o;
  }
  return String(e);
}

async function stage(fn: () => Promise<Json | undefined> | Json | undefined): Promise<Stage> {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const s: Stage = { ok: true, ms: Math.round(performance.now() - t0) };
    if (detail !== undefined) s.detail = detail;
    return s;
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), error: errJson(e) };
  }
}

function mappedObjects(): string[] {
  // Files mapped into this process: shows which shared objects / .node files
  // were actually loaded (not merely present on disk).
  const out = new Set<string>();
  for (const line of readFileSync("/proc/self/maps", "utf8").split("\n")) {
    const idx = line.indexOf("/");
    if (idx >= 0) out.add(line.slice(idx).replace(/ \(deleted\)$/, ""));
  }
  return [...out].sort();
}

function listTree(root: string, max = 200): { path: string; type: string; bytes: number }[] {
  const out: { path: string; type: string; bytes: number }[] = [];
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= max) return;
      const p = join(dir, ent.name);
      const type = ent.isDirectory() ? "dir" : ent.isSymbolicLink() ? "symlink" : ent.isFile() ? "file" : "other";
      out.push({ path: p.slice(root.length) || "/", type, bytes: type === "file" ? statSync(p).size : 0 });
      if (ent.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

const report: { [k: string]: Json } = {};

report.env = {
  bun: process.versions.bun ?? null,
  node_compat: process.versions.node ?? null,
  platform: process.platform,
  arch: process.arch,
  execPath: process.execPath,
  argv0: process.argv0,
  uid: process.getuid?.() ?? null,
  cwd: process.cwd(),
  nodeModulesPresentAtCwd: (() => {
    try {
      statSync(join(process.cwd(), "node_modules"));
      return true;
    } catch {
      return false;
    }
  })(),
  tmpdir: tmpdir(),
  kernel: readFileSync("/proc/sys/kernel/osrelease", "utf8").trim(),
};

const mapsBefore = mappedObjects();
const tmpBefore = new Set(readdirSync(tmpdir()));

// ---- import --------------------------------------------------------------
type Sdk = typeof import("@boxlite-ai/boxlite");
let sdk: Sdk | undefined;
report.import = await stage(async () => {
  sdk = await import("@boxlite-ai/boxlite");
  return { exports: Object.keys(sdk).length, hasJsBoxlite: typeof sdk.JsBoxlite === "function" };
});

const mapsAfter = mappedObjects();
const tmpAfter = readdirSync(tmpdir()).filter((n) => !tmpBefore.has(n));
report.assetsObservedAfterImport = {
  newMappedObjects: mapsAfter.filter((m) => !mapsBefore.includes(m)),
  newTmpEntries: tmpAfter,
};

// ---- init (no VM) ---------------------------------------------------------
const home = mkdtempSync(join(tmpdir(), "m0-issue1-home-"));
let runtime: InstanceType<Sdk["JsBoxlite"]> | undefined;
if (sdk) {
  const JsBoxlite = sdk.JsBoxlite;
  report.init = await stage(async () => {
    runtime = new JsBoxlite({ homeDir: home });
    const metrics = await runtime.metrics();
    const boxes = await runtime.listInfo();
    return { homeDir: home, metrics: metrics as unknown as Json, boxCount: boxes.length };
  });
} else {
  report.init = { ok: false, ms: 0, error: "skipped: import failed" } satisfies Stage;
}
report.homeTreeAfterInit = (() => {
  try {
    return listTree(home);
  } catch (e) {
    return errJson(e);
  }
})();

// ---- preflight: /dev/kvm ----------------------------------------------------
report.kvmPreflight = await stage(() => {
  const fd = openSync("/dev/kvm", constants.O_RDWR);
  closeSync(fd);
  return { openedReadWrite: true };
});

// ---- teardown ---------------------------------------------------------------
report.shutdown = await stage(async () => {
  if (runtime) await withTimeout(runtime.shutdown(5), 15_000, "shutdown");
});
report.mappedObjectsAtExit = mappedObjects();
report.homeTreeAtExit = (() => {
  try {
    return listTree(home);
  } catch (e) {
    return errJson(e);
  }
})();
if (!keepHome) rmSync(home, { recursive: true, force: true });

console.log(JSON.stringify(report, null, 2));
// Success requires every stage, including a clean runtime shutdown.
const allOk = (["import", "init", "shutdown"] as const).every((k) => (report[k] as unknown as Stage).ok);
process.exit(allOk ? 0 : 1);
