/** The stable, small set of error codes every call can return. Anything else maps to `unknown`. */
export const AUTH_ERROR_CODES = [
  /** Wrong email or password. */
  "invalid_credentials",
  /** Sign-up with an email that is already registered. */
  "email_taken",
  "invalid_email",
  /** The password is shorter or longer than the project allows. */
  "weak_password",
  /** The request was malformed or rejected as invalid (missing field, bad callback URL, unknown provider name). */
  "invalid_request",
  /** The provider is not enabled for this project (see {@link AuthConfig.providers}). */
  "provider_unavailable",
  /** The browser origin was not accepted (cross-site request). */
  "forbidden_origin",
  /** There is no valid session for an operation that needs one. */
  "unauthorized",
  /** Too many requests; retry after a moment. */
  "rate_limited",
  /** ManyForge Auth is not enabled for this site, or is temporarily busy or down. */
  "unavailable",
  /** The server answered with an unexpected failure. */
  "server_error",
  /** The request could not be sent or the response could not be read (offline, aborted, bad body). */
  "network",
  /** Any other failure, including Better Auth codes this client does not know. */
  "unknown",
] as const;

export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

/** `status` is the HTTP status, or `0` when no response was received. */
export type AuthError = { readonly code: AuthErrorCode; readonly status: number };

/** Every call returns this. It never throws on HTTP errors: exactly one of `data` and `error` is set. */
export type AuthResult<T> =
  | { readonly data: T; readonly error: null }
  | { readonly data: null; readonly error: AuthError };

export type AuthUser = {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly image: string | null;
  readonly emailVerified: boolean;
  /** ISO 8601. */
  readonly createdAt: string;
};

export type AuthSession = {
  readonly user: AuthUser;
  readonly session: {
    readonly id: string;
    /** ISO 8601. The session token itself is an HttpOnly cookie and is never exposed. */
    readonly expiresAt: string;
  };
};

export type AuthProviderName = "google" | "github";

/** The public sign-in configuration of the site, from `GET /api/auth/mf/config`. */
export type AuthConfig = {
  readonly enabled: boolean;
  readonly emailPassword: boolean;
  /** Providers the project has enabled, for example `["github"]`. Empty on preview hosts. */
  readonly providers: readonly string[];
};

export type AuthClientOptions = {
  /**
   * Passed to every request. The default, `"same-origin"`, sends the session cookie to the site
   * that serves the page and nowhere else. The client always talks to `/api/auth` on the page's
   * own origin; there is no base URL to configure.
   */
  readonly credentials?: "same-origin" | "include" | "omit";
  /**
   * The `fetch` to use, for tests or non-browser runtimes. It is called with a relative URL
   * (`/api/auth/...`), as in a browser, so a custom implementation must resolve it itself.
   */
  readonly fetch?: typeof fetch;
};

export type ManyForgeAuth = {
  signUp(input: { email: string; password: string; name: string }): Promise<AuthResult<{ user: AuthUser }>>;
  signIn(input: { email: string; password: string }): Promise<AuthResult<{ user: AuthUser }>>;
  /**
   * Starts a sign-in with a social provider. In a browser the page is navigated to the provider
   * right away; `url` is that address, for callers that want to navigate themselves.
   */
  signInWith(provider: AuthProviderName, options: { callbackURL: string }): Promise<AuthResult<{ url: string }>>;
  signOut(): Promise<AuthResult<{ success: true }>>;
  /** `data` is `null` (and `error` too) when nobody is signed in. */
  getSession(): Promise<AuthResult<AuthSession | null>>;
  /**
   * Calls `callback` whenever the session this client observes differs from the last one it
   * observed, the first observation included (so `null` is reported once the client learns that
   * nobody is signed in). It is not called on subscription: use {@link getSession} for the
   * current value. Returns an unsubscribe function.
   */
  onSessionChange(callback: (session: AuthSession | null) => void): () => void;
  getConfig(): Promise<AuthResult<AuthConfig>>;
};
