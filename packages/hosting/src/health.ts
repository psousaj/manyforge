import { request } from "node:http";

export type HealthTarget = { readonly host: string; readonly port: number };
export type HealthRequest = {
  /** Origin-form path from the descriptor. */
  readonly path: string;
  /** The public host name the app would be reached by: apps that route on `Host` behave as in production. */
  readonly hostHeader: string;
  readonly timeoutMs: number;
};

/** One health request on loopback: the HTTP status, or `undefined` when nothing answered in time. */
export type HealthProbe = (target: HealthTarget, req: HealthRequest) => Promise<number | undefined>;

/** `GET <path>` with a `Host` header; the body is never read, redirects are not followed. */
export const httpHealthProbe: HealthProbe = (target, req) =>
  new Promise((resolve) => {
    let settled = false;
    const done = (status: number | undefined) => {
      if (settled) return;
      settled = true;
      resolve(status);
    };
    const call = request(
      {
        host: target.host,
        port: target.port,
        path: req.path,
        method: "GET",
        headers: { host: req.hostHeader, connection: "close", "user-agent": "manyforge-health/1" },
        timeout: req.timeoutMs,
      },
      (response) => {
        done(response.statusCode);
        response.destroy();
      },
    );
    call.on("timeout", () => {
      call.destroy();
      done(undefined);
    });
    call.on("error", () => done(undefined));
    call.end();
  });
