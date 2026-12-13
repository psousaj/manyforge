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
  .listen({ port, hostname: process.env.HOST ?? "0.0.0.0" });
console.log(`elysia ${marker} listening on ${process.env.HOST ?? "0.0.0.0"}:${port}`);
