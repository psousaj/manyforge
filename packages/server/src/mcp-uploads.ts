/**
 * Staging for uploads made through the remote MCP tools.
 *
 * An agent that is not on this machine sends the files of a static site in pieces. They are written under
 * `<dataRoot>/mcp-staging/<upload id>/` and committed through the same `uploadArtifact` path of the SDK
 * as every other upload, in-process, so manifest checks, size and digest verification and the artifact
 * store's own limits all apply unchanged.
 *
 * - Tenant-chosen paths never touch the filesystem: staged files are named by their index (`0`, `1`, ...),
 *   and paths live only in memory until the manifest is built. Directories are 0700, files 0600, and the
 *   whole tree is deleted at startup and on shutdown.
 * - Every path passes `validateArtifactPath` (the manifest's own rules) before anything is written.
 * - A session belongs to the grant that began it. Another grant gets the same `upload_not_found` as for an
 *   unknown id.
 * - Sessions are bounded: bytes, entries, concurrent sessions (per grant and in total), a hard lifetime and an
 *   idle timeout. Expired ones are removed by `sweep()`, which also runs on every `begin`.
 * - Writes are resumable: `offset` must equal what was already received, otherwise the call fails with the
 *   current count. Base64 is decoded strictly. `size` and `sha256` are optional and verified when given.
 */
import { createHash, randomBytes, type Hash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  ArtifactManifestError,
  parseArtifactManifest,
  validateArtifactPath,
  type ArtifactLimits,
} from "@manyforge/artifacts";
import {
  ToolInputError,
  type FileState,
  type FinishOutcome,
  type PutFileChunk,
  type UploadHooks,
  type UploadLimitsView,
} from "@manyforge/mcp-tools";
import type { ManyForgeClient } from "@manyforge/sdk";

const UPLOAD_ID = /^mfu_[A-Za-z0-9_-]{22}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export type UploadStagingOptions = {
  /** `<dataRoot>/mcp-staging`. Created (0700) on first use; `prepareStagingRoot` empties it at startup. */
  readonly root: string;
  readonly limits: ArtifactLimits;
  readonly now: () => number;
  /** Open (not yet committed) sessions per grant. Default 2. */
  readonly maxSessionsPerGrant?: number;
  /** Sessions in total. Default 8. */
  readonly maxSessions?: number;
  /** Hard lifetime of a session. Default 1 hour. */
  readonly sessionTtlMs?: number;
  /** A session untouched this long is dropped. Default 15 minutes. */
  readonly idleTtlMs?: number;
  /** How long a committed session still answers `finish_upload` with its result. Default 10 minutes. */
  readonly doneRetentionMs?: number;
  /** Decoded bytes accepted by one `put_files` call. Default 2 MiB (a 4 MiB request body holds its base64). */
  readonly maxBytesPerCall?: number;
  readonly maxFilesPerCall?: number;
  /** Staged bytes across every session. Default twice the artifact total limit. */
  readonly maxStagingBytes?: number;
  /** How long `finish_upload` waits for the commit before answering `committing`. Default 20 s. */
  readonly finishWaitMs?: number;
};

/** Empties and recreates the staging root with mode 0700. Run once at startup, before any request. */
export async function prepareStagingRoot(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
}

type StagedFile = {
  readonly index: number;
  readonly path: string;
  received: number;
  size: number | undefined;
  declaredSha256: string | undefined;
  hash: Hash;
  complete: boolean;
  digest: string | undefined;
};

type CommitOutcome = { readonly ok: true; readonly result: Extract<FinishOutcome, { status: "committed" }> } | { readonly ok: false; readonly error: unknown };

type Session = {
  readonly id: string;
  readonly owner: string;
  readonly projectId: string;
  readonly dir: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  touchedAt: number;
  readonly files: Map<string, StagedFile>;
  /** Every proper directory prefix of a staged path, to refuse a file where a directory already is. */
  readonly directories: Set<string>;
  nextIndex: number;
  totalReceived: number;
  state: "open" | "committing" | "done";
  commit: Promise<CommitOutcome> | undefined;
  /** A background commit failure no `finish_upload` call was waiting for; reported once, then cleared. */
  failure: unknown;
  result: Extract<FinishOutcome, { status: "committed" }> | undefined;
  doneAt: number | undefined;
  /** Serialises state changes of one session. */
  tail: Promise<unknown>;
};

