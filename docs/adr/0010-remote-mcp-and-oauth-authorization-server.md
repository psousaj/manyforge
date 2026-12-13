# ADR 0010 — Remote MCP and built-in OAuth authorization server
Status: Accepted by the owner (current conversation: remote MCP at `https://forge.pinheirodev.com.br/mcp`; OAuth 2.1 with ManyForge as its own authorization server: dynamic client registration, PKCE S256, resource binding, refresh rotation; operator password login; uploads through MCP tools; docs at `/docs`). Implemented; customer exposure is still not approved (ADR 0007).

## Context
The MCP server in `docs/mcp.md` was agent-side only: a stdio process on the agent's machine, configured with a long-lived `mfk_` API token, reading a local directory. That excludes agents that cannot run a local process or read the operator's disk (hosted assistants, web clients), and it puts a never-expiring credential into every agent's configuration. The owner wants an agent to be added by URL and to deploy a customer's static site end to end: upload, preview, owner approval, publish, rollback.

## Decision
ManyForge serves a **remote MCP endpoint** and is its own **OAuth 2.1 authorization server**.

- **Endpoint.** `POST https://<management host>/mcp`, MCP over Streamable HTTP, stateless: a new `McpServer` and transport per request, JSON responses, 4 MiB body limit; `GET` and `DELETE` are 405. It exists only when an operator password hash is configured.
- **Authorization server** on the management host: RFC 8414 and RFC 9728 discovery, RFC 7591 dynamic registration, authorization code with PKCE `S256` only, RFC 8707 resource binding to `https://<management host>/mcp`, RFC 9207 `iss`, RFC 7009 revocation, refresh-token rotation with reuse detection. Access tokens (`mfat_`) last 1 hour, refresh tokens (`mfrt_`) 30 days sliding, a grant 90 days absolute. Only SHA-256 of any secret is stored (migration 0008).
- **One human.** The operator logs in with a password (argon2id hash in `MANYFORGE_OPERATOR_PASSWORD_HASH`) on the consent page and chooses the access: everything (admin) or one project. Lockout is per address bucket (5 failures in 15 minutes lock that bucket for 15 minutes, doubling to 24 hours) with a much higher global ceiling (50 failures an hour), a per-request attempt limit, per-address limits and an operator unlock (`POST /v1/oauth/unlock` with an admin API token, or `manyforge unlock`), which is recorded in the audit log and respected by the startup replay. The consent page lists no projects and checks a typed project id only after the password.
- **Authorization stays in the REST API.** `/mcp` authenticates an access token, then calls the management API in-process through the SDK client with a short-lived in-memory `mfi_` credential bound to the grant's scope. Every existing check (token scope, project non-oracle 404, quotas, artifact admission) applies unchanged; the MCP layer adds no privilege. An `mfi_` arriving from outside is a 401.
- **Remote tool surface**: the existing tools minus the local-path ones, plus `create_preview`, `get_guide` (also the resource `manyforge://guide/agent`), server instructions, upload tools `begin_upload`, `put_files`, `finish_upload`, `abort_upload`, and for admin grants `list_oauth_clients` and `revoke_oauth_client`. Uploads are staged under `<dataRoot>/mcp-staging` (tenant paths never reach the filesystem) and committed through the same `uploadArtifact` path as every other upload.
- **Operator REST routes** `/v1/oauth/...` accept only an admin `mfk_` token.
- **Static `mfk_` tokens** are refused at `/mcp` unless `MANYFORGE_MCP_ALLOW_STATIC_TOKENS=1`.
- **Public documentation** at `/docs` (and `/docs/agent-guide.md`) on the management host, rendered from curated Markdown embedded in the binary; the agent guide has one source, served identically by `get_guide`, the resource and the web.

This supersedes the statement in `docs/mcp.md` that the MCP interface is agent-side only and has no server-side component. The stdio server and the SDK remain, unchanged, for agents that run next to the files; both surfaces share one tool package.

## Consequences and risks
- The management host now accepts credentials from a browser flow (consent form, cookie, CSRF defences) and unauthenticated registration. Bounded by registration rate limits and caps, pruning of unapproved clients, strict redirect URI rules (https or loopback only), exact `redirect_uri` matching, one-time 60-second codes and a CSP that allows the form to post only to itself and the verified redirect origin.
- The operator password is a single shared secret. A guesser can lock only its own address bucket (and, with 50 failures an hour from many buckets, everybody until they age out or the operator unlocks); the lock state is restored from the audit log after a restart. An unapproved client (anybody can register one) never receives an error or Deny redirect, and the client's registered grant types (default `authorization_code` and `refresh_token`) decide whether it gets a refresh token.
- A grant with admin scope can create projects, publish and revoke OAuth clients. The consent page makes the access choice explicit, defaults to nothing, and offers a one-project grant. The agent can be prompt-injected through site content or user messages; the controls are the human approval before `publish` (stated in the guide and tool descriptions, not enforced by the server) and the destructive annotations on tools.
- `MANYFORGE_TRUSTED_PROXIES` becomes necessary for the OAuth limits to see real client addresses.
- Pending consents, codes and throttle counters are in memory (single node). Restart drops pending consents.
- Custom-scheme redirect URIs are refused, so some desktop clients cannot register.

## Alternatives considered
- Static token configured in each client: rejected; never expires, not bound to a resource, not usable by hosted clients.
- An external identity provider: rejected for now as a new operational dependency for one operator.
- Stateful sessions with SSE: rejected; every call is independent and the in-process bridge makes per-request state cheap.
- Letting the MCP layer enforce authorization itself: rejected; two authorization implementations would drift.
