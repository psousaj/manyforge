import { z } from "zod";

/**
 * Response schemas of the management API (docs/api.md). `z.object` strips unknown keys, so a field
 * the server adds later never breaks a screen; fields the dashboard reads are checked.
 */
const nullableString = z.string().nullable();
const iso = z.string();
export const digest = z.string().regex(/^[0-9a-f]{64}$/);

// Session ------------------------------------------------------------------------------------------

export const sessionSchema = z.object({ operator: z.literal(true), expiresAt: iso.nullable().optional() });
export type Session = z.output<typeof sessionSchema>;

// Projects -----------------------------------------------------------------------------------------

/**
 * The site's addresses (docs/api.md "Site hosts"): `siteUrl` is the canonical one (the slug URL, else the short-id URL),
 * `siteUrls` every URL the site answers at, canonical first and the legacy `prj-` one last. A server from before site slugs
 * sends none of the other three: `siteSlug`/`siteShortId` are then `null` and `siteUrls` is empty.
 */
const siteHostFields = {
  siteSlug: nullableString.optional().transform((v) => v ?? null),
  siteShortId: nullableString.optional().transform((v) => v ?? null),
  siteUrls: z
    .array(z.string())
    .optional()
    .transform((v) => v ?? []),
};

export const projectSummarySchema = z.object({
  id: z.string().min(1),
  name: nullableString.optional().transform((v) => v ?? null),
  group: nullableString.optional().transform((v) => v ?? null),
  createdAt: iso.nullable().optional().transform((v) => v ?? null),
  siteUrl: nullableString.optional().transform((v) => v ?? null),
  ...siteHostFields,
  /** What production serves now; `null` until the first publish. */
  live: z
    .object({ digest, seq: z.number().int(), at: iso })
    .nullable()
    .optional()
    .transform((v) => v ?? null),
});
export type ProjectSummary = z.output<typeof projectSummarySchema>;

/** One page of `GET /v1/projects`: `{projects, nextCursor}` (`null` on the last page). */
export const projectPageSchema = z.object({
  projects: z.array(projectSummarySchema),
  nextCursor: nullableString.optional().transform((v) => v ?? null),
});

export const createdProjectSchema = z.object({
  id: z.string().min(1),
  token: z.string().min(1),
  createdAt: iso,
  siteUrl: nullableString,
  group: nullableString.optional().transform((v) => v ?? null),
  name: nullableString.optional().transform((v) => v ?? null),
  ...siteHostFields,
});
export type CreatedProject = z.output<typeof createdProjectSchema>;

export const projectPatchedSchema = z.object({
  id: z.string(),
  group: nullableString.optional().transform((v) => v ?? null),
  name: nullableString.optional().transform((v) => v ?? null),
  siteUrl: nullableString.optional().transform((v) => v ?? null),
  ...siteHostFields,
});

// Artifacts ----------------------------------------------------------------------------------------

export const artifactRuntimeSchema = z.object({
  kind: z.string(),
  runtime: z.string(),
  entry: z.string(),
  healthPath: z.string(),
  env: z.object({ required: z.array(z.string()), optional: z.array(z.string()) }),
});

export const uploadedArtifactSchema = z.object({
  digest,
  created: z.boolean(),
  fileCount: z.number().int(),
  totalBytes: z.number().int(),
  runtime: artifactRuntimeSchema.nullable().optional().transform((v) => v ?? null),
});
export type UploadedArtifact = z.output<typeof uploadedArtifactSchema>;

// Releases and rollouts ----------------------------------------------------------------------------

export const rolloutStates = ["starting", "candidate_ready", "switched", "completed", "failed"] as const;

export const releaseListSchema = z.object({
  current: z.object({ digest, seq: z.number().int(), at: iso }).nullable(),
  siteUrl: nullableString,
  history: z.array(
    z.object({
      seq: z.number().int(),
      digest,
      action: z.string(),
      at: iso,
      previousDigest: digest.nullable(),
      source: z.string().optional().default("preview"),
    }),
  ),
});
export type ReleaseList = z.output<typeof releaseListSchema>;

export const releaseChangeSchema = z.object({
  digest,
  seq: z.number().int(),
  changed: z.boolean(),
  at: iso,
  siteUrl: nullableString,
  rolloutId: nullableString.optional().transform((v) => v ?? null),
  cleanupPending: z.boolean().optional().transform((v) => v === true),
});
export const pendingRolloutSchema = z.object({ rolloutId: nullableString, state: z.string() });

export type ReleaseOutcome =
  | ({ pending: false } & z.output<typeof releaseChangeSchema>)
  | ({ pending: true } & z.output<typeof pendingRolloutSchema>);

