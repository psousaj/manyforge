/** The agent guide served by the remote MCP endpoint: `get_guide`, the `manyforge://guide/agent` resource and the server instructions. */

export const GUIDE_URI = "manyforge://guide/agent";

export const SERVER_INSTRUCTIONS =
  "ManyForge hosts compiled static sites (for example an Astro `dist/`). Read the guide (get_guide, or the manyforge://guide/agent resource) once: it explains the deploy flow, the upload tools and which tools are destructive. Never call publish before the customer approved the exact preview digest.";

export const AGENT_GUIDE = `# ManyForge agent guide

ManyForge hosts **compiled static sites** (the output of \`astro build\`, a \`dist/\` directory). It never builds source. You deploy by uploading files, previewing, getting the customer's approval, then publishing the exact approved digest.

## Flow

1. \`create_project\` (admin access only) returns a \`projectId\` and its production \`siteUrl\`. Reuse the project for later versions of the same site.
2. Upload the compiled files as an immutable artifact (see "Uploading" below). The result is a content **digest** (64 hex characters).
3. \`create_preview\` with that digest returns a time-limited \`accessUrl\`. It carries a signed token: treat it as a credential and share it only with the customer who reviews the site.
4. Wait for the customer to approve. **Only then** call \`publish\` with that exact digest. \`expected_current_digest\` must be the digest live now (see \`get_releases\`), or \`null\` for the first publish; a mismatch fails with \`stale_current\` instead of overwriting a newer release.
5. \`rollback\` repoints production to an earlier published digest. \`delete_preview\` withdraws a preview and its approval.

Publishing never rebuilds anything: the live site is byte for byte the artifact that was previewed.

## Uploading

You are connected remotely, so there is no local directory to point at. Stage the files over a few calls, then commit:

1. \`begin_upload\` with the \`project_id\` returns an \`upload_id\`, its expiry and the limits (files, bytes per file and in total, bytes per call).
2. \`put_files\` with a list of \`{path, offset, data_base64}\`. \`path\` is relative with \`/\` separators (for example \`_astro/app.css\`): no leading slash, no \`..\`, no backslash, no \`%XX\`. \`data_base64\` is strict standard base64. \`offset\` is how many bytes of that file you already sent (0 first). Send big files in several chunks.
   - Optional \`size\` (total bytes of the file) and \`sha256\` (of the whole file) are verified when the file completes. A file completes when it has \`size\` bytes, or when a chunk says \`last: true\`.
   - A wrong offset fails with \`offset_mismatch\` and the bytes received so far; continue from there to resume after an interruption.
3. \`finish_upload\` commits everything as one artifact and returns the digest. It waits up to 20 seconds; if it answers \`status: "committing"\`, call it again (safe to repeat). If it reports a failure, the staged files are kept: fix the problem and call it again.
4. \`abort_upload\` discards an upload you do not want. Unfinished uploads expire on their own; at most two are open per grant.

Re-uploading identical files gives the same digest (\`created: false\`).

## Which tools change what

- Read only: \`get_releases\`, \`get_auth_config\`, \`get_guide\`, \`list_oauth_clients\`.
- Make something new but nothing public: \`create_project\`, \`begin_upload\`, \`put_files\`, \`finish_upload\`, \`create_preview\`.
- Change what the public sees: \`publish\`, \`rollback\`.
- Destructive: \`rollback\`, \`delete_preview\`, \`abort_upload\` (staged data only), \`set_auth_enabled\` (when disabling), \`set_auth_provider\`, \`remove_auth_provider\`, \`revoke_oauth_client\`.

## Access

You were given either full access or access to one project. A project you may not use looks exactly like a project that does not exist (404). Admin-only actions (\`create_project\`, the OAuth client tools) fail with 403 on a project-scoped grant.

## Optional project sign-in

\`set_auth_enabled\` provisions sign-in for a project's site; \`set_auth_provider\` adds Google or GitHub. A provider's client secret passes through your context: never echo it, and use a credential made for that project.

## Errors

A failed tool call returns \`isError\` and JSON \`{"error": {"kind", "code", "message", ...}}\`. \`kind\` is \`api\` (the server refused, with an HTTP \`status\`), \`client\` or \`tool\`. The messages are fixed text; none contains a secret.
`;
