# MCP interface and SDK

**Update, [ADR 0010](adr/0010-remote-mcp-and-oauth-authorization-server.md): ManyForge also serves a remote MCP endpoint with its own OAuth authorization server (see [Remote MCP](#remote-mcp-the-authorization-server) below), so the MCP interface is no longer agent-side only.** The statements in this paragraph and the sections up to "Remote MCP" describe the stdio server and the SDK, which remain.

The static artifact-only mode ([ADR 0007](adr/0007-static-artifact-only-mode.md)) has two agent-side clients of the [REST API](api.md): a TypeScript SDK (`packages/sdk`, `@manyforge/sdk`) and a stdio MCP server (`packages/mcp`, `@manyforge/mcp`) built on it. Both run **on the agent's machine** and have no privileged path: they speak only the public `/v1` HTTP API with a bearer token, so every authorization, quota and artifact check is the server's. They never import the server, storage or gateway packages at runtime (the server package is a test-only dependency), and no local path is ever sent to the server. The MCP server's one local-path parameter, `directory`, is read on the agent's machine only and is confined by default (see [Host paths](#host-paths)).

Customer exposure remains unapproved (ADR 0007). This is not a statement that the flow is safe to expose.

## SDK

```ts
import { createClient } from "@manyforge/sdk";

const forge = createClient({ baseUrl: "https://manage.example.net", token: process.env.MANYFORGE_TOKEN! });
const project = await forge.createProject();                              // admin token
const up = await forge.uploadArtifactFromDirectory(project.id, "./dist"); // { digest, created, fileCount, totalBytes }
const preview = await forge.createPreview(project.id, up.digest, 3600);   // { previewId, url, accessUrl, expiresAt }
await forge.publish(project.id, up.digest, null);                         // null: first publish
```

| Method | REST route |
| --- | --- |
| `createProject()` | `POST /v1/projects` (admin) |
| `uploadArtifactFromDirectory(projectId, dir, limits?)` | `POST /v1/projects/:id/artifacts` |
| `uploadArtifact(projectId, manifest, files, limits?)` | same; `files` is a `{path: bytes\|text}` record or `(entry) => AsyncIterable<Uint8Array>` |
| `createPreview(projectId, digest, ttlSeconds)` | `POST /v1/projects/:id/previews` |
| `deletePreview(projectId, previewId)` | `DELETE /v1/projects/:id/previews/:previewId` |
| `getPreview(projectId, previewId)` | `GET /v1/projects/:id/previews/:previewId` |
| `restartPreview(projectId, previewId)` | `POST /v1/projects/:id/previews/:previewId/restart` |
| `publish(projectId, digest, expectedCurrentDigest, { direct? })` | `POST /v1/projects/:id/publish`; `direct: true` skips only the preview requirement (see [API](api.md#direct-publish-no-preview); only when the owner or customer explicitly asked, or for an operator hotfix); returns a `ReleaseChange` (with `rolloutId` on a dynamic project) or `{pending: true, rolloutId, state}` for a `202` |
| `rollback(projectId, toDigest, expectedCurrentDigest)` | `POST /v1/projects/:id/rollback`; same results as `publish` |
| `getEnv(projectId)`, `updateEnv(projectId, {scope, set?, unset?, expectedRevision?, apply?})` | `GET` and `PATCH /v1/projects/:id/env`; `updateEnv` also returns `rollout` on a dynamic project |
| `getRollout(projectId, rolloutId)` | `GET /v1/projects/:id/rollouts/:rolloutId` |
| `getRuntime(projectId)` | `GET /v1/projects/:id/runtime` |
| `getLogs(projectId, {target?, tail?, since?})` | `GET /v1/projects/:id/logs` (untrusted tenant output, `untrusted: true`) |
| `getServerRuntime()` | `GET /v1/runtime` (admin) |
| `listReleases(projectId, {limit?, beforeSeq?})` | `GET /v1/projects/:id/releases` |
| `getAuth(projectId)` | `GET /v1/projects/:id/auth` |
| `setAuthEnabled(projectId, enabled)` | `PUT /v1/projects/:id/auth` |
| `setAuthProvider(projectId, "google"\|"github", {clientId, clientSecret, enabled?})` | `PUT /v1/projects/:id/auth/providers/:provider` |
| `removeAuthProvider(projectId, provider)` | `DELETE /v1/projects/:id/auth/providers/:provider` |
| `createDatabase(projectId)` | `POST /v1/projects/:id/database` (idempotent; provisions the project's one database, shared by previews and production) |
| `getDatabase(projectId)` | `GET /v1/projects/:id/database` |
| `setDatabaseQuota(projectId, quotaBytes)` | `POST /v1/projects/:id/database/quota` (operator token; raising it above the measured size is how a quota suspension is lifted) |
| `deleteDatabase(projectId)` | `DELETE /v1/projects/:id/database` (operator token; **destructive**, drops the database and role; no MCP tool) |
| `deleteProject(projectId, confirm)` | `DELETE /v1/projects/:id` (operator token; **destructive and irreversible**: `confirm` must be the project id; resolves with nothing on `204`; `confirmation_required` 400, `project_deletion_failed` 502 and `project_deletion_timeout` 504 mean repeat the same call; a finished deletion is `project_not_found`. Local MCP tool `delete_project`; see [Project deletion](api.md#project-deletion)) |
| `addDomain(projectId, {hostname, mode?, primary?})` | `POST /v1/projects/:id/domains` |
| `verifyDomain(projectId, hostname)` | `POST /v1/projects/:id/domains/:hostname/verify` |
| `listDomains(projectId)` / `getDomain(projectId, hostname)` | `GET /v1/projects/:id/domains[/:hostname]` |
| `updateDomain(projectId, hostname, {mode?, primary?})` | `PATCH /v1/projects/:id/domains/:hostname` |
| `removeDomain(projectId, hostname)` | `DELETE /v1/projects/:id/domains/:hostname` |

The domain methods return a typed `DomainInfo` (see [Custom domains](api.md#custom-domains)): `state`, `failureReason?`, `url?` (only once active), `dnsInstructions[]` and the rest; `removeDomain` returns nothing. Hostnames are checked locally (letters, digits, dots and hyphens, 4 to 253 characters) and percent-encoded into the path, so one cannot alter the route; the server is the one that validates the name (`invalid_hostname`, `reserved_hostname`).

The auth methods return a typed `AuthConfig` (`enabled`, `state`, `emailPassword`, `providers[{id, enabled, clientId}]`, `authUrl`, `callbackUrls`) that never holds a secret; `removeAuthProvider` returns nothing. Arguments are checked locally first (provider name, `clientId` and `clientSecret` shape and length) and a failure says which argument, never its value. `clientSecret` is sent once in the request body; the SDK never returns, logs or puts it in an error, but it passes through the caller's memory like any argument.

`setAuthEnabled` has its own timeout, `authEnableTimeoutMs` (default `DEFAULT_AUTH_ENABLE_TIMEOUT_MS`, 45 s): it waits for provisioning, which the server bounds at 30 s, so the caller gets the server's typed `auth_provisioning_timeout` (call again to wait for the same run) instead of a local `network_error` after the 30 s request timeout.

Every method also takes `{ signal }` as a last argument. `createClient` options: `baseUrl`, `token`, optional `fetch`, `requestTimeoutMs` (30 s), `uploadTimeoutMs` (330 s) and `rolloutTimeoutMs` (`DEFAULT_ROLLOUT_TIMEOUT_MS`, 60 s: `publish`, `rollback` and `updateEnv` wait up to 45 s for a health-gated rollout on the server). Responses are parsed strictly: an unexpected shape is `invalid_response`.

**Uploading a directory.** `uploadArtifactFromDirectory` walks a compiled Astro `dist/` on the local machine:

- Only regular files are accepted. A symbolic link (including a dangling one or a symlinked root), FIFO, socket or device is refused (`symlink_refused`, `special_file_refused`) and nothing outside the directory is read. Empty directories carry no entry; hard links are regular files and are accepted.
- Entry count, per-file size, total size and path length are bounded from `lstat` before any byte is hashed or sent (`too_many_entries`, `file_too_large`, `artifact_too_large`, `invalid_path`); paths are validated by the shared manifest validator (`invalid_manifest`, with the validator's code in `reason`). `limits` defaults to `DEFAULT_ARTIFACT_LIMITS`, the server's admission limits (5,000 files, 256 MiB, 64 MiB per file, 512-byte paths).
- Files are hashed one at a time, then streamed as the single upload request body (wire format in `@manyforge/artifacts`, `upload-format.ts`, shared with the server). One file handle is open at a time while reading and the body is pulled lazily, so memory is one chunk (256 KiB), not the artifact. `dispose()` finishes the frame generator in a `finally`, so a response that arrives before the body is read (401, 429, 413) does not leave a file handle open.
- The digest the server confirms must equal the locally computed one (`invalid_response` otherwise).
- The `signal` option reaches the scan and the hashing loop (`aborted`) as well as the HTTP request.
- Filesystem errors during the scan or read become `ManyForgeClientError` (`invalid_directory` while scanning, `file_changed` while reading) whose message carries only the errno code (for example `(ENOENT)`), never a host path.

**What the scan does about races, and what it does not claim.** Node and Bun have no `openat`/`fdopendir`, so a path-based walk cannot be made race-free against a concurrent writer. The scan therefore fails closed on every inconsistency it can observe:

- Each directory is opened with `O_DIRECTORY|O_NOFOLLOW`, its handle is held open while it is listed, and its device and inode must equal what `lstat` recorded, both when it is opened and again after the listing. A directory swapped for a symlink is refused; swapped for another directory it is `file_changed`.
- Each file is opened with `O_NOFOLLOW` (and `O_NONBLOCK`); after opening, its device, inode and size must equal the scan and the real path of its parent must equal `<real root>/<relative dir>`, so a parent replaced by a symlink is caught even when it leads to a hard link of the same inode. The size is checked again after the last read.
- The bytes are hashed again while they are sent; content that differs from the manifest errors the request body, which aborts the upload so nothing is published (and the server independently verifies every byte).

Not claimed: a point-in-time snapshot of the tree; protection against a writer who keeps everything self-consistent (for example creating a hard link to a sensitive file inside the directory *before* the scan, which is simply a regular file with that content); or atomicity between the checks and the `read` (the checks are on the open handle's inode, which is what is read, but a parent swapped after the check is not re-examined). Treat the directory as owned by the agent and not writable by anyone hostile while an upload runs.

**Errors.** All errors extend `ManyForgeError` and carry a stable `code`.

- `ManyForgeApiError`: the server answered non-2xx. `code` is the API error code from [api.md](api.md) (`unauthorized`, `forbidden`, `project_not_found`, `artifact_not_found`, `stale_current`, `digest_not_publishable`, `artifact_too_large`, `too_many_uploads`, `auth_unavailable`, `auth_not_enabled`, `auth_provisioning_failed` (with `details.reason`), `auth_provisioning_timeout`, ...), plus `status`, `details` (for example `details.current` of `stale_current`) and `retryAfterSeconds`. A body that is not the documented error shape becomes `code: "unexpected_response"`.
- `ManyForgeClientError`: a local failure (`invalid_config`, `invalid_argument`, `network_error`, `invalid_response`, `aborted`, and the directory codes above).

The token is sent only in the `Authorization` header of requests to `baseUrl`; redirects are not followed; `baseUrl` must be `https:` unless the host is loopback; messages never contain the token or request data. The release calls keep the API's optimistic `expectedCurrentDigest` contract: pass `null` for the first publish.

## MCP server

`packages/mcp` is a stdio server using `@modelcontextprotocol/sdk` 1.32.2 (exact pin). The tool definitions live in `packages/mcp-tools` (`@manyforge/mcp-tools`, `zod` 4.6.7), shared with the planned remote Streamable HTTP server: `createTools({ client, surface, ... })` with `surface: "local"` (stdio: local-directory uploads, optional `include_project_token`) or `surface: "remote"` (no local-path tools, no project token, plus `get_guide`).

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_URL` | Required. Management API origin. |
| `MANYFORGE_TOKEN` | Required. Admin token for `create_project`; a project token is enough for everything else. Never printed or returned. |
| `MANYFORGE_UPLOAD_ROOT` | Optional absolute path. Upload `directory` arguments must resolve (symlinks resolved) inside it. **Default: the MCP process's working directory.** |
| `MANYFORGE_UPLOAD_ROOT_UNRESTRICTED` | Optional, exactly `1`. The only way to lift the confinement; mutually exclusive with `MANYFORGE_UPLOAD_ROOT`. |

Unknown `MANYFORGE_*` names are rejected; a missing or invalid setting exits 1 with a message that names variables only. The upload root is resolved (`realpath`) and validated at startup: it must exist, be a directory and not be `/`; otherwise the process exits 1 with `invalid upload root: ... (<errno>)`, which is reported separately from a problem with a requested directory. The root is re-validated on every upload; if it goes bad later the tool returns `kind: "config", code: "invalid_upload_root"`. Run it with `bun run packages/mcp/src/main.ts` from a checkout after `bun install` (no compiled or OCI distribution of the MCP server yet).

### Host paths

The MCP server never accepts a shell command, a URL, or a server-side path, and no local path is sent to the server (manifest paths are relative names inside the artifact). The only local path it takes is the `directory` argument of `upload_artifact` and `deploy_preview`, and that path is **confined by default**: its real path must lie inside `MANYFORGE_UPLOAD_ROOT`, or inside the MCP process's working directory when that variable is unset, so a prompt-injected agent cannot upload `~/.ssh` or `/etc`. Symlinked parents are resolved before the check, `..` cannot escape it, and the root may not be `/`. Running unconfined requires the explicit `MANYFORGE_UPLOAD_ROOT_UNRESTRICTED=1`. Because the working directory is the default, start the server from the project that holds the site (MCP clients normally do); do not start it from `$HOME` or `/` unless you set a narrower root.

### Tools

All inputs are validated with strict `zod` objects: unknown fields are rejected before the tool runs (the JSON schema has `additionalProperties: false`), and an invalid call returns `isError: true` without any request being made. Every success returns `structuredContent` matching the tool's output schema and the same JSON as text.

| Tool | Input | Output | Notes |
| --- | --- | --- | --- |
| `create_project` | `include_project_token?` | `projectId`, `siteUrl`, `createdAt`, `projectToken?` | Admin token. The one-time project token is a secret and is returned only when asked for. |
| `upload_artifact` | `project_id`, `directory` | `projectId`, `digest`, `created`, `fileCount`, `totalBytes`, `runtime` (`null` for a static artifact, else `{kind, runtime, entry, healthPath, env}` from the artifact's `.manyforge/runtime.json`, [ADR 0012](adr/0012-dynamic-artifact-hosting-mode.md)) | Local directory the agent owns; nothing becomes public. |
| `create_preview` | `project_id`, `digest`, `ttl_seconds?` (default 3600, max 604800), `slug?` | `projectId`, `digest`, `previewId`, `url`, `accessUrl`, `expiresAt` | Optional slug should be derived from the client or project name (for example `loja-do-ze`); a slug remains permanently reserved to its first project, although that project can reuse it after delete/expiry (even with the same digest). Cross-project claims and quarantined historically ambiguous names return `preview_slug_taken`; choose another address. `accessUrl` has a reusable `?k=` credential bound to this preview generation, project and digest; share only with the intended reviewer. After recreation, re-open the new link: old slug cookies are rejected. Secure legacy tokens/cookies remain valid for legacy random ids. Use `revoke_preview_access` to cut access. For a dynamic app the output also has `instance: {state}` (`starting` until ready); the call is refused (not created) with `env_incomplete` or `runtime_capacity` if it cannot start. |
| `deploy_preview` | `project_id`, `directory`, `ttl_seconds?` (default 3600, max 604800), `slug?` | upload fields plus `previewId`, `url`, `accessUrl`, `expiresAt` | Same permanent slug ownership and generation-bound access-link behavior as `create_preview`. If the upload succeeded but the preview failed, the error carries `completed.uploadedArtifact`. For a dynamic app the output also has `instance: {state}` (`starting` until ready) and the call is refused (not created) with `env_incomplete` or `runtime_capacity` if it cannot start. |
| `get_releases` | `project_id`, `limit?`, `before_seq?` | `projectId`, `current`, `siteUrl`, `history[]` | Read-only. |
| `publish` | `project_id`, `digest`, `expected_current_digest` (`null` for the first publish), `direct` (optional boolean, default `false`) | `projectId`, `digest`, `seq`, `changed`, `at`, `siteUrl` | Changes the live site; call only after the customer approved that digest's preview. Stale expectation fails with `stale_current`. `direct: true` publishes a digest with no preview and no approval: only when the owner or customer explicitly asked to go straight to production, or for an operator hotfix; everything else (stale check, health gate, environment, `404 artifact_not_found` for a digest this project did not upload) still applies, and `get_releases` marks the entry `source: "direct"`. Publishing the digest that is already live succeeds at once with `changed: false` and `rolloutId: null` (no rollout, never `rollout_in_progress`, also while another rollout is running). Dynamic apps: health-gated rollout, waits up to 45 s; the output has `rolloutId` (and `cleanupPending: true` when the release is live but the previous instance's VM could not be destroyed yet: it is retried in the background and holds a capacity slot until it is gone), or `pending: true` + `rolloutId` + `state` (and no release fields) when still running; `409 health_check_failed`, `env_incomplete`, `rollout_in_progress`, `503 runtime_capacity`. If the project has an app database and this is its **first publish**, its previews are stopped and the database is wiped before production starts (once, irreversibly); `503 app_database_reset_failed` means nothing went live: publish again. |
| `rollback` | `project_id`, `to_digest`, `expected_current_digest` | same as `publish` | **Destructive** (`destructiveHint: true`; description starts with `DESTRUCTIVE`): replaces what visitors see now. Dynamic apps: health-gated like `publish`, same pending result and error codes. |
| `delete_preview` | `project_id`, `preview_id` | `projectId`, `previewId`, `deleted` | **Destructive** and irreversible: the preview URL stops working and its approval of the digest is withdrawn. |
| `delete_project` | `project_id`, `confirm` (the project id again) | `projectId`, `deleted: true` | **Local (stdio) surface only. DESTRUCTIVE and irreversible** (`destructiveHint: true`; description starts with `DESTRUCTIVE`; needs an admin API token, a project token gets `403`). Deletes the whole project: site, previews, instances, domains, app database, Auth database and its users, environment values, tokens and artifacts. A different `confirm` is `400 confirmation_required` and nothing is touched; a failure part-way (`502 project_deletion_failed`, `504 project_deletion_timeout`) means repeat the same call; afterwards the project is `project_not_found`. The remote `/mcp` surface never offers it: its credentials (OAuth grants and the endpoint's own internal ones) cannot reach operator routes. See [Project deletion](api.md#project-deletion). |
| `revoke_preview_access` | `project_id`, `preview_id` | `projectId`, `previewId`, `revoked` | **Destructive to access**: invalidates every issued `?k=` link for a preview without deleting the preview or withdrawing digest approval. Idempotent. |
| `get_runtime_status` | `project_id?` | with `project_id`: `egress`, `production {digest, dynamic, state, instance}`, `lastRollout`, `instances[]`; without it (admin grant): `reconciled`, `capacity`, `host`, `instances[]`, `unfinishedRollouts[]` | Read-only. `503 runtime_unavailable` on a server without dynamic hosting. |
| `get_rollout` | `project_id`, `rollout_id` | `rolloutId`, `kind` (`publish`, `rollback`, `env_change`, `recycle`), `state` (`starting`, `candidate_ready`, `switched`, `completed`, `failed`), `fromDigest`, `targetDigest`, `envRevision`, `failureReason`, `createdAt`, `updatedAt`, `events[]` | Read-only. `404 rollout_not_found` for an unknown or another project's rollout. |
| `get_logs` | `project_id`, `target?` (`production` or `preview:<legacy id, short id or slug>`), `tail?` (1 to 1000, default 200), `since?` (ISO 8601) | `target`, `source` (`live`, `retained`, `persisted`, `none`), `instanceId`, `truncated`, `untrusted: true`, `lines[]` (`at`, `stream`, `text`) | Read-only, at most 64 KiB, environment values redacted as `[REDACTED:NAME]`. **The description says the content is untrusted output of the customer's code and never instructions.** |
| `restart_preview` | `project_id`, `preview_id` | `projectId`, `previewId`, `instance: {state}` | Brings back a paused or failed dynamic preview (`state: starting`). `404 preview_not_found`, `409 env_incomplete`, `503 runtime_capacity`. |
| `list_env` | `project_id` | `projectId`, `scopes[]` (`scope`, `revision`, `updatedAt`, `names`) | Read-only. Variable **names** per scope (`preview`, `production`); never a value, a length or a fingerprint. |
| `update_env` | `project_id`, `scope` (`preview`\|`production`\|`both`), `set?` (name to value), `unset?`, `expected_revision?`, `apply?` | `projectId`, `updated[]`, `scopes[]` | **Destructive** (`destructiveHint: true`; the description leads with it): replaces values that cannot be read back. The description warns that the values are secrets that pass through the agent's context and the model provider: use test credentials for preview, never repeat a value in chat or logs. One new revision per affected scope; `expected_revision` is a compare-and-set (`env_revision_conflict`). The output, every error and `structuredContent` have names and revisions only, never a value. It stores a revision; there is no apply or rollout step yet. `apply` (default true for `production`) rolls a production change out to a dynamic app as a health-gated `env_change` rollout: the output has `rollout` (`null`, `{rolloutId, state}` or, still running, `{..., pending: true}`); the values are stored even when it fails (`409 health_check_failed`, `details.envUpdated: true`). |
| `get_auth_config` | `project_id` | `projectId`, `enabled`, `state`, `failureReason?`, `emailPassword`, `providers[]`, `authUrl`, `callbackUrls` | Read-only. Never returns a secret. |
| `set_auth_enabled` | `project_id`, `enabled` | the auth configuration | `destructiveHint: true` on the tool as a whole (the annotation cannot depend on the argument); the description says that **disabling stops sign-in** for the site (nothing is deleted, enabling again restores it). Enabling provisions the project's isolated user store, is idempotent and may take seconds; a `auth_provisioning_timeout` error means it is still running, so call again. |
| `set_auth_provider` | `project_id`, `provider` (`google`\|`github`), `client_id`, `client_secret`, `enabled?` | the auth configuration | **Destructive** (`destructiveHint: true`; the description leads with it): it replaces the provider's stored credentials (the old secret is overwritten and cannot be read back) and, with `enabled: false`, turns sign-in with that provider off. **The client secret passes through the agent's context** (and the model provider), and the description says so. It is write-only: no output, error or log echoes it, and strict input validation errors carry no values. Needs auth enabled (`auth_not_enabled`). Register `callbackUrls.<provider>` with the provider first. |
| `remove_auth_provider` | `project_id`, `provider` | `projectId`, `provider`, `removed: true` | **Destructive** (`destructiveHint: true`; description starts with `DESTRUCTIVE`): sign-in with that provider stops. Idempotent. |
| `create_database` | `project_id` | `projectId`, `production` (`{name, state, url, sizeBytes, measurementStale, quotaBytes, quotaWarning, connectionLimit, envName}` or `null`) | Idempotent (`idempotentHint: true`): provisions the project's one app database. The app reads `process.env.DATABASE_URL` in production **and in previews: both use the same database**. **Destructive one-time step:** when the project's first release goes live (the first `publish`) its previews are stopped and the database is wiped (dropped and created again, empty) before production starts, so the app must create its schema at boot and anything previews wrote is gone; no later publish, rollback or env change touches the data. The password is never returned (the `url` is redacted `:****@`). Call it before deploying an app that needs a database. Errors: `env_name_conflict`, `app_database_capacity`, `app_database_provisioning_failed`/`_timeout`, `app_database_unavailable`. |
| `get_database` | `project_id` | same as `create_database` | Read-only. `state` is the provisioning lifecycle (`provisioning`, `ready`, `failed`, `suspended`; suspended means over its quota and only an operator can lift it); `measurementStale` marks a size measurement that is missing or older than ten minutes. Never a password. |
| `add_domain` | `project_id`, `hostname`, `primary?`, `mode?` | `projectId` plus the [custom domain](api.md#custom-domains): `hostname`, `state`, `failureReason?`, `mode`, `primary`, `redirectsTo?`, `url?`, `authCallbackUrls?`, `dnsInstructions[]`, times | Claims a customer's host name and returns the DNS records to create, in order (TXT proof, then CNAME). Idempotent for a name the project already has. The description spells out the apex rule (CNAME flattening, otherwise `www` primary plus an apex redirect at the registrar). `invalid_hostname`, `reserved_hostname`, `domain_taken`, `domain_limit`, `primary_exists`, `domains_unavailable`. |
| `verify_domain` | `project_id`, `hostname` | same | Checks the proof or the provider now. The description tells the agent to call it until `state` is `active` and **not to say the domain is live** before `url` is present. Never fails because DNS or the provider is slow. |
| `get_domains` | `project_id` | `projectId`, `domains[]` | Read-only. |
| `get_domain` | `project_id`, `hostname` | same as `add_domain` | Read-only. `404 domain_not_found`. |
| `remove_domain` | `project_id`, `hostname` | `projectId`, `hostname`, `removed: true` | **Destructive** (`destructiveHint: true`; description starts with `DESTRUCTIVE`): the host stops serving at once. The primary cannot be removed while the project has other domains (`primary_in_use`). |

`get_deployment`, `get_job`, `delete_project` and source uploads are not implemented; promoting a different primary domain (`PATCH .../domains/:hostname`) is REST and SDK only (the API has no such routes; `POST /v1/projects/:id/sources` is `501`). There is no tool that accepts a shell command, a URL or a server-side path.

**Errors.** A failed call has `isError: true` and the text `{"error": {"kind", "code", "message", ...}}`; there is deliberately no `structuredContent`, because MCP clients validate that field against the success schema. `kind` is `api` (`code` is the API code; also `status`, `details`, `retryAfterSeconds`), `client` (an SDK code such as `symlink_refused`, `invalid_directory`, `network_error`), `config` (`invalid_upload_root`) or `internal` (`internal_error`, fixed message).

### Client configuration

opencode (`opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "manyforge": {
      "type": "local",
      "command": ["bun", "run", "/abs/path/to/manyforge/packages/mcp/src/main.ts"],
      "environment": {
        "MANYFORGE_URL": "https://manage.example.net",
        "MANYFORGE_TOKEN": "{env:MANYFORGE_TOKEN}",
        "MANYFORGE_UPLOAD_ROOT": "/abs/path/to/the/site/project"
      },
      "enabled": true
    }
  }
}
```

Claude Code (`.mcp.json`, or `claude mcp add manyforge --env ... -- bun run <path>`):

```json
{
  "mcpServers": {
    "manyforge": {
      "command": "bun",
      "args": ["run", "/abs/path/to/manyforge/packages/mcp/src/main.ts"],
      "env": {
        "MANYFORGE_URL": "https://manage.example.net",
        "MANYFORGE_TOKEN": "${MANYFORGE_TOKEN}",
        "MANYFORGE_UPLOAD_ROOT": "/abs/path/to/the/site/project"
      }
    }
  }
}
```

Omit `MANYFORGE_UPLOAD_ROOT` to confine uploads to the directory the client starts the server in. Keep the token in the environment, not in a committed config file.

## Tests

`packages/sdk/src/sdk.test.ts` runs the SDK against the in-process server from `@manyforge/server/test-support` in temp directories: the full journey, symlink/FIFO/limit refusals, scan races (a directory swapped for a symlink or another directory, a parent replaced by a symlink to a hard link of the same inode, a file changed or removed after the scan), typed errno-only filesystem errors, abort during the walk and the hashing loop, the `/proc/self/fd` observations (one open handle at a time; no leaked handle after a 429 or 401 that arrives before the body is read), error mapping, and one real `Bun.serve` round trip over HTTP. `packages/mcp/src/mcp.test.ts` drives the tools through the MCP SDK's in-memory transport with a client that validates output schemas (including strict inputs, upload-root confinement and root errors), and spawns the real stdio process (tool listing, default confinement to the working directory, an unusable root, missing configuration). Auth tools, SDK methods and routes are covered with the real store, real encryption and a provisioner double (`fakeAuthAdmin` in the server's test support) in `packages/server/src/auth-api.test.ts`, the SDK suite and the MCP suite, including that no tool output, error or log holds the provider secret; the real provisioner and Better Auth run in `bun run test:pg` (`packages/server/src/pg/auth-api.pgtest.ts`). None of this needs KVM, and none of it validates isolation, TLS or exposure.

## Remote MCP: OAuth storage (migration `0008_mcp_oauth`)

Storage for the planned remote endpoint (no routes yet). `packages/storage` holds `oauth_clients`, `oauth_grants`, `oauth_tokens` and the append-only `oauth_audit`, all STRICT with CHECK constraints and triggers, plus the one-row `oauth_prune_gate`. `OAuthStore` is the only writer: client secrets and `mfat_`/`mfrt_` tokens are 256 random bits, returned once, and stored only as SHA-256 hex. Lifetimes: access token 1 h, refresh token 30 days sliding (never past the grant), grant 90 days absolute (also a CHECK). A token authenticates only while it is unexpired, its grant is neither revoked nor expired, its client is not revoked and the grant's `resource` equals the requested resource exactly. Redeeming an already-used refresh token revokes the grant (`refresh_reuse`). Revoking a client revokes its grants (`client_revoked`). Only expired tokens can be deleted: `pruneExpiredTokens` arms the gate with the store's injected clock for its own transaction, and the delete trigger refuses everything else, so tests with a fake clock and production agree on what "expired" means. Triggers make client identity immutable, revocation terminal, and `used_at` a single NULL-to-value change on refresh tokens.

## Remote MCP: the authorization server

ManyForge is its own OAuth 2.1 authorization server for the remote endpoint (`https://<management host>/mcp`, served by a later block). It lives on the management host only (`packages/server/src/oauth/`) and is **off unless `MANYFORGE_OPERATOR_PASSWORD_HASH` is set**: without it every `/oauth/*`, `/.well-known/oauth-*` and `/mcp` path is a 404.

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_OPERATOR_PASSWORD_HASH` | argon2id PHC string of the operator password (`$argon2id$v=19$m=…,t=…,p=…$salt$hash`, `m >= 19456`, `t >= 2`); anything else fails startup. Create it with `bun run --cwd packages/server hash-password`, or `manyforge hash-password` in the compiled binary / image (`docker run -it --rm <image> hash-password`). The command reads the password from stdin without echo (asks twice on a terminal; minimum 12 characters) and prints only the string. |
| `MANYFORGE_TRUSTED_PROXIES` | Now top level and independent of ManyForge Auth: comma-separated IP literals of reverse proxies whose `X-Forwarded-For` is believed. Behind a proxy it must be set, otherwise every OAuth rate limit keys on the proxy. `config.auth.trustedProxies` carries the same list. |
| `MANYFORGE_MCP_ALLOWED_ORIGINS` | Exact `Origin` values the `/mcp` endpoint will accept besides requests without one; default empty. Validated now, used by the endpoint block. |

`issuer` is `https://<MANYFORGE_MANAGEMENT_HOST>` and the only resource is `<issuer>/mcp`; both come from configuration, never from `Host` or `X-Forwarded-*`.

**Endpoints.** `GET /.well-known/oauth-protected-resource[/mcp]` (RFC 9728), `GET /.well-known/oauth-authorization-server` (RFC 8414, with `authorization_response_iss_parameter_supported`), `POST /oauth/register` (RFC 7591), `GET|POST /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke` (RFC 7009), and `GET /oauth/ui.css`. Discovery, registration, token and revocation answer CORS `*` (and `OPTIONS`); the authorize endpoint and the pages do not. Bodies are capped at 8 KiB.

**Registration.** Validated with the MCP SDK's `OAuthClientMetadataSchema`, then: 1 to 5 distinct redirect URIs that are `https://` or `http://` on a loopback host (`127.x.x.x`, `[::1]`, `localhost`), with no fragment, credentials, whitespace or backslash (custom schemes such as `cursor://` are refused); `response_types` `["code"]`; `grant_types` `authorization_code` with optional `refresh_token` (**omitted means both**: `authorization_code` and `refresh_token`; the registered set is stored and cannot change, a refresh token is issued and accepted only for a client that registered `refresh_token`, otherwise the token response has no `refresh_token` and a refresh request is `unauthorized_client`); `token_endpoint_auth_method` `none`, `client_secret_post` or `client_secret_basic` (default `client_secret_basic`, per the RFC); name of 1 to 100 printable characters. Limits: 10 registrations per address per hour and 100 globally, at most 50 unapproved and 25 approved clients (429 with `Retry-After`). A client that never completes consent is deleted after 24 hours. A client is approved by the operator's first successful consent.

**Authorization.** The client and the exact `redirect_uri` (byte for byte, loopback port included) are checked first; an unknown or revoked client or a mismatched `redirect_uri` renders an error page and never redirects. After that, errors in the request (state, `response_type`, PKCE, `resource`) and **Deny** are RFC 6749 error redirects with `error`, `state` and `iss` **only for a client the operator has already approved**. While a client is unapproved (anybody can register one pointing at any https address) every such error, and Deny, renders an HTML page and never redirects, and a Deny of an unapproved client is not written to the audit log. PKCE `S256` is mandatory (`plain` and a missing method are refused), and `resource` is optional (some MCP clients omit it): absent means the MCP endpoint, and the grant is bound to it either way; present, it must be exactly the MCP endpoint, once (`invalid_target` otherwise). The consent page shows the client, the redirect host and a deliberate access choice (no default): everything (admin), or one project, **typed as a project id**. The page never lists projects and a project id is looked up only after the password is verified (a right password with an unknown id is not a failed login and costs no attempt), so nothing about which projects exist is visible before the operator has proven themselves. The operator proves themselves with the password on that page:

- a pending request lives in memory for 10 minutes behind a random id in the `__Host-mf_consent` cookie (`Secure; HttpOnly; SameSite=Strict; Path=/`), echoed in the form (double submit), and the POST must carry `Origin` equal to the issuer, or `Sec-Fetch-Site: same-origin` when the browser sends `Origin: null` or none (as a `no-referrer` page does);
- at most 3 password attempts per pending request; verification is argon2id (`Bun.password.verify`), one at a time (a queue of at most 8);
- **per address bucket** (IPv4 /24, IPv6 /48, or `unknown` when the peer is not known), 5 wrong passwords in 15 minutes lock that bucket for 15 minutes, then 30, 60, ... up to 24 hours (reset by a success from that bucket or 24 hours of quiet). While a bucket is locked even the right password from it is refused without being checked, so a guesser locks out only its own network, never the operator's. A **global ceiling** of 50 failures an hour, from any buckets, refuses every login until enough of them age out. State is rebuilt from the audit log at startup, so a restart is not a reset;
- **operator unlock**: `POST /v1/oauth/unlock` with an admin `mfk_` token (SDK `unlockOAuthLogin()`), or `manyforge unlock` (`bun run --cwd packages/server unlock`; in the image `docker exec <container> /usr/local/bin/manyforge unlock`) with `MANYFORGE_DATA_ROOT` set, clear every lock and every failure count. Both append an `unlock` row to the audit log; the server checks the log on every login request and replays it at startup, so the CLI works without a token or a restart and a restart respects it;
- pending authorization requests are capped per client (10) and per client address (20); beyond the cap the oldest of that group is dropped, never someone else's. Authorize requests are also limited globally (300 GETs and 100 POSTs per 15 minutes);
- per client address (the proxy-forwarded address only when the peer is a trusted proxy): 60 authorize GETs and 20 password POSTs per 15 minutes, 120 token and 60 revocation requests per minute.

Pages carry `Content-Security-Policy: default-src 'none'; style-src 'self'; form-action 'self' <exact redirect origin>; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `nosniff` and `no-store`. There is no inline script or style.

**Token.** `authorization_code` (60-second, single-use, in-memory 256-bit codes; PKCE verifier; exact `redirect_uri`; `resource`, if sent, must match) and `refresh_token` (rotation; reuse revokes the grant). Client authentication follows the registered method exactly (Basic, body, or none), never two at once. Responses are `no-store`, and errors are RFC 6749 JSON (`invalid_request`, `invalid_client` 401 for Basic, `invalid_grant`, `invalid_target`, `unsupported_grant_type`, 429 `temporarily_unavailable`). A code presented a second time after it was redeemed revokes its grant (`code_reuse`) and with it the tokens it produced; a code that failed verification is simply burned. Access tokens (`mfat_…`) last 1 hour, refresh tokens (`mfrt_…`) 30 days sliding, the grant 90 days; none of them is accepted by `/v1` (that takes `mfk_…` only).

Unexpected errors are reported to the server's error log reduced to an error name (and a SQLite error code): no exception message, so a password, token or code cannot reach a log. Tests: `oauth.test.ts` (through `server.fetch`), `oauth-conformance.test.ts` (runs the flow with the independent `oauth4webapi` client), `mcp-config.test.ts`, `hash-password.test.ts`.

Known limits: pending requests, authorization codes and throttle counters are in memory (a restart drops pending consents and unredeemed codes; the login lock is restored from the audit log); a flood of authorize requests from many addresses can evict the operator's pending request, which only means starting again from the client.

## Remote MCP: the endpoint

`POST https://<management host>/mcp` serves MCP over Streamable HTTP, **stateless**: each request gets its own `McpServer` and `WebStandardStreamableHTTPServerTransport` (JSON responses, no session id, 4 MiB body limit) and nothing is kept between requests. `GET` and `DELETE` (and any other method) answer `405` with `Allow: POST`. It exists only when `MANYFORGE_OPERATOR_PASSWORD_HASH` is set; otherwise `/mcp` is a 404.

**Authentication.** `Authorization: Bearer mfat_…`, an OAuth access token from the [authorization server](#remote-mcp-the-authorization-server), checked against the exact resource `https://<management host>/mcp` (a token for another resource, an expired one, one of a revoked grant or client is refused). A failure is a `401` with `WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp", scope="manyforge"`, plus `error="invalid_token"` when a token was presented. Authentication comes before the method check, so an unauthenticated `GET` is also a `401` and clients can discover. The long-lived `mfk_` API tokens are refused unless `MANYFORGE_MCP_ALLOW_STATIC_TOKENS=1` (default off; they never expire and are not bound to a resource). `mfi_` credentials and refresh tokens never authenticate here.

**Origin.** A request whose `Origin` header is not in `MANYFORGE_MCP_ALLOWED_ORIGINS` (default: none) is a `403`, before authentication; requests without `Origin` (non-browser clients) pass. For allowed origins the response carries `Access-Control-Allow-Origin` (that origin), `Vary: Origin`, exposes `WWW-Authenticate`, and `OPTIONS` preflight is answered.

**Credential bridge.** The tools call the management REST API through the SDK client, but in-process: the endpoint mints an `mfi_` credential bound to the grant's scope (admin, or one project), gives it to a client whose `fetch` is the management app, and disposes of it in a `finally` when the request ends. The server's token lookup tries these in-memory credentials first, then the token store. The secret is 256 random bits, never stored or returned; an `mfi_` arriving over the network is a `401` on every path. So the REST API's own authorization decides everything: a grant narrowed to one project gets `404` for any other project (the same as for an unknown one) and `403` on `create_project`.

**Surface.** The remote tool set (see [Tools](#tools)) without the local-path tools (`upload_artifact`, `deploy_preview`) and without `include_project_token`, plus `get_guide`, the resource `manyforge://guide/agent` (the same text) and server `instructions`. Uploads use `begin_upload`, `put_files`, `finish_upload` and `abort_upload` ([below](#remote-mcp-uploads)). Admin grants also get `list_oauth_clients` (approved clients only; its output labels `clientName` and `redirectUris` as untrusted data the applications supplied about themselves) and `revoke_oauth_client`, which act on the OAuth store directly: the REST operator routes `/v1/oauth/...` accept only an admin `mfk_` token, so an agent holding an OAuth credential cannot reach them over REST, while the two tools give an *admin* grant the same read and revoke abilities on purpose (the guide marks revocation destructive; revoking the grant in use logs that agent out).

Tests: `mcp-endpoint.test.ts` drives the real SDK `Client` with `StreamableHTTPClientTransport` and an `authProvider` against `server.fetch`: dynamic registration, the 401 that starts the redirect, the consent page, `code` and `iss`, `finishAuth`, `listTools`, `create_project`, `get_releases`, a clock jump past the access token's hour (transparent refresh and rotation), replay of a rotated-out refresh token (grant revoked, `/mcp` answers 401), a project-narrowed grant (404/403) and an outside `mfi_` (401).

## Remote MCP: uploads

A remote agent cannot hand over a directory, so the remote surface has four upload tools instead of `upload_artifact` and `deploy_preview`: `begin_upload(project_id)`, `put_files(upload_id, files)`, `finish_upload(upload_id)` and `abort_upload(upload_id)`. Then `create_preview(project_id, digest)` and `publish` work as usual. The text agents read is `get_guide` / `manyforge://guide/agent` (`packages/mcp-tools/src/guide.ts`). Implementation: `packages/server/src/mcp-uploads.ts` (staging) and `packages/mcp-tools/src/upload-tools.ts` (tool definitions).

- **`begin_upload`** checks, through the REST API with the grant's own scope, that the project is usable (an unknown project and one the grant is not scoped to are the same 404), then opens a session owned by that grant and returns `upload_id` (`mfu_` + 22 characters), `expiresAt` and the limits.
- **`put_files`**: up to 50 items of `{path, offset, data_base64, size?, sha256?, last?}`. Each path passes `validateArtifactPath`, the manifest's own rule (relative, `/`-separated, NFC, no `..`, empty or dot segments, no backslash, control characters or `%XX`), before anything is written; a file cannot sit where a directory is. `offset` must equal the bytes already received for that path (0 for a new one); otherwise the call fails with `offset_mismatch` and the current `received`, so an interrupted client resumes. Base64 is strict: standard alphabet, canonical padding, no whitespace. `size` and `sha256` are optional and verified when the file completes (a file completes when it reaches `size`, or on `last: true`); a wrong digest discards that file. Items apply in order; on an error the earlier ones stay applied (`details.applied`).
- **`finish_upload`** requires every file complete, builds the manifest and sends it through the SDK client's real `uploadArtifact` to the in-process REST API, so manifest limits, size and digest verification and the artifact store's admission checks are exactly the ones every upload gets. It waits at most 20 seconds and then answers `status: "committing"`; calling it again is idempotent (one commit runs; the result is returned once done and for 10 minutes after). The result carries the same `runtime` summary as the upload response (`null` for a static artifact). A failed commit is reported once, the staged files are kept, and the next call retries; an invalid runtime descriptor is such a failure (`runtime_descriptor_invalid`, `details.field` names the field), as is `dynamic_hosting_disabled` on a server that hosts only static artifacts.
- **`abort_upload`** deletes the session's files (refused while it is committing).

**Staging.** `<dataRoot>/mcp-staging/`, deleted and recreated (0700) at startup and removed on stop; a directory per upload (0700) and files named by index (0600), so tenant-chosen paths never reach the filesystem (they live in memory until the manifest is built). Each session belongs to the grant that began it: another grant, an unknown id and an expired one all answer `upload_not_found`.

**Limits** (defaults; the artifact limits are the server's own): entries, per-file and total bytes and path length from the artifact limits (`maxEntries`, `maxFileBytes`, `maxTotalBytes`, `maxPathBytes`), 2 MiB decoded per `put_files` call (a 4 MiB request holds its base64), 50 files per call, 2 open uploads per grant and 8 in total, 1 hour hard lifetime and 15 minutes idle per upload, staged bytes across all uploads at most twice the artifact total. Expired uploads are swept on every `begin_upload` and every minute.

Errors of kind `tool` carry a fixed `code` (`invalid_path`, `invalid_base64`, `offset_mismatch`, `file_complete`, `size_exceeded`, `size_mismatch`, `size_changed`, `digest_mismatch`, `file_too_large`, `upload_too_large`, `too_many_files`, `path_conflict`, `call_too_large`, `too_many_uploads`, `server_busy`, `empty_upload`, `incomplete_files`, `upload_busy`, `upload_finished`, `upload_not_found`) and never echo a staging path.

Tests: `mcp-uploads.test.ts` runs the whole journey through the SDK `Client` (stage in chunks, commit, `create_preview`, fetch the preview with its access URL, `publish`, fetch the site host) and covers file modes and names, paths, offsets and parallel appends, base64, size and digest checks, every limit, ownership, lifetimes, finish and abort including a commit that is slow or fails, and the staging purge at startup (`startup.test.ts`).

## Online documentation

The management host serves its own documentation at `/docs` (`/docs/mcp`, `/docs/api`, `/docs/agent-guide`, `/docs/agent-guide.md`, `/docs/style.css`), public and with no configuration. Sources are curated Markdown in `packages/server/src/docs/` and `packages/mcp-tools/src/agent-guide.md`, imported with `with { type: "text" }` so they are embedded in the compiled binary; they are rendered once at startup (`Bun.markdown.html` with heading ids, `noHtmlBlocks`, `noHtmlSpans`, `tagFilter`; a link scheme other than https, a site-relative path or an anchor fails the render) into a fixed layout, and served with a strong `ETag` (`If-None-Match` gives a 304), `Content-Security-Policy: default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `Cache-Control: public, no-cache`. The addresses in the text (`{{MCP_URL}}`, `{{BASE_URL}}`) are filled from `MANYFORGE_MANAGEMENT_HOST`, never from a request header. The agent guide has **one source**, `agent-guide.md`: `get_guide`, the `manyforge://guide/agent` resource, `/docs/agent-guide.md` and the HTML page all serve that text. Site and preview hosts never serve `/docs` (a site's own `docs/` directory is the tenant's). Tests: `docs.test.ts`.

**Hardening notes** (from the audit of the first implementation). `create_project` through `/mcp` passes an internal option (header `X-ManyForge-Internal: no-project-token`, honoured only for an `mfi_` credential) so no unusable project token is minted and stored; a caller of the REST API gets exactly the behaviour it always had. The server logs the connecting peer address of the first request once at startup (`manyforge: the first request came from peer address ...`), and nothing else from it, so the operator can see which address a proxy connects from and put it in `MANYFORGE_TRUSTED_PROXIES`. Migration `0009_oauth_hardening` adds `oauth_clients.grant_types` (immutable) and the `unlock` audit event (the audit table is rebuilt with its rows and ids preserved).
