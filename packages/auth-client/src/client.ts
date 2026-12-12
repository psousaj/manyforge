import { createAuthClient } from "better-auth/client";
import { mapAuthError, NETWORK_ERROR } from "./errors";
import type {
  AuthClientOptions,
  AuthConfig,
  AuthError,
  AuthProviderName,
  AuthResult,
  AuthSession,
  AuthUser,
  ManyForgeAuth,
} from "./types";

const PROVIDERS: readonly string[] = ["google", "github"];

function fail<T>(error: AuthError): AuthResult<T> {
  return { data: null, error };
}
function ok<T>(data: T): AuthResult<T> {
  return { data, error: null };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Better Auth's client turns ISO date strings into `Date`; this API keeps them as ISO strings. */
function iso(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  return typeof value === "string" ? value : undefined;
}

function toUser(value: unknown): AuthUser | undefined {
  if (!isRecord(value)) return undefined;
  const createdAt = iso(value.createdAt);
  if (typeof value.id !== "string" || typeof value.email !== "string" || typeof value.name !== "string" || createdAt === undefined) {
    return undefined;
  }
  return {
    id: value.id,
    email: value.email,
    name: value.name,
    image: typeof value.image === "string" ? value.image : null,
    emailVerified: value.emailVerified === true,
    createdAt,
  };
}

function toSession(value: unknown): AuthSession | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (value.user === null && value.session === null) return null;
  const user = toUser(value.user);
  const session = value.session;
  if (user === undefined || !isRecord(session) || typeof session.id !== "string") return undefined;
  const expiresAt = iso(session.expiresAt);
  if (expiresAt === undefined) return undefined;
  return { user, session: { id: session.id, expiresAt } };
}

/** What Better Auth's client resolves to: `{data, error}`; `error` carries the response body and `status`. */
type Reply = { data?: unknown; error?: unknown };

function failureOf(reply: Reply): AuthError | undefined {
  if (reply.error === null || reply.error === undefined) return undefined;
  const error = isRecord(reply.error) ? reply.error : {};
  return mapAuthError({ status: error.status, body: error });
}

/**
 * The ManyForge Auth browser client: a thin, typed wrapper over Better Auth's vanilla client,
 * talking to `/api/auth` on the page's own origin (there is deliberately no `baseURL`). Every
 * method resolves to `{data, error}` and none rejects.
 */
export function createAuth(options: AuthClientOptions = {}): ManyForgeAuth {
  const client = createAuthClient({
    fetchOptions: {
      credentials: options.credentials ?? "same-origin",
      ...(options.fetch !== undefined ? { customFetchImpl: options.fetch } : {}),
    },
  });

  const listeners = new Set<(session: AuthSession | null) => void>();
  let last: { readonly session: AuthSession | null; readonly key: string } | undefined;
  let detach: (() => void) | undefined;

  /** Records what the client now knows about the session and tells listeners if it changed. */
  function observe(session: AuthSession | null): void {
    const key = JSON.stringify(session);
    if (last !== undefined && last.key === key) return;
    last = { session, key };
    for (const listener of [...listeners]) {
      try {
        listener(session);
      } catch (error) {
        // A failing listener must neither break the others nor the call that triggered it.
        console.error("ManyForge auth: onSessionChange callback threw", error);
      }
    }
  }

  /** Runs one request; a transport failure or an unreadable reply becomes an error, never a throw. */
  async function run<T>(request: () => Promise<unknown>, read: (data: unknown) => T | undefined): Promise<AuthResult<T>> {
    let reply: Reply;
    try {
      reply = (await request()) as Reply;
    } catch {
      return fail(NETWORK_ERROR);
    }
    if (!isRecord(reply)) return fail(NETWORK_ERROR);
    const failure = failureOf(reply);
    if (failure !== undefined) return fail(failure);
    const value = read(reply.data);
    return value === undefined ? fail({ code: "network", status: 0 }) : ok(value);
  }

  async function getSession(): Promise<AuthResult<AuthSession | null>> {
    const result = await run(
      () => client.getSession(),
      (data) => toSession(data),
    );
    if (result.error === null) observe(result.data);
    else if (result.error.status === 401) observe(null);
    return result;
  }

  async function establish(
    request: () => Promise<unknown>,
  ): Promise<AuthResult<{ user: AuthUser }>> {
    const result = await run(request, (data) => {
      const user = isRecord(data) ? toUser(data.user) : undefined;
      return user === undefined ? undefined : { user };
    });
    // The response carries the user but not the session; learn the session through the cookie it set.
    if (result.error === null) await getSession();
    return result;
  }

  /** Better Auth's own atom also learns of changes we did not cause (focus, another tab); mirror it while someone listens. */
  function attach(): void {
    if (detach !== undefined) return;
    detach = client.useSession.subscribe((state) => {
      if (state.isPending || state.error !== null) return;
      const session = toSession(state.data ?? null);
      if (session !== undefined) observe(session);
    });
  }

  return {
    signUp: ({ email, password, name }) => establish(() => client.signUp.email({ email, password, name })),
    signIn: ({ email, password }) => establish(() => client.signIn.email({ email, password })),
    async signInWith(provider: AuthProviderName, { callbackURL }) {
      // Validated here: a wrong name from untyped code is a result, not a request and not a throw.
      if (!PROVIDERS.includes(provider) || typeof callbackURL !== "string" || callbackURL === "") {
        return fail({ code: "invalid_request", status: 0 });
      }
      return run(
        () => client.signIn.social({ provider, callbackURL }),
        (data) => (isRecord(data) && typeof data.url === "string" ? { url: data.url } : undefined),
      );
    },
    async signOut() {
      const result = await run(
        () => client.signOut(),
        (data) => (isRecord(data) && data.success === true ? ({ success: true } as const) : undefined),
      );
      // A 401 means there was no session to end; either way nobody is signed in now.
      if (result.error === null || result.error.status === 401) observe(null);
      return result;
    },
    getSession,
    onSessionChange(callback) {
      listeners.add(callback);
      attach();
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(callback);
        if (listeners.size === 0) {
          detach?.();
          detach = undefined;
        }
      };
    },
    getConfig: () =>
      run(
        () => client.$fetch("/mf/config", { method: "GET" }),
        (data): AuthConfig | undefined => {
          if (!isRecord(data) || typeof data.enabled !== "boolean" || typeof data.emailPassword !== "boolean") return undefined;
          if (!Array.isArray(data.providers) || !data.providers.every((p) => typeof p === "string")) return undefined;
          return { enabled: data.enabled, emailPassword: data.emailPassword, providers: data.providers as string[] };
        },
      ),
  };
}
