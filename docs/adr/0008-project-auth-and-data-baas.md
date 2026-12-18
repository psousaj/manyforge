# ADR 0008 — Project Auth and Data (BaaS)
Status: Accepted by the owner (current conversation: "ManyForge Auth" plug-and-play like Supabase/Firebase; data "na mesma pegada"; policy model "o mais profissional"). Implementation pending. Pulls issue #20 forward because the owner states actual demand. **Amended 2026-12-18 (owner): the Data half is replaced by [ADR 0014](0014-app-databases.md)** — see the end of this ADR.

## Decision
ManyForge offers a built-in backend-as-a-service to hosted projects. A project plugs in a ManyForge client and gets authentication and a database with no per-project server code.

- **ManyForge Auth.** One platform auth service serves every project. Better Auth is the internal engine only; projects never configure it. Each project is provisioned automatically with email/password enabled, an isolated user store, and its preview and production origins allowed. Agents enable optional providers (for example Google or GitHub) through the API/MCP, supplying provider credentials server-side.
- **ManyForge Data.** Each project gets its own PostgreSQL database on a platform PostgreSQL server, separate from the SQLite control-plane metadata. Browsers access it through a ManyForge data API with the same client (`from(table).select/insert/update/delete`), authenticated by the ManyForge Auth session.
- **Access control: PostgreSQL Row Level Security.** Every project table has RLS enabled and forced, default deny. Requests run under a non-owner role with the verified user id (and anonymous/authenticated role) set per transaction; policies decide access. Agents define tables and policies through versioned migrations submitted to the management API/MCP.
- **Routing.** `https://<site or preview host>/api/auth/*` and `/api/data/*` are routed by the gateway to the platform services, same-origin with the site. The project is derived only from the validated host, never from client input.

## Consequences and risks
- A wrong RLS policy exposes that project's data. Mitigations: default deny, RLS forced (including for the table owner), no `BYPASSRLS` role reachable from requests, policy migrations validated and tested before apply, and a test harness that checks anonymous and cross-user access.
- Projects share the auth and data service processes; isolation relies on per-project databases and credentials, host-derived project identity, and per-request role and claims. Per-project connection, request and storage quotas are required before customer exposure.
- Database credentials never leave the platform. Browser clients only hold the public project URL and a session.
- The platform PostgreSQL is a new operational dependency with its own backup, restore and upgrade policy (issue #17 must cover it).

## Order
MCP/SDK (#12), then ManyForge Auth, then ManyForge Data. None is exposed to customers until the owner approves exposure under ADR 0007's gates.

## Owner decisions for Auth v1
- Email/password ships without email verification or password reset in v1; email delivery will use Resend and is added next. Until then sign-up can reveal whether an email is registered.
- Preview and production share the project's user store; sessions stay separate because cookies are host-only.
- The auth and data services are platform code; they run no tenant code, so ADR 0007's ban on tenant dynamic workloads is unaffected. Customer exposure still follows ADR 0007's gates, and requires a configured trusted proxy list so rate limits see real client IPs.

## Amendment 2026-12-18 (owner decision): data is a plain database, auth becomes an SDK
- **Data:** ManyForge does not offer a browser data API (`/api/data`, `from(table)`, RLS policies managed by the platform). A project gets **its own PostgreSQL database** and a `DATABASE_URL` ([ADR 0014](0014-app-databases.md)), Neon-style, and uses whatever it wants on the server side (Drizzle, TypeORM, plain SQL). The "ManyForge Data" design of [ADR 0009](0009-manyforge-data-v1.md) is not pursued; its provisioning code stays off (`MANYFORGE_DATA_ENABLED` unset) until it is removed.
- **Auth:** stays a platform service as decided above, and its browser client (`@manyforge/auth`, today workspace-only) is to become a published SDK that any project can install (future work).
