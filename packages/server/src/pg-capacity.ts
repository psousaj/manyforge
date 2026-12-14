/**
 * The startup check that the platform PostgreSQL has room for what this server may open (auth instances, ManyForge Data, per-project app
 * databases), and what happens when PostgreSQL is not reachable yet.
 *
 * Compose starts PostgreSQL next to ManyForge and ManyForge must not wait for it (static hosting must not depend on it), so an unreachable
 * server is not a reason to refuse to start: the check is retried in the background, with a growing delay, **until it succeeds**. A server
 * that answers and is too small is a configuration error the operator must fix: at startup it refuses to start (as before); found later,
 * in the background, it is logged loudly and reported as `insufficient`, which keeps new app databases from being provisioned.
 */
import {
  APP_DATABASE_ADDITIONAL_CONNECTIONS,
  AuthCapacityError,
  MIN_AVAILABLE_CONNECTIONS,
  verifyConnectionCapacity,
  type ConnectionCapacity,
} from "@manyforge/auth-service";
import { DATA_ADDITIONAL_CONNECTIONS, DataCapacityError, verifyDataConnectionCapacity } from "@manyforge/data-service";

export type CapacityState = "pending" | "ok" | "insufficient";

/**
 * Ordinary connections the server must offer: auth's own requirement, plus ManyForge Data's when it is on, plus the app databases' (the
 * gate's ceiling and the provisioner's admin connections) when they are on.
 */
export function requiredAvailableConnections(features: { readonly data: boolean; readonly appDatabases: boolean }): number {
  return (
    MIN_AVAILABLE_CONNECTIONS +
    (features.data ? DATA_ADDITIONAL_CONNECTIONS : 0) +
    (features.appDatabases ? APP_DATABASE_ADDITIONAL_CONNECTIONS : 0)
  );
}

export type CapacityWatch = {
  /** `ok` once a check succeeded, `insufficient` when the server answered and is too small, `pending` while it could not be reached. */
  state(): CapacityState;
  /** Stops retrying. Safe to call more than once. */
  stop(): void;
};

export type CapacityWatchOptions = {
  /** One check: resolves when the server has the connections this one needs, throws a capacity error when it answers and has too few. */
  readonly verify: () => Promise<ConnectionCapacity>;
  /** Added to a capacity error's own message (what the requirement is made of). */
  readonly explain?: string;
  readonly log: (line: string) => void;
  /** Delays between background attempts, in ms: the first, then doubling up to the maximum. Defaults to 2 s and 60 s. */
  readonly firstDelayMs?: number;
  readonly maxDelayMs?: number;
  /** For tests. */
  readonly setTimer?: (callback: () => void, ms: number) => { unref?: () => void } & object;
  readonly clearTimer?: (timer: object) => void;
};

function isCapacityError(error: unknown): error is AuthCapacityError | DataCapacityError {
  return error instanceof AuthCapacityError || error instanceof DataCapacityError;
}

/**
 * The check this server needs: auth's own requirement; with Data on (and app databases off) the Data check, whose message names both; with
 * app databases on, the combined requirement through the auth check.
 */
export function capacityCheckFor(
  databaseUrl: string,
  features: { readonly data: boolean; readonly appDatabases: boolean },
): { readonly verify: () => Promise<ConnectionCapacity>; readonly explain?: string } {
  if (features.appDatabases) {
    const required = requiredAvailableConnections(features);
    return {
      verify: () => verifyConnectionCapacity(databaseUrl, required),
      explain: `(auth ${MIN_AVAILABLE_CONNECTIONS}${features.data ? ` + data ${DATA_ADDITIONAL_CONNECTIONS}` : ""} + app databases ${APP_DATABASE_ADDITIONAL_CONNECTIONS} = ${required})`,
    };
  }
  if (features.data) return { verify: () => verifyDataConnectionCapacity(databaseUrl) };
  return { verify: () => verifyConnectionCapacity(databaseUrl) };
}

/**
 * Runs the check once and returns. An answered-but-too-small server throws (the caller refuses to start); an unreachable one starts the
 * background retry and returns a `pending` watch.
 */
export async function startCapacityWatch(options: CapacityWatchOptions): Promise<CapacityWatch> {
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const maxDelay = options.maxDelayMs ?? 60_000;
  let state: CapacityState = "pending";
  let stopped = false;
  let timer: object | undefined;

  const attempt = async (background: boolean, delay: number): Promise<void> => {
    try {
      await options.verify();
      state = "ok";
      if (background) options.log("manyforge-auth: PostgreSQL is reachable and has the connections this server needs");
      return;
    } catch (error) {
      if (isCapacityError(error)) {
        state = "insufficient";
        const message = options.explain === undefined ? error.message : `${error.message} ${options.explain}`;
        if (!background) throw new Error(message);
        options.log(`manyforge-auth: ${message}; app databases are not provisioned until this is fixed`);
        return;
      }
      if (!background) {
        options.log("manyforge-auth: PostgreSQL is not reachable at startup; auth requests answer 503 until it is (retrying in the background)");
      }
    }
    if (stopped) return;
    const next = Math.min(maxDelay, delay * 2);
    const pending = setTimer(() => {
      timer = undefined;
      if (!stopped) void attempt(true, next);
    }, delay);
    pending.unref?.();
    timer = pending;
  };

  await attempt(false, options.firstDelayMs ?? 2_000);
  return {
    state: () => state,
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
  };
}
