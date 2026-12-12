// Synthetic loopback responders only (127.0.0.1, ephemeral ports); no external destination is contacted.
import { afterAll, describe, expect, test } from "bun:test";
import { httpGetBody } from "./loopback-http.ts";

const servers: { stop(close?: boolean): unknown }[] = [];
afterAll(() => {
  for (const s of servers) s.stop(true);
});

describe("httpGetBody", () => {
  test("returns the trimmed body of a 200", async () => {
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("token\n") });
    servers.push(s);
    expect(await httpGetBody(s.port as number)).toBe("token");
  });

  test("never follows a 302; the redirect destination is not contacted", async () => {
    let destinationHits = 0;
    const destination = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        destinationHits++;
        return new Response("must-not-be-read");
      },
    });
    const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${destination.port}/secret` } }) });
    servers.push(destination, origin);
    await expect(httpGetBody(origin.port as number)).rejects.toThrow();
    expect(destinationHits).toBe(0);
  });
});