/** Standard base64, canonical padding, no whitespace. `undefined` when it is anything else. */
export function decodeStrictBase64(text: string): Buffer | undefined {
  if (text.length % 4 !== 0 || !BASE64.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : undefined;
}

const perFileCeiling = (limits: ArtifactLimits) => Math.max(limits.maxFileBytes, limits.maxDynamicFileBytes ?? 0);

export class UploadStaging {
  readonly #options: Required<Omit<UploadStagingOptions, "root" | "limits" | "now">> & Pick<UploadStagingOptions, "root" | "limits" | "now">;
  readonly #sessions = new Map<string, Session>();
  #stagedBytes = 0;

  constructor(options: UploadStagingOptions) {
    this.#options = {
      maxSessionsPerGrant: 2,
      maxSessions: 8,
      sessionTtlMs: 3_600_000,
      idleTtlMs: 900_000,
      doneRetentionMs: 600_000,
      maxBytesPerCall: 2 * 1024 * 1024,
      maxFilesPerCall: 50,
      maxStagingBytes: options.limits.maxTotalBytes * 2,
      finishWaitMs: 20_000,
      ...options,
    };
  }

  get limitsView(): UploadLimitsView {
    const { limits, maxBytesPerCall, maxFilesPerCall } = this.#options;
    return {
      maxFiles: limits.maxEntries,
      maxTotalBytes: limits.maxTotalBytes,
      maxFileBytes: limits.maxFileBytes,
      maxDynamicFileBytes: perFileCeiling(limits),
      maxPathBytes: limits.maxPathBytes,
      maxBytesPerCall,
      maxFilesPerCall,
    };
  }

  /** Open sessions plus committed ones still remembered (tests). */
  get sessionCount(): number {
    return this.#sessions.size;
  }

  get stagedBytes(): number {
    return this.#stagedBytes;
  }

  /**
   * Takes every expired session out of the table and gives its bytes back, synchronously: a slot or a
   * byte freed by expiry is usable by the very next call, with no await in between. Returns them so the
   * caller can delete their files.
   */
  #collectExpired(): Session[] {
    const now = this.#options.now();
    const expired: Session[] = [];
    for (const session of [...this.#sessions.values()]) {
      if (session.state === "committing") continue;
      const gone =
        session.state === "done"
          ? now - (session.doneAt ?? now) >= this.#options.doneRetentionMs
          : now >= session.expiresAt || now - session.touchedAt >= this.#options.idleTtlMs;
      if (!gone) continue;
      this.#sessions.delete(session.id);
      this.#stagedBytes -= session.totalReceived;
      session.totalReceived = 0;
      expired.push(session);
    }
    return expired;
  }

  /** Removes expired sessions and their files. */
  async sweep(): Promise<void> {
    await Promise.all(this.#collectExpired().map((session) => rm(session.dir, { recursive: true, force: true })));
  }

  /** Deletes every session and the staging tree (shutdown). */
  async shutdown(): Promise<void> {
    this.#sessions.clear();
    this.#stagedBytes = 0;
    await rm(this.#options.root, { recursive: true, force: true });
  }

  async #drop(session: Session): Promise<void> {
    if (this.#sessions.get(session.id) !== session) return;
    this.#sessions.delete(session.id);
    this.#stagedBytes -= session.totalReceived;
    session.totalReceived = 0;
    await rm(session.dir, { recursive: true, force: true });
  }

  #find(uploadId: string, owner: string): Session {
    const session = UPLOAD_ID.test(uploadId) ? this.#sessions.get(uploadId) : undefined;
    const now = this.#options.now();
    if (
      session === undefined ||
      session.owner !== owner ||
      (session.state === "open" && (now >= session.expiresAt || now - session.touchedAt >= this.#options.idleTtlMs))
    ) {
      throw new ToolInputError("upload_not_found", "no such upload (unknown, expired or not yours)");
    }
    return session;
  }

  /** Runs `job` after every earlier operation on the session finished. */
  #serialized<T>(session: Session, job: () => Promise<T>): Promise<T> {
    const run = session.tail.then(job, job);
    session.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The upload tools' hooks for one request: bound to the grant (`owner`) and to a client acting with its scope. */
  hooksFor(owner: string, client: Pick<ManyForgeClient, "listReleases" | "uploadArtifact">): UploadHooks {
    return {
      begin: (projectId) => this.#begin(owner, projectId, client),
      put: (uploadId, files) => this.#put(owner, uploadId, files),
      finish: (uploadId) => this.#finish(owner, uploadId, client),
      abort: (uploadId) => this.#abort(owner, uploadId),
    };
  }

  async #begin(owner: string, projectId: string, client: Pick<ManyForgeClient, "listReleases">) {
    // Everything that decides whether this call may have a slot happens before the first await, and the
    // slot is taken in the same breath: concurrent calls cannot all pass the check and then all add.
    const expired = this.#collectExpired();
    const mine = [...this.#sessions.values()].filter((s) => s.owner === owner && s.state !== "done").length;
    if (mine >= this.#options.maxSessionsPerGrant) {
      void Promise.all(expired.map((session) => rm(session.dir, { recursive: true, force: true })));
      throw new ToolInputError("too_many_uploads", "this grant already has the maximum number of open uploads; finish or abort one", { limit: this.#options.maxSessionsPerGrant });
    }
    if (this.#sessions.size >= this.#options.maxSessions) {
      void Promise.all(expired.map((session) => rm(session.dir, { recursive: true, force: true })));
      throw new ToolInputError("server_busy", "too many uploads are in progress on the server; try again later");
    }
    const id = `mfu_${randomBytes(16).toString("base64url")}`;
    const dir = join(this.#options.root, id);
    const now = this.#options.now();
    const session: Session = {
      id,
      owner,
      projectId,
      dir,
      createdAt: now,
      expiresAt: now + this.#options.sessionTtlMs,
      touchedAt: now,
      files: new Map(),
      directories: new Set(),
      nextIndex: 0,
      totalReceived: 0,
      state: "open",
      commit: undefined,
      failure: undefined,
      result: undefined,
      doneAt: undefined,
      tail: Promise.resolve(),
    };
    this.#sessions.set(id, session); // the reservation: nobody has the id yet, but the slot is counted
    try {
      await Promise.all(expired.map((old) => rm(old.dir, { recursive: true, force: true })));
      // The REST API decides whether this grant may touch the project: an unknown project and one the
      // grant is not scoped to are the same 404, thrown here as the tool's error.
      await client.listReleases(projectId, { limit: 1 });
      await mkdir(this.#options.root, { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 });
      await chmod(dir, 0o700);
    } catch (error) {
      // Give the slot back and leave nothing behind.
      if (this.#sessions.get(id) === session) this.#sessions.delete(id);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    return { uploadId: id, expiresAt: new Date(session.expiresAt).toISOString(), limits: this.limitsView };
  }

  async #put(owner: string, uploadId: string, chunks: readonly PutFileChunk[]) {
    const session = this.#find(uploadId, owner);
    return this.#serialized(session, async () => {
      if (session.state === "committing") throw new ToolInputError("upload_busy", "the upload is being committed");
      if (session.state === "done") throw new ToolInputError("upload_finished", "the upload was already committed");
      if (this.#sessions.get(session.id) !== session) throw new ToolInputError("upload_not_found", "no such upload (unknown, expired or not yours)");
      if (chunks.length > this.#options.maxFilesPerCall) {
        throw new ToolInputError("call_too_large", "too many files in one call", { limit: this.#options.maxFilesPerCall });
      }
      session.touchedAt = this.#options.now();
      const applied: FileState[] = [];
      let decoded = 0;
      try {
        for (const chunk of chunks) {
          const bytes = decodeStrictBase64(chunk.dataBase64);
          if (bytes === undefined) throw new ToolInputError("invalid_base64", "data_base64 is not strict standard base64", { path: chunk.path });
          decoded += bytes.byteLength;
          if (decoded > this.#options.maxBytesPerCall) {
            throw new ToolInputError("call_too_large", "too many bytes in one call; send smaller chunks", { limit: this.#options.maxBytesPerCall });
          }
          applied.push(await this.#apply(session, chunk, bytes));
        }
      } catch (error) {
        if (error instanceof ToolInputError) {
          throw new ToolInputError(error.code, error.message, { ...error.details, applied: applied.map((file) => ({ ...file })) });
        }
        throw error;
      }
      return { files: applied, fileCount: session.files.size, totalReceived: session.totalReceived };
    });
  }

  async #apply(session: Session, chunk: PutFileChunk, bytes: Buffer): Promise<FileState> {
    const { limits } = this.#options;
    let path: string;
    try {
      path = validateArtifactPath(chunk.path, limits);
    } catch (error) {
      if (error instanceof ArtifactManifestError) {
        throw new ToolInputError("invalid_path", "the path is not a canonical relative POSIX path within the limits", { reason: error.code });
      }
      throw error;
    }
    if (chunk.size !== undefined && (!Number.isSafeInteger(chunk.size) || chunk.size < 0)) throw new ToolInputError("invalid_size", "size must be a non-negative integer", { path });
    // Files arrive in any order, so whether this is a dynamic artifact is not known yet: a chunk is held to the higher
    // limit and finish_upload's manifest check refuses a static artifact with a file over `maxFileBytes`.
    const maxFile = perFileCeiling(limits);
    if (chunk.size !== undefined && chunk.size > maxFile) throw new ToolInputError("file_too_large", "the file exceeds the per-file limit", { path, limit: maxFile });
    if (chunk.sha256 !== undefined && !SHA256_HEX.test(chunk.sha256)) throw new ToolInputError("invalid_digest", "sha256 must be 64 lowercase hex characters", { path });

    let file = session.files.get(path);
    const isNew = file === undefined;
    if (file === undefined) {
      if (chunk.offset !== 0) throw new ToolInputError("offset_mismatch", "the file has not been started; its first chunk has offset 0", { path, received: 0 });
      if (session.files.size >= limits.maxEntries) throw new ToolInputError("too_many_files", "the upload has the maximum number of files", { limit: limits.maxEntries });
      this.#checkConflict(session, path);
      file = { index: session.nextIndex, path, received: 0, size: undefined, declaredSha256: undefined, hash: createHash("sha256"), complete: false, digest: undefined };
    } else {
      if (file.complete) throw new ToolInputError("file_complete", "the file is already complete", { path, received: file.received });
      if (chunk.offset !== file.received) throw new ToolInputError("offset_mismatch", "offset must equal the bytes already received", { path, received: file.received });
    }

    if (chunk.size !== undefined) {
      if (file.size !== undefined && file.size !== chunk.size) throw new ToolInputError("size_changed", "size differs from the one given before", { path });
      if (file.received + bytes.byteLength > chunk.size) throw new ToolInputError("size_exceeded", "more bytes than the declared size", { path, size: chunk.size });
    } else if (file.size !== undefined && file.received + bytes.byteLength > file.size) {
      throw new ToolInputError("size_exceeded", "more bytes than the declared size", { path, size: file.size });
    }
    if (chunk.sha256 !== undefined && file.declaredSha256 !== undefined && file.declaredSha256 !== chunk.sha256) {
      throw new ToolInputError("digest_changed", "sha256 differs from the one given before", { path });
    }
    if (file.received + bytes.byteLength > maxFile) throw new ToolInputError("file_too_large", "the file exceeds the per-file limit", { path, limit: maxFile });
    if (session.totalReceived + bytes.byteLength > limits.maxTotalBytes) throw new ToolInputError("upload_too_large", "the upload exceeds the total size limit", { limit: limits.maxTotalBytes });
    if (this.#stagedBytes + bytes.byteLength > this.#options.maxStagingBytes) throw new ToolInputError("server_busy", "the staging area is full; try again later");

    const size = chunk.size ?? file.size;
    const finishing = chunk.last === true || (size !== undefined && file.received + bytes.byteLength === size);
    if (chunk.last === true && size !== undefined && file.received + bytes.byteLength !== size) {
      throw new ToolInputError("size_mismatch", "last: true but the received bytes differ from the declared size", { path, received: file.received, size });
    }

    // Everything checked. Take the bytes before the first await (concurrent calls into other sessions must
    // see them), and give them back if the write does not happen.
    this.#stagedBytes += bytes.byteLength;
    session.totalReceived += bytes.byteLength;
    try {
      // Write at the position this file has reached, then cut the file there: whatever a failed earlier
      // attempt left beyond it is overwritten or removed, never appended after.
      const handle = await open(join(session.dir, String(file.index)), constants.O_RDWR | constants.O_CREAT, 0o600);
      try {
        await handle.chmod(0o600);
        await handle.write(bytes, 0, bytes.byteLength, file.received);
        await handle.truncate(file.received + bytes.byteLength);
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.#stagedBytes -= bytes.byteLength;
      session.totalReceived -= bytes.byteLength;
      throw error;
    }
    if (isNew) {
      session.nextIndex += 1;
      session.files.set(path, file);
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) session.directories.add(parts.slice(0, i).join("/"));
    }
    file.hash.update(bytes);
    file.received += bytes.byteLength;
    file.size = size;
    if (chunk.sha256 !== undefined) file.declaredSha256 = chunk.sha256;

    if (finishing) {
      file.complete = true;
      file.digest = file.hash.digest("hex");
      if (file.declaredSha256 !== undefined && file.declaredSha256 !== file.digest) {
        await this.#discardFile(session, file);
        throw new ToolInputError("digest_mismatch", "the file's SHA-256 differs from the one given; the file was discarded, send it again", { path });
      }
    }
    return { path, received: file.received, complete: file.complete };
  }

  async #discardFile(session: Session, file: StagedFile): Promise<void> {
    session.files.delete(file.path);
    session.totalReceived -= file.received;
    this.#stagedBytes -= file.received;
    await rm(join(session.dir, String(file.index)), { force: true });
    // Rebuild the directory prefixes from what remains.
    session.directories.clear();
    for (const path of session.files.keys()) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) session.directories.add(parts.slice(0, i).join("/"));
    }
  }

  #checkConflict(session: Session, path: string): void {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (session.files.has(parts.slice(0, i).join("/"))) throw new ToolInputError("path_conflict", "a file already exists where this path needs a directory", { path });
    }
    if (session.directories.has(path)) throw new ToolInputError("path_conflict", "a directory already exists where this path is a file", { path });
  }

  async #finish(owner: string, uploadId: string, client: Pick<ManyForgeClient, "uploadArtifact">): Promise<FinishOutcome> {
    const session = this.#find(uploadId, owner);
    // The state change happens under the session lock; waiting for the commit must not.
    type Started = { readonly done: Extract<FinishOutcome, { status: "committed" }> } | { readonly commit: Promise<CommitOutcome> };
    const started = await this.#serialized(session, async (): Promise<Started> => {
      if (session.state === "done" && session.result !== undefined) return { done: session.result };
      if (session.commit !== undefined && session.state === "committing") return { commit: session.commit };
      if (session.failure !== undefined) {
        const failure = session.failure;
        session.failure = undefined;
        throw failure;
      }
      session.touchedAt = this.#options.now();
      if (session.files.size === 0) throw new ToolInputError("empty_upload", "no files were uploaded");
      const incomplete = [...session.files.values()].filter((file) => !file.complete);
      if (incomplete.length > 0) {
        throw new ToolInputError("incomplete_files", "some files are not complete; finish them (size reached or last: true) before finish_upload", {
          count: incomplete.length,
          paths: incomplete.slice(0, 20).map((file) => ({ path: file.path, received: file.received, ...(file.size !== undefined ? { size: file.size } : {}) })),
        });
      }
      session.state = "committing";
      session.commit = this.#commit(session, client);
      return { commit: session.commit };
    });
    if ("done" in started) return started.done;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol("timeout");
    const outcome = await Promise.race([
      started.commit,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), this.#options.finishWaitMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (outcome === timedOut) return { status: "committing" };
    if (outcome.ok) return outcome.result;
    // This call was waiting, so it reports the failure; do not report it a second time.
    if (session.failure === outcome.error) session.failure = undefined;
    throw outcome.error;
  }

  /** Builds the manifest from the staged files and uploads them through the SDK's real `uploadArtifact`. Never rejects. */
  async #commit(session: Session, client: Pick<ManyForgeClient, "uploadArtifact">): Promise<CommitOutcome> {
    try {
      const entries = [...session.files.values()].map((file) => ({ path: file.path, size: file.received, sha256: file.digest as string }));
      let manifest;
      try {
        manifest = parseArtifactManifest({ version: 1, entries }, this.#options.limits);
      } catch (error) {
        if (error instanceof ArtifactManifestError) {
          throw new ToolInputError("invalid_manifest", "the staged files do not form a valid artifact", { reason: error.code });
        }
        throw error;
      }
      const byPath = new Map([...session.files.values()].map((file) => [file.path, file.index]));
      const uploaded = await client.uploadArtifact(
        session.projectId,
        manifest,
        (entry) => Bun.file(join(session.dir, String(byPath.get(entry.path)))).stream() as AsyncIterable<Uint8Array>,
        this.#options.limits,
      );
      const result = { status: "committed" as const, projectId: session.projectId, digest: uploaded.digest, created: uploaded.created, fileCount: uploaded.fileCount, totalBytes: uploaded.totalBytes, runtime: uploaded.runtime };
      session.result = result;
      session.state = "done";
      session.doneAt = this.#options.now();
      // The bytes are in the artifact store now; the staged copies are not needed.
      this.#stagedBytes -= session.totalReceived;
      session.totalReceived = 0;
      await rm(session.dir, { recursive: true, force: true });
      return { ok: true, result };
    } catch (error) {
      session.state = "open";
      session.commit = undefined;
      session.failure = error;
      return { ok: false, error };
    }
  }

  async #abort(owner: string, uploadId: string): Promise<{ aborted: true }> {
    const session = this.#find(uploadId, owner);
    return this.#serialized(session, async () => {
      if (session.state === "committing") throw new ToolInputError("upload_busy", "the upload is being committed and cannot be aborted now");
      await this.#drop(session);
      return { aborted: true as const };
    });
  }
}