export const rolloutSchema = z.object({
  rolloutId: z.string(),
  kind: z.string(),
  state: z.string(),
  fromDigest: digest.nullable(),
  targetDigest: digest,
  envRevision: z.number().int(),
  failureReason: nullableString,
  createdAt: iso,
  updatedAt: iso,
  events: z.array(z.object({ at: iso, event: z.string(), detail: nullableString })),
});
export type Rollout = z.output<typeof rolloutSchema>;

// Runtime ------------------------------------------------------------------------------------------

export const instanceSchema = z.object({
  id: z.string(),
  kind: z.string(),
  digest,
  state: z.string(),
  envRevision: z.number().int().optional(),
  recentExits: z.number().int().optional(),
  expiresAt: iso.nullable().optional(),
  lastUsedAt: iso.nullable().optional(),
  memoryMiB: z.number().optional(),
  /** The internet access its VM was created with; absent while it has no VM, and from older servers. */
  egress: z.string().optional(),
});

export const projectRuntimeSchema = z.object({
  group: nullableString.optional().transform((v) => v ?? null),
  /** The saved setting; what a running VM has is in its instance. */
  egress: z.string().optional(),
  /** A replaced VM with the previous policy could not be confirmed destroyed yet; the server keeps retrying. */
  egressCleanupPending: z.boolean().optional().transform((v) => v === true),
  production: z
    .object({ digest, dynamic: z.boolean(), state: z.string(), instance: instanceSchema.nullable() })
    .nullable(),
  lastRollout: z
    .object({
      rolloutId: z.string(),
      kind: z.string(),
      state: z.string(),
      targetDigest: digest,
      failureReason: nullableString,
      createdAt: iso,
      updatedAt: iso,
    })
    .nullable(),
  instances: z.array(instanceSchema),
});
export type ProjectRuntime = z.output<typeof projectRuntimeSchema>;

export const egressPolicies = ["none", "public_internet"] as const;
export type EgressPolicy = (typeof egressPolicies)[number];
/** `rollout` is `null` when no VM had to be replaced; `cleanupPending`: a VM with the other policy may still be running. */
export const egressUpdatedSchema = z.object({
  egress: z.enum(egressPolicies),
  rollout: z.object({ rolloutId: nullableString, state: z.string() }).nullable(),
  cleanupPending: z.boolean().optional().transform((v) => v === true),
});
export type EgressUpdated = z.output<typeof egressUpdatedSchema>;

export const serverRuntimeSchema = z.object({
  reconciled: z.boolean(),
  capacity: z.object({
    instances: z.object({ used: z.number(), max: z.number().nullable() }),
    memoryMiB: z.object({ used: z.number(), max: z.number() }),
  }),
  host: z.object({ memAvailableMiB: z.number(), cgroupHeadroomMiB: z.number().nullable(), freeDiskBytes: z.number() }),
  instances: z.array(
    instanceSchema.extend({ projectId: z.string(), group: nullableString.optional().transform((v) => v ?? null) }),
  ),
  unfinishedRollouts: z.array(
    z.object({
      rolloutId: z.string(),
      projectId: z.string(),
      group: nullableString.optional().transform((v) => v ?? null),
      kind: z.string(),
      state: z.string(),
    }),
  ),
  groups: z
    .array(z.object({ group: z.string(), projectIds: z.array(z.string()), instances: z.number(), memoryMiB: z.number() }))
    .optional()
    .default([]),
});
export type ServerRuntime = z.output<typeof serverRuntimeSchema>;

// Previews -----------------------------------------------------------------------------------------

const instanceState = z.object({ state: z.string() });

export const previewSchema = z.object({
  previewId: z.string(),
  digest,
  url: z.string(),
  accessUrl: z.string().optional(),
  expiresAt: iso,
  createdAt: iso.optional(),
  instance: instanceState.nullable().optional().transform((v) => v ?? null),
});
export type Preview = z.output<typeof previewSchema>;

/**
 * A row of `GET /v1/projects/:id/previews`. The listing never carries `accessUrl` (a credential).
 * A preview from before ids were stored has `previewId`, `url` and `instance` `null`: it cannot
 * be addressed and expires on its own.
 */
export const previewRowSchema = z.object({
  previewId: nullableString,
  digest,
  url: nullableString.optional().transform((v) => v ?? null),
  expiresAt: iso,
  createdAt: iso.nullable().optional().transform((v) => v ?? null),
  instance: instanceState.nullable().optional().transform((v) => v ?? null),
});
export type PreviewRow = z.output<typeof previewRowSchema>;
export const previewListSchema = z.object({ previews: z.array(previewRowSchema) }).transform((v) => v.previews);

