# @manyforge/auth

ManyForge Auth for sites hosted on ManyForge. One package provides the same-origin browser client (`@manyforge/auth`) and the server-side signed-in user reader (`@manyforge/auth/server`).

The app configures no base URL, API key, client ID or secret, and the package contains no database SDK. Auth is configured per project through ManyForge's management API, SDK or MCP tools; the site only calls `/api/auth` on its own origin and reads the user the gateway resolved on the server.

## Install

```sh
npm install @manyforge/auth
```

Requires a site hosted by ManyForge with ManyForge Auth enabled and ready. Before that, `/api/auth/*` answers an empty `404` and the client reports `unavailable`.

## Browser client

```ts
import { createAuth } from "@manyforge/auth";

const auth = createAuth();
```

`createAuth(options?)` talks to `/api/auth/...` on the page's own origin (there is no `baseURL`) and sends `credentials: "same-origin"` by default. Options are `{ credentials?, fetch? }`: `credentials` can be `"same-origin"`, `"include"` or `"omit"`; `fetch` is for tests and unusual runtimes and is called with a relative URL, so it must resolve it itself. Import `createAuth` once and share the instance, because each instance has its own session state and listeners.

| Method | Result on success | Notes |
| --- | --- | --- |
| `signUp({ email, password, name })` | `{ data: { user }, error: null }` | Creates the account and signs in. Password is 8 to 128 characters; email verification is not required in v1. |
| `signIn({ email, password })` | `{ data: { user }, error: null }` | Wrong email or password is `invalid_credentials`. |
| `signInWith(provider, { callbackURL })` | `{ data: { url }, error: null }` | `provider` is `"google"` or `"github"`; `callbackURL` is a non-empty URL or path on the site (for example `"/account"`). In a browser the page is navigated to the provider immediately; `url` is that address. |
| `signOut()` | `{ data: { success: true }, error: null }` | Ends the session on the server and clears the cookie. |
| `getSession()` | `{ data: AuthSession, error: null }` | When nobody is signed in: `{ data: null, error: null }`. The session token is an HttpOnly cookie and is never returned. |
| `onSessionChange(callback)` | unsubscribe function | Calls `callback(session \| null)` when the observed session changes, the first observation included. It does not call back on subscription; use `getSession()` for the current value. It also follows the client's refetches on focus and from other tabs while a callback is registered. `signUp` and `signIn` re-read the session after they succeed. |
| `getConfig()` | `{ data: { enabled, emailPassword, providers }, error: null }` | Reads `GET /api/auth/mf/config`. `providers` lists the enabled providers (`"google"`, `"github"`, ...); it is empty on preview hosts. |

An `AuthSession` is `{ user, session }`; `user` has `{ id, email, name, image, emailVerified, createdAt }` and `session` has `{ id, expiresAt }`. Dates are ISO 8601 strings.

### Outcomes and errors

For well-typed calls, every asynchronous method resolves to `{ data, error }` and never rejects; `onSessionChange` is synchronous and returns the unsubscribe function. `error` is `null` on success; on failure `data` is `null` and `error` is `{ code, status }`, where `status` is the HTTP status or `0` when there was no response. Success payloads are under `data`. `getSession()` when signed out is the one success whose `data` is `null` as well.

`onSessionChange` does not replay a stale signed-in session after logout, and a read or refetch that started before a logout or a newer read cannot overwrite the observed session. An explicit `getSession()` still resolves with its own server response even if a logout happened while it was in flight; only the listener state ignores that stale answer.

