# ADR 0013 — Customer-owned domains
Status: Accepted (owner decisions in the issue #15 planning session). Implemented in issue #15 blocks B1 to B5: data and validation, the provider clients and settings, the service, state machine and reconciler with the REST routes, routing, and the agent surfaces and documentation. Not yet done: B6, the real Cloudflare setup and an end-to-end run with a real domain, which is the coordinator's.

This extends [ADR 0004](0004-caddy-gateway.md) (TLS and routing) and [ADR 0007](0007-static-artifact-only-mode.md) (customer exposure remains unapproved; this ADR does not approve it). Nothing here changes what is published: a custom domain only changes where an already published site is reachable.

## Context
A customer's site must be served on the customer's own name (`www.example.com.br`), with a valid certificate, without the agent or the customer touching the server. Three things have to be true at once: only the real owner of a name can attach it to a project; certificates for customers' names do not burn the platform's own CA quota or need the platform's TLS terminator to be public; and a name can never be used to reach the management API, another tenant, a preview or a platform secret. The production deployment already sits behind Cloudflare (a Tunnel and a flat host layout on one zone), which makes Cloudflare for SaaS the natural place to terminate customer TLS.

## Decision

### Proof of control comes first, from DNS, and is separate from routing
A domain is a **claim** that moves forward only:

`pending_verification` → `verifying` → `active`, any of them → `failed(reason)` → `removed` (a tombstone; rows are never deleted).

- **Add** creates the claim and returns ordered DNS instructions. Nothing is created at the provider.
- The customer publishes a TXT record `_manyforge.<host>` = `mf-verify=<token>`. The token is 128 random bits, per claim and public by design: it proves only that whoever asked can edit the zone. The lookup goes to public resolvers (`1.1.1.1`, `8.8.8.8`, 3 s, 2 tries), never the host's own.
- The **first proof wins**. The unique index on `hostname` for `verifying` and `active` rows is the claim, and the transaction that takes it fails every other project's pending claim on the same name (`claimed_elsewhere`). Any number of projects may be pending on one name; none can have it without proving control.
- Only then is the provider hostname created (idempotently: an existing one is adopted, so a crash between the provider call and the database write converges). The domain is `active`, and routable, only when the provider reports both routing and certificate active.
- **A proof does not outlive its claim.** An active domain is checked at the provider every 24 hours. `moved` or `blocked` for 72 hours fails it and releases the claim. The TXT record is needed only for the proof and may be deleted afterwards. Unproven claims expire after 14 days, unactivated ones after 7.

### Cloudflare for SaaS is the default provider
`MANYFORGE_DOMAIN_PROVIDER=cloudflare`: each verified domain becomes a custom hostname on the operator's zone (`ssl.method=http`, DV, bundle ubiquitous), validated by the customer's CNAME to `MANYFORGE_DOMAIN_CNAME_TARGET`, with a fallback origin that reaches ManyForge like any other host. Cloudflare holds the certificate and the plaintext of customer traffic, and the platform spends no CA quota. The client is small and deliberately defensive: a 10 s deadline, `redirect: "error"`, a size-capped response, errors that carry only a status and Cloudflare's numeric codes (never a body, a header, a URL or the token), a `429` that pauses the whole provider until `Retry-After`, identifiers validated before they enter a URL path, and a token that lives in a private field of the configuration. It is called by a reconciler (every 60 s, jittered, at most about 20 calls per tick) and by an explicit `verify`; request handling never depends on it. At startup the provider's hostnames are listed and the ones no row accounts for are **reported, never deleted**.

`MANYFORGE_DOMAIN_PROVIDER=caddy` is for the built-in Caddy setup of ADR 0004: a verified domain is active at once, Caddy's on-demand `ask` approves a customer's name only while a project holds the claim (`verifying` or `active`), and the generated Caddyfile proxies any host that completed a handshake (a certificate exists only for an approved name; ManyForge answers an empty `404` for any host it does not serve). It pays the CA's per-name rate limits and cost, which is why it is not the default.

### One primary, the others redirect
A project's first domain is its **primary** (normally `www`): it serves the project's site exactly as its `prj-` host does. Every other domain is a secondary and answers `308` to `https://<primary><path>?<query>` for every method, only while the primary is active. `PATCH` can promote an **active** domain (never one that does not answer yet) and demotes the old primary atomically; the primary cannot be demoted or removed while the project has other domains. The `prj-` hosts keep serving and are not redirected. An apex works only if the customer's DNS supports CNAME flattening there; otherwise `www` is the primary and the apex is redirected at their registrar. The DNS instructions say exactly that.

### Routing is a table, not a lookup
`resolve(authority)` reads an in-memory table of **active** rows, rebuilt after every committed write and on every reconciler tick. Routing never reads the provider or waits for DNS. The composition root matches the platform's own hosts first (management, previews, `prj-` sites) and a custom host last; the platform's names and everything above them are reserved, so a custom host can never be one of them. `/v1`, `/mcp`, `/oauth`, `/docs` and preview access exist only on their own hosts: on a custom host they are ordinary paths of the site. The production gateway takes `resolveProject(authority)` and treats the project exactly as on its `prj-` host (same release pointer, same auth route) with one difference: a tenant `Set-Cookie` that names a `Domain` is always dropped.

### Auth follows the primary
ManyForge Auth's site origin is the project's active primary domain when it has one, else its `prj-` host; the project's auth instance is retired and rebuilt whenever the primary changes, and the domain object returns the OAuth callback URLs to register for the primary. The auth instance is configured for one origin, so sign-in on the `prj-` host is not guaranteed to keep working once a custom primary exists: accepted, because the customer's own domain is the address they hand out.

### Bounds
5 domains per project and 90 in total (every state but removed), so a token holder cannot flood the CDN or the CA. Project tokens may add domains: the TXT proof and the caps are the protection. Hostnames are strict ASCII LDH, lowercase, at least two labels (international names in their `xn--` form), with no trailing dot, port, wildcard, IP literal or underscore, and not equal to, under or above the management host, the preview or site base domain, the CNAME target or the zone (which also keeps `com.br`-style suffixes out).

## Consequences
- Customer TLS and customer traffic are Cloudflare's: it sees plaintext, and its outage or a revoked token stops activation and polling (not serving of already active domains). Provider failures never change a state; they reschedule.
- A hostile token holder can hold up to 5 pending claims on any name for 14 days. It cannot prove control, and a legitimate owner's proof takes the claim at once. A domain that was proven once keeps serving for up to 72 hours after its DNS has gone to someone else.
- The `project_domains` table is append-only in spirit: no deletes, forward-only states by trigger, immutable identity and token, partial unique indexes for the claim, the per-project name and the primary. Removed rows keep their provider cleanup (`cleanup_pending`) until the provider confirms.
- Deviation from the planning spec, recorded here: a column `unhealthy_since` carries the start of the 72-hour grace period (a restart must not reset it); an optional `MANYFORGE_CF_ZONE_NAME` makes the zone name itself refusable; non-primary domains cannot be `serve` (only the primary serves); promotion needs an active domain; the primary cannot be removed while siblings exist; a repeated `POST` for a name the project holds is `200` rather than an error; `POST .../verify` calls within 5 s of the last check are answered from storage; active domains reporting `moved` or `blocked` are checked every 6 hours instead of 24 so the 72-hour limit is not overshot by a day.

## Alternatives considered
- **Caddy on-demand TLS for every customer name.** Kept as the `caddy` provider; rejected as the default because each name costs a certificate and counts against CA rate limits, and the host that terminates TLS must then be publicly reachable for every customer name.
- **A wildcard or SAN certificate per customer.** Needs the customer's DNS credentials or DNS-01 plumbing the platform does not have.
- **Verifying by HTTP on the customer's host** (a file under `/.well-known/`). That proves the name already points at the platform, not that the person adding it controls it, and cannot prove anything about a name pointing elsewhere; a TXT record can be checked before the traffic is moved.
- **Letting the provider decide ownership.** Cloudflare for SaaS validates the CNAME, not who in ManyForge asked; without the TXT proof any project token could attach any name that already points at the platform.
- **Auto-promoting a primary when the primary is removed.** Surprising: it would start serving a host the customer did not choose.
