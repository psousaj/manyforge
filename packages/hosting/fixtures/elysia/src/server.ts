// Fixture app for the hosting KVM suite (test code, not part of ManyForge). One bundle, started by the supervisor as
// `bun --no-install /app/server/entry.mjs` with PORT and HOST in the environment.
import { Elysia } from "elysia";

const port = Number(process.env.PORT ?? 3000);
const marker = "__MARKER__"; // replaced when the artifact is assembled: which release this is
// A health check that can be told to fail (the fixture of "a bad candidate"): the marker decides.
const healthy = !marker.startsWith("bad");

new Elysia()
  .get("/healthz", ({ set }) => {
    if (!healthy) set.status = 500;
    return { ok: healthy, marker };
  })
  .get("/", () => ({ marker, runtime: `bun ${Bun.version}`, pid: process.pid, env: process.env.FIXTURE_GREETING ?? null }))
  // Crash on demand: the fixture dies like a crashing app, so the supervisor's exit hook and restart are exercised.
  .get("/__crash", () => {
    setTimeout(() => process.exit(9), 10);
    return "crashing";
  })
  .get("/__log", () => {
    console.log(`secret-in-log: ${process.env.FIXTURE_SECRET ?? "(unset)"}`);
    return "logged";
  })
  // What the gateway proxy must carry (block 5): the request as the app saw it, a streamed response, and cookies.
  .all("/__echo", async ({ request }) => ({
    method: request.method,
    headers: Object.fromEntries(request.headers),
    body: request.body === null ? "" : await request.text(),
  }))
  .get("/__sse", () => {
    const encoder = new TextEncoder();
    let n = 0;
    return new Response(
      new ReadableStream({
        async start(controller) {
          for (; n < 3; n++) {
            controller.enqueue(encoder.encode(`data: tick-${n}\n\n`));
            await Bun.sleep(400);
          }
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  })
  .get("/__cookies", () => {
    const headers = new Headers({ "content-type": "text/plain" });
    headers.append("set-cookie", "app=1; Path=/; HttpOnly");
    headers.append("set-cookie", "__Host-mf_preview=evil; Path=/; Secure");
    headers.append("set-cookie", "__Secure-mf_auth.session=evil; Path=/; Secure");
    headers.append("set-cookie", "wide=1; Path=/; Domain=kvm.test");
    return new Response("cookies", { headers });
  })
  .listen({ port, hostname: process.env.HOST ?? "0.0.0.0" });
console.log(`elysia ${marker} listening on ${process.env.HOST ?? "0.0.0.0"}:${port}`);
