import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { SandboxError, type RequestIssueReason } from "@manyforge/sandbox";

const MAX_PATH_LENGTH = 4096;

/** Absolute, normalised path without NUL, backslashes, empty, `.` or `..` segments. */
export function isSafeAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_LENGTH) return false;
  if (!value.startsWith("/") || value === "/") return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return false;
  return value
    .slice(1)
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function invalidRequest(field: string, reason: RequestIssueReason): SandboxError {
  return new SandboxError({ code: "invalid_request", field, reason });
}

export type StagedFile = {
  /** Directory holding exactly one file named like the final destination (copy semantics follow `docker cp`). */
  readonly directory: string;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  dispose(): Promise<void>;
};

export async function createStagingDirectory(stagingRoot: string): Promise<string> {
  await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const directory = join(stagingRoot, randomBytes(12).toString("hex"));
  await fs.mkdir(directory, { mode: 0o700 });
  return directory;
}

/**
 * Copies a host file into a private staging directory so the bytes that are hashed, size-checked and sent
 * to the guest are the same bytes. The source is opened with O_NOFOLLOW and must be a regular file; the
 * copy never reads more than `maxBytes + 1` bytes even if the file grows while it is read.
 */
export async function stageHostFile(options: {
  readonly stagingRoot: string;
  readonly hostPath: string;
  readonly destinationName: string;
  readonly maxBytes: number;
  readonly expectedSha256?: string;
}): Promise<StagedFile> {
  let source: fs.FileHandle;
  try {
    source = await fs.open(options.hostPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new SandboxError({ code: "not_found" });
    throw invalidRequest("hostPath", code === "ELOOP" ? "not_regular_file" : "invalid_path");
  }
  const directory = await createStagingDirectory(options.stagingRoot);
  const path = join(directory, options.destinationName);
  const dispose = async (): Promise<void> => {
    await fs.rm(directory, { recursive: true, force: true });
  };
  try {
    const stat = await source.stat();
    if (!stat.isFile()) throw invalidRequest("hostPath", "not_regular_file");
    if (stat.size > options.maxBytes) throw invalidRequest("hostPath", "size_limit");
    const target = await fs.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const hash = createHash("sha256");
    let total = 0;
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > options.maxBytes) throw invalidRequest("hostPath", "size_limit");
        hash.update(buffer.subarray(0, bytesRead));
        await target.write(buffer, 0, bytesRead);
      }
    } finally {
      await target.close();
    }
    const sha256 = hash.digest("hex");
    if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
      throw invalidRequest("expectedSha256", "digest_mismatch");
    }
    return { directory, path, bytes: total, sha256, dispose };
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    await source.close();
  }
}

/** Reserves a private staging directory for a copy out of the guest. */
export async function reserveStagingFile(
  stagingRoot: string,
  destinationName: string,
): Promise<{ readonly directory: string; readonly path: string; dispose(): Promise<void> }> {
  const directory = await createStagingDirectory(stagingRoot);
  return {
    directory,
    path: join(directory, destinationName),
    dispose: async () => {
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

/**
 * Moves a staged, guest-produced file to the host destination after checking it is a regular file within
 * the size limit. The destination must not exist (no overwrite, no following of existing links).
 */
export async function publishStagedFile(options: {
  readonly stagedPath: string;
  readonly hostPath: string;
  readonly maxBytes: number;
}): Promise<number> {
  let stat;
  try {
    stat = await fs.lstat(options.stagedPath);
  } catch {
    throw new SandboxError({ code: "not_found" });
  }
  if (!stat.isFile()) throw invalidRequest("sandboxPath", "not_regular_file");
  if (stat.size > options.maxBytes) throw invalidRequest("sandboxPath", "size_limit");
  try {
    await fs.copyFile(options.stagedPath, options.hostPath, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw invalidRequest("hostPath", "already_exists");
    throw error;
  }
  await fs.chmod(options.hostPath, 0o600);
  return stat.size;
}

export function destinationName(path: string): string {
  return basename(path);
}
