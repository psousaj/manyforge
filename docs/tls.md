# TLS and Caddy

[ADR 0004](adr/0004-caddy-gateway.md) as narrowed by its coordinator note: **Caddy terminates TLS and reverse-proxies to the ManyForge listener; the Bun gateways keep serving artifacts, preview tokens, cookies and host routing. Caddy does not read the artifact store.** This page is the implemented part of issue #9. It is not a claim that a deployment exists: nothing here was exposed publicly, no DNS was changed and no real ACME CA was contacted. Customer exposure remains unapproved ([ADR 0007](adr/0007-static-artifact-only-mode.md)).

```text
client --TLS--> Caddy (:443, :80 redirect only) --HTTP, Host preserved--> ManyForge 127.0.0.1:<MANYFORGE_LISTEN_PORT>
                  |
                  +-- before issuing a certificate: GET http://127.0.0.1:<MANYFORGE_TLS_ASK_PORT>/ask?domain=<name>
```

## Certificate issuance: on-demand, approved by ManyForge

Caddy obtains a certificate on the first handshake for a name, and only after ManyForge's `ask` endpoint answers `200`. `packages/server/src/certificate-ask.ts` approves exactly the names ManyForge itself would serve, decided from live state on every call:

| Name | Approved when |
| --- | --- |
| `MANYFORGE_MANAGEMENT_HOST` | always (exact match) |
| `prj-<uuid>.<site base domain>` | the project exists (a project without a release still has a site host, ManyForge Auth lives there) |
| `<site slug>.<site base domain>`, `s-<12 characters>.<site base domain>` | a **live** project holds that slug or short id ([Site hosts](api.md#site-hosts)); a project being deleted or deleted does not qualify, and a label nobody holds is refused |
| `<preview id>.preview.<preview base domain>` | the preview is live: known, not expired, not deleted (`PreviewStore.resolve`); id may be legacy 32-hex, 12-character or a slug |
| a customer's own domain (`custom`) | **only with `MANYFORGE_DOMAIN_PROVIDER=caddy`**, and only while a project holds the claim on the name (`verifying` or `active`: its owner proved control of the DNS). With `cloudflare` the CDN holds the certificate and Caddy is never asked. |

With `MANYFORGE_HOST_LAYOUT=flat` ([REST API](api.md#flat-host-layout)) the preview row is `pv-<preview id>.<base>` instead, sites stay `<slug>.<base>`, `s-<id>.<base>` and `prj-<uuid>.<base>`, and the nested preview shape `<preview id>.preview.<base>` is refused. Preview ids may be a legacy 32-hex id, a 12-character short id or a slug.

Everything else is refused with `403`: unknown projects and previews, the base domains themselves, other subdomains, wildcards, IP literals (a client sending no SNI), names with a port or a trailing dot, whitespace, control bytes, non-ASCII (an IDN arrives from browsers as punycode, matches no pattern and is refused too; its Unicode form is refused outright). Matching is case-insensitive, like the gateways. The answer never says why. An expired or deleted preview stops qualifying immediately; a certificate already issued stays in Caddy's storage until it expires, which is harmless because the gateway answers that host with an empty 404 without a valid credential.

The `ask` endpoint is a **second listener bound to `127.0.0.1` only** (`MANYFORGE_TLS_ASK_PORT`), never a route on the public listener: through Caddy, `/ask` is an ordinary path and gets the management host's `404`. It answers `GET /ask?domain=<name>` and nothing else, requires the exact `Host: 127.0.0.1:<port>` (a browser page on the same machine that rebinds a DNS name to loopback cannot use it), and takes no meaningful request body (1 KiB cap). It starts only when `MANYFORGE_TLS_ASK_PORT` is set.

## Generated Caddy configuration

`bun run --cwd packages/server caddyfile` prints the Caddyfile for the current environment (the same `MANYFORGE_*` variables the server reads, validated by the same code, so the two cannot drift; it therefore needs the full server environment). `generateCaddyfile` in `packages/server/src/caddyfile.ts` is the function behind it. It writes nothing and starts nothing, and the output contains no secret. Properties, each covered by a test:

- `admin off`: the Caddy admin API does not exist (no socket, no port).
- The upstream and the `ask` URL are loopback literals. Caddy proxies only `<management host>`, `*.preview.<preview base>` and `*.<site base>`; any other `Host` gets an empty `404` from Caddy itself (and no certificate would have been issued for it). In the flat layout Caddy proxies `<management host>` and `*.<base>` only.
- Port 80 does one thing: `308` to the same URL over HTTPS, keeping a non-default HTTPS port (`MANYFORGE_TLS_HTTPS_PORT`) in the target. (Caddy answers ACME HTTP-01 challenges itself; not exercised here, the internal CA does not use them.)
- No access log is configured, and Caddy's own logs are filtered: a global `log` block deletes `request>uri` and `request>headers` from every entry. Preview access URLs carry `?mf_token=` credentials, and without the filter an error log (for example a failed upstream dial, which logs the whole request) would print the URI, `Referer` and other headers. The error itself and its cause stay in the log. Do not add a `log` directive to the site block, and keep the filter if you extend the generated file.
- `Server` header removed; header read timeout 15 s and idle timeout 2 min at the edge; no body timeout (uploads are bounded by ManyForge: 300 s per upload and the transport size cap, which Bun enforces).
- Every interpolated value (domains, ports, IP, email, storage path) is validated before it is written, so none can add or change a directive.
- CA choice (`MANYFORGE_TLS_CA`): `letsencrypt` (default; explicit production directory), `letsencrypt-staging`, or `internal` (Caddy's own CA, for tests and private setups; `skip_install_trust` is set so the host's trust store is never modified).

### HSTS

`Strict-Transport-Security: max-age=31536000` is added at Caddy on every response from a managed host, **without `includeSubDomains` and without `preload`**. It is safe for preview and site subdomains because (1) every name Caddy serves is HTTPS-only, port 80 only redirects, and the preview cookie is already `Secure`/`__Host-`, so pinning a host to HTTPS cannot break a working setup; and (2) it is scoped to the exact host that sent it, so a tenant site can never pin the management host, a sibling site or the registrable domain, and an operator who later hosts something HTTP-only elsewhere under the same domain is not affected. `includeSubDomains`/`preload` stay off deliberately; revisit only for a dedicated domain on the Public Suffix List. A stale entry for an expired preview host costs a browser a few bytes.

## Client address and trusted proxies

Caddy connects to the listener from loopback and sends `X-Forwarded-For: <real client>`. Caddy trusts no inbound forwarding headers by default, so a client-supplied `X-Forwarded-For`, `X-Forwarded-Proto` or `X-Forwarded-Host` is replaced, not appended to; the integration test shows the upstream seeing the real client address, `https`, and the original `Host` for a request that tried to spoof all three. ManyForge's rate limits (ManyForge Auth) key on the `X-Forwarded-For` entry selected by `MANYFORGE_TRUSTED_PROXIES`, so:

- When TLS is configured, `MANYFORGE_LISTEN_ADDRESS` must be exactly `127.0.0.1` or `::1`; anything else, including a wildcard, a routable address, another `127.x` address or an alternative spelling such as `::ffff:127.0.0.1`, is a startup error, and `MANYFORGE_TLS_ASK_PORT` must differ from the listen port. Other `127.x` addresses are refused because the kernel picks a connection's source address from the route, not from the destination: on Linux a client of `127.0.0.2` or `127.5.5.5` is seen by the listener as `127.0.0.1` (checked with Bun on the development machine), so the trusted proxy would not equal the peer's address and rate limits would key on the wrong one.
- When TLS and ManyForge Auth are both configured, `MANYFORGE_TRUSTED_PROXIES` must contain the listen address (the address Caddy connects from and the listener sees as the peer); otherwise startup fails instead of silently collapsing every client onto one rate-limit key. If another proxy or CDN sits in front of Caddy, that is a different trust decision and a different Caddy `trusted_proxies` setting; not covered here.

## Configuration

All optional; any `MANYFORGE_TLS_*` setting turns TLS on and then requires `MANYFORGE_TLS_ASK_PORT`. Values are validated at startup and never echoed in errors.

| Variable | Meaning |
| --- | --- |
| `MANYFORGE_TLS_ASK_PORT` | Loopback port of the `ask` listener, 1 to 65535, not equal to `MANYFORGE_LISTEN_PORT`. |
| `MANYFORGE_TLS_CA` | `letsencrypt` (default), `letsencrypt-staging` or `internal`. |
| `MANYFORGE_TLS_ACME_EMAIL` | ACME account email; required for the Let's Encrypt CAs. |
| `MANYFORGE_TLS_HTTP_PORT`, `MANYFORGE_TLS_HTTPS_PORT` | Ports Caddy listens on (generated configuration only); default 80 and 443, must differ. Non-default values are for tests and port-forwarded setups: with a Let's Encrypt CA the server and the `caddyfile` command print a warning, because Let's Encrypt validates only on ports 80 and 443, and the URLs ManyForge hands out carry no port. |
| `MANYFORGE_TLS_CADDY_STORAGE` | Absolute directory (`[A-Za-z0-9._/-]`) for Caddy's certificates and account keys; when absent Caddy uses its own default (the XDG data directory of the user running it). |

## What an operator still has to do on a real server

None of this has been done or tested against a real CA or public DNS.

1. **DNS** (A and AAAA to the server): the management host; `*.preview.<MANYFORGE_PREVIEW_BASE_DOMAIN>`; `*.<MANYFORGE_SITE_BASE_DOMAIN>`. Previews and sites should be on registrable domains separate from each other and from management ([ADR 0007](adr/0007-static-artifact-only-mode.md); the startup guard compares names only).
2. **Network**: inbound `80/tcp` and `443/tcp` (and `443/udp` if HTTP/3 is wanted) to Caddy; nothing else. ManyForge's listener and the `ask` port are loopback and must stay unreachable from outside; keep the host firewall deny-by-default.
3. **Run Caddy** as its own unprivileged user with `CAP_NET_BIND_SERVICE` (no root, no shared identity with ManyForge), with its storage writable only by that user (set `MANYFORGE_TLS_CADDY_STORAGE`, mode `0700`), supervised by the service manager: `caddy run --config <generated Caddyfile> --adapter caddyfile`. The Caddy version used here is pinned in [Distribution](distribution.md#caddy). Validate first with `caddy validate`. Regenerate the file whenever a domain, port or CA setting changes; no hand editing.
4. **ManyForge environment** (in addition to the existing variables): `MANYFORGE_LISTEN_ADDRESS=127.0.0.1`, `MANYFORGE_TLS_ASK_PORT=<free loopback port>`, `MANYFORGE_TLS_ACME_EMAIL=<ops mailbox>`, `MANYFORGE_TLS_CA=letsencrypt-staging` for the first run (a staging certificate is not trusted by browsers; switch to `letsencrypt` once the flow is proven), `MANYFORGE_TLS_CADDY_STORAGE`, and, if ManyForge Auth is on, `MANYFORGE_TRUSTED_PROXIES=127.0.0.1`.
5. **Back up** Caddy's storage directory with the data root (account key and certificates; losing it only forces re-issuance, subject to CA rate limits).
6. Obtain the owner's exposure approval (ADR 0007) before any customer traffic, and run the per-launch checks in [Threat model](threat-model.md).

## Known limits and risks

- **CA rate limits.** On-demand issuance creates one certificate per preview host and one per project host. Let's Encrypt limits new certificates per registered domain (50 per 7 days when this was written; verify the current limit before relying on it), so production-CA issuance for many previews on one registered domain will be throttled. The staging CA has its own, higher limits. The remedy is a wildcard certificate per base domain (`*.preview.<base>`, `*.<site base>`) through the ACME DNS-01 challenge, which needs a DNS-provider module that stock Caddy does not include; not implemented, and the on-demand `ask` design would then remain only for the management host.
- **Certificate exhaustion by one project.** A project can create any number of live previews (the REST API has no per-project preview limit; each lives up to 7 days), and each preview host costs a certificate when it is first visited, so one project (or a compromised agent token) can burn the CA rate limit and the management and other tenants' issuance with it. Not mitigated and no limit is implemented in this slice: a per-project and global cap on live previews (or wildcard certificates, below) is needed before customer exposure.
- **Certificate Transparency.** Every issued name is published in public CT logs, including preview hosts. The preview id is not a credential ([deployment lifecycle](deployment-lifecycle.md#preview-serving-core)): access still needs the reusable `?k=` code (or a legacy `?mf_token=` token) or cookie.
- **First-request latency.** The first handshake for a new name waits for issuance. Not measured against a real CA.
- Caddy is an external process: ManyForge does not supervise it and does not detect it being down (clients get connection errors without it, and Caddy answers `502` while ManyForge is down). No health endpoint or reconciliation yet.
- `ask` is evaluated per handshake for names without a cached certificate, against SQLite on the request path. Not load-tested.
- Direct file serving by Caddy is deferred.
- **Customer domains** ([ADR 0013](adr/0013-custom-domains.md)). Domain ownership is proven by a TXT record before anything is approved (`ask` approves a customer's name only from the claim, never from a request). With `MANYFORGE_DOMAIN_PROVIDER=caddy` the generated Caddyfile proxies **every** host that completed a TLS handshake (a certificate exists only for a name `ask` approved, and ManyForge answers an empty `404` for any host it does not serve), instead of only the managed names; without customer domains it is unchanged. The one-certificate-per-name cost and the CA rate limits above apply to every customer domain too, which is why the default provider is Cloudflare for SaaS. A removed or failed domain stops being approved at once, but a certificate already issued stays in Caddy's storage until it expires (harmless: ManyForge answers that host with an empty `404`).

## Verification

- `bun test packages/server/src/custom-domains-tls.test.ts`: the customer-name `ask` decisions (claim states, shape guards, no hook without the caddy provider) and the Caddyfile with and without customer domains.
- `bun test packages/server/src/tls.test.ts`: config validation (including the exact `127.0.0.1`/`::1` listen address), the `ask` decisions (allow, unknown, expired and deleted previews, port, case, trailing dot, IDN and homoglyphs, suffix tricks, wildcards, IP literals), the `ask` handler (method, parameters, Host), the generator (every CA, admin off, one filtered `log` block and no access log, redirect with a non-default HTTPS port, injection refused), the port warning, and the real listener lifecycle (a busy ask port leaves no listener, creates no admin token and releases the data root).
- `bun run test:caddy` (opt-in; needs network for the first download only): fetches the pinned Caddy (re-verifying the SHA-512 of the archive and the SHA-256 of the binary), starts it with the generated Caddyfile and Caddy's internal CA in front of a real `startServer`, and drives everything over HTTPS on 127.0.0.1 with SNI/`Host` overrides: project creation, upload, HTTPS preview with the `Secure` cookie, publish, update, rollback, the port 80 redirect (with the HTTPS port), refused handshakes for unknown hosts, unknown and expired previews and no-SNI, Caddy's certificate storage holding no certificate (and its log no attempt) for any refused name, the unmanaged-`Host` `404`, forwarded-header behaviour with a client at `127.0.0.2` (upstream peer `127.0.0.1`, `X-Forwarded-For` `127.0.0.2`), a stopped upstream with a token in the URI, `Referer`, `Cookie` and `Authorization` (502, error logged, token absent from Caddy's output), `admin off`, and (customer domains, caddy provider) a claimed name that gets no certificate before its proof, a certificate and the site over HTTPS right after it, a secondary domain's `308` to the primary through Caddy, an unclaimed name refused, the management API unreachable on the customer's host and the approval ending with the removal. It does not exercise a real ACME CA, public DNS, ports 80/443, or HTTP/3.

### Recorded run

2026-12-13, Linux 6.18.58.1-microsoft-standard-WSL2 x86_64, Bun 1.4.5, Caddy v2.11.9 (`h1:bhZtcRKQOq0fuLvEgCdPYvUxXyGn9kzjG4lh2332DTE=`), loopback only, no network exposure:

```text
$ bun run test:caddy
 10 pass
 0 fail
 73 expect() calls
Ran 10 tests across 1 file. [2.12s]

$ bun run test
 755 pass
 0 fail
Ran 755 tests across 44 files.     (PostgreSQL tests skipped: bun run test:pg)
```

Before the fixes for the log filter and the redirect port, the same new assertions failed (the token appeared in Caddy's error log; the redirect lacked the port), which is how they were shown to detect the defects.