export const createdPreviewSchema = previewSchema.extend({ accessUrl: z.string() });
export type CreatedPreview = z.output<typeof createdPreviewSchema>;

export const previewRestartSchema = z.object({ previewId: z.string(), instance: instanceState });
export const previewRevokedSchema = z.object({ previewId: z.string(), revoked: z.literal(true) });

// Logs ---------------------------------------------------------------------------------------------

export const logsSchema = z.object({
  target: z.string(),
  source: z.string(),
  instanceId: nullableString,
  truncated: z.boolean(),
  untrusted: z.literal(true),
  lines: z.array(z.object({ at: iso, stream: z.string(), text: z.string() })),
});
export type Logs = z.output<typeof logsSchema>;

// Environment --------------------------------------------------------------------------------------

/**
 * One variable of a scope. `value` comes only for a non-secret variable; a secret one never has it.
 * Servers older than the secret flag do not send `variables` at all (see `scopeVariables`).
 */
export const envVariableSchema = z.object({ name: z.string(), secret: z.boolean(), value: z.string().optional() });
export type EnvVariableRow = z.output<typeof envVariableSchema>;

export const envScopeSchema = z.object({
  scope: z.enum(["preview", "production"]),
  revision: z.number().int(),
  updatedAt: iso.nullable(),
  names: z.array(z.string()),
  managed: z.array(z.string()).optional().default([]),
  variables: z.array(envVariableSchema).optional(),
});
export type EnvScope = z.output<typeof envScopeSchema>;

export const envListSchema = z.object({ scopes: z.array(envScopeSchema) });
export const envUpdatedSchema = envListSchema.extend({
  updated: z.array(z.string()),
  rollout: z
    .object({ rolloutId: nullableString, state: z.string() })
    .nullable()
    .optional()
    .transform((v) => v ?? null),
});
export type EnvUpdated = z.output<typeof envUpdatedSchema>;

// Domains ------------------------------------------------------------------------------------------

export const dnsInstructionSchema = z.object({
  type: z.string(),
  name: z.string(),
  value: z.string(),
  purpose: z.string(),
  required: z.boolean(),
  note: z.string().optional().default(""),
});

export const domainSchema = z.object({
  hostname: z.string(),
  state: z.string(),
  failureReason: z.string().optional(),
  mode: z.string(),
  primary: z.boolean(),
  redirectsTo: z.string().optional(),
  providerStatus: nullableString.optional().transform((v) => v ?? null),
  sslStatus: nullableString.optional().transform((v) => v ?? null),
  url: z.string().optional(),
  authCallbackUrls: z.record(z.string(), z.string()).optional(),
  dnsInstructions: z.array(dnsInstructionSchema),
  createdAt: iso,
  verifiedAt: iso.nullable().optional(),
  activatedAt: iso.nullable().optional(),
  lastCheckedAt: iso.nullable().optional(),
});
export type Domain = z.output<typeof domainSchema>;
export const domainListSchema = z.object({ domains: z.array(domainSchema) });

// App database -------------------------------------------------------------------------------------

export const databaseSchema = z.object({
  production: z
    .object({
      name: z.string(),
      state: z.string(),
      url: z.string(),
      sizeBytes: z.number().nullable(),
      measurementStale: z.boolean(),
      quotaBytes: z.number(),
      quotaWarning: z.boolean(),
      connectionLimit: z.number(),
      envName: z.string(),
    })
    .nullable(),
});
export type DatabaseView = z.output<typeof databaseSchema>;

// Auth ---------------------------------------------------------------------------------------------

export const authProviders = ["google", "github"] as const;
export type AuthProvider = (typeof authProviders)[number];

export const authConfigSchema = z.object({
  enabled: z.boolean(),
  state: z.string(),
  failureReason: z.string().optional(),
  emailPassword: z.object({ enabled: z.boolean() }),
  providers: z.array(z.object({ id: z.string(), enabled: z.boolean(), clientId: z.string() })),
  authUrl: z.string(),
  callbackUrls: z.record(z.string(), z.string()),
});
export type AuthConfig = z.output<typeof authConfigSchema>;

// Batch actions -------------------------------------------------------------------------------------

/** Every `.../batch` route answers one outcome per requested id, in request order (not atomic). */
export const batchResultSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      ok: z.boolean(),
      error: z.object({ code: z.string(), message: z.string() }).optional(),
    }),
  ),
});
export type BatchResult = z.output<typeof batchResultSchema>;
