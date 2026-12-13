import { lstat, realpath } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { ManyForgeClientError } from "@manyforge/sdk";

/** The upload root cannot be used. Distinct from a problem with the directory an agent asked to upload. */
export class UploadRootError extends Error {
  override readonly name = "UploadRootError";
  readonly code = "invalid_upload_root";
}

/**
 * Resolves symlinks in the upload root and checks it is a usable directory other than the
 * filesystem root (which would confine nothing). Returns the real path. Messages carry only the errno.
 */
export async function resolveUploadRoot(root: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(root);
    const info = await lstat(real);
    if (!info.isDirectory()) throw new UploadRootError("the upload root is not a directory");
  } catch (error) {
    if (error instanceof UploadRootError) throw error;
    const errno = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "error";
    throw new UploadRootError(`the upload root is not usable (${errno})`);
  }
  if (dirname(real) === real) {
    throw new UploadRootError("the upload root must not be the filesystem root; set MANYFORGE_UPLOAD_ROOT or, deliberately, MANYFORGE_UPLOAD_ROOT_UNRESTRICTED=1");
  }
  return real;
}

/** Local-path uploads, available on the stdio surface only: the agent's machine is where the directory lives. */
export type LocalUploads = {
  /**
   * Confines every `directory` argument: its real path must be inside this directory's real path.
   * `null` lifts the confinement and must be an explicit decision (see `MANYFORGE_UPLOAD_ROOT_UNRESTRICTED`).
   */
  readonly uploadRoot: string | null;
};

/** Resolves a `directory` argument against the upload root; throws `ManyForgeClientError` / `UploadRootError`. */
export async function confineDirectory(uploadRoot: string | null, directory: string): Promise<string> {
  if (uploadRoot === null) return directory;
  const root = await resolveUploadRoot(uploadRoot); // a root that went bad is reported as a root error, not a directory error
  let real: string;
  try {
    real = await realpath(resolve(directory));
  } catch (error) {
    const errno = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "error";
    throw new ManyForgeClientError("invalid_directory", `artifact directory is not readable (${errno})`);
  }
  if (real !== root && !real.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new ManyForgeClientError("invalid_directory", "directory is outside the upload root");
  }
  return real;
}
