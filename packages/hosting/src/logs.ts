import { chmod, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Env values shorter than this are not redacted: they would mask ordinary words and prove nothing. */
export const MIN_REDACTED_VALUE_LENGTH = 4;
export const LOG_RING_BYTES = 256 * 1024;
export const PERSISTED_LOG_BYTES = 64 * 1024;
export const RETIRED_RING_RETENTION_MS = 60 * 60 * 1000;
export const MAX_RETIRED_RINGS = 20;
export const PERSISTED_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const PERSISTED_LOG_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_CHARS = 8 * 1024;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replaces every occurrence of an environment value of at least four characters with `[REDACTED:NAME]` in a
 * stream of arbitrarily split chunks. A value can straddle two chunks, so the last `longest - 1` characters of
 * the pending text are held back until more text arrives (or `flush`), and held text is re-scanned together with
 * the next chunk. When no value contains a newline, text up to the last newline is released at once (a match
 * cannot span it), so an idle process's last full line is not held hostage. At the end of the stream `flush`
 * also masks a trailing partial value (a prefix of a secret), so a cut-off secret never leaks its start.
 *
 * It redacts the exact value only: encodings of a value (base64, URL escapes, hex) are not recognised, and a
 * workload that transforms its secrets before printing them is outside what this can see. Documented in the
 * threat model.
 */
export class Redactor {
  readonly #secrets: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly #pattern: RegExp | undefined;
  readonly #longest: number;
  readonly #multiline: boolean;
  #held = "";

  constructor(values: Readonly<Record<string, string>>) {
    const secrets = Object.entries(values)
      .filter(([, value]) => value.length >= MIN_REDACTED_VALUE_LENGTH)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value.length - a.value.length || (a.name < b.name ? -1 : 1));
    this.#secrets = secrets;
    this.#pattern = secrets.length === 0 ? undefined : new RegExp(secrets.map((s) => escapeRegex(s.value)).join("|"), "g");
    this.#longest = secrets.length === 0 ? 0 : (secrets[0] as { value: string }).value.length;
    this.#multiline = secrets.some((s) => s.value.includes("\n"));
  }

  #nameOf(value: string): string {
    return (this.#secrets.find((s) => s.value === value) as { name: string }).name;
  }

  #replace(text: string): string {
    if (this.#pattern === undefined) return text;
    return text.replace(this.#pattern, (value) => `[REDACTED:${this.#nameOf(value)}]`);
  }

  /** Returns the part of the stream that is safe to emit now. */
  push(chunk: string): string {
    if (this.#pattern === undefined) return chunk;
    const buf = this.#held + chunk;
    let cut = Math.max(0, buf.length - (this.#longest - 1));
    if (!this.#multiline) cut = Math.max(cut, buf.lastIndexOf("\n") + 1);
    // A match that straddles the cut is released whole.
    const matcher = new RegExp(this.#pattern.source, "g");
    for (let m = matcher.exec(buf); m !== null; m = matcher.exec(buf)) {
      const end = m.index + m[0].length;
      if (m.index < cut && end > cut) cut = end;
      if (m.index >= cut) break;
    }
    this.#held = buf.slice(cut);
    return this.#replace(buf.slice(0, cut));
  }

  /** End of stream: releases the held text, masking a trailing partial secret. */
  flush(): string {
    if (this.#pattern === undefined) return "";
    let rest = this.#held;
    this.#held = "";
    let out = this.#replace(rest);
    // `out` has complete matches replaced; mask what is left of a secret that was cut off at the very end.
    for (const { name, value } of this.#secrets) {
      for (let length = Math.min(value.length - 1, out.length); length >= 1; length--) {
        if (out.endsWith(value.slice(0, length))) {
          out = `${out.slice(0, out.length - length)}[REDACTED:${name}]`;
          break;
        }
      }
    }
    rest = "";
    return out;
  }
}

export type LogStream = "stdout" | "stderr" | "system";
export type LogLine = { readonly at: number; readonly stream: LogStream; readonly text: string };

/**
 * A bounded ring of log lines (256 KiB of text). Output arrives in arbitrary chunks and is cut into lines per
 * stream; `system` lines are the supervisor's own events (fixed text, never tenant data). Redaction is the
 * caller's: only text that went through a `Redactor` belongs here.
 */
export class LogRing {
  readonly #lines: LogLine[] = [];
  readonly #partial: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
  readonly #capacity: number;
  #bytes = 0;

  constructor(capacityBytes: number = LOG_RING_BYTES) {
    this.#capacity = capacityBytes;
  }

  #push(line: LogLine): void {
    this.#lines.push(line);
    this.#bytes += Buffer.byteLength(line.text) + 1;
    while (this.#bytes > this.#capacity && this.#lines.length > 1) {
      const dropped = this.#lines.shift() as LogLine;
      this.#bytes -= Buffer.byteLength(dropped.text) + 1;
    }
  }

  /** Adds redacted output text of a stream, completing and storing every full line. */
  write(stream: "stdout" | "stderr", text: string, at: number): void {
    if (text === "") return;
    let pending = this.#partial[stream] + text;
    for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n")) {
      this.#line(stream, pending.slice(0, newline).replace(/\r$/, ""), at);
      pending = pending.slice(newline + 1);
    }
    while (pending.length > MAX_ENTRY_CHARS) {
      this.#line(stream, pending.slice(0, MAX_ENTRY_CHARS), at);
      pending = pending.slice(MAX_ENTRY_CHARS);
    }
    this.#partial[stream] = pending;
  }

  #line(stream: "stdout" | "stderr", text: string, at: number): void {
    for (let i = 0; i === 0 || i < text.length; i += MAX_ENTRY_CHARS) {
      this.#push({ at, stream, text: text.slice(i, i + MAX_ENTRY_CHARS) });
    }
  }

  /** Stores an unfinished line of a stream (the stream ended without a newline). */
  flush(stream: "stdout" | "stderr", at: number): void {
    const rest = this.#partial[stream];
    this.#partial[stream] = "";
    if (rest !== "") this.#line(stream, rest, at);
  }

  system(text: string, at: number): void {
    this.#push({ at, stream: "system", text });
  }

  /** The newest `tail` lines (default all), optionally only those at or after `since`. */
  lines(options: { readonly tail?: number; readonly since?: number } = {}): LogLine[] {
    let out = options.since === undefined ? [...this.#lines] : this.#lines.filter((line) => line.at >= (options.since as number));
    if (options.tail !== undefined) out = out.slice(-Math.max(0, options.tail));
    return out;
  }

  get bytes(): number {
    return this.#bytes;
  }

  /** The newest lines that fit in `maxBytes`, as text (for persisting a crashed instance's logs). */
  tailText(maxBytes: number): string {
    const rows: string[] = [];
    let size = 0;
    for (let i = this.#lines.length - 1; i >= 0; i--) {
      const line = this.#lines[i] as LogLine;
      const row = `${new Date(line.at).toISOString()} ${line.stream} ${line.text}\n`;
      size += Buffer.byteLength(row);
      if (size > maxBytes) break;
      rows.push(row);
    }
    return rows.reverse().join("");
  }
}

export type RetiredRing = { readonly key: string; readonly ring: LogRing; readonly retiredAt: number };

/** Rings of destroyed instances, kept for an hour (at most 20), newest last. */
export class RetiredRings {
  readonly #rings: RetiredRing[] = [];
  readonly #now: () => number;
  constructor(now: () => number) {
    this.#now = now;
  }
  retire(key: string, ring: LogRing): void {
    this.#prune();
    this.#rings.push({ key, ring, retiredAt: this.#now() });
    while (this.#rings.length > MAX_RETIRED_RINGS) this.#rings.shift();
  }
  /** The newest retired ring for `key`. */
  find(key: string): RetiredRing | undefined {
    this.#prune();
    for (let i = this.#rings.length - 1; i >= 0; i--) if ((this.#rings[i] as RetiredRing).key === key) return this.#rings[i];
    return undefined;
  }
  get size(): number {
    this.#prune();
    return this.#rings.length;
  }
  #prune(): void {
    const cutoff = this.#now() - RETIRED_RING_RETENTION_MS;
    while (this.#rings.length > 0 && (this.#rings[0] as RetiredRing).retiredAt < cutoff) this.#rings.shift();
  }
}

/**
 * Logs of crashed or failed instances kept on disk: `<dir>/<instance id>.log`, mode 0600, holding the last 64 KiB
 * (already redacted), removed after 7 days and trimmed to 32 MiB in total (oldest first). File times are set to
 * the supervisor's clock, so retention follows the same time as everything else.
 */
export class PersistentLogs {
  readonly #dir: string;
  readonly #now: () => number;
  constructor(dir: string, now: () => number) {
    this.#dir = dir;
    this.#now = now;
  }

  async write(instanceId: string, text: string): Promise<void> {
    if (!/^rin_[A-Za-z0-9_-]{1,36}$/.test(instanceId)) throw new RangeError("instance id must be rin_<id>");
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const file = join(this.#dir, `${instanceId}.log`);
    const tmp = `${file}.tmp`;
    await writeFile(tmp, text, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
    const at = new Date(this.#now());
    await utimes(file, at, at);
    await this.prune();
  }

  async read(instanceId: string): Promise<string | undefined> {
    if (!/^rin_[A-Za-z0-9_-]{1,36}$/.test(instanceId)) return undefined;
    try {
      return await readFile(join(this.#dir, `${instanceId}.log`), "utf8");
    } catch {
      return undefined;
    }
  }

  async prune(): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(this.#dir)).filter((name) => /^rin_[A-Za-z0-9_-]+\.log$/.test(name));
    } catch {
      return;
    }
    const files: Array<{ name: string; size: number; at: number }> = [];
    for (const name of names) {
      const info = await stat(join(this.#dir, name)).catch(() => undefined);
      if (info?.isFile()) files.push({ name, size: info.size, at: info.mtimeMs });
    }
    const cutoff = this.#now() - PERSISTED_LOG_RETENTION_MS;
    let total = 0;
    const keep: typeof files = [];
    for (const file of files.sort((a, b) => b.at - a.at)) {
      if (file.at < cutoff) await rm(join(this.#dir, file.name), { force: true });
      else {
        total += file.size;
        keep.push(file);
      }
    }
    for (let i = keep.length - 1; i >= 0 && total > PERSISTED_LOG_TOTAL_BYTES; i--) {
      const file = keep[i] as (typeof keep)[number];
      await rm(join(this.#dir, file.name), { force: true });
      total -= file.size;
    }
  }
}
