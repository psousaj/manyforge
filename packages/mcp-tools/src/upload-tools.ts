/**
 * Upload tools of the remote surface. An agent on another machine cannot hand over a directory, so it
 * stages files over several calls and then commits them as one immutable artifact:
 *
 *   begin_upload -> put_files (repeat, resumable) -> finish_upload   (or abort_upload)
 *
 * The tools are thin: staging, limits and the commit live behind `UploadHooks`, which the remote
 * server implements (`packages/server/src/mcp-uploads.ts`).
 */
import { z } from "zod";
import { RUNTIME_SUMMARY, type RuntimeSummaryView } from "./runtime-summary";
import { defineTool, type ToolDefinition } from "./tools";

export type UploadLimitsView = {
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
  /** Per-file limit of an artifact with `.manyforge/runtime.json`. */
  readonly maxDynamicFileBytes: number;
  readonly maxPathBytes: number;
  /** Decoded bytes accepted by one put_files call. */
  readonly maxBytesPerCall: number;
  readonly maxFilesPerCall: number;
};

export type PutFileChunk = {
  readonly path: string;
  readonly offset: number;
  readonly dataBase64: string;
  readonly size?: number | undefined;
  readonly sha256?: string | undefined;
  readonly last?: boolean | undefined;
};

export type FileState = { readonly path: string; readonly received: number; readonly complete: boolean };

export type FinishOutcome =
  | { readonly status: "committed"; readonly projectId: string; readonly digest: string; readonly created: boolean; readonly fileCount: number; readonly totalBytes: number; readonly runtime: RuntimeSummaryView | null }
  | { readonly status: "committing" };

export type UploadHooks = {
  begin(projectId: string): Promise<{ readonly uploadId: string; readonly expiresAt: string; readonly limits: UploadLimitsView }>;
  put(uploadId: string, files: readonly PutFileChunk[]): Promise<{ readonly files: readonly FileState[]; readonly fileCount: number; readonly totalReceived: number }>;
  finish(uploadId: string): Promise<FinishOutcome>;
  abort(uploadId: string): Promise<{ readonly aborted: true }>;
};

const PROJECT_ID = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "malformed project id").describe("Project id, for example prj_...");
const UPLOAD_ID = z.string().regex(/^mfu_[A-Za-z0-9_-]{22}$/, "malformed upload id").describe("Upload id from begin_upload");
const SHA256 = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters");

export function createRemoteUploadTools(hooks: UploadHooks): readonly ToolDefinition[] {
  const limitsShape = z.object({
    maxFiles: z.number().int(),
    maxTotalBytes: z.number().int(),
    maxFileBytes: z.number().int(),
    maxDynamicFileBytes: z.number().int().describe("Per-file limit of an artifact with .manyforge/runtime.json (a compiled binary)"),
    maxPathBytes: z.number().int(),
    maxBytesPerCall: z.number().int(),
    maxFilesPerCall: z.number().int(),
  });

  return [
    defineTool({
      name: "begin_upload",
      title: "Begin upload",
      description:
        "Start staging a compiled static site (for example an Astro dist/) for a project. Returns an upload_id, when it expires and the limits. Then call put_files until every file is sent, and finish_upload. maxDynamicFileBytes applies only to an artifact with .manyforge/runtime.json: a static artifact with a file over maxFileBytes is refused by finish_upload (invalid_manifest, file-too-large). Nothing becomes public. An upload that is not finished expires; at most two uploads per grant can be open at once.",
      inputSchema: z.strictObject({ project_id: PROJECT_ID }),
      outputSchema: { uploadId: z.string(), projectId: z.string(), expiresAt: z.string(), limits: limitsShape },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async ({ project_id }) => ({ projectId: project_id, ...(await hooks.begin(project_id)) }),
    }),
    defineTool({
      name: "put_files",
      title: "Put files",
      description:
        "Append chunks of files to a staged upload. Each item is {path, offset, data_base64}: path is relative with / separators (no leading slash, no .., no backslash, no %XX), offset must equal the number of bytes already received for that path (0 for the first chunk), data_base64 is strict standard base64 of the chunk. Optionally give size (the file's total byte length) and/or sha256 (of the whole file, lowercase hex); they are checked when the file completes. A file completes when received equals size, or when you send last: true. If the offset is wrong the call fails with offset_mismatch and the current received count, so you can resume. Items are applied in order; on an error the earlier items stay applied (see details.applied).",
      inputSchema: z.strictObject({
        upload_id: UPLOAD_ID,
        files: z
          .array(
            z.strictObject({
              path: z.string().min(1).max(4096),
              offset: z.number().int().min(0),
              data_base64: z.string().max(3_000_000),
              size: z.number().int().min(0).optional().describe("Total byte length of this file (optional, verified)"),
              sha256: SHA256.optional().describe("SHA-256 of the whole file (optional, verified when the file completes)"),
              last: z.boolean().optional().describe("Mark this chunk as the end of the file"),
            }),
          )
          .min(1)
          .max(50),
      }),
      outputSchema: {
        uploadId: z.string(),
        files: z.array(z.object({ path: z.string(), received: z.number().int(), complete: z.boolean() })),
        fileCount: z.number().int(),
        totalReceived: z.number().int(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run: async ({ upload_id, files }) => {
        const result = await hooks.put(
          upload_id,
          files.map((file) => ({ path: file.path, offset: file.offset, dataBase64: file.data_base64, size: file.size, sha256: file.sha256, last: file.last })),
        );
        return { uploadId: upload_id, ...result, files: [...result.files] };
      },
    }),
    defineTool({
      name: "finish_upload",
      title: "Finish upload",
      description:
        "Commit the staged files as an immutable artifact (every file must be complete) and return its digest, which previews and publishing use. It waits up to 20 seconds; if the commit is still running it returns status \"committing\": call finish_upload again, which is safe to repeat and returns the same result once done. If the commit failed, the failure is reported once and the staged files are kept so you can fix and finish again. Does not make anything public.",
      inputSchema: z.strictObject({ upload_id: UPLOAD_ID }),
      outputSchema: {
        uploadId: z.string(),
        status: z.enum(["committed", "committing"]),
        projectId: z.string().optional(),
        digest: SHA256.optional().describe("Artifact digest; use it for create_preview and publish"),
        created: z.boolean().optional().describe("false when the identical artifact already existed"),
        fileCount: z.number().int().optional(),
        totalBytes: z.number().int().optional(),
        runtime: RUNTIME_SUMMARY.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      run: async ({ upload_id }) => ({ uploadId: upload_id, ...(await hooks.finish(upload_id)) }),
    }),
    defineTool({
      name: "abort_upload",
      title: "Abort upload",
      description: "Discard a staged upload and delete its files. Irreversible for the staged data (nothing published is touched). Refused while the upload is being committed.",
      inputSchema: z.strictObject({ upload_id: UPLOAD_ID }),
      outputSchema: { uploadId: z.string(), aborted: z.literal(true) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      run: async ({ upload_id }) => ({ uploadId: upload_id, ...(await hooks.abort(upload_id)) }),
    }),
  ];
}