| `error.code` | Meaning |
| --- | --- |
| `invalid_credentials` | Wrong email or password (also an unknown email: the server does not distinguish). |
| `email_taken` | Sign-up with an email that is already registered. |
| `invalid_email` | The email address was rejected (`INVALID_EMAIL`). |
| `weak_password` | Password shorter than 8 or longer than 128 characters. |
| `invalid_request` | Malformed or invalid input, including a bad address, a bad callback URL, or an unknown provider name. |
| `provider_unavailable` | The provider is not enabled for this project (see `(await auth.getConfig()).data?.providers`). |
| `forbidden_origin` | The request's `Origin` was rejected (cross-site request). |
| `unauthorized` | No valid session for an operation that needs one. |
| `rate_limited` | Too many requests (HTTP 429). |
| `unavailable` | Auth is not enabled for this site (empty `404`), or the service is busy or down (`502`/`503`/`504`). |
| `server_error` | Any other `5xx`. |
| `network` | No response, or a response not in the expected shape (`status` is `0`). |
| `unknown` | Any other failure, including a server error code this client does not know; the raw code is never passed through. |

### Google and GitHub sign-in

`signInWith(provider, { callbackURL })` works only after:

1. ManyForge Auth is enabled and ready for the project.
2. The provider is enabled for the project through ManyForge's management API, SDK or MCP (`set_auth_provider`) with that provider's client ID and secret. These credentials stay in ManyForge; the site never receives them.
3. The provider's OAuth app (Google Cloud Console or GitHub Developer settings) is configured with the project's callback URL `<site origin>/api/auth/callback/<provider>`, returned as `callbackUrls.<provider>` by `get_auth_config` (or `getAuth`).

`callbackURL` passed to `signInWith` is where the browser returns on the site after the provider callback, not the provider's OAuth callback URL. Show the button only when `(await auth.getConfig()).data?.providers` includes the provider. Social sign-in works on the site host only, not on preview hosts.

## Reading the signed-in user on the server

For Astro SSR and Elysia, use `getUser(request)` from `@manyforge/auth/server`. It is synchronous (no network, no `await`, no cookie parsing), never throws, and returns the user the ManyForge gateway resolved or `null`:

```ts
import { getUser } from "@manyforge/auth/server";

const user = getUser(request); // GatewayUser | null
```

```ts
export type GatewayUser = {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly emailVerified: boolean;
  readonly sessionId: string;
  readonly expiresAt: string; // ISO 8601 UTC instant, always in the future when returned
};
```

`getUser` reads the gateway's `x-manyforge-auth-state` header and, only when the state is `authenticated`, the `x-manyforge-auth-user` header. It returns a user only when the state is exactly `authenticated` and the user header is a canonical base64url-encoded JSON object with every `GatewayUser` field and a valid ISO `expiresAt` still in the future; unknown fields are dropped. It returns `null` for `anonymous`, `unavailable`, `disabled`, an expired session or a missing/malformed header. Treat `null` as "not signed in" and do not retry in a loop.

### Trust model

**The headers are not signed.** `getUser` validates their form, not their origin. Trust its result only when the app is reachable solely through the ManyForge gateway: the gateway removes every incoming `x-manyforge-*` header and never forwards the session cookies, so a client cannot spoof the headers or replay a session token there. If the server is also reachable another way (a local dev server, an exposed port, or a different proxy), a client can send these headers itself and be treated as any user.

### Astro SSR

```astro
---
// src/pages/account.astro
import { getUser } from "@manyforge/auth/server";

const user = getUser(Astro.request);
if (!user) return Astro.redirect("/login");
---
<h1>Signed in as {user.email}</h1>
```

### Elysia

```ts
import { Elysia } from "elysia";
import { getUser } from "@manyforge/auth/server";

const app = new Elysia().get("/account", ({ request }) => {
  const user = getUser(request);
  if (!user) return new Response(null, { status: 302, headers: { location: "/login" } });
  return `Signed in as ${user.email}`;
});
```

## Scope

- The package has no keys, secrets, base URL or provider credentials to configure.
- It has no database SDK: ManyForge Auth owns the per-project user store, and a site's own database is separate.
- The browser entry contains no Node imports or server/database modules; its only runtime dependency is `better-auth` 1.7.30.
- The full ManyForge Auth reference is `docs/auth.md` in the ManyForge repository.

## License

The `@manyforge/auth` package is licensed under the Apache License, Version 2.0. See `LICENSE` in this package.
