import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";

export type McpConfig = {
  readonly baseUrl: string;
  readonly token: string;
  /**
   * Directory that upload `directory` arguments must stay inside: `MANYFORGE_UPLOAD_ROOT`, or the
   * process's working directory by default. `null` only when `MANYFORGE_UPLOAD_ROOT_UNRESTRICTED=1`.
   */
  readonly uploadRoot: string | null;
};

export class McpConfigError extends Error {
  override readonly name = "McpConfigError";
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid configuration: ${problems.join("; ")}`);
    this.problems = problems;
  }
}

/** The upload root cannot be used. Distinct from a problem with the directory an agent asked to upload. */
export class UploadRootError extends Error {
  override readonly name = "UploadRootError";
  readonly code = "invalid_upload_root";
}

const KNOWN = new Set(["MANYFORGE_URL", "MANYFORGE_TOKEN", "MANYFORGE_UPLOAD_ROOT", "MANYFORGE_UPLOAD_ROOT_UNRESTRICTED"]);

/**
 * Reads the agent-side configuration from the environment. Messages name variables and never echo
 * their values (the token in particular). `cwd` is the default upload root.
 */
export function loadMcpConfig(env: Readonly<Record<string, string | undefined>>, cwd: string = process.cwd()): McpConfig {
  const problems: string[] = [];
  const baseUrl = env.MANYFORGE_URL;
  const token = env.MANYFORGE_TOKEN;
  if (baseUrl === undefined || baseUrl === "") problems.push("MANYFORGE_URL is required");
  if (token === undefined || token === "") problems.push("MANYFORGE_TOKEN is required");
  const explicitRoot = env.MANYFORGE_UPLOAD_ROOT === "" ? undefined : env.MANYFORGE_UPLOAD_ROOT;
  const unrestrictedRaw = env.MANYFORGE_UPLOAD_ROOT_UNRESTRICTED;
  const unrestricted = unrestrictedRaw === "1";
  if (unrestrictedRaw !== undefined && unrestrictedRaw !== "" && !unrestricted) {
    problems.push("MANYFORGE_UPLOAD_ROOT_UNRESTRICTED must be exactly 1 to lift the upload confinement");
  }
  if (explicitRoot !== undefined && !explicitRoot.startsWith("/")) problems.push("MANYFORGE_UPLOAD_ROOT must be an absolute path");
  if (unrestricted && explicitRoot !== undefined) {
    problems.push("MANYFORGE_UPLOAD_ROOT and MANYFORGE_UPLOAD_ROOT_UNRESTRICTED=1 are mutually exclusive");
  }
  for (const name of Object.keys(env)) {
    if (name.startsWith("MANYFORGE_") && !KNOWN.has(name)) problems.push(`unknown variable ${name}`);
  }
  if (problems.length > 0) throw new McpConfigError(problems);
  return { baseUrl: baseUrl as string, token: token as string, uploadRoot: unrestricted ? null : (explicitRoot ?? cwd) };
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
