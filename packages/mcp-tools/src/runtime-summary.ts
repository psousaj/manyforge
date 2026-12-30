import { z } from "zod";

/**
 * What an upload reports about a dynamic artifact's runtime descriptor (ADR 0012): the same shape as the
 * REST upload response and the SDK's `ArtifactRuntimeSummary`. `null` for a static artifact.
 */
export const RUNTIME_SUMMARY = z
  .object({
    kind: z.enum(["astro-ssr", "elysia", "binary"]),
    runtime: z.string().describe("Runtime alias from the built-in catalog: bun-1.4.5, or linux-x64-v1 for a compiled binary"),
    entry: z.string().describe("The server entry file inside the artifact"),
    healthPath: z.string().describe("Path the platform probes before routing traffic"),
    env: z.object({
      required: z.array(z.string()).describe("Environment variable names the app needs before it can start"),
      optional: z.array(z.string()),
    }),
  })
  .nullable()
  .describe("The runtime the artifact declares, or null for a static artifact");

export type RuntimeSummaryView = {
  readonly kind: "astro-ssr" | "elysia" | "binary";
  readonly runtime: string;
  readonly entry: string;
  readonly healthPath: string;
  readonly env: { readonly required: readonly string[]; readonly optional: readonly string[] };
};
