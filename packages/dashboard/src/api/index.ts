import { createApi } from "./client";
import { createHttp } from "./http";
import { type PreparedArtifact, type UploadOptions, uploadArtifact as sendArtifact } from "./upload";

export { ApiError, isApiError } from "./http";
export type { Api, DomainBatchAction, EnvPatch, EnvScopeArg, EnvSetValue, PreviewBatchAction } from "./client";

let unauthorizedHandler: () => void = () => undefined;

/** Set once at startup: what to do when the session disappears (clear it, go to the login). */
export function setUnauthorizedHandler(handler: () => void): void {
  unauthorizedHandler = handler;
}

const notifyUnauthorized = () => unauthorizedHandler();

export const api = createApi(
  createHttp({ fetch: (input, init) => globalThis.fetch(input, init), onUnauthorized: notifyUnauthorized }),
);

export function uploadArtifact(
  projectId: string,
  artifact: PreparedArtifact,
  options: Omit<UploadOptions, "onUnauthorized" | "createXhr"> = {},
) {
  return sendArtifact(projectId, artifact, { ...options, onUnauthorized: notifyUnauthorized });
}
